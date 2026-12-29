import { strict as assert } from "assert";
import {
  assertProtectModifyPercentage,
  isFatalSyncError,
  seedTurboJournalAfterFullScan,
  tryTurboSyncS3,
} from "../pro/src/s3TurboSync";
import { runDualLaneQueue } from "../pro/src/sync";
import type {
  Entity,
  RemotelySavePluginSettings,
  S3Config,
} from "../src/baseTypes";
import { DEFAULT_S3_CONFIG } from "../src/defaultConfigs";
import {
  DirtyTracker,
  SyncEchoFilter,
  toCanonicalVaultPath,
} from "../src/dirtyTracker";
import {
  ActiveEditorSafeWriter,
  clampCursorPosition,
  getConflictSiblingPath,
} from "../src/editorSafeWriter";
import {
  acquireWarmCipherRclone,
  clearWarmCipherCache,
  releaseWarmCipherRclone,
} from "../src/encryptRClone";
import type { FakeFs } from "../src/fsAll";
import { FakeFsEncrypt } from "../src/fsEncrypt";
import { FakeFsS3 } from "../src/fsS3";
import { LifecycleScheduler } from "../src/lifecycleScheduler";
import {
  type InternalDBs,
  commitPrevSyncBatchByVaultAndProfile,
  getAllPrevSyncRecordsByVaultAndProfile,
  insertSyncPlanRecordByVault,
} from "../src/localdb";
import { isSpecialFolderNameToSkip } from "../src/misc";
import {
  NativeS3Client,
  S3HttpError,
  type S3TransportRequest,
  type S3TransportResponse,
  clearUnsignedPayloadRejectionCache,
} from "../src/s3Client";
import {
  MAX_JOURNAL_ENTRIES,
  type S3JournalSyncState,
  advanceJournalAfterFullScan,
  appendJournalEntries,
  buildTurboDeltaPlan,
  computeCipherFingerprint,
  createEmptyJournal,
  decodeJournalPayload,
  encodeJournalPayload,
  evaluatePeerJournals,
  getJournalObjectKey,
  loadJournalSyncState,
  pushMyJournal,
  saveJournalSyncState,
  seedStateAfterFullScan,
} from "../src/s3Journal";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

function makeS3Config(overrides: Partial<S3Config> = {}): S3Config {
  return {
    ...DEFAULT_S3_CONFIG,
    s3Endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
    s3Region: "oss-cn-hangzhou",
    s3AccessKeyID: "TEST_AK",
    s3SecretAccessKey: "TEST_SK",
    s3BucketName: "test-obsidian-vault",
    forcePathStyle: false,
    remotePrefix: "",
    enableUnsignedPayload: true,
    syncEngineMode: "turbo",
    seamlessBackgroundSync: true,
    ...overrides,
  };
}

function makeMockKV() {
  const data = new Map<string, any>();
  return {
    data,
    store: {
      keys: async () => Array.from(data.keys()),
      getItem: async (k: string) => (data.has(k) ? data.get(k) : null),
      getItems: async (ks: string[]) => {
        const out: Record<string, any> = {};
        for (const k of ks) {
          out[k] = data.has(k) ? data.get(k) : null;
        }
        return out;
      },
      setItem: async (k: string, v: any) => {
        data.set(k, v);
      },
      removeItem: async (k: string) => {
        data.delete(k);
      },
      removeItems: async (ks: string[]) => {
        for (const k of ks) {
          data.delete(k);
        }
      },
    },
  };
}

function makeMockDB() {
  const prevSync = makeMockKV();
  const simpleKV = makeMockKV();
  const syncPlans = makeMockKV();
  const fileContent = makeMockKV();
  const db = {
    prevSyncRecordsTbl: prevSync.store,
    simpleKVForMiscTbl: simpleKV.store,
    syncPlansTbl: syncPlans.store,
    fileContentHistoryTbl: fileContent.store,
  } as unknown as InternalDBs;
  return { db, prevSync, simpleKV, syncPlans, fileContent };
}

function xmlResponse(
  xml: string,
  status = 200,
  headers: Record<string, string> = {}
): S3TransportResponse {
  const bytes = textEncoder.encode(xml);
  return {
    status,
    headers: {
      "content-type": "application/xml",
      date: "Tue, 29 Dec 2026 02:00:00 GMT",
      ...headers,
    },
    arrayBuffer: bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength
    ),
    text: xml,
  };
}

function makeInMemoryFs(initial: Record<string, string> = {}): FakeFs {
  const files = new Map<
    string,
    { content: ArrayBuffer; mtime: number; ctime: number }
  >();
  for (const [k, v] of Object.entries(initial)) {
    const b = textEncoder.encode(v);
    files.set(k, {
      content: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength),
      mtime: 1700000000000,
      ctime: 1700000000000,
    });
  }
  const fs: any = {
    kind: "local",
    files,
    walk: async () =>
      Array.from(files.entries()).map(([k, v]) => ({
        key: k,
        keyRaw: k,
        size: v.content.byteLength,
        sizeRaw: v.content.byteLength,
        mtimeCli: v.mtime,
        mtimeSvr: v.mtime,
      })),
    walkPartial: async () => fs.walk(),
    stat: async (k: string) => {
      const f = files.get(k);
      if (!f) throw new Error(`ENOENT: ${k}`);
      return {
        key: k,
        keyRaw: k,
        size: f.content.byteLength,
        sizeRaw: f.content.byteLength,
        mtimeCli: f.mtime,
        mtimeSvr: f.mtime,
        ctimeCli: f.ctime,
      };
    },
    mkdir: async (k: string) => ({
      key: k,
      keyRaw: k,
      size: 0,
      sizeRaw: 0,
      mtimeCli: Date.now(),
      mtimeSvr: Date.now(),
    }),
    writeFile: async (
      k: string,
      content: ArrayBuffer,
      mtime: number,
      ctime: number
    ) => {
      files.set(k, { content, mtime, ctime });
      return {
        key: k,
        keyRaw: k,
        size: content.byteLength,
        sizeRaw: content.byteLength,
        mtimeCli: mtime,
        mtimeSvr: mtime,
      };
    },
    readFile: async (k: string) => {
      const f = files.get(k);
      if (!f) throw new Error(`ENOENT: ${k}`);
      return f.content;
    },
    rename: async (k1: string, k2: string) => {
      const f = files.get(k1);
      if (!f) throw new Error(`ENOENT: ${k1}`);
      files.delete(k1);
      files.set(k2, f);
    },
    rm: async (k: string) => {
      files.delete(k);
    },
    checkConnect: async () => true,
    allowEmptyFile: () => true,
  };
  return fs as FakeFs;
}

describe("M0: P0 fixes & _rs_meta skip", () => {
  it("skips _rs_meta paths in isSpecialFolderNameToSkip", () => {
    assert.strictEqual(isSpecialFolderNameToSkip("_rs_meta", []), true);
    assert.strictEqual(isSpecialFolderNameToSkip("_rs_meta/", []), true);
    assert.strictEqual(
      isSpecialFolderNameToSkip("_rs_meta/devices/abc.json.gz.enc", []),
      true
    );
    assert.strictEqual(isSpecialFolderNameToSkip("notes/hello.md", []), false);
  });

  it("FakeFsEncrypt.isPasswordOk avoids double decryption and skips _rs_meta", async () => {
    const innerCalls: string[] = [];
    const inner = {
      kind: "s3",
      walkPartial: async (): Promise<Entity[]> => {
        innerCalls.push("walkPartial");
        return [
          {
            key: "_rs_meta/devices/devA.json.gz.enc",
            keyRaw: "_rs_meta/devices/devA.json.gz.enc",
            sizeRaw: 100,
            mtimeSvr: 1700000000000,
          },
          {
            key: "enc_note_1",
            keyRaw: "enc_note_1",
            sizeRaw: 50,
            mtimeSvr: 1700000000000,
          },
          {
            key: "enc_note_2",
            keyRaw: "enc_note_2",
            sizeRaw: 50,
            mtimeSvr: 1700000000000,
          },
        ];
      },
      walk: async () => [],
    } as unknown as FakeFs;

    const enc = new FakeFsEncrypt(inner, "secret", "rclone-base64");
    const decryptedSingle: string[] = [];
    let batchDecryptCalls = 0;
    enc._decryptName = async (name: string) => {
      decryptedSingle.push(name);
      return `plain_${name}`;
    };
    enc._decryptNames = async () => {
      batchDecryptCalls += 1;
      throw new Error(
        "should NOT batch-decrypt entire first page in isPasswordOk"
      );
    };

    const res = await enc.isPasswordOk();
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.reason, "password_matched");
    assert.deepStrictEqual(innerCalls, ["walkPartial"]);
    assert.strictEqual(batchDecryptCalls, 0);
    assert.deepStrictEqual(decryptedSingle, ["enc_note_1"]);
    enc.closeResources();
  });
});

describe("M1: Bidirectional cache, warm cipher, IDB batch, delta-only SyncPlan", () => {
  it("FakeFsEncrypt uses prevSync ciphertext cache to decrypt only new keys", async () => {
    const inner = {
      kind: "s3",
      walk: async (): Promise<Entity[]> => [
        {
          key: "enc_old1",
          keyRaw: "enc_old1",
          sizeRaw: 10,
          mtimeSvr: 1700000000000,
        },
        {
          key: "enc_old2",
          keyRaw: "enc_old2",
          sizeRaw: 10,
          mtimeSvr: 1700000000000,
        },
        {
          key: "enc_new",
          keyRaw: "enc_new",
          sizeRaw: 10,
          mtimeSvr: 1700000000000,
        },
      ],
      walkPartial: async () => [],
    } as unknown as FakeFs;

    const enc = new FakeFsEncrypt(inner, "pw", "rclone-base64");
    enc.setPrevSyncHint([
      { key: "old1.md", keyRaw: "enc_old1", keyEnc: "enc_old1", sizeRaw: 10 },
      { key: "old2.md", keyRaw: "enc_old2", keyEnc: "enc_old2", sizeRaw: 10 },
    ]);

    const decrypted: string[] = [];
    enc._decryptNames = async (names) => {
      decrypted.push(...names);
      return names.map((n) => (n === "enc_new" ? "new.md" : `dec_${n}`));
    };

    const walked = await enc.walk();
    assert.deepStrictEqual(decrypted, ["enc_new"]);
    assert.deepStrictEqual(
      walked.map((e) => e.key),
      ["old1.md", "old2.md", "new.md"]
    );
    enc.closeResources();
  });

  it("acquireWarmCipherRclone reuses warm instance and expires after idle TTL", async () => {
    clearWarmCipherCache();
    let spawned = 0;
    let terminated = 0;
    const factory = () => {
      spawned += 1;
      return {
        postMessage(msg: any, transfer?: any[]) {
          const port: MessagePort = transfer![0];
          port.postMessage({ status: "ok" });
          port.close();
        },
        terminate() {
          terminated += 1;
        },
      } as unknown as Worker;
    };

    const c1 = acquireWarmCipherRclone("pw1", 2, factory, 50);
    await c1.ensureWorkers(1);
    releaseWarmCipherRclone(c1);

    // Re-acquired within TTL -> exact same instance, 0 extra workers
    const c2 = acquireWarmCipherRclone("pw1", 2, factory, 50);
    assert.strictEqual(c1, c2);
    assert.strictEqual(spawned, 1);
    releaseWarmCipherRclone(c2);

    // Wait for idle TTL -> automatically terminated
    await new Promise((r) => setTimeout(r, 90));
    assert.strictEqual(terminated, 1);

    // Changing password immediately terminates previous cipher
    const c3 = acquireWarmCipherRclone("pw2", 2, factory, 5000);
    await c3.ensureWorkers(1);
    releaseWarmCipherRclone(c3);
    const c4 = acquireWarmCipherRclone("pw3", 2, factory, 5000);
    assert.notStrictEqual(c3, c4);
    assert.strictEqual(terminated, 2);
    clearWarmCipherCache();
  });

  it("commitPrevSyncBatchByVaultAndProfile uses single IDB tx and caches in RAM", async () => {
    const { db, prevSync } = makeMockDB();
    let txCalls = 0;
    const putKeys: string[] = [];
    const delKeys: string[] = [];

    // Prime memory cache
    await getAllPrevSyncRecordsByVaultAndProfile(db, "v1", "p1");
    // Attach mock native IDB database to verify single transaction path
    (db.prevSyncRecordsTbl as any)._dbInfo = {
      storeName: "prevsyncrecords",
      db: {
        transaction: () => {
          txCalls += 1;
          const tx: any = {
            objectStore: () => ({
              put: (val: any, key: string) => {
                putKeys.push(key);
                prevSync.data.set(key, val);
              },
              delete: (key: string) => {
                delKeys.push(key);
                prevSync.data.delete(key);
              },
            }),
          };
          queueMicrotask(() => tx.oncomplete?.());
          return tx;
        },
      },
    };

    // Empty mutation -> 0 IDB transactions
    await commitPrevSyncBatchByVaultAndProfile(db, "v1", "p1", {
      upserts: [],
      deletes: [],
    });
    assert.strictEqual(txCalls, 0);

    // Batch mutation -> 1 single IDB transaction
    await commitPrevSyncBatchByVaultAndProfile(db, "v1", "p1", {
      upserts: [
        { key: "a.md", keyRaw: "a.md", sizeRaw: 10 },
        { key: "b.md", keyRaw: "b.md", sizeRaw: 20 },
      ],
      deletes: ["old.md"],
    });
    assert.strictEqual(txCalls, 1);
    assert.deepStrictEqual(putKeys, ["v1\tp1\ta.md", "v1\tp1\tb.md"]);
    assert.deepStrictEqual(delKeys, ["v1\tp1\told.md"]);

    const loaded = await getAllPrevSyncRecordsByVaultAndProfile(db, "v1", "p1");
    assert.deepStrictEqual(loaded.map((e) => e.key).sort(), ["a.md", "b.md"]);
  });

  it("insertSyncPlanRecordByVault writes 0 records when no change and delta-only otherwise", async () => {
    const { db, syncPlans } = makeMockDB();
    await insertSyncPlanRecordByVault(
      db,
      {
        "a.md": { key: "a.md", change: false, decision: "equal" },
        "/$@meta": { key: "/$@meta", sideNotes: { version: "test" } },
      },
      "v1",
      "s3",
      true
    );
    assert.strictEqual(syncPlans.data.size, 0);

    await insertSyncPlanRecordByVault(
      db,
      {
        "a.md": { key: "a.md", change: false, decision: "equal" },
        "b.md": {
          key: "b.md",
          change: true,
          decision: "local_is_modified_then_push",
        },
        "/$@meta": { key: "/$@meta", sideNotes: { version: "test" } },
      },
      "v1",
      "s3",
      true
    );
    assert.strictEqual(syncPlans.data.size, 1);
    const saved = Array.from(syncPlans.data.values())[0];
    const parsed = JSON.parse(saved.syncPlan);
    assert.strictEqual("a.md" in parsed, false);
    assert.strictEqual("b.md" in parsed, true);
    assert.strictEqual("/$@meta" in parsed, true);
  });
});

describe("M2: UNSIGNED-PAYLOAD fallback, CopyObject, 304, Dual-Lane", () => {
  it("uses UNSIGNED-PAYLOAD on HTTPS PUT and caches fallback across client instances", async () => {
    clearUnsignedPayloadRejectionCache();
    const seenHashes: string[] = [];
    let attempt = 0;
    const transport = async (
      req: S3TransportRequest
    ): Promise<S3TransportResponse> => {
      attempt += 1;
      seenHashes.push(req.headers["x-amz-content-sha256"]);
      if (attempt === 1) {
        return xmlResponse(
          "<Error><Code>InvalidPayload</Code><Message>UNSIGNED-PAYLOAD not supported</Message></Error>",
          400
        );
      }
      return {
        status: 200,
        headers: { etag: '"ok-etag"', date: "Tue, 29 Dec 2026 02:00:00 GMT" },
        arrayBuffer: new ArrayBuffer(0),
      };
    };

    const client = new NativeS3Client(makeS3Config(), { transport });
    await client.putObject("note.md", textEncoder.encode("hello").buffer);
    assert.strictEqual(seenHashes[0], "UNSIGNED-PAYLOAD");
    assert.notStrictEqual(seenHashes[1], "UNSIGNED-PAYLOAD");
    assert.strictEqual(client.unsignedPayloadRejected, true);

    // Subsequent NativeS3Client instance for the same endpoint+bucket immediately skips UNSIGNED-PAYLOAD
    const client2 = new NativeS3Client(makeS3Config(), { transport });
    assert.strictEqual(client2.unsignedPayloadRejected, true);
    await client2.putObject("note2.md", textEncoder.encode("world").buffer);
    assert.notStrictEqual(seenHashes[2], "UNSIGNED-PAYLOAD");
    assert.strictEqual(seenHashes.length, 3);
    clearUnsignedPayloadRejectionCache();
  });

  it("copyObject encodes Unicode paths with COPY directive and handles 304 GET", async () => {
    let copyHeader = "";
    let directiveHeader = "";
    const transport = async (
      req: S3TransportRequest
    ): Promise<S3TransportResponse> => {
      if (req.method === "PUT") {
        copyHeader = req.headers["x-amz-copy-source"] ?? "";
        directiveHeader = req.headers["x-amz-metadata-directive"] ?? "";
        return xmlResponse(
          `<CopyObjectResult><ETag>"copied-etag"</ETag><LastModified>2026-12-29T02:00:00.000Z</LastModified></CopyObjectResult>`
        );
      }
      if (req.method === "GET") {
        assert.strictEqual(req.headers["if-none-match"], '"v1"');
        return {
          status: 304,
          headers: { etag: '"v1"' },
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      throw new Error(`Unexpected: ${req.method}`);
    };

    const fsS3 = new FakeFsS3(makeS3Config(), { transport });
    const copied = await fsS3.copyObject(
      "日记/旧标题 (1).md",
      "日记/新标题.md"
    );
    assert.strictEqual(copied.etag, '"copied-etag"');
    assert.strictEqual(directiveHeader, "COPY");
    assert.strictEqual(
      copyHeader,
      "/test-obsidian-vault/%E6%97%A5%E8%AE%B0/%E6%97%A7%E6%A0%87%E9%A2%98%20%281%29.md"
    );

    const notMod = await fsS3.s3Client.getObject("a.md", undefined, {
      ifNoneMatch: '"v1"',
    });
    assert.strictEqual(notMod.notModified, true);
    assert.strictEqual(notMod.status, 304);
  });

  it("runDualLaneQueue caps large files at 2 while small files run freely", async () => {
    let activeLarge = 0;
    let maxActiveLarge = 0;
    let activeSmall = 0;
    let maxActiveSmall = 0;
    const finishOrder: string[] = [];

    const items = [
      { name: "big1", size: 1024 * 1024 },
      { name: "big2", size: 1024 * 1024 },
      { name: "big3", size: 1024 * 1024 },
      ...Array.from({ length: 6 }, (_, i) => ({ name: `s${i}`, size: 100 })),
    ];

    const errs = await runDualLaneQueue(
      items,
      (x) => x.size,
      async (x) => {
        if (x.size >= 256 * 1024) {
          activeLarge += 1;
          maxActiveLarge = Math.max(maxActiveLarge, activeLarge);
          await new Promise((r) => setTimeout(r, 35));
          activeLarge -= 1;
        } else {
          activeSmall += 1;
          maxActiveSmall = Math.max(maxActiveSmall, activeSmall);
          await new Promise((r) => setTimeout(r, 5));
          activeSmall -= 1;
        }
        finishOrder.push(x.name);
      }
    );

    assert.strictEqual(errs.length, 0);
    assert.ok(
      maxActiveLarge <= 2,
      `large concurrency exceeded 2: ${maxActiveLarge}`
    );
    assert.ok(
      maxActiveSmall >= 2,
      `small lane should run in parallel: ${maxActiveSmall}`
    );
    assert.ok(finishOrder.indexOf("s0") < finishOrder.indexOf("big1"));
  });
});

describe("M3: DirtyTracker, S3 Journal Ring Buffer, and Turbo Sync", () => {
  it("DirtyTracker collapses rename chains and handles modify/delete/ack", async () => {
    const { db } = makeMockDB();
    const dt = new DirtyTracker();
    dt.attachDB(db, "v1", "p1");

    dt.markRename("a.md", "b.md", { size: 10, mtime: 100 });
    dt.markRename("b.md", "c.md", { size: 10, mtime: 100 });
    assert.deepStrictEqual(
      dt.snapshot().renames.map((r) => `${r.oldPath}->${r.newPath}`),
      ["a.md->c.md"]
    );

    // Round trip A -> B -> A cancels out
    dt.markRename("c.md", "a.md");
    assert.strictEqual(dt.snapshot().renames.length, 0);

    // Rename then modify falls back to delete old + upload new
    dt.markRename("x.md", "y.md");
    dt.markModify("y.md");
    assert.strictEqual(dt.snapshot().renames.length, 0);
    assert.deepStrictEqual(dt.snapshot().dirtyKeys, ["y.md"]);
    assert.deepStrictEqual(dt.snapshot().deletedKeys, ["x.md"]);

    // Persist and reload simulates offline restart survival
    await dt.persistNow();
    const dt2 = new DirtyTracker();
    dt2.attachDB(db, "v1", "p1");
    await dt2.load();
    assert.strictEqual(dt2.pendingCount(), 2);

    // Partial ack keeps unacked items
    dt2.acknowledge({ dirtyKeys: ["y.md"] });
    assert.deepStrictEqual(dt2.snapshot().deletedKeys, ["x.md"]);
    dt.dispose();
    dt2.dispose();
  });

  it("gzips 150-entry journal compactly and detects window overflow", async () => {
    let j = createEmptyJournal("devA", "plain");
    const ops = Array.from({ length: 180 }, (_, i) => ({
      op: "put" as const,
      key: `notes/daily-${i}.md`,
      keyRaw: `notes/daily-${i}.md`,
      size: 500,
      sizeEnc: 500,
      mtimeCli: 1700000000000 + i * 1000,
      mtimeSvr: 1700000000000 + i * 1000,
      etag: `"e${i}"`,
    }));
    j = appendJournalEntries(j, ops);
    assert.strictEqual(j.entries.length, MAX_JOURNAL_ENTRIES);
    assert.strictEqual(j.seq, 180);
    assert.strictEqual(j.minSeq, 31);

    const codec = {
      isEncrypted: false,
      encrypt: async (b: ArrayBuffer) => b,
      decrypt: async (b: ArrayBuffer) => b,
    };
    const encoded = await encodeJournalPayload(j, codec);
    assert.ok(
      encoded.byteLength < 6_000,
      `expected gzipped 150-entry journal < 6KB, got ${encoded.byteLength}B`
    );
    const decoded = await decodeJournalPayload(encoded, codec);
    assert.strictEqual(decoded.seq, 180);
    assert.strictEqual(decoded.minSeq, 31);

    // Window overflow when lastSeenSeq=10 and minSeq=31
    const overflow = evaluatePeerJournals(
      [{ deviceId: "devA", journal: decoded, etag: '"j1"' }],
      {
        schemaVersion: 1,
        deviceId: "devB",
        cipherFingerprint: "plain",
        mySeq: 0,
        peerEtags: {},
        peerLastSeenSeq: { devA: 10 },
        lastReconcileAtMs: Date.now(),
        initialized: true,
      }
    );
    assert.strictEqual(overflow.fallbackToFullScan, true);
    assert.strictEqual(overflow.reason, "window_overflow");

    // In-window when lastSeenSeq=175
    const inWin = evaluatePeerJournals(
      [{ deviceId: "devA", journal: decoded, etag: '"j1"' }],
      {
        schemaVersion: 1,
        deviceId: "devB",
        cipherFingerprint: "plain",
        mySeq: 0,
        peerEtags: {},
        peerLastSeenSeq: { devA: 175 },
        lastReconcileAtMs: Date.now(),
        initialized: true,
      }
    );
    assert.strictEqual(inWin.fallbackToFullScan, false);
    assert.strictEqual(inWin.latestRemoteOps.size, 5);
  });

  it("buildTurboDeltaPlan detects concurrent same-key conflict", () => {
    const latestRemoteOps = new Map([
      [
        "shared.md",
        {
          seq: 1,
          op: "put" as const,
          key: "shared.md",
          keyRaw: "shared.md",
          size: 10,
          sizeEnc: 10,
          mtimeCli: 1000,
          mtimeSvr: 1000,
        },
      ],
      [
        "remote-only.md",
        {
          seq: 2,
          op: "put" as const,
          key: "remote-only.md",
          keyRaw: "remote-only.md",
          size: 10,
          sizeEnc: 10,
          mtimeCli: 1000,
          mtimeSvr: 1000,
        },
      ],
    ]);
    const plan = buildTurboDeltaPlan(
      latestRemoteOps,
      {
        dirtyKeys: ["shared.md", "local-only.md"],
        deletedKeys: [],
        renames: [],
      },
      ".obsidian"
    );
    assert.deepStrictEqual(
      plan.conflicts.map((c) => c.key),
      ["shared.md"]
    );
    assert.deepStrictEqual(
      plan.remotePulls.map((e) => e.key),
      ["remote-only.md"]
    );
    assert.deepStrictEqual(plan.localUploads, ["local-only.md"]);
  });

  it("tryTurboSyncS3: 1-RTT noop, push+journal, zero-egress rename via CopyObject", async () => {
    // Shared mock S3 bucket
    const bucket = new Map<string, { body: ArrayBuffer; etag: string }>();
    let listRequests = 0;
    let copyRequests = 0;
    let putRequests = 0;
    let etagSeq = 1;

    const transport = async (
      req: S3TransportRequest
    ): Promise<S3TransportResponse> => {
      const url = new URL(req.url);
      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        listRequests += 1;
        const prefix = url.searchParams.get("prefix") ?? "";
        const itemsXml = Array.from(bucket.entries())
          .filter(([k]) => k.startsWith(prefix))
          .map(
            ([k, v]) =>
              `<Contents><Key>${k}</Key><LastModified>2026-12-29T02:00:00.000Z</LastModified><ETag>${v.etag}</ETag><Size>${v.body.byteLength}</Size></Contents>`
          )
          .join("");
        return xmlResponse(
          `<ListBucketResult><IsTruncated>false</IsTruncated>${itemsXml}</ListBucketResult>`
        );
      }

      const key = decodeURIComponent(url.pathname.slice(1));
      if (req.method === "PUT" && req.headers["x-amz-copy-source"]) {
        copyRequests += 1;
        const srcFull = decodeURIComponent(req.headers["x-amz-copy-source"]);
        const srcKey = srcFull.split("/").slice(2).join("/");
        const srcObj = bucket.get(srcKey);
        if (!srcObj)
          return xmlResponse("<Error><Code>NoSuchKey</Code></Error>", 404);
        const newEtag = `"e${etagSeq++}"`;
        bucket.set(key, { body: srcObj.body, etag: newEtag });
        return xmlResponse(
          `<CopyObjectResult><ETag>${newEtag}</ETag><LastModified>2026-12-29T02:00:00.000Z</LastModified></CopyObjectResult>`
        );
      }
      if (req.method === "PUT") {
        putRequests += 1;
        const newEtag = `"e${etagSeq++}"`;
        const buf =
          req.body instanceof ArrayBuffer
            ? req.body
            : textEncoder.encode(String(req.body ?? "")).buffer;
        bucket.set(key, { body: buf, etag: newEtag });
        return {
          status: 200,
          headers: { etag: newEtag, date: "Tue, 29 Dec 2026 02:00:00 GMT" },
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.method === "GET") {
        const obj = bucket.get(key);
        if (!obj)
          return xmlResponse("<Error><Code>NoSuchKey</Code></Error>", 404);
        return {
          status: 200,
          headers: { etag: obj.etag },
          arrayBuffer: obj.body,
        };
      }
      if (req.method === "DELETE") {
        bucket.delete(key);
        return { status: 204, headers: {}, arrayBuffer: new ArrayBuffer(0) };
      }
      throw new Error(`Unhandled: ${req.method} ${req.url}`);
    };

    const s3Cfg = makeS3Config();
    const { db } = makeMockDB();
    const fp = await computeCipherFingerprint("", "rclone-base64");
    const initState = {
      schemaVersion: 1 as const,
      deviceId: "devA",
      cipherFingerprint: fp,
      mySeq: 0,
      peerEtags: {},
      peerLastSeenSeq: {},
      lastReconcileAtMs: Date.now(),
      initialized: true,
    };
    seedStateAfterFullScan(initState, [], Date.now());
    await saveJournalSyncState(db, "v1", "p1", initState);

    const fsLocal = makeInMemoryFs({ "hello.md": "hi there" });
    const fsRemote = new FakeFsS3(s3Cfg, { transport });
    const fsEncrypt = new FakeFsEncrypt(fsRemote, "", "rclone-base64");
    const dt = new DirtyTracker();
    const settings = {
      serviceType: "s3",
      password: "",
      encryptionMethod: "rclone-base64",
      syncDirection: "bidirectional",
      s3: s3Cfg,
    } as unknown as RemotelySavePluginSettings;

    // 1. Idle noop = 1 RTT list of _rs_meta/devices/, 0 PUTs
    const noopRes = await tryTurboSyncS3({
      fsLocal,
      fsRemote,
      fsEncrypt,
      db,
      vaultRandomID: "v1",
      profileID: "p1",
      configDir: ".obsidian",
      settings,
      turboOptions: { dirtyTracker: dt },
      isSkipped: () => false,
      runDualLane: (items, getSize, worker) =>
        runDualLaneQueue(items, getSize, worker),
    });
    assert.strictEqual(noopRes.executed, true);
    assert.strictEqual(noopRes.noChange, true);
    assert.strictEqual(listRequests, 1);
    assert.strictEqual(putRequests, 0);

    // 2. Edit 1 note -> push note + journal (0 extra bucket scan)
    dt.markCreate("hello.md");
    const pushRes = await tryTurboSyncS3({
      fsLocal,
      fsRemote,
      fsEncrypt,
      db,
      vaultRandomID: "v1",
      profileID: "p1",
      configDir: ".obsidian",
      settings,
      turboOptions: { dirtyTracker: dt },
      isSkipped: () => false,
      runDualLane: (items, getSize, worker) =>
        runDualLaneQueue(items, getSize, worker),
    });
    assert.strictEqual(pushRes.pushed, 1);
    assert.strictEqual(dt.isEmpty(), true);
    assert.ok(bucket.has("hello.md"));
    assert.ok(bucket.has(getJournalObjectKey("", "devA", false)));

    // 3. Rename hello.md -> world.md -> uses CopyObject (0 upload PUT for file body!)
    await fsLocal.rename("hello.md", "world.md");
    dt.markRename("hello.md", "world.md", { size: 8, mtime: 1700000000000 });
    const prevPutCount = putRequests;
    const renRes = await tryTurboSyncS3({
      fsLocal,
      fsRemote,
      fsEncrypt,
      db,
      vaultRandomID: "v1",
      profileID: "p1",
      configDir: ".obsidian",
      settings,
      turboOptions: { dirtyTracker: dt },
      isSkipped: () => false,
      runDualLane: (items, getSize, worker) =>
        runDualLaneQueue(items, getSize, worker),
    });
    assert.strictEqual(renRes.renamed, 1);
    assert.strictEqual(copyRequests, 1);
    // Only 1 PUT for devA journal, ZERO PUT for world.md body!
    assert.strictEqual(putRequests - prevPutCount, 1);
    assert.strictEqual(bucket.has("hello.md"), false);
    assert.strictEqual(bucket.has("world.md"), true);

    dt.dispose();
  });
});

describe("M4: ActiveEditorSafeWriter, LifecycleScheduler, Fatal Errors", () => {
  it("clamps cursor and builds conflict sibling path cleanly", () => {
    assert.strictEqual(
      getConflictSiblingPath("notes/daily.md", "devB"),
      "notes/daily.conflict-devB.md"
    );
    assert.deepStrictEqual(
      clampCursorPosition("hi\nabc", { line: 5, ch: 99 }),
      {
        line: 1,
        ch: 3,
      }
    );
  });

  it("defers while typing, merges cleanly on pause, saves sibling on hard conflict", async () => {
    let now = 10_000;
    let externalKeystrokeAt = 0;
    const writer = new ActiveEditorSafeWriter({
      typingPauseMs: 2_000,
      now: () => now,
      getLastKeystrokeAtMs: () => externalKeystrokeAt,
    });

    const written = new Map<string, string>();
    let editorText = "line1-local\nline2\nline3\nline4";
    let appliedCursor = { line: 0, ch: 0 };

    const bridge = {
      getActivePath: () => "daily.md",
      getActiveEditorState: () => ({
        text: editorText,
        cursor: { line: 1, ch: 5 },
      }),
      applyToActiveEditor: async (
        _p: string,
        newText: string,
        cursor: { line: number; ch: number }
      ) => {
        editorText = newText;
        appliedCursor = cursor;
      },
      writeBinary: async (p: string, c: ArrayBuffer) => {
        written.set(p, textDecoder.decode(c));
      },
      readText: async () => "line1\nline2\nline3\nline4",
      exists: async (p: string) => written.has(p),
      getBaseText: async () => "line1\nline2\nline3\nline4",
    };

    // Typing recently (even via external keystroke timestamp before safeWriter init) -> deferred!
    externalKeystrokeAt = now - 500;
    const deferred = await writer.applyRemoteFile(
      "daily.md",
      textEncoder.encode("line1\nline2\nline3\nline4-remote").buffer,
      1000,
      "devB",
      bridge
    );
    assert.strictEqual(deferred.status, "deferred");

    // Non-overlapping edit after typing pause -> merged without conflict markers & returns mergedContent
    now += 3_000;
    const merged = await writer.applyRemoteFile(
      "daily.md",
      textEncoder.encode("line1\nline2\nline3\nline4-remote").buffer,
      1000,
      "devB",
      bridge
    );
    assert.strictEqual(merged.status, "merged");
    assert.strictEqual(editorText, "line1-local\nline2\nline3\nline4-remote");
    assert.ok(merged.mergedContent && merged.mergedContent.byteLength > 0);
    assert.deepStrictEqual(appliedCursor, { line: 1, ch: 5 });

    // Hard same-line conflict -> live note untouched, silent sibling created
    const conflict = await writer.applyRemoteFile(
      "daily.md",
      textEncoder.encode("line1-REMOTE-CLASH\nline2\nline3\nline4-remote")
        .buffer,
      1000,
      "devB",
      bridge
    );
    assert.strictEqual(conflict.status, "conflict_saved");
    assert.strictEqual(conflict.conflictPath, "daily.conflict-devB.md");
    assert.ok(!editorText.includes("<<<<<<<"));
    assert.ok(written.has("daily.conflict-devB.md"));

    // Untouched open note with remote line deletion -> applies directly without LCS resurrecting deleted line
    editorText = "keep1\ndelete-me\nkeep2";
    const untouchedBridge = {
      ...bridge,
      readText: async () => "keep1\ndelete-me\nkeep2",
      getBaseText: async () => undefined,
    };
    const directRes = await writer.applyRemoteFile(
      "daily.md",
      textEncoder.encode("keep1\nkeep2").buffer,
      1000,
      "devB",
      untouchedBridge,
      { isLocalModified: false }
    );
    assert.strictEqual(directRes.status, "written");
    assert.strictEqual(editorText, "keep1\nkeep2");

    writer.dispose();
  });

  it("LifecycleScheduler enforces cooldown, debounces, and pauses when hidden", async () => {
    let visible = true;
    let now = 100_000;
    const triggers: string[] = [];
    const sched = new LifecycleScheduler({
      onTrigger: (r) => triggers.push(r),
      modifyDebounceMs: 25,
      modifyMaxWaitMs: 60,
      structuralDebounceMs: 15,
      foregroundCooldownMs: 3_000,
      onlineDelayMs: 20,
      idleBackoffStepsMs: [40, 80],
      isVisible: () => visible,
      isOnline: () => true,
      now: () => now,
    });

    // Foreground cooldown: second call within 3s is suppressed
    sched.notifyForeground();
    now += 1_000;
    sched.notifyForeground();
    assert.deepStrictEqual(triggers, ["foreground"]);

    // Structural change debounces rapidly
    sched.notifyStructuralChange();
    sched.notifyStructuralChange();
    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(triggers.filter((t) => t === "structural").length, 1);

    // Background pauses idle probe
    visible = false;
    sched.notifyVisibilityChange();
    const countBefore = triggers.length;
    await new Promise((r) => setTimeout(r, 70));
    assert.strictEqual(triggers.length, countBefore);

    sched.dispose();
  });

  it("isFatalSyncError distinguishes fatal auth/password errors from transient failures", () => {
    assert.strictEqual(isFatalSyncError(new Error("fetch failed")), false);
    assert.strictEqual(
      isFatalSyncError(new S3HttpError("slow down", 503)),
      false
    );
    assert.strictEqual(
      isFatalSyncError(
        new S3HttpError("skewed", 403, {}, "RequestTimeTooSkewed")
      ),
      false
    );
    assert.strictEqual(
      isFatalSyncError(
        new S3HttpError("bad key", 403, {}, "InvalidAccessKeyId")
      ),
      true
    );
    assert.strictEqual(
      isFatalSyncError(
        new Error("password_or_method_not_matched_or_remote_not_encrypted")
      ),
      true
    );
  });
});

describe("Root-Cause Review Fixes", () => {
  it("normalizes folder paths with trailing '/' and FakeFsEncrypt.mkdir returns plaintext key", async () => {
    assert.strictEqual(toCanonicalVaultPath("notes/sub", true), "notes/sub/");
    assert.strictEqual(toCanonicalVaultPath("notes/sub/", true), "notes/sub/");
    assert.strictEqual(toCanonicalVaultPath("notes/a.md", false), "notes/a.md");

    const inner = {
      kind: "s3",
      mkdir: async (keyEnc: string): Promise<Entity> => ({
        key: keyEnc,
        keyRaw: keyEnc,
        size: 0,
        sizeRaw: 0,
        mtimeCli: 1700000000000,
        mtimeSvr: 1700000000000,
        synthesizedFolder: true,
      }),
    } as unknown as FakeFs;
    const enc = new FakeFsEncrypt(inner, "secret", "rclone-base64");
    enc.hasCacheMap = true;
    enc._encryptName = async () => "ENC_FOLDER/";

    const res = await enc.mkdir("notes/sub/");
    assert.strictEqual(res.key, "notes/sub/");
    assert.strictEqual(res.keyRaw, "ENC_FOLDER/");
    assert.strictEqual(res.keyEnc, "ENC_FOLDER/");
    enc.closeResources();
  });

  it("DirtyTracker MVCC revision preserves concurrent user edits during upload and full scan", async () => {
    const { db } = makeMockDB();
    const dt = new DirtyTracker();
    await dt.ensureLoaded(db, "v1", "p1");

    // 1. Concurrent edit during Turbo upload
    dt.markModify("daily.md");
    const snap = dt.snapshot();
    // User saves a newer edit while v1 upload is in flight
    dt.markModify("daily.md");
    dt.acknowledge({ dirtyKeys: ["daily.md"], expectedSnapshot: snap });
    // v2 MUST survive!
    assert.deepStrictEqual(dt.snapshot().dirtyKeys, ["daily.md"]);

    // 2. Concurrent edit during full scan is preserved by acknowledgeSnapshot
    const preScan = dt.snapshot();
    dt.markCreate("written-during-scan.md");
    dt.acknowledgeSnapshot(preScan);
    assert.deepStrictEqual(dt.snapshot().dirtyKeys, ["written-during-scan.md"]);

    // 3. Profile switch cleanly isolates dirty queues
    await dt.persistNow();
    await dt.ensureLoaded(db, "v1", "p2");
    assert.strictEqual(dt.isEmpty(), true);
    await dt.ensureLoaded(db, "v1", "p1");
    assert.deepStrictEqual(dt.snapshot().dirtyKeys, ["written-during-scan.md"]);
    dt.dispose();
  });

  it("SyncEchoFilter suppresses exact sync echoes without dropping quick user edits", () => {
    let now = 10_000;
    const filter = new SyncEchoFilter({ now: () => now });

    // Sync wrote 100 bytes at mtime=10000
    filter.expectWrite("note.md", 10_000, 100);
    // Exact echo matches
    assert.strictEqual(
      filter.consumeWriteEcho("note.md", { mtime: 10_000, size: 100 }),
      true
    );
    // 200ms later user types -> size changed to 105 -> NOT suppressed!
    now += 200;
    assert.strictEqual(
      filter.consumeWriteEcho("note.md", { mtime: 10_200, size: 105 }),
      false
    );

    // One-shot rename echo matches exact pair only
    filter.expectRename("a.md", "b.md");
    assert.strictEqual(filter.consumeRenameEcho("b.md", "c.md"), false);
    assert.strictEqual(filter.consumeRenameEcho("a.md", "b.md"), true);
    // Second identical rename is no longer suppressed
    assert.strictEqual(filter.consumeRenameEcho("a.md", "b.md"), false);
  });

  it("evaluatePeerJournals reduces rename+put, chained renames, and rename+del without zombie files", () => {
    const baseState = {
      schemaVersion: 1 as const,
      deviceId: "devB",
      cipherFingerprint: "plain",
      mySeq: 0,
      peerEtags: {},
      peerLastSeenSeq: { devA: 0 },
      lastReconcileAtMs: Date.now(),
      initialized: true,
    };

    // Case 1: rename A -> B then put B => del(A) + put(B)
    const j1 = appendJournalEntries(createEmptyJournal("devA", "plain"), [
      {
        op: "rename",
        key: "b.md",
        keyRaw: "b.md",
        oldKey: "a.md",
        oldKeyRaw: "a.md",
        size: 10,
        sizeEnc: 10,
        mtimeCli: 1000,
        mtimeSvr: 1000,
      },
      {
        op: "put",
        key: "b.md",
        keyRaw: "b.md",
        size: 20,
        sizeEnc: 20,
        mtimeCli: 2000,
        mtimeSvr: 2000,
      },
    ]);
    const res1 = evaluatePeerJournals(
      [{ deviceId: "devA", journal: j1 }],
      baseState
    );
    assert.strictEqual(res1.latestRemoteOps.get("a.md")?.op, "del");
    assert.strictEqual(res1.latestRemoteOps.get("b.md")?.op, "put");

    // Case 2: chained rename A -> B -> C => single rename(A -> C)
    const j2 = appendJournalEntries(createEmptyJournal("devA", "plain"), [
      {
        op: "rename",
        key: "b.md",
        keyRaw: "b.md",
        oldKey: "a.md",
        oldKeyRaw: "a.md",
        size: 10,
        sizeEnc: 10,
        mtimeCli: 1000,
        mtimeSvr: 1000,
      },
      {
        op: "rename",
        key: "c.md",
        keyRaw: "c.md",
        oldKey: "b.md",
        oldKeyRaw: "b.md",
        size: 10,
        sizeEnc: 10,
        mtimeCli: 2000,
        mtimeSvr: 2000,
      },
    ]);
    const res2 = evaluatePeerJournals(
      [{ deviceId: "devA", journal: j2 }],
      baseState
    );
    assert.strictEqual(res2.latestRemoteOps.has("b.md"), false);
    assert.strictEqual(res2.latestRemoteOps.get("c.md")?.op, "rename");
    assert.strictEqual(res2.latestRemoteOps.get("c.md")?.oldKey, "a.md");

    // Case 3: rename A -> B then del B => del(A) + del(B)
    const j3 = appendJournalEntries(createEmptyJournal("devA", "plain"), [
      {
        op: "rename",
        key: "b.md",
        keyRaw: "b.md",
        oldKey: "a.md",
        oldKeyRaw: "a.md",
        size: 10,
        sizeEnc: 10,
        mtimeCli: 1000,
        mtimeSvr: 1000,
      },
      {
        op: "del",
        key: "b.md",
        keyRaw: "b.md",
        size: 0,
        sizeEnc: 0,
        mtimeCli: 2000,
        mtimeSvr: 2000,
      },
    ]);
    const res3 = evaluatePeerJournals(
      [{ deviceId: "devA", journal: j3 }],
      baseState
    );
    assert.strictEqual(res3.latestRemoteOps.get("a.md")?.op, "del");
    assert.strictEqual(res3.latestRemoteOps.get("b.md")?.op, "del");
  });

  it("advanceJournalAfterFullScan notifies peers both within window and on >150 overflow", async () => {
    const bucket = new Map<string, { body: ArrayBuffer; etag: string }>();
    let etagSeq = 1;
    const transport = async (
      req: S3TransportRequest
    ): Promise<S3TransportResponse> => {
      const url = new URL(req.url);
      const key = decodeURIComponent(url.pathname.slice(1));
      if (req.method === "PUT") {
        const etag = `"e${etagSeq++}"`;
        bucket.set(key, { body: req.body as ArrayBuffer, etag });
        return {
          status: 200,
          headers: { etag, date: "Tue, 29 Dec 2026 02:00:00 GMT" },
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      throw new Error(`Unexpected ${req.method}`);
    };
    const client = new NativeS3Client(makeS3Config(), { transport });
    const codec = {
      isEncrypted: false,
      encrypt: async (b: ArrayBuffer) => b,
      decrypt: async (b: ArrayBuffer) => b,
    };
    const state: S3JournalSyncState = {
      schemaVersion: 1,
      deviceId: "devA",
      cipherFingerprint: "plain",
      mySeq: 0,
      peerEtags: {},
      peerLastSeenSeq: {},
      lastReconcileAtMs: Date.now(),
      initialized: true,
    };

    // <= 150 mutations: appended directly
    await advanceJournalAfterFullScan(
      client,
      "",
      state,
      [
        {
          op: "put",
          key: "a.md",
          keyRaw: "a.md",
          size: 5,
          sizeEnc: 5,
          mtimeCli: 1000,
          mtimeSvr: 1000,
        },
      ],
      codec
    );
    assert.strictEqual(state.mySeq, 1);
    assert.strictEqual(state.myJournal?.entries.length, 1);

    // > 150 mutations: pushes overflow marker (minSeq = seq + 1) so peer triggers reconcile
    const bulk = Array.from({ length: MAX_JOURNAL_ENTRIES + 5 }, (_, i) => ({
      op: "put" as const,
      key: `n${i}.md`,
      keyRaw: `n${i}.md`,
      size: 5,
      sizeEnc: 5,
      mtimeCli: 2000,
      mtimeSvr: 2000,
    }));
    await advanceJournalAfterFullScan(client, "", state, bulk, codec);
    assert.strictEqual(state.mySeq, 1 + bulk.length);
    assert.strictEqual(state.myJournal?.minSeq, state.mySeq + 1);
    const evalOverflow = evaluatePeerJournals(
      [{ deviceId: "devA", journal: state.myJournal! }],
      {
        ...state,
        deviceId: "devB",
        peerLastSeenSeq: { devA: 1 },
      }
    );
    assert.strictEqual(evalOverflow.fallbackToFullScan, true);
    assert.strictEqual(evalOverflow.reason, "window_overflow");
  });

  it("tryTurboSyncS3 holds peer cursor on deferred typing, routes conflicts through safeWriteFile, and enforces protectModifyPercentage", async () => {
    const bucket = new Map<string, { body: ArrayBuffer; etag: string }>();
    let etagSeq = 1;
    const transport = async (
      req: S3TransportRequest
    ): Promise<S3TransportResponse> => {
      const url = new URL(req.url);
      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const xml = Array.from(bucket.entries())
          .filter(([k]) => k.startsWith(prefix))
          .map(
            ([k, v]) =>
              `<Contents><Key>${k}</Key><LastModified>2026-12-29T02:00:00.000Z</LastModified><ETag>${v.etag}</ETag><Size>${v.body.byteLength}</Size></Contents>`
          )
          .join("");
        return xmlResponse(
          `<ListBucketResult><IsTruncated>false</IsTruncated>${xml}</ListBucketResult>`
        );
      }
      const key = decodeURIComponent(url.pathname.slice(1));
      if (req.method === "PUT") {
        const etag = `"e${etagSeq++}"`;
        bucket.set(key, { body: req.body as ArrayBuffer, etag });
        return {
          status: 200,
          headers: { etag, date: "Tue, 29 Dec 2026 02:00:00 GMT" },
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.method === "GET") {
        const obj = bucket.get(key);
        if (!obj)
          return xmlResponse("<Error><Code>NoSuchKey</Code></Error>", 404);
        return {
          status: 200,
          headers: { etag: obj.etag },
          arrayBuffer: obj.body,
        };
      }
      throw new Error(`Unhandled ${req.method} ${req.url}`);
    };

    const s3Cfg = makeS3Config();
    const { db } = makeMockDB();
    const fp = await computeCipherFingerprint("", "rclone-base64");
    const devAState = {
      schemaVersion: 1 as const,
      deviceId: "devA",
      cipherFingerprint: fp,
      mySeq: 0,
      peerEtags: {},
      peerLastSeenSeq: { devB: 0 },
      lastReconcileAtMs: Date.now(),
      initialized: true,
    };
    await saveJournalSyncState(db, "v1", "p1", devAState);

    // Put remote update from devB into bucket + devB journal
    const remoteBytes = textEncoder.encode("line1\nline2\nline3-remote");
    bucket.set("shared.md", {
      body: remoteBytes.buffer.slice(
        remoteBytes.byteOffset,
        remoteBytes.byteOffset + remoteBytes.byteLength
      ),
      etag: '"r1"',
    });
    const devBJournal = appendJournalEntries(createEmptyJournal("devB", fp), [
      {
        op: "put",
        key: "shared.md",
        keyRaw: "shared.md",
        size: remoteBytes.byteLength,
        sizeEnc: remoteBytes.byteLength,
        mtimeCli: 2000,
        mtimeSvr: 2000,
        etag: '"r1"',
      },
    ]);
    const encodedDevB = await encodeJournalPayload(devBJournal, {
      isEncrypted: false,
      encrypt: async (b) => b,
      decrypt: async (b) => b,
    });
    bucket.set(getJournalObjectKey("", "devB", false), {
      body: encodedDevB,
      etag: '"jb1"',
    });

    const fsLocal = makeInMemoryFs({
      "shared.md": "line1-local\nline2\nline3",
    });
    const fsRemote = new FakeFsS3(s3Cfg, { transport });
    const fsEncrypt = new FakeFsEncrypt(fsRemote, "", "rclone-base64");
    const dt = new DirtyTracker();
    dt.markModify("shared.md");
    const settings = {
      serviceType: "s3",
      password: "",
      encryptionMethod: "rclone-base64",
      syncDirection: "bidirectional",
      protectModifyPercentage: 50,
      s3: s3Cfg,
    } as unknown as RemotelySavePluginSettings;

    // 1. User is typing -> conflict is deferred, peer cursor MUST NOT advance, retry scheduled!
    let retryScheduled = 0;
    const defRes = await tryTurboSyncS3({
      fsLocal,
      fsRemote,
      fsEncrypt,
      db,
      vaultRandomID: "v1",
      profileID: "p1",
      configDir: ".obsidian",
      settings,
      turboOptions: {
        dirtyTracker: dt,
        onDeferredRetry: () => {
          retryScheduled += 1;
        },
        safeWriteFile: async () => ({ status: "deferred" }),
      },
      isSkipped: () => false,
      runDualLane: (items, getSize, worker) =>
        runDualLaneQueue(items, getSize, worker),
    });
    assert.strictEqual(defRes.deferred, 1);
    assert.strictEqual(retryScheduled, 1);
    assert.strictEqual(dt.isEmpty(), false);
    const stateAfterDefer = await loadJournalSyncState(db, "v1", "p1", fp);
    assert.strictEqual(stateAfterDefer.peerLastSeenSeq.devB, 0);

    // 2. Typing paused -> conflict merges cleanly via safeWriteFile and pushes merged text back to S3 + journal!
    const mergedBytes = textEncoder.encode("line1-local\nline2\nline3-remote");
    const mergeRes = await tryTurboSyncS3({
      fsLocal,
      fsRemote,
      fsEncrypt,
      db,
      vaultRandomID: "v1",
      profileID: "p1",
      configDir: ".obsidian",
      settings,
      turboOptions: {
        dirtyTracker: dt,
        safeWriteFile: async () => ({
          status: "merged",
          mergedContent: mergedBytes.buffer.slice(
            mergedBytes.byteOffset,
            mergedBytes.byteOffset + mergedBytes.byteLength
          ),
        }),
      },
      isSkipped: () => false,
      runDualLane: (items, getSize, worker) =>
        runDualLaneQueue(items, getSize, worker),
    });
    assert.strictEqual(mergeRes.conflicts, 1);
    assert.strictEqual(mergeRes.pushed, 1);
    assert.strictEqual(dt.isEmpty(), true);
    assert.strictEqual(
      textDecoder.decode(bucket.get("shared.md")!.body),
      "line1-local\nline2\nline3-remote"
    );
    const stateAfterMerge = await loadJournalSyncState(db, "v1", "p1", fp);
    assert.strictEqual(stateAfterMerge.peerLastSeenSeq.devB, 1);

    // 3. protectModifyPercentage aborts excessive deletes
    assert.throws(() => assertProtectModifyPercentage(10, 6, 50));
    assert.doesNotThrow(() => assertProtectModifyPercentage(10, 4, 50));

    // 4. Peer decrypt failure cleanly falls back to full scan (cipher_mismatch)
    bucket.set(getJournalObjectKey("", "devB", false), {
      body: textEncoder.encode("corrupt-not-gzip").buffer,
      etag: '"jb2"',
    });
    const fallbackRes = await tryTurboSyncS3({
      fsLocal,
      fsRemote,
      fsEncrypt,
      db,
      vaultRandomID: "v1",
      profileID: "p1",
      configDir: ".obsidian",
      settings,
      turboOptions: { dirtyTracker: dt },
      isSkipped: () => false,
      runDualLane: (items, getSize, worker) =>
        runDualLaneQueue(items, getSize, worker),
    });
    assert.strictEqual(fallbackRes.executed, false);
    assert.strictEqual(fallbackRes.reason, "cipher_mismatch");

    // 5. seedTurboJournalAfterFullScan preserves edits made after pre-scan snapshot
    dt.markCreate("before.md");
    const preScan = dt.snapshot();
    dt.markCreate("during.md");
    await seedTurboJournalAfterFullScan(
      fsRemote,
      fsEncrypt,
      db,
      "v1",
      "p1",
      settings,
      dt,
      preScan,
      []
    );
    assert.deepStrictEqual(dt.snapshot().dirtyKeys, ["during.md"]);

    dt.dispose();
  });
});
