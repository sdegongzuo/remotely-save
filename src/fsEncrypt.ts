import type { CipherMethodType, Entity } from "./baseTypes";
import * as openssl from "./encryptOpenSSL";
import * as rclone from "./encryptRClone";
import { isSpecialFolderNameToSkip, isVaildText } from "./misc";

import PQueue from "p-queue";
import {
  FakeFs,
  type RmBatchResult,
  type WriteFileConditionOptions,
} from "./fsAll";

/**
 * quick guess, no actual decryption here
 * @param name
 * @returns
 */
function isLikelyOpenSSLEncryptedName(name: string): boolean {
  if (
    name.startsWith(openssl.MAGIC_ENCRYPTED_PREFIX_BASE32) ||
    name.startsWith(openssl.MAGIC_ENCRYPTED_PREFIX_BASE64URL)
  ) {
    return true;
  }
  return false;
}

/**
 * quick guess, no actual decryption here
 * @param name
 * @returns
 */
function isLikelyEncryptedName(name: string): boolean {
  return isLikelyOpenSSLEncryptedName(name);
}

/**
 * quick guess, no actual decryption here, only openssl can be guessed here
 * @param name
 * @returns
 */
function isLikelyEncryptedNameNotMatchMethod(
  name: string,
  method: CipherMethodType
): boolean {
  if (isLikelyOpenSSLEncryptedName(name) && method !== "openssl-base64") {
    return true;
  }
  if (!isLikelyOpenSSLEncryptedName(name) && method === "openssl-base64") {
    return true;
  }
  return false;
}

export interface PasswordCheckType {
  ok: boolean;
  reason:
    | "empty_remote"
    | "unknown_encryption_method"
    | "remote_encrypted_local_no_password"
    | "password_matched"
    | "password_or_method_not_matched_or_remote_not_encrypted"
    | "likely_no_password_both_sides"
    | "encryption_method_not_matched";
}

/**
 * Useful if isPasswordEmpty()
 */
function copyEntityAndCopyKeyEncSizeEnc(entity: Entity): Entity {
  const res: Entity = { ...entity };
  res.keyEnc = res.keyRaw;
  res.sizeEnc = res.sizeRaw;
  return res;
}

export interface FakeFsEncryptOptions {
  useWarmCipherCache?: boolean;
}

export class FakeFsEncrypt extends FakeFs {
  innerFs: FakeFs;
  readonly password: string;
  readonly method: CipherMethodType;
  cipherRClone?: rclone.CipherRclone;
  readonly useWarmCipherCache: boolean;
  cacheMapOrigToEnc: Record<string, string>;
  cacheMapEncToOrig: Map<string, string>;
  hasCacheMap: boolean;
  kind: string;

  constructor(
    innerFs: FakeFs,
    password: string,
    method: CipherMethodType,
    options?: FakeFsEncryptOptions
  ) {
    super();
    this.innerFs = innerFs;
    this.password = password ?? "";
    this.method = method;
    this.useWarmCipherCache = options?.useWarmCipherCache ?? false;
    this.cacheMapOrigToEnc = {};
    this.cacheMapEncToOrig = new Map<string, string>();
    this.hasCacheMap = false;

    this.kind = `encrypt(${this.innerFs.kind},${
      this.password !== "" ? method : "no password"
    })`;

    if (this.password !== "" && method === "rclone-base64") {
      // no need to init if no password or not rclone
      this.cipherRClone = this.useWarmCipherCache
        ? rclone.acquireWarmCipherRclone(password, 5)
        : new rclone.CipherRclone(password, 5);
    }
  }

  isPasswordEmpty() {
    return this.password === "";
  }

  isFolderAware() {
    if (this.method === "openssl-base64") {
      return false;
    }
    if (this.method === "rclone-base64") {
      return true;
    }
    throw Error(`no idea about isFolderAware for method=${this.method}`);
  }

  async isPasswordOk(): Promise<PasswordCheckType> {
    // P0: Call innerFs.walkPartial() directly to avoid decrypting the entire
    // first page (up to 1,000 filenames) twice.
    const innerWalkResult = await this.innerFs.walkPartial();

    if (innerWalkResult === undefined || innerWalkResult.length === 0) {
      // remote empty
      return {
        ok: true,
        reason: "empty_remote",
      };
    }

    const sampleEntity = innerWalkResult.find(
      (e) => !isSpecialFolderNameToSkip(e.keyRaw, [])
    );
    if (sampleEntity === undefined) {
      return {
        ok: true,
        reason: "empty_remote",
      };
    }
    const santyCheckKey = sampleEntity.keyRaw;

    if (this.isPasswordEmpty()) {
      // TODO: no way to distinguish remote rclone encrypted
      //       if local has no password??
      if (isLikelyEncryptedName(santyCheckKey)) {
        return {
          ok: false,
          reason: "remote_encrypted_local_no_password",
        };
      } else {
        return {
          ok: true,
          reason: "likely_no_password_both_sides",
        };
      }
    } else {
      // the config has a password

      if (this.method === "unknown") {
        return {
          ok: false,
          reason: "unknown_encryption_method",
        };
      }
      if (isLikelyEncryptedNameNotMatchMethod(santyCheckKey, this.method)) {
        return {
          ok: false,
          reason: "encryption_method_not_matched",
        };
      }
      try {
        const k = await this._decryptName(santyCheckKey);
        if (k === undefined) {
          throw Error(`decryption failed`);
        }
        return {
          ok: true,
          reason: "password_matched",
        };
      } catch (error) {
        return {
          ok: false,
          reason: "password_or_method_not_matched_or_remote_not_encrypted",
        };
      }
    }
  }

  async walk(): Promise<Entity[]> {
    const innerWalkResult = await this.innerFs.walk();
    return await this._dealWithWalk(innerWalkResult);
  }

  async walkPartial(): Promise<Entity[]> {
    const innerWalkResult = await this.innerFs.walkPartial();
    return await this._dealWithWalk(innerWalkResult);
  }

  async _dealWithWalk(innerWalkResult: Entity[]): Promise<Entity[]> {
    const res: Entity[] = [];

    if (this.isPasswordEmpty()) {
      for (const innerEntity of innerWalkResult) {
        if (isSpecialFolderNameToSkip(innerEntity.keyRaw, [])) {
          continue;
        }
        res.push(copyEntityAndCopyKeyEncSizeEnc(innerEntity));
        this.cacheMapOrigToEnc[innerEntity.key!] = innerEntity.key!;
      }
      this.hasCacheMap = true;
      return res;
    } else {
      const validEntities: Entity[] = [];
      for (const innerEntity of innerWalkResult) {
        if (isSpecialFolderNameToSkip(innerEntity.keyRaw, [])) {
          continue;
        }
        validEntities.push(innerEntity);
      }

      // P1: O(1) lookup via prevSync bidirectional ciphertext name cache;
      // only decrypt new or renamed remote keys.
      const decryptedKeys: string[] = new Array(validEntities.length);
      const unknownIndices: number[] = [];
      const unknownKeyRaws: string[] = [];

      for (let i = 0; i < validEntities.length; ++i) {
        const keyRaw = validEntities[i].keyRaw;
        const cachedOrig = this.cacheMapEncToOrig.get(keyRaw);
        if (cachedOrig !== undefined && cachedOrig !== "") {
          decryptedKeys[i] = cachedOrig;
        } else {
          unknownIndices.push(i);
          unknownKeyRaws.push(keyRaw);
        }
      }

      if (unknownKeyRaws.length > 0) {
        const newlyDecrypted = await this._decryptNames(unknownKeyRaws);
        for (let j = 0; j < unknownIndices.length; ++j) {
          const idx = unknownIndices[j];
          const decKey = newlyDecrypted[j];
          decryptedKeys[idx] = decKey;
          this.cacheMapEncToOrig.set(unknownKeyRaws[j], decKey);
        }
      }

      for (let i = 0; i < validEntities.length; ++i) {
        const innerEntity = validEntities[i];
        const key = decryptedKeys[i];
        const size = key.endsWith("/") ? 0 : undefined;
        res.push({
          key: key,
          keyRaw: innerEntity.keyRaw,
          keyEnc: innerEntity.key!,
          mtimeCli: innerEntity.mtimeCli,
          mtimeSvr: innerEntity.mtimeSvr,
          size: size,
          sizeEnc: innerEntity.size!,
          sizeRaw: innerEntity.sizeRaw,
          hash: undefined,
          etag: innerEntity.etag,
          synthesizedFolder: innerEntity.synthesizedFolder,
        });

        this.cacheMapOrigToEnc[key] = innerEntity.keyRaw;
      }
      this.hasCacheMap = true;
      return res;
    }
  }

  async stat(key: string): Promise<Entity> {
    if (!this.hasCacheMap) {
      throw new Error("You have to build the cacheMap firstly for stat");
    }
    const keyEnc = this.cacheMapOrigToEnc[key];
    if (keyEnc === undefined) {
      throw new Error(`no encrypted key ${key} before!`);
    }

    const innerEntity = await this.innerFs.stat(keyEnc);
    if (this.isPasswordEmpty()) {
      return copyEntityAndCopyKeyEncSizeEnc(innerEntity);
    } else {
      return {
        key: key,
        keyRaw: innerEntity.keyRaw,
        keyEnc: innerEntity.key!,
        mtimeCli: innerEntity.mtimeCli,
        mtimeSvr: innerEntity.mtimeSvr,
        size: undefined,
        sizeEnc: innerEntity.size!,
        sizeRaw: innerEntity.sizeRaw,
        hash: undefined,
        etag: innerEntity.etag,
        synthesizedFolder: innerEntity.synthesizedFolder,
      };
    }
  }

  async mkdir(key: string, mtime?: number, ctime?: number): Promise<Entity> {
    if (!this.hasCacheMap) {
      throw new Error("You have to build the cacheMap firstly for mkdir");
    }

    if (!key.endsWith("/")) {
      throw new Error(`should not call mkdir on ${key}`);
    }

    let keyEnc = this.cacheMapOrigToEnc[key];
    if (keyEnc === undefined) {
      if (this.isPasswordEmpty()) {
        keyEnc = key;
      } else {
        keyEnc = await this._encryptName(key);
        this.cacheMapEncToOrig.set(keyEnc, key);
      }
      this.cacheMapOrigToEnc[key] = keyEnc;
    }

    if (this.isPasswordEmpty()) {
      const innerEntity = await this.innerFs.mkdir(keyEnc, mtime, ctime);
      return copyEntityAndCopyKeyEncSizeEnc(innerEntity);
    } else if (this.isFolderAware()) {
      const innerEntity = await this.innerFs.mkdir(keyEnc, mtime, ctime);
      return {
        key: key,
        keyRaw: innerEntity.keyRaw,
        keyEnc: innerEntity.keyRaw,
        mtimeCli: innerEntity.mtimeCli,
        mtimeSvr: innerEntity.mtimeSvr,
        size: 0,
        sizeEnc: innerEntity.sizeRaw ?? 0,
        sizeRaw: innerEntity.sizeRaw ?? 0,
        hash: undefined,
        etag: innerEntity.etag,
        synthesizedFolder: innerEntity.synthesizedFolder,
      };
    } else {
      const now = Date.now();
      let content = new ArrayBuffer(0);
      if (!this.innerFs.allowEmptyFile()) {
        content = new ArrayBuffer(1);
      }
      const innerEntity = await this.innerFs.writeFile(
        keyEnc,
        content,
        mtime ?? now,
        ctime ?? now
      );
      return {
        key: key,
        keyRaw: innerEntity.keyRaw,
        keyEnc: innerEntity.key!,
        mtimeCli: innerEntity.mtimeCli,
        mtimeSvr: innerEntity.mtimeSvr,
        size: 0,
        sizeEnc: innerEntity.size!,
        sizeRaw: innerEntity.sizeRaw,
        hash: undefined,
        etag: innerEntity.etag,
        synthesizedFolder: innerEntity.synthesizedFolder,
      };
    }
  }

  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number,
    options?: WriteFileConditionOptions
  ): Promise<Entity> {
    if (!this.hasCacheMap) {
      throw new Error("You have to build the cacheMap firstly for readFile");
    }
    let keyEnc = this.cacheMapOrigToEnc[key];
    if (keyEnc === undefined) {
      if (this.isPasswordEmpty()) {
        keyEnc = key;
      } else {
        keyEnc = await this._encryptName(key);
      }
      this.cacheMapOrigToEnc[key] = keyEnc;
    }

    if (this.isPasswordEmpty()) {
      const innerEntity = await this.innerFs.writeFile(
        keyEnc,
        content,
        mtime,
        ctime,
        options
      );
      return copyEntityAndCopyKeyEncSizeEnc(innerEntity);
    } else {
      const contentEnc = await this._encryptContent(
        content,
        options?.transferContent ?? false
      );
      const innerEntity = await this.innerFs.writeFile(
        keyEnc,
        contentEnc,
        mtime,
        ctime,
        options
      );
      return {
        key: key,
        keyRaw: innerEntity.keyRaw,
        keyEnc: innerEntity.key!,
        mtimeCli: innerEntity.mtimeCli,
        mtimeSvr: innerEntity.mtimeSvr,
        size: undefined,
        sizeEnc: innerEntity.size!,
        sizeRaw: innerEntity.sizeRaw,
        hash: undefined,
        etag: innerEntity.etag,
        synthesizedFolder: innerEntity.synthesizedFolder,
      };
    }
  }

  async readFile(key: string): Promise<ArrayBuffer> {
    if (!this.hasCacheMap) {
      throw new Error("You have to build the cacheMap firstly for readFile");
    }
    const keyEnc = this.cacheMapOrigToEnc[key];
    if (keyEnc === undefined) {
      throw new Error(`no encrypted key ${key} before! cannot readFile`);
    }

    const contentEnc = await this.innerFs.readFile(keyEnc);
    if (this.isPasswordEmpty()) {
      return contentEnc;
    } else {
      const res = await this._decryptContent(contentEnc);
      return res;
    }
  }

  async rename(key1: string, key2: string): Promise<void> {
    if (!this.hasCacheMap) {
      throw new Error("You have to build the cacheMap firstly for readFile");
    }
    let key1Enc = this.cacheMapOrigToEnc[key1];
    if (key1Enc === undefined) {
      if (this.isPasswordEmpty()) {
        key1Enc = key1;
      } else {
        key1Enc = await this._encryptName(key1);
      }
      this.cacheMapOrigToEnc[key1] = key1Enc;
    }
    let key2Enc = this.cacheMapOrigToEnc[key2];
    if (key2Enc === undefined) {
      if (this.isPasswordEmpty()) {
        key2Enc = key2;
      } else {
        key2Enc = await this._encryptName(key2);
      }
      this.cacheMapOrigToEnc[key2] = key2Enc;
    }
    return await this.innerFs.rename(key1Enc, key2Enc);
  }

  async rm(key: string): Promise<void> {
    if (!this.hasCacheMap) {
      throw new Error("You have to build the cacheMap firstly for rm");
    }
    const keyEnc = this.cacheMapOrigToEnc[key];
    if (keyEnc === undefined) {
      throw new Error(`no encrypted key ${key} before! cannot rm`);
    }
    return await this.innerFs.rm(keyEnc);
  }

  supportsRmBatch(): boolean {
    return typeof this.innerFs.rmBatch === "function";
  }

  async rmBatch(keys: string[]): Promise<RmBatchResult> {
    if (!this.hasCacheMap) {
      throw new Error("You have to build the cacheMap firstly for rmBatch");
    }
    if (!this.innerFs.rmBatch) {
      const deleted: string[] = [];
      const errors: { key: string; message: string }[] = [];
      for (const k of keys) {
        try {
          await this.rm(k);
          deleted.push(k);
        } catch (err: any) {
          errors.push({ key: k, message: err?.message ?? String(err) });
        }
      }
      return { deleted, errors };
    }

    const encKeys: string[] = [];
    const encToOrig = new Map<string, string>();
    const missingErrors: { key: string; message: string }[] = [];
    for (const key of keys) {
      const keyEnc = this.cacheMapOrigToEnc[key];
      if (keyEnc === undefined) {
        missingErrors.push({
          key,
          message: `no encrypted key ${key} before! cannot rm`,
        });
        continue;
      }
      encKeys.push(keyEnc);
      encToOrig.set(keyEnc, key);
    }

    if (encKeys.length === 0) {
      return { deleted: [], errors: missingErrors };
    }

    const innerRes = await this.innerFs.rmBatch(encKeys);
    return {
      deleted: innerRes.deleted.map((ek) => encToOrig.get(ek) ?? ek),
      errors: [
        ...missingErrors,
        ...innerRes.errors.map((e) => ({
          key: encToOrig.get(e.key) ?? e.key,
          message: e.message,
        })),
      ],
    };
  }

  supportsCopyObject(): boolean {
    return typeof this.innerFs.copyObject === "function";
  }

  async copyObject(
    srcKey: string,
    dstKey: string,
    mtime?: number,
    ctime?: number
  ): Promise<Entity> {
    if (!this.hasCacheMap) {
      throw new Error("You have to build the cacheMap firstly for copyObject");
    }
    if (!this.innerFs.copyObject) {
      throw new Error(`copyObject not supported by ${this.innerFs.kind}`);
    }
    const srcKeyEnc = this.cacheMapOrigToEnc[srcKey];
    if (srcKeyEnc === undefined) {
      throw new Error(`no encrypted key ${srcKey} before! cannot copyObject`);
    }
    let dstKeyEnc = this.cacheMapOrigToEnc[dstKey];
    if (dstKeyEnc === undefined) {
      dstKeyEnc = this.isPasswordEmpty()
        ? dstKey
        : await this._encryptName(dstKey);
      this.cacheMapOrigToEnc[dstKey] = dstKeyEnc;
      this.cacheMapEncToOrig.set(dstKeyEnc, dstKey);
    }

    const innerEntity = await this.innerFs.copyObject(
      srcKeyEnc,
      dstKeyEnc,
      mtime,
      ctime
    );
    if (this.isPasswordEmpty()) {
      return copyEntityAndCopyKeyEncSizeEnc(innerEntity);
    }
    return {
      key: dstKey,
      keyRaw: innerEntity.keyRaw,
      keyEnc: innerEntity.keyRaw,
      mtimeCli: innerEntity.mtimeCli,
      mtimeSvr: innerEntity.mtimeSvr,
      size: undefined,
      sizeEnc: innerEntity.sizeRaw,
      sizeRaw: innerEntity.sizeRaw,
      hash: undefined,
      etag: innerEntity.etag,
      synthesizedFolder: innerEntity.synthesizedFolder,
    };
  }

  setPrevSyncHint(prevEntities: Entity[]): void {
    // P1: Populate bidirectional ciphertext name cache from prevSync so unchanged
    // objects require zero PBKDF2 / RClone worker decryption on walk().
    if (!this.isPasswordEmpty()) {
      for (const e of prevEntities) {
        if (
          e.key !== undefined &&
          e.key !== "" &&
          e.keyRaw !== undefined &&
          e.keyRaw !== "" &&
          e.keyRaw !== e.key
        ) {
          this.cacheMapEncToOrig.set(e.keyRaw, e.key);
          this.cacheMapOrigToEnc[e.key] = e.keyRaw;
        }
      }
    }
    this.innerFs.setPrevSyncHint?.(prevEntities);
  }

  async checkConnect(callbackFunc?: any): Promise<boolean> {
    return await this.innerFs.checkConnect(callbackFunc);
  }

  async closeResources() {
    if (this.method === "rclone-base64" && this.cipherRClone !== undefined) {
      if (this.useWarmCipherCache) {
        rclone.releaseWarmCipherRclone(this.cipherRClone);
      } else {
        this.cipherRClone.closeResources();
      }
    }
  }

  async encryptEntity(input: Entity): Promise<Entity> {
    if (input.key === undefined) {
      // input.key should always have value
      throw Error(`input ${input.keyRaw} is abnormal without key`);
    }

    if (this.isPasswordEmpty()) {
      return copyEntityAndCopyKeyEncSizeEnc(input);
    }

    // below is for having password
    const local: Entity = { ...input };
    if (local.sizeEnc === undefined && local.size !== undefined) {
      // it's not filled yet, we fill it
      // local.size is possibly undefined if it's "prevSync" Entity
      // but local.key should always have value
      local.sizeEnc = this._getSizeFromOrigToEnc(local.size);
    }

    if (local.keyEnc === undefined || local.keyEnc === "") {
      let keyEnc = this.cacheMapOrigToEnc[input.key];
      if (keyEnc !== undefined && keyEnc !== "" && keyEnc !== local.key) {
        // we can reuse remote encrypted key if any
        local.keyEnc = keyEnc;
      } else {
        // we assign a new encrypted key because of no remote
        keyEnc = await this._encryptName(input.key);
        local.keyEnc = keyEnc;
        // remember to add back to cache!
        this.cacheMapOrigToEnc[input.key] = keyEnc;
      }
    }
    return local;
  }

  async encryptEntities(inputs: Entity[]): Promise<Entity[]> {
    if (this.isPasswordEmpty() || inputs.length === 0) {
      return inputs.map((input) => {
        if (input.key === undefined) {
          throw Error(`input ${input.keyRaw} is abnormal without key`);
        }
        return copyEntityAndCopyKeyEncSizeEnc(input);
      });
    }

    const keysToEncryptSet = new Set<string>();
    for (const input of inputs) {
      if (input.key === undefined) {
        throw Error(`input ${input.keyRaw} is abnormal without key`);
      }
      if (input.keyEnc === undefined || input.keyEnc === "") {
        const cached = this.cacheMapOrigToEnc[input.key];
        if (cached === undefined || cached === "" || cached === input.key) {
          keysToEncryptSet.add(input.key);
        }
      }
    }

    if (keysToEncryptSet.size > 0) {
      const keysToEncrypt = Array.from(keysToEncryptSet);
      const encryptedKeys = await this._encryptNames(keysToEncrypt);
      for (let i = 0; i < keysToEncrypt.length; ++i) {
        this.cacheMapOrigToEnc[keysToEncrypt[i]] = encryptedKeys[i];
      }
    }

    const results: Entity[] = new Array(inputs.length);
    for (let i = 0; i < inputs.length; ++i) {
      results[i] = await this.encryptEntity(inputs[i]);
    }
    return results;
  }

  async _encryptNames(names: string[]): Promise<string[]> {
    if (names.length === 0 || this.password === "") {
      return names;
    }
    if (this.method === "rclone-base64") {
      return await this.cipherRClone!.encryptNamesByCallingWorker(names);
    }
    const results: string[] = new Array(names.length);
    const queue = new PQueue({ concurrency: 5 });
    const tasks: Promise<void>[] = [];
    for (let i = 0; i < names.length; ++i) {
      const idx = i;
      tasks.push(
        queue.add(async () => {
          results[idx] = await this._encryptName(names[idx]);
        })
      );
    }
    await Promise.all(tasks);
    return results;
  }

  async _decryptNames(names: string[]): Promise<string[]> {
    if (names.length === 0 || this.password === "") {
      return names;
    }
    if (this.method === "rclone-base64") {
      return await this.cipherRClone!.decryptNamesByCallingWorker(names);
    }
    const results: string[] = new Array(names.length);
    const queue = new PQueue({ concurrency: 5 });
    const tasks: Promise<void>[] = [];
    for (let i = 0; i < names.length; ++i) {
      const idx = i;
      tasks.push(
        queue.add(async () => {
          results[idx] = await this._decryptName(names[idx]);
        })
      );
    }
    await Promise.all(tasks);
    return results;
  }

  async _encryptContent(content: ArrayBuffer, transferable = false) {
    // console.debug("start encryptContent");
    if (this.password === "") {
      return content;
    }
    if (this.method === "openssl-base64") {
      const res = await openssl.encryptArrayBuffer(content, this.password);
      if (res === undefined) {
        throw Error(`cannot encrypt content`);
      }
      return res;
    } else if (this.method === "rclone-base64") {
      const res = await this.cipherRClone!.encryptContentByCallingWorker(
        content,
        transferable
      );
      if (res === undefined) {
        throw Error(`cannot encrypt content`);
      }
      return res;
    } else {
      throw Error(`not supported encrypt method=${this.method}`);
    }
  }

  async _decryptContent(content: ArrayBuffer) {
    // console.debug("start decryptContent");
    if (this.password === "") {
      return content;
    }
    if (this.method === "openssl-base64") {
      const res = await openssl.decryptArrayBuffer(content, this.password);
      if (res === undefined) {
        throw Error(`cannot decrypt content`);
      }
      return res;
    } else if (this.method === "rclone-base64") {
      const res =
        await this.cipherRClone!.decryptContentByCallingWorker(content);
      if (res === undefined) {
        throw Error(`cannot decrypt content`);
      }
      return res;
    } else {
      throw Error(`not supported decrypt method=${this.method}`);
    }
  }

  async _encryptName(name: string) {
    // console.debug("start encryptName");
    if (this.password === "") {
      return name;
    }
    if (this.method === "openssl-base64") {
      const res = await openssl.encryptStringToBase64url(name, this.password);
      if (res === undefined) {
        throw Error(`cannot encrypt name=${name}`);
      }
      return res;
    } else if (this.method === "rclone-base64") {
      const res = await this.cipherRClone!.encryptNameByCallingWorker(name);
      if (res === undefined) {
        throw Error(`cannot encrypt name=${name}`);
      }
      return res;
    } else {
      throw Error(`not supported encrypt method=${this.method}`);
    }
  }

  async _decryptName(name: string): Promise<string> {
    // console.debug("start decryptName");
    if (this.password === "") {
      return name;
    }
    if (this.method === "openssl-base64") {
      if (name.startsWith(openssl.MAGIC_ENCRYPTED_PREFIX_BASE32)) {
        // backward compitable with the openssl-base32
        try {
          const res = await openssl.decryptBase32ToString(name, this.password);
          if (res !== undefined && isVaildText(res)) {
            return res;
          } else {
            throw Error(`cannot decrypt name=${name}`);
          }
        } catch (error) {
          throw Error(`cannot decrypt name=${name}`);
        }
      } else if (name.startsWith(openssl.MAGIC_ENCRYPTED_PREFIX_BASE64URL)) {
        try {
          const res = await openssl.decryptBase64urlToString(
            name,
            this.password
          );
          if (res !== undefined && isVaildText(res)) {
            return res;
          } else {
            throw Error(`cannot decrypt name=${name}`);
          }
        } catch (error) {
          throw Error(`cannot decrypt name=${name}`);
        }
      } else {
        throw Error(
          `method=${this.method} but the name=${name}, likely mismatch`
        );
      }
    } else if (this.method === "rclone-base64") {
      const res = await this.cipherRClone!.decryptNameByCallingWorker(name);
      if (res === undefined) {
        throw Error(`cannot decrypt name=${name}`);
      }
      return res;
    } else {
      throw Error(`not supported decrypt method=${this.method}`);
    }
  }

  _getSizeFromOrigToEnc(x: number) {
    if (this.password === "") {
      return x;
    }
    if (this.method === "openssl-base64") {
      return openssl.getSizeFromOrigToEnc(x);
    } else if (this.method === "rclone-base64") {
      return rclone.getSizeFromOrigToEnc(x);
    } else {
      throw Error(`not supported encrypt method=${this.method}`);
    }
  }

  async getUserDisplayName(): Promise<string> {
    return await this.innerFs.getUserDisplayName();
  }

  async revokeAuth(): Promise<any> {
    return await this.innerFs.revokeAuth();
  }

  allowEmptyFile(): boolean {
    return true;
  }
}
