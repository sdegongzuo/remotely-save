// biome-ignore lint/suspicious/noShadowRestrictedNames: <explanation>
import AggregateError from "aggregate-error";
import PQueue from "p-queue";
import * as path from "path";
import { DEFAULT_CONTENT_TYPE, type Entity, type S3Config } from "./baseTypes";
import { DEFAULT_S3_CONFIG } from "./defaultConfigs";
import { FakeFs, type RmBatchResult } from "./fsAll";
import { lookupContentType } from "./mimeTypes";
import { getFolderLevels, normalizeEtag, trackPQueueError } from "./misc";
import {
  MULTIPART_THRESHOLD_BYTES,
  NativeS3Client,
  type NativeS3ClientOptions,
  S3HttpError,
  type S3ListObjectsV2Result,
  type S3ObjectEntry,
  type S3PutObjectOptions,
} from "./s3Client";

export { DEFAULT_S3_CONFIG, normalizeEtag };

export const simpleTransRemotePrefix = (x: string) => {
  if (x === undefined) {
    return "";
  }
  let y = path.posix.normalize(x.trim());
  if (y === undefined || y === "" || y === "/" || y === ".") {
    return "";
  }
  if (y.startsWith("/")) {
    y = y.slice(1);
  }
  if (!y.endsWith("/")) {
    y = `${y}/`;
  }
  return y;
};

const getLocalNoPrefixPath = (
  fileOrFolderPathWithRemotePrefix: string,
  remotePrefix: string
) => {
  if (
    !(
      fileOrFolderPathWithRemotePrefix === `${remotePrefix}` ||
      fileOrFolderPathWithRemotePrefix.startsWith(`${remotePrefix}`)
    )
  ) {
    throw Error(
      `"${fileOrFolderPathWithRemotePrefix}" doesn't starts with "${remotePrefix}"`
    );
  }
  return fileOrFolderPathWithRemotePrefix.slice(`${remotePrefix}`.length);
};

const getRemoteWithPrefixPath = (
  fileOrFolderPath: string,
  remotePrefix: string
) => {
  if (remotePrefix === undefined || remotePrefix === "") {
    return fileOrFolderPath;
  }
  let key = fileOrFolderPath;
  if (fileOrFolderPath === "/" || fileOrFolderPath === "") {
    key = remotePrefix;
  }
  if (!fileOrFolderPath.startsWith("/")) {
    key = `${remotePrefix}${fileOrFolderPath}`;
  }
  return key;
};

const parseMTimeMetaValue = (rawVal: string | undefined): number => {
  if (!rawVal) {
    return 0;
  }
  const m2 = Math.floor(Number.parseFloat(rawVal));
  if (!Number.isFinite(m2) || m2 <= 0) {
    return 0;
  }
  // Compatible with both legacy ms values and RClone-compatible seconds values
  return m2 >= 1_000_000_000_000 ? m2 : m2 * 1000;
};

const fromS3ObjectToEntity = (
  x: S3ObjectEntry,
  remotePrefix: string,
  mtimeRecordsMs: Record<string, number>
): Entity => {
  if (x.lastModified === undefined || Number.isNaN(x.lastModified.valueOf())) {
    throw Error(
      `s3 object ${x.key} doesn't have LastModified value: ${JSON.stringify(x)}`
    );
  }
  const mtimeSvr = Math.floor(x.lastModified.valueOf() / 1000.0) * 1000;
  let mtimeCli = mtimeSvr;
  if (x.key in mtimeRecordsMs && mtimeRecordsMs[x.key] > 0) {
    mtimeCli = mtimeRecordsMs[x.key];
  }
  const key = getLocalNoPrefixPath(x.key, remotePrefix);
  return {
    key,
    keyRaw: key,
    mtimeSvr,
    mtimeCli,
    sizeRaw: x.size,
    size: x.size,
    etag: x.etag,
    synthesizedFolder: false,
  };
};

export interface S3PrevSyncHintItem {
  etag: string;
  mtimeCli: number;
}

const FIRST_PAGE_CACHE_TTL_MS = 60_000;

export class FakeFsS3 extends FakeFs {
  s3Config: S3Config;
  s3Client: NativeS3Client;
  kind: "s3";
  synthFoldersCache: Record<string, Entity>;
  private cachedFirstPage?: {
    prefix: string;
    result: S3ListObjectsV2Result;
    fetchedAtMs: number;
  };
  private prevSyncETagMap?: Map<string, S3PrevSyncHintItem>;

  constructor(s3Config: S3Config, clientOptions?: NativeS3ClientOptions) {
    super();
    this.s3Config = s3Config;
    this.s3Client = new NativeS3Client(s3Config, clientOptions);
    this.kind = "s3";
    this.synthFoldersCache = {};
  }

  /**
   * Provide previous sync ETag -> mtimeCli hints so walk() with
   * useAccurateMTime=true skips HeadObject for unchanged objects (O(N) -> O(Δ)).
   */
  setPrevSyncHint(prevEntities: Entity[]): void {
    const map = new Map<string, S3PrevSyncHintItem>();
    for (const e of prevEntities) {
      const rawKey = e.keyRaw ?? e.keyEnc ?? e.key;
      if (rawKey && e.etag && e.mtimeCli !== undefined && e.mtimeCli > 0) {
        map.set(rawKey, {
          etag: normalizeEtag(e.etag),
          mtimeCli: e.mtimeCli,
        });
      }
    }
    this.prevSyncETagMap = map;
  }

  async walk(): Promise<Entity[]> {
    const res = (
      await this._walkFromRoot(this.s3Config.remotePrefix, false)
    ).filter((x) => x.key !== "" && x.key !== "/");
    return res;
  }

  async walkPartial(): Promise<Entity[]> {
    const res = (
      await this._walkFromRoot(this.s3Config.remotePrefix, true)
    ).filter((x) => x.key !== "" && x.key !== "/");
    return res;
  }

  /**
   * the input key contains basedir (prefix),
   * but the result doesn't contain it.
   */
  async _walkFromRoot(
    prefixOfRawKeys: string | undefined,
    partial: boolean
  ): Promise<Entity[]> {
    const normalizedPrefix = prefixOfRawKeys ?? "";

    // S9: Reset synthFoldersCache at the start of every full walk to prevent stale folders
    if (!partial) {
      this.synthFoldersCache = {};
    }

    const contents: S3ObjectEntry[] = [];
    const mtimeRecordsMs: Record<string, number> = {};
    const partsConcurrency = partial
      ? 1
      : Math.max(1, this.s3Config.partsConcurrency ?? 20);
    const queueHead = new PQueue({
      concurrency: partsConcurrency,
      autoStart: true,
    });
    const getHeadError = trackPQueueError(queueHead);

    let continuationToken: string | undefined;
    let isTruncated = true;
    let pageIndex = 0;

    do {
      let rsp: S3ListObjectsV2Result;

      // S7: Reuse first page prefetched by walkPartial() (e.g. during isPasswordOk())
      if (
        !partial &&
        pageIndex === 0 &&
        this.cachedFirstPage !== undefined &&
        this.cachedFirstPage.prefix === normalizedPrefix &&
        Date.now() - this.cachedFirstPage.fetchedAtMs <= FIRST_PAGE_CACHE_TTL_MS
      ) {
        rsp = this.cachedFirstPage.result;
        this.cachedFirstPage = undefined;
      } else {
        rsp = await this.s3Client.listObjectsV2({
          prefix: normalizedPrefix !== "" ? normalizedPrefix : undefined,
          continuationToken,
        });
        if (partial && pageIndex === 0) {
          this.cachedFirstPage = {
            prefix: normalizedPrefix,
            result: rsp,
            fetchedAtMs: Date.now(),
          };
        }
      }

      if (rsp.status !== 200) {
        throw Error("some thing bad while listing remote!");
      }
      if (getHeadError() !== undefined) {
        break;
      }
      if (!rsp.contents || rsp.contents.length === 0) {
        break;
      }
      contents.push(...rsp.contents);

      // S7: On partial walk (password check), skip expensive per-object HeadObject.
      // On full walk with useAccurateMTime, only HeadObject when ETag is new or changed!
      if (!partial && this.s3Config.useAccurateMTime) {
        for (const content of rsp.contents) {
          const localKey = getLocalNoPrefixPath(content.key, normalizedPrefix);
          const prevHint = this.prevSyncETagMap?.get(localKey);
          const remoteNormEtag = normalizeEtag(content.etag);

          if (
            prevHint !== undefined &&
            remoteNormEtag !== "" &&
            prevHint.etag === remoteNormEtag
          ) {
            mtimeRecordsMs[content.key] = prevHint.mtimeCli;
            continue;
          }

          queueHead
            .add(async () => {
              const rspHead = await this.s3Client.headObject(content.key);
              if (rspHead.status !== 200) {
                throw Error("some thing bad while heading single object!");
              }
              const parsedMtime = parseMTimeMetaValue(
                rspHead.metadata["mtime"] ?? rspHead.metadata["MTime"]
              );
              if (parsedMtime > 0) {
                mtimeRecordsMs[content.key] = parsedMtime;
              }
            })
            .catch(() => {});
        }
      }

      pageIndex += 1;

      if (partial) {
        isTruncated = false;
      } else {
        isTruncated = rsp.isTruncated;
        continuationToken = rsp.nextContinuationToken;
        if (isTruncated && !continuationToken) {
          throw Error("isTruncated is true but no continuationToken provided");
        }
      }
    } while (isTruncated && getHeadError() === undefined);

    await queueHead.onIdle();
    const headError = getHeadError();
    if (headError !== undefined) {
      throw headError;
    }

    const res: Entity[] = [];
    const realEntities = new Set<string>();
    const targetSynthCache: Record<string, Entity> = partial
      ? {}
      : this.synthFoldersCache;

    for (const remoteObj of contents) {
      const remoteEntity = fromS3ObjectToEntity(
        remoteObj,
        normalizedPrefix,
        mtimeRecordsMs
      );
      realEntities.add(remoteEntity.key!);
      res.push(remoteEntity);

      for (const f of getFolderLevels(remoteEntity.key!, true)) {
        if (realEntities.has(f)) {
          delete targetSynthCache[f];
          continue;
        }
        if (
          !Object.prototype.hasOwnProperty.call(targetSynthCache, f) ||
          remoteEntity.mtimeSvr! >= targetSynthCache[f].mtimeSvr!
        ) {
          targetSynthCache[f] = {
            key: f,
            keyRaw: f,
            size: 0,
            sizeRaw: 0,
            sizeEnc: 0,
            mtimeSvr: remoteEntity.mtimeSvr,
            mtimeSvrFmt: remoteEntity.mtimeSvrFmt,
            mtimeCli: remoteEntity.mtimeCli,
            mtimeCliFmt: remoteEntity.mtimeCliFmt,
            synthesizedFolder: true,
          };
        }
      }
    }

    for (const key of Object.keys(targetSynthCache)) {
      res.push(targetSynthCache[key]);
    }
    return res;
  }

  async stat(key: string): Promise<Entity> {
    if (Object.prototype.hasOwnProperty.call(this.synthFoldersCache, key)) {
      return this.synthFoldersCache[key];
    }
    const keyFullPath = getRemoteWithPrefixPath(
      key,
      this.s3Config.remotePrefix ?? ""
    );
    return await this._statFromRoot(keyFullPath);
  }

  async _statFromRoot(key: string): Promise<Entity> {
    if (
      this.s3Config.remotePrefix !== undefined &&
      this.s3Config.remotePrefix !== "" &&
      !key.startsWith(this.s3Config.remotePrefix)
    ) {
      throw Error(`_statFromRoot should only accept prefix-ed path`);
    }
    const res = await this.s3Client.headObject(key);
    const mtimeSvr = Math.floor(res.lastModified.valueOf() / 1000.0) * 1000;
    let mtimeCli = mtimeSvr;
    if (this.s3Config.useAccurateMTime) {
      const parsed = parseMTimeMetaValue(
        res.metadata["mtime"] ?? res.metadata["MTime"]
      );
      if (parsed > 0) {
        mtimeCli = parsed;
      }
    }
    const localKey = getLocalNoPrefixPath(
      key,
      this.s3Config.remotePrefix ?? ""
    );
    return {
      key: localKey,
      keyRaw: localKey,
      mtimeSvr,
      mtimeCli,
      sizeRaw: res.contentLength,
      size: res.contentLength,
      etag: res.etag,
      synthesizedFolder: false,
    };
  }

  async mkdir(key: string, mtime?: number, ctime?: number): Promise<Entity> {
    if (!key.endsWith("/")) {
      throw new Error(`You should not call mkdir on ${key}!`);
    }

    const generateFolderObject = this.s3Config.generateFolderObject ?? false;
    if (!generateFolderObject) {
      const synth: Entity = {
        key,
        keyRaw: key,
        size: 0,
        sizeRaw: 0,
        sizeEnc: 0,
        mtimeSvr: mtime,
        mtimeCli: mtime,
        synthesizedFolder: true,
      };
      this.synthFoldersCache[key] = synth;
      return synth;
    }

    const uploadFile = getRemoteWithPrefixPath(
      key,
      this.s3Config.remotePrefix ?? ""
    );
    return await this._mkdirFromRoot(uploadFile, mtime, ctime);
  }

  async _mkdirFromRoot(
    key: string,
    mtime?: number,
    ctime?: number
  ): Promise<Entity> {
    if (
      this.s3Config.remotePrefix !== undefined &&
      this.s3Config.remotePrefix !== "" &&
      !key.startsWith(this.s3Config.remotePrefix)
    ) {
      throw Error(`_mkdirFromRoot should only accept prefix-ed path`);
    }

    const metadata: Record<string, string> = {};
    if (mtime !== undefined && mtime !== 0) {
      metadata["mtime"] = `${mtime / 1000.0}`;
    }
    if (ctime !== undefined && ctime !== 0) {
      metadata["ctime"] = `${ctime / 1000.0}`;
    }

    // S6: Construct Entity directly from PUT response headers without extra HeadObject RTT
    const putRes = await this.s3Client.putObject(key, new ArrayBuffer(0), {
      contentType: DEFAULT_CONTENT_TYPE,
      metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    });

    const mtimeSvr = Math.floor(putRes.dateMs / 1000.0) * 1000;
    const mtimeCli =
      this.s3Config.useAccurateMTime && mtime !== undefined && mtime > 0
        ? Math.floor(mtime / 1000.0) * 1000
        : mtimeSvr;
    const localKey = getLocalNoPrefixPath(
      key,
      this.s3Config.remotePrefix ?? ""
    );
    return {
      key: localKey,
      keyRaw: localKey,
      mtimeSvr,
      mtimeCli,
      sizeRaw: 0,
      size: 0,
      etag: putRes.etag,
      synthesizedFolder: false,
    };
  }

  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number,
    options?: Pick<S3PutObjectOptions, "ifMatch" | "ifNoneMatch">
  ): Promise<Entity> {
    const uploadFile = getRemoteWithPrefixPath(
      key,
      this.s3Config.remotePrefix ?? ""
    );
    return await this._writeFileFromRoot(
      uploadFile,
      content,
      mtime,
      ctime,
      options
    );
  }

  /**
   * S6: Direct PutObject for < 5 MiB, MultipartUpload for >= 5 MiB.
   * Constructs returned Entity from PUT/Complete response headers (1 RTT, no post-upload HeadObject).
   * S9: Supports optional Conditional Put (If-Match / If-None-Match) throwing S3HttpError(412) on conflict.
   */
  async _writeFileFromRoot(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number,
    options?: Pick<S3PutObjectOptions, "ifMatch" | "ifNoneMatch">
  ): Promise<Entity> {
    if (
      this.s3Config.remotePrefix !== undefined &&
      this.s3Config.remotePrefix !== "" &&
      !key.startsWith(this.s3Config.remotePrefix)
    ) {
      throw Error(`_writeFileFromRoot should only accept prefix-ed path`);
    }

    const contentType = lookupContentType(key, DEFAULT_CONTENT_TYPE);
    const metadata: Record<string, string> = {
      mtime: `${mtime / 1000.0}`,
      ctime: `${ctime / 1000.0}`,
    };

    const putOpts: S3PutObjectOptions = {
      contentType,
      metadata,
    };
    if (options?.ifMatch && this.s3Client.preset.supportsConditionalPut) {
      putOpts.ifMatch = options.ifMatch;
    }
    if (options?.ifNoneMatch && this.s3Client.preset.supportsConditionalPut) {
      putOpts.ifNoneMatch = options.ifNoneMatch;
    }

    const putRes =
      content.byteLength >= MULTIPART_THRESHOLD_BYTES
        ? await this.s3Client.multipartUpload(key, content, {
            ...putOpts,
            partSize: MULTIPART_THRESHOLD_BYTES,
            concurrency: this.s3Config.partsConcurrency ?? 20,
          })
        : await this.s3Client.putObject(key, content, putOpts);

    const mtimeSvr = Math.floor(putRes.dateMs / 1000.0) * 1000;
    const mtimeCli =
      this.s3Config.useAccurateMTime && mtime > 0
        ? Math.floor(mtime / 1000.0) * 1000
        : mtimeSvr;
    const localKey = getLocalNoPrefixPath(
      key,
      this.s3Config.remotePrefix ?? ""
    );

    return {
      key: localKey,
      keyRaw: localKey,
      mtimeSvr,
      mtimeCli,
      sizeRaw: content.byteLength,
      size: content.byteLength,
      etag: putRes.etag,
      synthesizedFolder: false,
    };
  }

  async readFile(key: string): Promise<ArrayBuffer> {
    if (key.endsWith("/")) {
      throw new Error(`you should not call readFile on folder ${key}`);
    }
    const downloadFile = getRemoteWithPrefixPath(
      key,
      this.s3Config.remotePrefix ?? ""
    );
    return await this._readFileFromRoot(downloadFile);
  }

  async _readFileFromRoot(key: string): Promise<ArrayBuffer> {
    if (
      this.s3Config.remotePrefix !== undefined &&
      this.s3Config.remotePrefix !== "" &&
      !key.startsWith(this.s3Config.remotePrefix)
    ) {
      throw Error(`_readFileFromRoot should only accept prefix-ed path`);
    }
    // S6: Zero-copy ArrayBuffer pass-through
    const data = await this.s3Client.getObject(key);
    return data.body;
  }

  async rename(key1: string, key2: string): Promise<void> {
    await this.copyObject(key1, key2);
    await this.rm(key1);
  }

  /**
   * M2: Zero-egress server-side S3 CopyObject (preserves original mtime metadata via COPY directive).
   */
  async copyObject(
    srcKey: string,
    dstKey: string,
    mtime?: number,
    _ctime?: number
  ): Promise<Entity> {
    const remotePrefix = this.s3Config.remotePrefix ?? "";
    const srcRemote = getRemoteWithPrefixPath(srcKey, remotePrefix);
    const dstRemote = getRemoteWithPrefixPath(dstKey, remotePrefix);
    const copyRes = await this.s3Client.copyObject(srcRemote, dstRemote, {
      metadataDirective: "COPY",
    });
    const mtimeSvr = Math.floor(copyRes.lastModified.valueOf() / 1000.0) * 1000;
    const mtimeCli =
      this.s3Config.useAccurateMTime && mtime !== undefined && mtime > 0
        ? Math.floor(mtime / 1000.0) * 1000
        : mtimeSvr;
    return {
      key: dstKey,
      keyRaw: dstKey,
      mtimeSvr,
      mtimeCli,
      sizeRaw: 0,
      size: 0,
      etag: copyRes.etag,
      synthesizedFolder: false,
    };
  }

  async rm(key: string): Promise<void> {
    if (key === "/") {
      return;
    }

    if (key.endsWith("/")) {
      if (Object.prototype.hasOwnProperty.call(this.synthFoldersCache, key)) {
        delete this.synthFoldersCache[key];
        return;
      }

      // Folder object may not exist on S3; best effort delete
      try {
        const remoteFileName = getRemoteWithPrefixPath(
          key,
          this.s3Config.remotePrefix ?? ""
        );
        await this.s3Client.deleteObject(remoteFileName);
      } catch {
        // pass
      }
    } else {
      const remoteFileName = getRemoteWithPrefixPath(
        key,
        this.s3Config.remotePrefix ?? ""
      );
      await this.s3Client.deleteObject(remoteFileName);
    }
  }

  /**
   * S8: Native S3 DeleteObjects batch deletion (up to 1,000 keys per POST ?delete RTT).
   * Falls back to concurrent single DeleteObject if a third-party S3 server rejects ?delete.
   */
  async rmBatch(keys: string[]): Promise<RmBatchResult> {
    const deleted: string[] = [];
    const errors: { key: string; message: string }[] = [];
    const remotePrefix = this.s3Config.remotePrefix ?? "";

    const remoteKeysToDelete: string[] = [];
    const remoteToLocal = new Map<string, string>();

    for (const key of keys) {
      if (key === "/" || key === "") {
        continue;
      }
      if (
        key.endsWith("/") &&
        Object.prototype.hasOwnProperty.call(this.synthFoldersCache, key)
      ) {
        delete this.synthFoldersCache[key];
        deleted.push(key);
        continue;
      }
      // Note: Do NOT blindly skip trailing-'/' keys absent from synthFoldersCache,
      // because real folder objects created under a previous generateFolderObject=true
      // setting must still be deleted on S3 (NoSuchKey on folders is ignored below).
      const remoteKey = getRemoteWithPrefixPath(key, remotePrefix);
      remoteKeysToDelete.push(remoteKey);
      remoteToLocal.set(remoteKey, key);
    }

    if (remoteKeysToDelete.length === 0) {
      return { deleted, errors };
    }

    if (
      remoteKeysToDelete.length === 1 ||
      !this.s3Client.preset.supportsDeleteObjects
    ) {
      for (const rk of remoteKeysToDelete) {
        const localKey = remoteToLocal.get(rk) ?? rk;
        try {
          await this.rm(localKey);
          deleted.push(localKey);
        } catch (err: any) {
          errors.push({
            key: localKey,
            message: err?.message ?? String(err),
          });
        }
      }
      return { deleted, errors };
    }

    try {
      const res = await this.s3Client.deleteObjects(remoteKeysToDelete);
      for (const dk of res.deleted) {
        deleted.push(
          remoteToLocal.get(dk) ?? getLocalNoPrefixPath(dk, remotePrefix)
        );
      }
      for (const errItem of res.errors) {
        const localKey =
          remoteToLocal.get(errItem.key) ??
          (errItem.key.startsWith(remotePrefix)
            ? getLocalNoPrefixPath(errItem.key, remotePrefix)
            : errItem.key);
        // Folder objects might not exist on S3; ignore NoSuchKey on folders
        if (localKey.endsWith("/") && errItem.code === "NoSuchKey") {
          deleted.push(localKey);
        } else {
          errors.push({
            key: localKey,
            message: `${errItem.code}: ${errItem.message}`,
          });
        }
      }
      return { deleted, errors };
    } catch (err) {
      // Fallback to single DeleteObject if server does not implement POST ?delete
      if (
        err instanceof S3HttpError &&
        (err.status === 405 || err.status === 501)
      ) {
        const queue = new PQueue({
          concurrency: Math.max(1, this.s3Config.partsConcurrency ?? 10),
        });
        await Promise.all(
          remoteKeysToDelete.map((rk) =>
            queue.add(async () => {
              const localKey = remoteToLocal.get(rk) ?? rk;
              try {
                await this.rm(localKey);
                deleted.push(localKey);
              } catch (singleErr: any) {
                errors.push({
                  key: localKey,
                  message: singleErr?.message ?? String(singleErr),
                });
              }
            })
          )
        );
        return { deleted, errors };
      }
      throw err;
    }
  }

  async checkConnect(callbackFunc?: any): Promise<boolean> {
    try {
      // S10: Use MaxKeys=1 instead of fetching up to 1,000 objects on connectivity check
      const results = await this.s3Client.listObjectsV2({
        prefix: this.s3Config.remotePrefix || undefined,
        maxKeys: 1,
      });

      if (results === undefined || results.status !== 200) {
        throw Error(`not 200 httpStatusCode`);
      }
    } catch (err: any) {
      console.debug(err);
      if (callbackFunc !== undefined) {
        if (
          this.s3Config.s3BucketName &&
          this.s3Config.s3Endpoint.includes(this.s3Config.s3BucketName)
        ) {
          const err2 = new AggregateError([
            err,
            new Error(
              "Maybe you've included the bucket name inside the endpoint setting. Please remove the bucket name and try again."
            ),
          ]);
          callbackFunc(err2);
        } else {
          callbackFunc(err);
        }
      }
      return false;
    }

    return await this.checkConnectCommonOps(callbackFunc);
  }

  async getUserDisplayName(): Promise<string> {
    throw new Error("Method not implemented.");
  }

  async revokeAuth() {
    throw new Error("Method not implemented.");
  }

  allowEmptyFile(): boolean {
    return true;
  }
}
