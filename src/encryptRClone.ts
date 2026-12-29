import {
  Cipher as CipherRCloneCryptPack,
  encryptedSize,
} from "@fyears/rclone-crypt";

// @ts-ignore
import EncryptWorker from "./encryptRClone.worker";

interface RecvMsg {
  status: "ok" | "error";
  outputName?: string;
  outputNames?: string[];
  outputContent?: ArrayBuffer;
  error?: any;
}

export const getSizeFromOrigToEnc = encryptedSize;

export class CipherRclone {
  readonly password: string;
  readonly cipher: CipherRCloneCryptPack;
  readonly maxWorkers: number;
  readonly workerFactory: () => Worker;
  workers: Worker[];
  private workerInitPromises: Promise<void>[];
  private keyReadyPromise?: Promise<void>;
  private inFlightCount = 0;
  init: boolean;
  workerIdx: number;

  constructor(
    password: string,
    workerNum: number,
    workerFactory?: () => Worker
  ) {
    this.password = password;
    this.maxWorkers = Math.max(1, workerNum);
    this.workerFactory =
      workerFactory ?? (() => new (EncryptWorker as any)() as Worker);
    this.init = false;
    this.workerIdx = 0;
    this.cipher = new CipherRCloneCryptPack("base64");
    // Spawn 0 workers eagerly; scale lazily 1 -> maxWorkers based on demand.
    this.workers = [];
    this.workerInitPromises = [];
  }

  closeResources() {
    for (let i = 0; i < this.workers.length; ++i) {
      this.workers[i].terminate();
    }
    this.workers = [];
    this.workerInitPromises = [];
    this.init = false;
  }

  private async _ensureKeyReady(): Promise<void> {
    if (this.keyReadyPromise === undefined) {
      const p = this.cipher
        .key(this.password, "")
        .then(() => undefined)
        .catch((err) => {
          this.keyReadyPromise = undefined;
          throw err;
        });
      this.keyReadyPromise = p;
    }
    await this.keyReadyPromise;
  }

  private _initWorker(worker: Worker): Promise<void> {
    return new Promise((resolve, reject) => {
      const channel = new MessageChannel();

      channel.port2.onmessage = (event) => {
        channel.port2.close();
        const { status } = event.data as RecvMsg;
        if (status === "ok") {
          resolve();
        } else {
          reject("error after prepareByCallingWorker");
        }
      };

      channel.port2.onmessageerror = (event) => {
        channel.port2.close();
        reject(event);
      };

      worker.postMessage(
        {
          action: "prepare",
          dataKeyBuf: this.cipher.dataKey.buffer,
          nameKeyBuf: this.cipher.nameKey.buffer,
          nameTweakBuf: this.cipher.nameTweak.buffer,
        },
        [channel.port1 /* buffer not transferred because we need to copy */]
      );
    });
  }

  /**
   * Ensure at least `desiredCount` workers (clamped to [1, maxWorkers]) exist
   * and have finished key preparation.
   */
  async ensureWorkers(desiredCount = 1): Promise<void> {
    await this._ensureKeyReady();
    const target = Math.min(this.maxWorkers, Math.max(1, desiredCount));
    while (this.workers.length < target) {
      const worker = this.workerFactory();
      this.workers.push(worker);
      const initP = this._initWorker(worker).catch((err) => {
        // Roll back failed worker using live index (safe under concurrent failures)
        worker.terminate();
        const currentIdx = this.workers.indexOf(worker);
        if (currentIdx !== -1) {
          this.workers.splice(currentIdx, 1);
          this.workerInitPromises.splice(currentIdx, 1);
        }
        throw err;
      });
      this.workerInitPromises.push(initP);
    }
    const promisesToAwait = this.workerInitPromises.slice(0, target);
    const settled = await Promise.allSettled(promisesToAwait);
    this.init = this.workers.length > 0;
    const firstRejected = settled.find(
      (r): r is PromiseRejectedResult => r.status === "rejected"
    );
    if (firstRejected !== undefined) {
      throw firstRejected.reason;
    }
  }

  async prepareByCallingWorker(): Promise<void> {
    await this.ensureWorkers(1);
  }

  private async _acquireWorkerForSingleOp(): Promise<Worker> {
    this.inFlightCount += 1;
    const desired = Math.min(
      this.maxWorkers,
      Math.max(this.workers.length, this.inFlightCount)
    );
    await this.ensureWorkers(desired);
    ++this.workerIdx;
    return this.workers[this.workerIdx % this.workers.length];
  }

  async encryptNamesByCallingWorker(inputNames: string[]): Promise<string[]> {
    if (inputNames.length === 0) {
      return [];
    }
    if (inputNames.length === 1) {
      return [await this.encryptNameByCallingWorker(inputNames[0])];
    }
    // Scale workers proportionally to batch size (1 worker for small batches, up to maxWorkers)
    const desiredWorkers =
      inputNames.length <= 10
        ? 1
        : Math.min(this.maxWorkers, Math.ceil(inputNames.length / 10));
    await this.ensureWorkers(desiredWorkers);
    const workerCount = Math.min(this.workers.length, inputNames.length);
    const chunkSize = Math.ceil(inputNames.length / workerCount);
    const promises: Promise<string[]>[] = [];

    for (let i = 0; i < workerCount; ++i) {
      const start = i * chunkSize;
      const slice = inputNames.slice(start, start + chunkSize);
      if (slice.length === 0) {
        continue;
      }
      const worker = this.workers[i % this.workers.length];
      promises.push(
        new Promise((resolve, reject) => {
          const channel = new MessageChannel();

          channel.port2.onmessage = (event) => {
            channel.port2.close();
            const { outputNames, status } = event.data as RecvMsg;
            if (status === "error" || outputNames === undefined) {
              reject("error after encryptNamesByCallingWorker");
            } else {
              resolve(outputNames);
            }
          };

          channel.port2.onmessageerror = (event) => {
            channel.port2.close();
            reject(event);
          };

          worker.postMessage(
            {
              action: "encryptNames",
              inputNames: slice,
            },
            [channel.port1]
          );
        })
      );
    }

    const chunks = await Promise.all(promises);
    const result: string[] = [];
    for (const c of chunks) {
      for (const item of c) {
        result.push(item);
      }
    }
    return result;
  }

  async decryptNamesByCallingWorker(inputNames: string[]): Promise<string[]> {
    if (inputNames.length === 0) {
      return [];
    }
    if (inputNames.length === 1) {
      return [await this.decryptNameByCallingWorker(inputNames[0])];
    }
    const desiredWorkers =
      inputNames.length <= 10
        ? 1
        : Math.min(this.maxWorkers, Math.ceil(inputNames.length / 10));
    await this.ensureWorkers(desiredWorkers);
    const workerCount = Math.min(this.workers.length, inputNames.length);
    const chunkSize = Math.ceil(inputNames.length / workerCount);
    const promises: Promise<string[]>[] = [];

    for (let i = 0; i < workerCount; ++i) {
      const start = i * chunkSize;
      const slice = inputNames.slice(start, start + chunkSize);
      if (slice.length === 0) {
        continue;
      }
      const worker = this.workers[i % this.workers.length];
      promises.push(
        new Promise((resolve, reject) => {
          const channel = new MessageChannel();

          channel.port2.onmessage = (event) => {
            channel.port2.close();
            const { outputNames, status } = event.data as RecvMsg;
            if (status === "error" || outputNames === undefined) {
              reject("error after decryptNamesByCallingWorker");
            } else {
              resolve(outputNames);
            }
          };

          channel.port2.onmessageerror = (event) => {
            channel.port2.close();
            reject(event);
          };

          worker.postMessage(
            {
              action: "decryptNames",
              inputNames: slice,
            },
            [channel.port1]
          );
        })
      );
    }

    const chunks = await Promise.all(promises);
    const result: string[] = [];
    for (const c of chunks) {
      for (const item of c) {
        result.push(item);
      }
    }
    return result;
  }

  async encryptNameByCallingWorker(inputName: string): Promise<string> {
    try {
      const worker = await this._acquireWorkerForSingleOp();
      return await new Promise((resolve, reject) => {
        const channel = new MessageChannel();

        channel.port2.onmessage = (event) => {
          channel.port2.close();
          const { outputName } = event.data as RecvMsg;
          if (outputName === undefined) {
            reject("unknown outputName after encryptNameByCallingWorker");
          } else {
            resolve(outputName);
          }
        };

        channel.port2.onmessageerror = (event) => {
          channel.port2.close();
          reject(event);
        };

        worker.postMessage(
          {
            action: "encryptName",
            inputName: inputName,
          },
          [channel.port1]
        );
      });
    } finally {
      this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    }
  }

  async decryptNameByCallingWorker(inputName: string): Promise<string> {
    try {
      const worker = await this._acquireWorkerForSingleOp();
      return await new Promise((resolve, reject) => {
        const channel = new MessageChannel();

        channel.port2.onmessage = (event) => {
          channel.port2.close();
          const { outputName, status } = event.data as RecvMsg;

          if (status === "error") {
            reject("error");
          } else if (outputName === undefined) {
            reject("unknown outputName after decryptNameByCallingWorker");
          } else {
            resolve(outputName);
          }
        };

        channel.port2.onmessageerror = (event) => {
          channel.port2.close();
          reject(event);
        };

        worker.postMessage(
          {
            action: "decryptName",
            inputName: inputName,
          },
          [channel.port1]
        );
      });
    } finally {
      this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    }
  }

  async encryptContentByCallingWorker(
    input: ArrayBuffer,
    transferable = false
  ): Promise<ArrayBuffer> {
    try {
      const worker = await this._acquireWorkerForSingleOp();
      return await new Promise((resolve, reject) => {
        const channel = new MessageChannel();

        channel.port2.onmessage = (event) => {
          channel.port2.close();
          const { outputContent, status } = event.data as RecvMsg;
          if (status === "error" || outputContent === undefined) {
            reject("unknown outputContent after encryptContentByCallingWorker");
          } else {
            resolve(outputContent);
          }
        };

        channel.port2.onmessageerror = (event) => {
          channel.port2.close();
          reject(event);
        };

        const transferList: Transferable[] = transferable
          ? [channel.port1, input]
          : [channel.port1];

        worker.postMessage(
          {
            action: "encryptContent",
            inputContent: input,
          },
          transferList
        );
      });
    } finally {
      this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    }
  }

  async decryptContentByCallingWorker(
    input: ArrayBuffer
  ): Promise<ArrayBuffer> {
    try {
      const worker = await this._acquireWorkerForSingleOp();
      return await new Promise((resolve, reject) => {
        const channel = new MessageChannel();

        channel.port2.onmessage = (event) => {
          channel.port2.close();
          const { outputContent, status } = event.data as RecvMsg;

          if (status === "error") {
            reject("error");
          } else if (outputContent === undefined) {
            reject("unknown outputContent after decryptContentByCallingWorker");
          } else {
            resolve(outputContent);
          }
        };

        channel.port2.onmessageerror = (event) => {
          channel.port2.close();
          reject(event);
        };

        worker.postMessage(
          {
            action: "decryptContent",
            inputContent: input,
          },
          [
            channel.port1,
            input, // ciphertext buffer is not reused after decryption, safe to transfer zero-copy
          ]
        );
      });
    } finally {
      this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    }
  }
}

export const WARM_CIPHER_IDLE_TTL_MS = 60_000;

interface WarmCipherEntry {
  password: string;
  cipher: CipherRclone;
  refCount: number;
  idleTtlMs: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

let warmCipherEntry: WarmCipherEntry | undefined;

export function acquireWarmCipherRclone(
  password: string,
  workerNum = 5,
  workerFactory?: () => Worker,
  idleTtlMs = WARM_CIPHER_IDLE_TTL_MS
): CipherRclone {
  if (warmCipherEntry !== undefined && warmCipherEntry.password === password) {
    if (warmCipherEntry.idleTimer !== undefined) {
      clearTimeout(warmCipherEntry.idleTimer);
      warmCipherEntry.idleTimer = undefined;
    }
    warmCipherEntry.idleTtlMs = idleTtlMs;
    warmCipherEntry.refCount += 1;
    return warmCipherEntry.cipher;
  }

  // Password changed: immediately terminate old warm cipher
  clearWarmCipherCache();

  const cipher = new CipherRclone(password, workerNum, workerFactory);
  warmCipherEntry = {
    password,
    cipher,
    refCount: 1,
    idleTtlMs,
    idleTimer: undefined,
  };
  return cipher;
}

export function releaseWarmCipherRclone(
  cipher: CipherRclone,
  idleTtlMs?: number
): void {
  if (warmCipherEntry === undefined || warmCipherEntry.cipher !== cipher) {
    cipher.closeResources();
    return;
  }
  warmCipherEntry.refCount = Math.max(0, warmCipherEntry.refCount - 1);
  if (warmCipherEntry.refCount === 0) {
    if (warmCipherEntry.idleTimer !== undefined) {
      clearTimeout(warmCipherEntry.idleTimer);
    }
    const entry = warmCipherEntry;
    const ttl = idleTtlMs ?? entry.idleTtlMs;
    const timer = setTimeout(() => {
      if (warmCipherEntry === entry && entry.refCount === 0) {
        entry.cipher.closeResources();
        warmCipherEntry = undefined;
      }
    }, ttl);
    if (typeof (timer as any)?.unref === "function") {
      (timer as any).unref();
    }
    entry.idleTimer = timer;
  }
}

export function clearWarmCipherCache(): void {
  if (warmCipherEntry !== undefined) {
    if (warmCipherEntry.idleTimer !== undefined) {
      clearTimeout(warmCipherEntry.idleTimer);
      warmCipherEntry.idleTimer = undefined;
    }
    warmCipherEntry.cipher.closeResources();
    warmCipherEntry = undefined;
  }
}
