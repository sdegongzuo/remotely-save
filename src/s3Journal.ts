import { nanoid } from "nanoid";
import type { CipherMethodType, Entity } from "./baseTypes";
import type { DirtyTrackerSnapshot, RenameHint } from "./dirtyTracker";
import type { InternalDBs } from "./localdb";
import { RS_META_FOLDER, normalizeEtag } from "./misc";
import type { NativeS3Client, S3ObjectEntry } from "./s3Client";

export const MAX_JOURNAL_ENTRIES = 150;
export const JOURNAL_DEVICES_DIR = `${RS_META_FOLDER}/devices/`;
export const RECONCILE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Check whether the current runtime supports native gzip CompressionStream/DecompressionStream
 * required by Turbo journal encoding.
 */
export function supportsTurboJournalRuntime(): boolean {
  return (
    typeof CompressionStream !== "undefined" &&
    typeof DecompressionStream !== "undefined"
  );
}

export interface JournalEntry {
  seq: number;
  op: "put" | "del" | "mkdir" | "rmdir" | "rename";
  key: string; // plaintext vault-relative path
  keyRaw: string; // remote raw object key (without remotePrefix)
  oldKey?: string; // only for rename
  oldKeyRaw?: string;
  size: number;
  sizeEnc: number;
  mtimeCli: number;
  mtimeSvr: number;
  etag?: string;
}

export interface DeviceJournal {
  schemaVersion: 1;
  deviceId: string;
  cipherFingerprint: string;
  seq: number;
  minSeq: number;
  updatedAtMs: number;
  entries: JournalEntry[];
}

export interface S3JournalSyncState {
  schemaVersion: 1;
  deviceId: string;
  cipherFingerprint: string;
  mySeq: number;
  myJournal?: DeviceJournal;
  peerEtags: Record<string, string>;
  peerLastSeenSeq: Record<string, number>;
  lastReconcileAtMs: number;
  initialized: boolean;
}

export interface JournalCipherCodec {
  isEncrypted: boolean;
  encrypt(plain: ArrayBuffer): Promise<ArrayBuffer>;
  decrypt(cipher: ArrayBuffer): Promise<ArrayBuffer>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

export async function computeCipherFingerprint(
  password: string,
  method: CipherMethodType
): Promise<string> {
  if (!password) {
    return "plain";
  }
  const input = textEncoder.encode(`${method}\0${password}`);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", input);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 8; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return `${method}:${hex}`;
}

async function pipeThroughStream(
  data: Uint8Array,
  stream: TransformStream<Uint8Array, Uint8Array>
): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();

  const writePromise = (async () => {
    await writer.write(data);
    await writer.close();
  })();

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  await writePromise;

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function gzipBytes(input: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === "undefined") {
    throw new Error("CompressionStream('gzip') is unavailable in this runtime");
  }
  return await pipeThroughStream(input, new CompressionStream("gzip") as any);
}

export async function gunzipBytes(input: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error(
      "DecompressionStream('gzip') is unavailable in this runtime"
    );
  }
  return await pipeThroughStream(input, new DecompressionStream("gzip") as any);
}

export function getJournalObjectKey(
  remotePrefix: string,
  deviceId: string,
  encrypted: boolean
): string {
  const prefix = remotePrefix ?? "";
  const ext = encrypted ? ".json.gz.enc" : ".json.gz";
  return `${prefix}${JOURNAL_DEVICES_DIR}${deviceId}${ext}`;
}

export function parseDeviceIdFromJournalKey(
  fullKey: string,
  remotePrefix: string
): string | undefined {
  const prefix = `${remotePrefix ?? ""}${JOURNAL_DEVICES_DIR}`;
  if (!fullKey.startsWith(prefix)) {
    return undefined;
  }
  const fileName = fullKey.slice(prefix.length);
  if (fileName.endsWith(".json.gz.enc")) {
    return fileName.slice(0, -".json.gz.enc".length);
  }
  if (fileName.endsWith(".json.gz")) {
    return fileName.slice(0, -".json.gz".length);
  }
  return undefined;
}

export async function encodeJournalPayload(
  journal: DeviceJournal,
  codec: JournalCipherCodec
): Promise<ArrayBuffer> {
  const jsonBytes = textEncoder.encode(JSON.stringify(journal));
  const gzBytes = await gzipBytes(jsonBytes);
  const gzBuf = gzBytes.buffer.slice(
    gzBytes.byteOffset,
    gzBytes.byteOffset + gzBytes.byteLength
  );
  if (codec.isEncrypted) {
    return await codec.encrypt(gzBuf);
  }
  return gzBuf;
}

export async function decodeJournalPayload(
  buf: ArrayBuffer,
  codec: JournalCipherCodec
): Promise<DeviceJournal> {
  const gzBuf = codec.isEncrypted ? await codec.decrypt(buf) : buf;
  const jsonBytes = await gunzipBytes(new Uint8Array(gzBuf));
  const parsed = JSON.parse(textDecoder.decode(jsonBytes)) as DeviceJournal;
  if (
    parsed?.schemaVersion !== 1 ||
    !parsed.deviceId ||
    !Array.isArray(parsed.entries)
  ) {
    throw new Error("Invalid DeviceJournal payload");
  }
  return parsed;
}

export function appendJournalEntries(
  journal: DeviceJournal,
  newOps: Omit<JournalEntry, "seq">[],
  nowMs = Date.now(),
  maxEntries = MAX_JOURNAL_ENTRIES
): DeviceJournal {
  let seq = journal.seq;
  const entries = journal.entries.slice();
  for (const op of newOps) {
    seq += 1;
    entries.push({ ...op, seq });
  }
  const trimmed =
    entries.length > maxEntries
      ? entries.slice(entries.length - maxEntries)
      : entries;
  return {
    schemaVersion: 1,
    deviceId: journal.deviceId,
    cipherFingerprint: journal.cipherFingerprint,
    seq,
    minSeq: trimmed.length > 0 ? trimmed[0].seq : seq + 1,
    updatedAtMs: nowMs,
    entries: trimmed,
  };
}

export function createEmptyJournal(
  deviceId: string,
  cipherFingerprint: string,
  seq = 0,
  nowMs = Date.now()
): DeviceJournal {
  return {
    schemaVersion: 1,
    deviceId,
    cipherFingerprint,
    seq,
    minSeq: seq + 1,
    updatedAtMs: nowMs,
    entries: [],
  };
}

const getJournalStateStorageKey = (vaultRandomID: string, profileID: string) =>
  `${vaultRandomID}\t${profileID}\ts3_journal_state`;

export async function loadJournalSyncState(
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string,
  cipherFingerprint: string
): Promise<S3JournalSyncState> {
  const key = getJournalStateStorageKey(vaultRandomID, profileID);
  const loaded = (await db.simpleKVForMiscTbl.getItem(key)) as
    | S3JournalSyncState
    | null
    | undefined;
  if (loaded && loaded.schemaVersion === 1 && loaded.deviceId) {
    if (loaded.cipherFingerprint !== cipherFingerprint) {
      // Cipher changed: preserve deviceId, reset tracking to trigger clean reconcile
      return {
        schemaVersion: 1,
        deviceId: loaded.deviceId,
        cipherFingerprint,
        mySeq: loaded.mySeq ?? 0,
        myJournal: undefined,
        peerEtags: {},
        peerLastSeenSeq: {},
        lastReconcileAtMs: 0,
        initialized: false,
      };
    }
    return loaded;
  }
  return {
    schemaVersion: 1,
    deviceId: nanoid(10),
    cipherFingerprint,
    mySeq: 0,
    myJournal: undefined,
    peerEtags: {},
    peerLastSeenSeq: {},
    lastReconcileAtMs: 0,
    initialized: false,
  };
}

export async function saveJournalSyncState(
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string,
  state: S3JournalSyncState
): Promise<void> {
  const key = getJournalStateStorageKey(vaultRandomID, profileID);
  await db.simpleKVForMiscTbl.setItem(key, state);
}

export function needsDailyReconcile(
  state: S3JournalSyncState,
  nowMs = Date.now(),
  intervalMs = RECONCILE_INTERVAL_MS
): boolean {
  if (!state.initialized) {
    return true;
  }
  if (!state.lastReconcileAtMs || state.lastReconcileAtMs <= 0) {
    return true;
  }
  return nowMs - state.lastReconcileAtMs >= intervalMs;
}

export interface PeerProbeResult {
  allObjects: S3ObjectEntry[];
  changedPeers: { deviceId: string; obj: S3ObjectEntry }[];
}

/**
 * 1-RTT probe (~1.2 KB) listing only _rs_meta/devices/ and comparing ETags.
 */
export async function probePeerJournals(
  s3Client: NativeS3Client,
  remotePrefix: string,
  state: S3JournalSyncState
): Promise<PeerProbeResult> {
  const prefix = `${remotePrefix ?? ""}${JOURNAL_DEVICES_DIR}`;
  const rsp = await s3Client.listObjectsV2({ prefix });
  const changedPeers: { deviceId: string; obj: S3ObjectEntry }[] = [];
  for (const obj of rsp.contents) {
    const devId = parseDeviceIdFromJournalKey(obj.key, remotePrefix);
    if (!devId || devId === state.deviceId) {
      continue;
    }
    const normEtag = normalizeEtag(obj.etag);
    const prevEtag = state.peerEtags[devId] ?? "";
    if (normEtag === "" || normEtag !== prevEtag) {
      changedPeers.push({ deviceId: devId, obj });
    }
  }
  return {
    allObjects: rsp.contents,
    changedPeers,
  };
}

export async function fetchPeerJournal(
  s3Client: NativeS3Client,
  objKey: string,
  lastKnownEtag: string | undefined,
  codec: JournalCipherCodec
): Promise<{
  notModified: boolean;
  journal?: DeviceJournal;
  etag?: string;
}> {
  const rsp = await s3Client.getObject(objKey, undefined, {
    ifNoneMatch: lastKnownEtag || undefined,
  });
  if (rsp.notModified || rsp.status === 304) {
    return { notModified: true, etag: rsp.etag ?? lastKnownEtag };
  }
  const journal = await decodeJournalPayload(rsp.body, codec);
  return {
    notModified: false,
    journal,
    etag: normalizeEtag(rsp.etag),
  };
}

export async function pushMyJournal(
  s3Client: NativeS3Client,
  remotePrefix: string,
  state: S3JournalSyncState,
  newOps: Omit<JournalEntry, "seq">[],
  codec: JournalCipherCodec,
  nowMs = Date.now()
): Promise<{ journal: DeviceJournal; etag?: string }> {
  const base =
    state.myJournal ??
    createEmptyJournal(
      state.deviceId,
      state.cipherFingerprint,
      state.mySeq,
      nowMs
    );
  const updated = appendJournalEntries(base, newOps, nowMs);
  const payload = await encodeJournalPayload(updated, codec);
  const objKey = getJournalObjectKey(
    remotePrefix,
    state.deviceId,
    codec.isEncrypted
  );
  const putRes = await s3Client.putObject(objKey, payload, {
    contentType: codec.isEncrypted
      ? "application/octet-stream"
      : "application/gzip",
  });
  state.mySeq = updated.seq;
  state.myJournal = updated;
  return {
    journal: updated,
    etag: normalizeEtag(putRes.etag),
  };
}

/**
 * Protocol invariant: any S3 mutation performed during a full scan must also
 * advance this device's journal so peers discover the changes in 1 RTT instead
 * of waiting up to 24h for daily reconcile.
 * - <= MAX_JOURNAL_ENTRIES: append directly so peers stay in Turbo mode.
 * - > MAX_JOURNAL_ENTRIES: advance seq with minSeq = seq + 1 so peers detect
 *   window overflow and run one clean full-scan reconcile.
 */
export async function advanceJournalAfterFullScan(
  s3Client: NativeS3Client,
  remotePrefix: string,
  state: S3JournalSyncState,
  remoteMutations: Omit<JournalEntry, "seq">[],
  codec: JournalCipherCodec,
  nowMs = Date.now()
): Promise<{ journal: DeviceJournal; etag?: string } | undefined> {
  if (remoteMutations.length === 0) {
    return undefined;
  }
  if (remoteMutations.length <= MAX_JOURNAL_ENTRIES) {
    return await pushMyJournal(
      s3Client,
      remotePrefix,
      state,
      remoteMutations,
      codec,
      nowMs
    );
  }
  const nextSeq =
    (state.myJournal?.seq ?? state.mySeq) + remoteMutations.length;
  const overflowJournal: DeviceJournal = {
    schemaVersion: 1,
    deviceId: state.deviceId,
    cipherFingerprint: state.cipherFingerprint,
    seq: nextSeq,
    minSeq: nextSeq + 1,
    updatedAtMs: nowMs,
    entries: [],
  };
  const payload = await encodeJournalPayload(overflowJournal, codec);
  const objKey = getJournalObjectKey(
    remotePrefix,
    state.deviceId,
    codec.isEncrypted
  );
  const putRes = await s3Client.putObject(objKey, payload, {
    contentType: codec.isEncrypted
      ? "application/octet-stream"
      : "application/gzip",
  });
  state.mySeq = overflowJournal.seq;
  state.myJournal = overflowJournal;
  return {
    journal: overflowJournal,
    etag: normalizeEtag(putRes.etag),
  };
}

export interface PeerJournalEvaluation {
  fallbackToFullScan: boolean;
  reason?: "window_overflow" | "cipher_mismatch";
  newEntriesByPeer: {
    deviceId: string;
    entries: JournalEntry[];
    etag?: string;
  }[];
  latestRemoteOps: Map<string, JournalEntry>; // key -> latest remote JournalEntry
  peerByKey: Map<string, string>; // key -> owning peer deviceId
  nextPeerLastSeenSeq: Record<string, number>;
  nextPeerEtags: Record<string, string>;
}

/**
 * Evaluate downloaded peer journals against local cursor state.
 * Detects ring-buffer window overflow (minSeq > lastSeenSeq + 1) and cipher mismatch.
 */
export function evaluatePeerJournals(
  fetchedPeers: {
    deviceId: string;
    journal: DeviceJournal;
    etag?: string;
  }[],
  state: S3JournalSyncState
): PeerJournalEvaluation {
  const nextPeerLastSeenSeq: Record<string, number> = {
    ...state.peerLastSeenSeq,
  };
  const nextPeerEtags: Record<string, string> = { ...state.peerEtags };
  const newEntriesByPeer: {
    deviceId: string;
    entries: JournalEntry[];
    etag?: string;
  }[] = [];

  for (const peer of fetchedPeers) {
    if (peer.journal.cipherFingerprint !== state.cipherFingerprint) {
      return {
        fallbackToFullScan: true,
        reason: "cipher_mismatch",
        newEntriesByPeer: [],
        latestRemoteOps: new Map(),
        peerByKey: new Map(),
        nextPeerLastSeenSeq,
        nextPeerEtags,
      };
    }

    const lastSeen = state.peerLastSeenSeq[peer.deviceId];
    // Cold start for this peer OR ring buffer overflowed past lastSeenSeq
    if (lastSeen === undefined) {
      if (peer.journal.seq > 0 || peer.journal.entries.length > 0) {
        return {
          fallbackToFullScan: true,
          reason: "window_overflow",
          newEntriesByPeer: [],
          latestRemoteOps: new Map(),
          peerByKey: new Map(),
          nextPeerLastSeenSeq,
          nextPeerEtags,
        };
      }
      nextPeerLastSeenSeq[peer.deviceId] = peer.journal.seq;
      if (peer.etag) {
        nextPeerEtags[peer.deviceId] = normalizeEtag(peer.etag);
      }
      continue;
    }

    if (peer.journal.seq <= lastSeen) {
      if (peer.etag) {
        nextPeerEtags[peer.deviceId] = normalizeEtag(peer.etag);
      }
      continue;
    }

    if (peer.journal.minSeq > lastSeen + 1) {
      return {
        fallbackToFullScan: true,
        reason: "window_overflow",
        newEntriesByPeer: [],
        latestRemoteOps: new Map(),
        peerByKey: new Map(),
        nextPeerLastSeenSeq,
        nextPeerEtags,
      };
    }

    const fresh = peer.journal.entries.filter((e) => e.seq > lastSeen);
    newEntriesByPeer.push({
      deviceId: peer.deviceId,
      entries: fresh,
      etag: peer.etag,
    });
    nextPeerLastSeenSeq[peer.deviceId] = peer.journal.seq;
    if (peer.etag) {
      nextPeerEtags[peer.deviceId] = normalizeEtag(peer.etag);
    }
  }

  const latestRemoteOps = new Map<string, JournalEntry>();
  const peerByKey = new Map<string, string>();
  const latestOpPeerTime = new Map<string, { mtimeSvr: number; seq: number }>();

  const makeSyntheticDelete = (
    key: string,
    keyRaw: string | undefined,
    refEntry: JournalEntry
  ): JournalEntry => ({
    seq: refEntry.seq,
    op: key.endsWith("/") ? "rmdir" : "del",
    key,
    keyRaw: keyRaw ?? key,
    size: 0,
    sizeEnc: 0,
    mtimeCli: refEntry.mtimeCli,
    mtimeSvr: refEntry.mtimeSvr,
  });

  // Reduce each peer's entries strictly in causal seq order with rename provenance
  // tracking so two-key renames followed by put/rename/del never leave zombie old keys.
  for (const peerGroup of newEntriesByPeer) {
    const sorted = peerGroup.entries.slice().sort((a, b) => a.seq - b.seq);
    const peerOps = new Map<string, JournalEntry>();
    // Maps current live path -> original pre-batch source path (+ raw key) if renamed
    const renameOrigin = new Map<string, { key: string; keyRaw?: string }>();

    for (const entry of sorted) {
      if (entry.op === "rename" && entry.oldKey) {
        const oldKey = entry.oldKey;
        const orig = renameOrigin.get(oldKey);
        const priorOp = peerOps.get(oldKey);

        if (orig !== undefined) {
          renameOrigin.delete(oldKey);
          peerOps.delete(oldKey);
          if (orig.key === entry.key) {
            // Round-trip A -> B -> A
            if (priorOp?.op !== "rename") {
              peerOps.set(entry.key, {
                ...entry,
                op: "put",
                oldKey: undefined,
                oldKeyRaw: undefined,
              });
            }
          } else if (priorOp?.op === "rename") {
            // Pure chain A -> B -> C collapses to rename A -> C
            peerOps.set(entry.key, {
              ...entry,
              oldKey: orig.key,
              oldKeyRaw: orig.keyRaw ?? entry.oldKeyRaw,
            });
            renameOrigin.set(entry.key, orig);
          } else {
            // A -> B, put B, B -> C => del(A) + put(C)
            peerOps.set(
              orig.key,
              makeSyntheticDelete(orig.key, orig.keyRaw, entry)
            );
            peerOps.set(entry.key, {
              ...entry,
              op: "put",
              oldKey: undefined,
              oldKeyRaw: undefined,
            });
          }
        } else if (priorOp?.op === "put" || priorOp?.op === "mkdir") {
          // put(A) then rename(A -> B) => del(A) + put(B) (safe whether A existed before or not)
          peerOps.set(
            oldKey,
            makeSyntheticDelete(
              oldKey,
              entry.oldKeyRaw ?? priorOp.keyRaw,
              entry
            )
          );
          peerOps.set(entry.key, {
            ...entry,
            op: priorOp.op === "mkdir" ? "mkdir" : "put",
            oldKey: undefined,
            oldKeyRaw: undefined,
          });
        } else {
          peerOps.delete(oldKey);
          peerOps.set(entry.key, entry);
          renameOrigin.set(entry.key, {
            key: oldKey,
            keyRaw: entry.oldKeyRaw,
          });
        }
      } else if (entry.op === "put" || entry.op === "mkdir") {
        const orig = renameOrigin.get(entry.key);
        if (orig !== undefined) {
          // rename(A -> B) followed by put(B) => del(A) + put(B)!
          renameOrigin.delete(entry.key);
          peerOps.set(
            orig.key,
            makeSyntheticDelete(orig.key, orig.keyRaw, entry)
          );
        }
        peerOps.set(entry.key, entry);
      } else if (entry.op === "del" || entry.op === "rmdir") {
        const orig = renameOrigin.get(entry.key);
        if (orig !== undefined) {
          // rename(A -> B) followed by del(B) => del(A) (+ del(B) safe if B existed)
          renameOrigin.delete(entry.key);
          peerOps.set(
            orig.key,
            makeSyntheticDelete(orig.key, orig.keyRaw, entry)
          );
        }
        peerOps.set(entry.key, entry);
      }
    }

    // Merge this peer's reduced net ops into global latestRemoteOps
    for (const [k, op] of peerOps.entries()) {
      const existingMeta = latestOpPeerTime.get(k);
      if (
        !existingMeta ||
        op.mtimeSvr > existingMeta.mtimeSvr ||
        (op.mtimeSvr === existingMeta.mtimeSvr && op.seq >= existingMeta.seq)
      ) {
        latestRemoteOps.set(k, op);
        peerByKey.set(k, peerGroup.deviceId);
        latestOpPeerTime.set(k, { mtimeSvr: op.mtimeSvr, seq: op.seq });
      }
    }
  }

  return {
    fallbackToFullScan: false,
    newEntriesByPeer,
    latestRemoteOps,
    peerByKey,
    nextPeerLastSeenSeq,
    nextPeerEtags,
  };
}

export interface TurboConflictItem {
  key: string;
  remoteEntry: JournalEntry;
}

export interface TurboSyncDeltaPlan {
  remotePulls: JournalEntry[];
  remoteDeletes: JournalEntry[];
  remoteRenames: JournalEntry[];
  localUploads: string[];
  localDeletes: string[];
  localRenames: RenameHint[];
  conflicts: TurboConflictItem[];
}

/**
 * Compute exact delta actions from peer journal entries + local dirty snapshot.
 * Strictly separates remote-only, local-only, and concurrent same-key conflicts
 * (which must go to threeWayMerge instead of overwriting!).
 */
export function buildTurboDeltaPlan(
  latestRemoteOps: Map<string, JournalEntry>,
  localDirty: DirtyTrackerSnapshot,
  configDir: string
): TurboSyncDeltaPlan {
  const localDirtySet = new Set(localDirty.dirtyKeys);
  const localDeleteSet = new Set(localDirty.deletedKeys);
  const localRenameByNew = new Map<string, RenameHint>();
  const localRenameOlds = new Set<string>();
  for (const r of localDirty.renames) {
    localRenameByNew.set(r.newPath, r);
    localRenameOlds.add(r.oldPath);
  }

  const remotePulls: JournalEntry[] = [];
  const remoteDeletes: JournalEntry[] = [];
  const remoteRenames: JournalEntry[] = [];
  const conflicts: TurboConflictItem[] = [];
  const handledLocalKeys = new Set<string>();

  for (const [key, entry] of latestRemoteOps.entries()) {
    const isProtectedConfig =
      key === `${configDir}/` || key === `${configDir}/bookmarks.json`;

    const touchedLocally =
      localDirtySet.has(key) ||
      localDeleteSet.has(key) ||
      localRenameByNew.has(key) ||
      localRenameOlds.has(key);

    if (touchedLocally) {
      // Both sides modified/touched the same key concurrently -> safe conflict merge
      if (entry.op === "put" && localDirtySet.has(key)) {
        conflicts.push({ key, remoteEntry: entry });
        handledLocalKeys.add(key);
        continue;
      }
      if (entry.op === "del" && localDirtySet.has(key)) {
        // Modify beats delete: keep local upload
        continue;
      }
      if (entry.op === "put" && localDeleteSet.has(key)) {
        // Remote modified beats local delete: pull remote
        remotePulls.push(entry);
        handledLocalKeys.add(key);
        continue;
      }
      if (entry.op === "del" && localDeleteSet.has(key)) {
        handledLocalKeys.add(key);
        continue;
      }
      if (entry.op === "rename" && entry.oldKey && localRenameByNew.has(key)) {
        handledLocalKeys.add(key);
        continue;
      }
    }

    if (entry.op === "put" || entry.op === "mkdir") {
      remotePulls.push(entry);
    } else if (entry.op === "del" || entry.op === "rmdir") {
      if (!isProtectedConfig) {
        remoteDeletes.push(entry);
      }
    } else if (entry.op === "rename") {
      remoteRenames.push(entry);
    }
  }

  const localUploads = localDirty.dirtyKeys.filter(
    (k) => !handledLocalKeys.has(k)
  );
  const localDeletes = localDirty.deletedKeys.filter(
    (k) => !handledLocalKeys.has(k)
  );
  const localRenames = localDirty.renames.filter(
    (r) => !handledLocalKeys.has(r.newPath)
  );

  return {
    remotePulls,
    remoteDeletes,
    remoteRenames,
    localUploads,
    localDeletes,
    localRenames,
    conflicts,
  };
}

/**
 * Seed peerLastSeenSeq / peerEtags after a full scan so the next sync resumes in Turbo mode.
 */
export function seedStateAfterFullScan(
  state: S3JournalSyncState,
  peerObjects: { deviceId: string; seq: number; etag?: string }[],
  nowMs = Date.now()
): void {
  const nextSeq: Record<string, number> = {};
  const nextEtags: Record<string, string> = {};
  for (const p of peerObjects) {
    nextSeq[p.deviceId] = p.seq;
    if (p.etag) {
      nextEtags[p.deviceId] = normalizeEtag(p.etag);
    }
  }
  state.peerLastSeenSeq = nextSeq;
  state.peerEtags = nextEtags;
  state.lastReconcileAtMs = nowMs;
  state.initialized = true;
}

export function applyJournalEntryToEntity(entry: JournalEntry): Entity {
  return {
    key: entry.key,
    keyRaw: entry.keyRaw,
    keyEnc: entry.keyRaw,
    size: entry.size,
    sizeRaw: entry.sizeEnc,
    sizeEnc: entry.sizeEnc,
    mtimeCli: entry.mtimeCli,
    mtimeSvr: entry.mtimeSvr,
    etag: entry.etag,
    synthesizedFolder: entry.op === "mkdir" ? false : undefined,
  };
}
