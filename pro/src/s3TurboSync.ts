import type {
  ConflictActionType,
  Entity,
  RemotelySavePluginSettings,
} from "../../src/baseTypes";
import type {
  DirtyTracker,
  DirtyTrackerSnapshot,
  SyncEchoFilter,
} from "../../src/dirtyTracker";
import type { SafeWriteResult } from "../../src/editorSafeWriter";
import type { FakeFs, WriteFileConditionOptions } from "../../src/fsAll";
import type { FakeFsEncrypt } from "../../src/fsEncrypt";
import {
  type InternalDBs,
  type PrevSyncBatchMutation,
  commitPrevSyncBatchByVaultAndProfile,
  getPrevSyncMapByVaultAndProfile,
} from "../../src/localdb";
import { normalizeEtag } from "../../src/misc";
import type { Profiler } from "../../src/profiler";
import { type NativeS3Client, S3HttpError } from "../../src/s3Client";
import {
  type DeviceJournal,
  type JournalCipherCodec,
  type JournalEntry,
  type S3JournalSyncState,
  advanceJournalAfterFullScan,
  applyJournalEntryToEntity,
  buildTurboDeltaPlan,
  computeCipherFingerprint,
  evaluatePeerJournals,
  fetchPeerJournal,
  loadJournalSyncState,
  needsDailyReconcile,
  probePeerJournals,
  pushMyJournal,
  saveJournalSyncState,
  seedStateAfterFullScan,
  supportsTurboJournalRuntime,
} from "../../src/s3Journal";
import { isMergable, mergeFile } from "./conflictLogic";
import {
  clearFileContentHistoryByVaultAndProfile,
  getFileContentHistoryByVaultAndProfile,
  upsertFileContentHistoryByVaultAndProfile,
} from "./localdb";

export interface S3LikeRemoteFs extends FakeFs {
  s3Client: NativeS3Client;
  s3Config: { remotePrefix?: string; generateFolderObject?: boolean };
}

export function isS3LikeRemoteFs(fs: FakeFs): fs is S3LikeRemoteFs {
  return (
    fs.kind === "s3" &&
    typeof (fs as any).s3Client?.listObjectsV2 === "function" &&
    typeof (fs as any).s3Config === "object"
  );
}

/**
 * Shared safety fuse preventing mass accidental deletes/modifications in both
 * full-scan and Turbo sync engines.
 */
export function assertProtectModifyPercentage(
  allFilesCount: number,
  realModifyDeleteCount: number,
  protectModifyPercentage: number,
  getProtectModifyPercentageErrorStrFunc?: (
    protectModifyPercentage: number,
    realModifyDeleteCount: number,
    allFilesCount: number
  ) => string
): void {
  if (
    protectModifyPercentage >= 0 &&
    realModifyDeleteCount >= 0 &&
    allFilesCount > 0
  ) {
    if (
      protectModifyPercentage === 100 &&
      realModifyDeleteCount === allFilesCount
    ) {
      return;
    }
    if (
      realModifyDeleteCount * 100 >=
      allFilesCount * protectModifyPercentage
    ) {
      const errorStr = getProtectModifyPercentageErrorStrFunc
        ? getProtectModifyPercentageErrorStrFunc(
            protectModifyPercentage,
            realModifyDeleteCount,
            allFilesCount
          )
        : `Aborted by protection (protectModifyPercentage=${protectModifyPercentage}%): ${realModifyDeleteCount}/${allFilesCount} files would be modified/deleted`;
      throw Error(errorStr);
    }
  }
}

/**
 * Determine whether a sync error is fatal (must alert user via Notice)
 * vs transient/network (silent retry / status bar indicator only).
 */
export function isFatalSyncError(error: unknown): boolean {
  if (!error) {
    return false;
  }
  const msg = (error instanceof Error ? error.message : String(error)) ?? "";
  const lower = msg.toLowerCase();

  if (
    msg.includes("password_or_method_not_matched") ||
    msg.includes("remote_encrypted_local_no_password") ||
    msg.includes("encryption_method_not_matched") ||
    msg.includes("unknown_encryption_method") ||
    msg.includes("protectModifyPercentage") ||
    lower.includes("aborted by protection") ||
    lower.includes("invalidaccesskeyid") ||
    lower.includes("signaturedoesnotmatch") ||
    lower.includes("accessdenied") ||
    lower.includes("invalidtoken") ||
    lower.includes("bucketnotfound") ||
    lower.includes("nosuchbucket")
  ) {
    return true;
  }

  if (error instanceof S3HttpError) {
    if (error.status === 401 || error.status === 403 || error.status === 404) {
      if (error.code === "RequestTimeTooSkewed") {
        return false;
      }
      return true;
    }
    return false;
  }

  // Network offline, DNS, timeout, 429, 5xx are all transient
  return false;
}

export type SafeWriteFileFn = (
  path: string,
  content: ArrayBuffer,
  mtime: number | undefined,
  remoteDeviceId: string,
  options?: { isLocalModified?: boolean }
) => Promise<SafeWriteResult>;

export interface TurboSyncOptions {
  dirtyTracker?: DirtyTracker;
  echoFilter?: SyncEchoFilter;
  forceFullReconcile?: boolean;
  safeWriteFile?: SafeWriteFileFn;
  onDeferredRetry?: () => void;
  onSyncSummary?: (summary: {
    mode: "turbo" | "turbo_noop" | "full_scan";
    pulled: number;
    pushed: number;
    deleted: number;
    renamed: number;
    conflicts: number;
    deferred?: number;
  }) => void;
}

export interface TurboSyncAttemptResult {
  executed: boolean;
  noChange?: boolean;
  reason?:
    | "disabled"
    | "reconcile_needed"
    | "window_overflow"
    | "cipher_mismatch";
  pulled?: number;
  pushed?: number;
  deleted?: number;
  renamed?: number;
  conflicts?: number;
  deferred?: number;
}

function makeJournalCodec(fsEncrypt: FakeFsEncrypt): JournalCipherCodec {
  const isEncrypted = !fsEncrypt.isPasswordEmpty();
  return {
    isEncrypted,
    encrypt: (plain) => fsEncrypt._encryptContent(plain, false),
    decrypt: (cipher) => fsEncrypt._decryptContent(cipher),
  };
}

/**
 * Called after a successful full scan:
 * 1. Advances our own device journal if the full scan pushed/deleted anything on S3
 *    (so peers see the changes in 1 RTT instead of waiting up to 24h).
 * 2. Seeds peer cursors from _rs_meta/devices/.
 * 3. Conditionally acknowledges ONLY the pre-scan dirty snapshot (preserving edits made during the scan!).
 */
export async function seedTurboJournalAfterFullScan(
  fsRemote: S3LikeRemoteFs,
  fsEncrypt: FakeFsEncrypt,
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string,
  settings: RemotelySavePluginSettings,
  dirtyTracker?: DirtyTracker,
  preScanDirtySnapshot?: DirtyTrackerSnapshot,
  fullScanRemoteMutations: Omit<JournalEntry, "seq">[] = []
): Promise<void> {
  if (!supportsTurboJournalRuntime()) {
    return;
  }

  const remotePrefix = fsRemote.s3Config.remotePrefix ?? "";
  const cipherFingerprint = await computeCipherFingerprint(
    settings.password ?? "",
    settings.encryptionMethod ?? "rclone-base64"
  );
  const state = await loadJournalSyncState(
    db,
    vaultRandomID,
    profileID,
    cipherFingerprint
  );
  const codec = makeJournalCodec(fsEncrypt);

  // Protocol invariant: full-scan S3 mutations must advance our own journal
  if (fullScanRemoteMutations.length > 0) {
    await advanceJournalAfterFullScan(
      fsRemote.s3Client,
      remotePrefix,
      state,
      fullScanRemoteMutations,
      codec
    );
  }

  // List only _rs_meta/devices/ (1 RTT, ~1.2 KB)
  const probe = await probePeerJournals(fsRemote.s3Client, remotePrefix, {
    ...state,
    peerEtags: {}, // inspect all peers on reconcile seed
  });

  const peerSeeds: { deviceId: string; seq: number; etag?: string }[] = [];
  for (const peer of probe.changedPeers) {
    try {
      const fetched = await fetchPeerJournal(
        fsRemote.s3Client,
        peer.obj.key,
        undefined,
        codec
      );
      if (
        fetched.journal &&
        fetched.journal.cipherFingerprint === cipherFingerprint
      ) {
        peerSeeds.push({
          deviceId: peer.deviceId,
          seq: fetched.journal.seq,
          etag: fetched.etag ?? normalizeEtag(peer.obj.etag),
        });
      }
    } catch {
      // Skip unreadable peer journal during seed; will re-attempt later
    }
  }

  seedStateAfterFullScan(state, peerSeeds, Date.now());
  await saveJournalSyncState(db, vaultRandomID, profileID, state);

  // MVCC compare-and-ack: clear only what was already captured before full scan started
  if (dirtyTracker) {
    if (preScanDirtySnapshot) {
      dirtyTracker.acknowledgeSnapshot(preScanDirtySnapshot);
    } else {
      dirtyTracker.clear();
    }
  }
}

export async function tryTurboSyncS3(params: {
  fsLocal: FakeFs;
  fsRemote: FakeFs;
  fsEncrypt: FakeFsEncrypt;
  db: InternalDBs;
  vaultRandomID: string;
  profileID: string;
  configDir: string;
  settings: RemotelySavePluginSettings;
  profiler?: Profiler;
  turboOptions: TurboSyncOptions;
  getProtectModifyPercentageErrorStrFunc?: (
    protectModifyPercentage: number,
    realModifyDeleteCount: number,
    allFilesCount: number
  ) => string;
  isSkipped: (key: string) => boolean;
  runDualLane: <T>(
    items: T[],
    getSize: (item: T) => number,
    worker: (item: T) => Promise<void>
  ) => Promise<Error[]>;
}): Promise<TurboSyncAttemptResult> {
  const {
    fsLocal,
    fsRemote,
    fsEncrypt,
    db,
    vaultRandomID,
    profileID,
    configDir,
    settings,
    profiler,
    turboOptions,
    getProtectModifyPercentageErrorStrFunc,
    isSkipped,
    runDualLane,
  } = params;

  if (
    settings.serviceType !== "s3" ||
    settings.s3.syncEngineMode !== "turbo" ||
    (settings.syncDirection ?? "bidirectional") !== "bidirectional" ||
    turboOptions.forceFullReconcile ||
    !turboOptions.dirtyTracker ||
    !isS3LikeRemoteFs(fsRemote) ||
    !supportsTurboJournalRuntime()
  ) {
    return { executed: false, reason: "disabled" };
  }

  const dirtyTracker = turboOptions.dirtyTracker;
  const echoFilter = turboOptions.echoFilter;
  const remotePrefix = fsRemote.s3Config.remotePrefix ?? "";
  const conflictAction: ConflictActionType =
    settings.conflictAction ?? "keep_newer";
  const skipSizeLargerThan = settings.skipSizeLargerThan ?? -1;
  const enableConditionalPut = settings.s3.enableConditionalPut ?? false;
  const generateFolderObject = settings.s3.generateFolderObject ?? false;
  const codec = makeJournalCodec(fsEncrypt);

  const cipherFingerprint = await computeCipherFingerprint(
    settings.password ?? "",
    settings.encryptionMethod ?? "rclone-base64"
  );
  const state: S3JournalSyncState = await loadJournalSyncState(
    db,
    vaultRandomID,
    profileID,
    cipherFingerprint
  );

  if (needsDailyReconcile(state)) {
    return { executed: false, reason: "reconcile_needed" };
  }

  // 1 RTT peer probe in parallel with in-memory prevSyncMap load
  const [probe, prevSyncMap] = await Promise.all([
    probePeerJournals(fsRemote.s3Client, remotePrefix, state),
    getPrevSyncMapByVaultAndProfile(db, vaultRandomID, profileID),
  ]);
  profiler?.insert(
    `turbo probe: ${probe.changedPeers.length} changed peers, ${dirtyTracker.pendingCount()} dirty local`
  );

  if (probe.changedPeers.length === 0 && dirtyTracker.isEmpty()) {
    turboOptions.onSyncSummary?.({
      mode: "turbo_noop",
      pulled: 0,
      pushed: 0,
      deleted: 0,
      renamed: 0,
      conflicts: 0,
      deferred: 0,
    });
    return {
      executed: true,
      noChange: true,
      pulled: 0,
      pushed: 0,
      deleted: 0,
      renamed: 0,
      conflicts: 0,
      deferred: 0,
    };
  }

  // Fetch only changed peer journals with If-None-Match.
  // If decryption/decode fails (e.g. password changed on another device), fall back
  // cleanly to full scan so isPasswordOk() surfaces the canonical fatal error.
  const fetchedPeers: {
    deviceId: string;
    journal: DeviceJournal;
    etag?: string;
  }[] = [];
  const nextEtagsFromProbe: Record<string, string> = { ...state.peerEtags };
  let peerDecodeFailed = false;

  await Promise.all(
    probe.changedPeers.map(async (peer) => {
      const prevEtag = state.peerEtags[peer.deviceId];
      try {
        const fetched = await fetchPeerJournal(
          fsRemote.s3Client,
          peer.obj.key,
          prevEtag,
          codec
        );
        if (fetched.notModified || !fetched.journal) {
          if (fetched.etag) {
            nextEtagsFromProbe[peer.deviceId] = normalizeEtag(fetched.etag);
          }
          return;
        }
        fetchedPeers.push({
          deviceId: peer.deviceId,
          journal: fetched.journal,
          etag: fetched.etag ?? normalizeEtag(peer.obj.etag),
        });
      } catch (err) {
        if (err instanceof S3HttpError) {
          throw err;
        }
        // Decryption / gunzip / schema mismatch -> fall back to full scan + isPasswordOk()
        peerDecodeFailed = true;
      }
    })
  );

  if (peerDecodeFailed) {
    return {
      executed: false,
      reason: "cipher_mismatch",
    };
  }

  const evalRes = evaluatePeerJournals(fetchedPeers, state);
  if (evalRes.fallbackToFullScan) {
    return {
      executed: false,
      reason: evalRes.reason ?? "window_overflow",
    };
  }
  const peerByKey = evalRes.peerByKey;

  const localDirtySnapshot = dirtyTracker.snapshot();
  const plan = buildTurboDeltaPlan(
    evalRes.latestRemoteOps,
    localDirtySnapshot,
    configDir
  );

  // Enforce shared protectModifyPercentage fuse before executing any deletions
  const totalDeleteCount =
    plan.remoteDeletes.filter((e) => !isSkipped(e.key)).length +
    plan.localDeletes.filter((k) => !isSkipped(k)).length;
  const knownFileCount = Math.max(
    prevSyncMap.size,
    totalDeleteCount + plan.localUploads.length + plan.remotePulls.length
  );
  if (totalDeleteCount > 0 && prevSyncMap.size > 0) {
    assertProtectModifyPercentage(
      knownFileCount,
      totalDeleteCount,
      settings.protectModifyPercentage ?? 50,
      getProtectModifyPercentageErrorStrFunc
    );
  }

  // Seed FakeFsEncrypt name caches without scanning bucket!
  fsEncrypt.setPrevSyncHint(Array.from(prevSyncMap.values()));
  for (const e of [
    ...plan.remotePulls,
    ...plan.remoteDeletes,
    ...plan.remoteRenames,
    ...plan.conflicts.map((c) => c.remoteEntry),
  ]) {
    if (e.key && e.keyRaw) {
      fsEncrypt.cacheMapOrigToEnc[e.key] = e.keyRaw;
      fsEncrypt.cacheMapEncToOrig.set(e.keyRaw, e.key);
    }
    if (e.oldKey && e.oldKeyRaw) {
      fsEncrypt.cacheMapOrigToEnc[e.oldKey] = e.oldKeyRaw;
      fsEncrypt.cacheMapEncToOrig.set(e.oldKeyRaw, e.oldKey);
    }
  }
  fsEncrypt.hasCacheMap = true;

  const prevSyncBatch: PrevSyncBatchMutation = { upserts: [], deletes: [] };
  const myNewJournalOps: Omit<JournalEntry, "seq">[] = [];
  const ackDirtyKeys: string[] = [];
  const ackDeletedKeys: string[] = [];
  const ackRenameNewPaths: string[] = [];
  const deferredPeers = new Set<string>();
  const failedPeers = new Set<string>();
  const errors: Error[] = [];

  let pulled = 0;
  let pushed = 0;
  let deleted = 0;
  let renamed = 0;
  let conflicts = 0;
  let deferred = 0;

  // Helper: upload merged markdown content back to S3 & record in our journal in the same pass
  const pushMergedMarkdown = async (
    key: string,
    mergedContent: ArrayBuffer
  ): Promise<void> => {
    const now = Date.now();
    const ent = await fsEncrypt.writeFile(key, mergedContent, now, now);
    const normalizedEnt: Entity = {
      ...ent,
      size: mergedContent.byteLength,
      mtimeCli: Math.floor(now / 1000) * 1000,
      mtimeSvr: ent.mtimeSvr ?? now,
    };
    prevSyncBatch.upserts.push(normalizedEnt);
    if (conflictAction === "smart_conflict" && isMergable(normalizedEnt)) {
      await upsertFileContentHistoryByVaultAndProfile(
        db,
        vaultRandomID,
        profileID,
        normalizedEnt,
        mergedContent
      );
    }
    myNewJournalOps.push({
      op: "put",
      key,
      keyRaw: ent.keyRaw,
      size: mergedContent.byteLength,
      sizeEnc: ent.sizeEnc ?? ent.sizeRaw,
      mtimeCli: normalizedEnt.mtimeCli ?? now,
      mtimeSvr: normalizedEnt.mtimeSvr ?? now,
      etag: ent.etag,
    });
  };

  // Step 1: Remote mkdirs FIRST (shallowest-to-deepest) so parent directories exist
  // before remote renames and file pulls!
  const remoteMkdirs = plan.remotePulls
    .filter(
      (e) => !isSkipped(e.key) && (e.op === "mkdir" || e.key.endsWith("/"))
    )
    .sort((a, b) => a.key.length - b.key.length);
  for (const entry of remoteMkdirs) {
    try {
      echoFilter?.expectMkdir(entry.key);
      await fsLocal.mkdir(entry.key);
      prevSyncBatch.upserts.push(applyJournalEntryToEntity(entry));
      pulled += 1;
    } catch (err: any) {
      const peerId = peerByKey.get(entry.key);
      if (peerId) failedPeers.add(peerId);
      errors.push(
        new Error(`remote mkdir ${entry.key}: ${err?.message ?? err}`)
      );
    }
  }

  // Step 2: Remote renames (zero-egress local vault.adapter.rename!)
  const pullsFallbackFromRename: JournalEntry[] = [];
  for (const entry of plan.remoteRenames) {
    if (isSkipped(entry.key)) {
      continue;
    }
    if (!entry.oldKey) {
      pullsFallbackFromRename.push(entry);
      continue;
    }
    try {
      echoFilter?.expectRename(entry.oldKey, entry.key);
      await fsLocal.rename(entry.oldKey, entry.key);
      prevSyncBatch.deletes.push(entry.oldKey);
      prevSyncBatch.upserts.push(applyJournalEntryToEntity(entry));
      renamed += 1;
    } catch {
      // Source missing locally -> fall back to pulling target
      pullsFallbackFromRename.push(entry);
    }
  }

  // Step 3: Remote deletes (deepest-to-shallowest so files delete before folders)
  const remoteDeletesSorted = plan.remoteDeletes
    .filter((e) => !isSkipped(e.key))
    .sort((a, b) => b.key.length - a.key.length);
  for (const entry of remoteDeletesSorted) {
    try {
      echoFilter?.expectDelete(entry.key);
      await fsLocal.rm(entry.key);
      prevSyncBatch.deletes.push(entry.key);
      if (conflictAction === "smart_conflict") {
        await clearFileContentHistoryByVaultAndProfile(
          db,
          vaultRandomID,
          profileID,
          entry.key
        );
      }
      deleted += 1;
    } catch (err: any) {
      // Ignore already-deleted locally
      const msg = String(err?.message ?? err).toLowerCase();
      if (msg.includes("enoent") || msg.includes("not exist")) {
        prevSyncBatch.deletes.push(entry.key);
      } else {
        const peerId = peerByKey.get(entry.key);
        if (peerId) failedPeers.add(peerId);
        errors.push(
          new Error(`remote delete ${entry.key}: ${err?.message ?? err}`)
        );
      }
    }
  }

  // Step 4: Remote file pulls (dual-lane!) via unified safeWriteFile pipeline
  const filePulls = [
    ...plan.remotePulls.filter((e) => e.op !== "mkdir" && !e.key.endsWith("/")),
    ...pullsFallbackFromRename,
  ].filter((e) => !isSkipped(e.key));

  if (filePulls.length > 0) {
    const pullErrs = await runDualLane(
      filePulls,
      (e) => e.sizeEnc || e.size || 0,
      async (entry) => {
        const remoteDeviceId = peerByKey.get(entry.key) ?? "remote";
        try {
          const content = await fsEncrypt.readFile(entry.key);
          const mtime = entry.mtimeCli || entry.mtimeSvr || Date.now();
          if (turboOptions.safeWriteFile) {
            const writeRes = await turboOptions.safeWriteFile(
              entry.key,
              content,
              mtime,
              remoteDeviceId,
              { isLocalModified: false }
            );
            if (writeRes.status === "deferred") {
              deferred += 1;
              if (peerByKey.has(entry.key)) {
                deferredPeers.add(remoteDeviceId);
              }
              return;
            }
            if (writeRes.status === "merged" && writeRes.mergedContent) {
              // Local unsaved typing merged with remote -> push merged content right back!
              await pushMergedMarkdown(entry.key, writeRes.mergedContent);
              pulled += 1;
              pushed += 1;
              return;
            }
            if (
              writeRes.status === "written" ||
              writeRes.status === "unchanged"
            ) {
              prevSyncBatch.upserts.push(applyJournalEntryToEntity(entry));
            }
            if (writeRes.status === "conflict_saved") {
              conflicts += 1;
              return;
            }
          } else {
            echoFilter?.expectWrite(entry.key, mtime, content.byteLength);
            await fsLocal.writeFile(entry.key, content, mtime, mtime);
            prevSyncBatch.upserts.push(applyJournalEntryToEntity(entry));
          }
          if (conflictAction === "smart_conflict") {
            const ent = applyJournalEntryToEntity(entry);
            if (isMergable(ent)) {
              await upsertFileContentHistoryByVaultAndProfile(
                db,
                vaultRandomID,
                profileID,
                ent,
                content
              );
            }
          }
          pulled += 1;
        } catch (err) {
          if (peerByKey.has(entry.key)) {
            failedPeers.add(remoteDeviceId);
          }
          throw err;
        }
      }
    );
    errors.push(...pullErrs);
  }

  // Step 5: Local renames (zero-egress S3 CopyObject + rmBatch!)
  const extraUploadsFromFailedRename: string[] = [];
  const extraDeletesFromFailedRename: string[] = [];
  const oldKeysToDeleteBatch: string[] = [];
  for (const rHint of plan.localRenames) {
    if (isSkipped(rHint.newPath) || isSkipped(rHint.oldPath)) {
      ackRenameNewPaths.push(rHint.newPath);
      continue;
    }
    const prevOld = prevSyncMap.get(rHint.oldPath);
    const canCopyServerSide =
      prevOld !== undefined &&
      prevOld.keyRaw !== undefined &&
      fsEncrypt.supportsCopyObject() &&
      !rHint.oldPath.endsWith("/") &&
      !rHint.newPath.endsWith("/") &&
      (rHint.size === undefined ||
        prevOld.size === undefined ||
        rHint.size === prevOld.size);

    if (canCopyServerSide) {
      try {
        const copied = await fsEncrypt.copyObject(
          rHint.oldPath,
          rHint.newPath,
          rHint.mtime ?? prevOld.mtimeCli,
          prevOld.ctimeCli
        );
        const finalEntity: Entity = {
          ...prevOld,
          key: rHint.newPath,
          keyRaw: copied.keyRaw,
          keyEnc: copied.keyRaw,
          mtimeCli: rHint.mtime ?? prevOld.mtimeCli,
          mtimeSvr: copied.mtimeSvr ?? Date.now(),
          etag: copied.etag,
        };
        prevSyncBatch.deletes.push(rHint.oldPath);
        prevSyncBatch.upserts.push(finalEntity);
        oldKeysToDeleteBatch.push(rHint.oldPath);
        myNewJournalOps.push({
          op: "rename",
          key: rHint.newPath,
          keyRaw: copied.keyRaw,
          oldKey: rHint.oldPath,
          oldKeyRaw: prevOld.keyRaw,
          size: finalEntity.size ?? 0,
          sizeEnc: finalEntity.sizeEnc ?? finalEntity.sizeRaw ?? 0,
          mtimeCli: finalEntity.mtimeCli ?? Date.now(),
          mtimeSvr: finalEntity.mtimeSvr ?? Date.now(),
          etag: copied.etag,
        });
        ackRenameNewPaths.push(rHint.newPath);
        renamed += 1;
        continue;
      } catch {
        // Fall back to standard upload + delete
      }
    }
    extraUploadsFromFailedRename.push(rHint.newPath);
    if (prevOld !== undefined) {
      extraDeletesFromFailedRename.push(rHint.oldPath);
    }
    ackRenameNewPaths.push(rHint.newPath);
  }

  // Step 6: Local deletes (+ copied rename old keys) via rmBatch!
  const remoteDeleteKeys = Array.from(
    new Set([
      ...plan.localDeletes.filter((k) => !isSkipped(k)),
      ...extraDeletesFromFailedRename.filter((k) => !isSkipped(k)),
      ...oldKeysToDeleteBatch,
    ])
  );
  if (remoteDeleteKeys.length > 0) {
    // When generateFolderObject is false, folder objects don't exist in S3;
    // still emit rmdir to our journal and clear prevSync without wasting S3 DELETE calls.
    const virtualFolderDeletes: string[] = [];
    const realCandidates: string[] = [];
    for (const k of remoteDeleteKeys) {
      if (k.endsWith("/") && !generateFolderObject) {
        virtualFolderDeletes.push(k);
      } else {
        realCandidates.push(k);
      }
    }

    for (const vf of virtualFolderDeletes) {
      const rawKey = fsEncrypt.cacheMapOrigToEnc[vf] ?? vf;
      prevSyncBatch.deletes.push(vf);
      myNewJournalOps.push({
        op: "rmdir",
        key: vf,
        keyRaw: rawKey,
        size: 0,
        sizeEnc: 0,
        mtimeCli: Date.now(),
        mtimeSvr: Date.now(),
      });
      if (plan.localDeletes.includes(vf)) {
        ackDeletedKeys.push(vf);
      }
      deleted += 1;
    }

    const deletableKeys = realCandidates.filter(
      (k) => fsEncrypt.cacheMapOrigToEnc[k] !== undefined
    );
    const missingRemoteKeys = realCandidates.filter(
      (k) => fsEncrypt.cacheMapOrigToEnc[k] === undefined
    );
    for (const mk of missingRemoteKeys) {
      prevSyncBatch.deletes.push(mk);
      if (plan.localDeletes.includes(mk)) {
        ackDeletedKeys.push(mk);
      }
    }

    if (deletableKeys.length > 0) {
      const delFailedSet = new Set<string>();
      if (fsEncrypt.supportsRmBatch() && deletableKeys.length >= 2) {
        const res = await fsEncrypt.rmBatch(deletableKeys);
        for (const errItem of res.errors) {
          delFailedSet.add(errItem.key);
          errors.push(
            new Error(`remote rmBatch ${errItem.key}: ${errItem.message}`)
          );
        }
      } else {
        for (const dk of deletableKeys) {
          try {
            await fsEncrypt.rm(dk);
          } catch (err: any) {
            delFailedSet.add(dk);
            errors.push(new Error(`remote rm ${dk}: ${err?.message ?? err}`));
          }
        }
      }

      for (const dk of deletableKeys) {
        if (delFailedSet.has(dk)) {
          continue;
        }
        const rawKey = fsEncrypt.cacheMapOrigToEnc[dk] ?? dk;
        const isOldKeyFromRename = oldKeysToDeleteBatch.includes(dk);
        if (!isOldKeyFromRename) {
          prevSyncBatch.deletes.push(dk);
          myNewJournalOps.push({
            op: dk.endsWith("/") ? "rmdir" : "del",
            key: dk,
            keyRaw: rawKey,
            size: 0,
            sizeEnc: 0,
            mtimeCli: Date.now(),
            mtimeSvr: Date.now(),
          });
          if (conflictAction === "smart_conflict") {
            await clearFileContentHistoryByVaultAndProfile(
              db,
              vaultRandomID,
              profileID,
              dk
            );
          }
          deleted += 1;
        }
        if (plan.localDeletes.includes(dk)) {
          ackDeletedKeys.push(dk);
        }
      }
    }
  }

  // Step 7: Local uploads (dual-lane!)
  // Conditional PUT 412 conflicts are routed cleanly into Step 8 conflict resolution!
  const preconditionConflicts: { key: string; remoteEntry: JournalEntry }[] =
    [];
  const uploadKeys = Array.from(
    new Set([...plan.localUploads, ...extraUploadsFromFailedRename])
  ).filter((k) => !isSkipped(k));

  if (uploadKeys.length > 0) {
    const uploadErrs = await runDualLane(
      uploadKeys,
      (k) => prevSyncMap.get(k)?.size ?? 0,
      async (key) => {
        let localStat: Entity;
        try {
          localStat = await fsLocal.stat(key);
        } catch {
          // File was deleted between event and flush; ignore & ack
          ackDirtyKeys.push(key);
          return;
        }
        if (
          skipSizeLargerThan > 0 &&
          (localStat.sizeRaw ?? 0) > skipSizeLargerThan
        ) {
          ackDirtyKeys.push(key);
          return;
        }

        if (key.endsWith("/") || localStat.key?.endsWith("/")) {
          const folderKey = key.endsWith("/") ? key : `${key}/`;
          const ent = await fsEncrypt.mkdir(
            folderKey,
            localStat.mtimeCli,
            localStat.ctimeCli
          );
          const mtime = ent.mtimeSvr ?? Date.now();
          prevSyncBatch.upserts.push({
            ...ent,
            key: folderKey,
            mtimeCli: localStat.mtimeCli ?? mtime,
          });
          myNewJournalOps.push({
            op: "mkdir",
            key: folderKey,
            keyRaw: ent.keyRaw,
            size: 0,
            sizeEnc: 0,
            mtimeCli: localStat.mtimeCli ?? mtime,
            mtimeSvr: mtime,
            etag: ent.etag,
          });
          ackDirtyKeys.push(key);
          pushed += 1;
          return;
        }

        const content = await fsLocal.readFile(key);
        const mtimeCli = localStat.mtimeCli ?? Date.now();
        const ctimeCli = localStat.ctimeCli ?? mtimeCli;
        const prev = prevSyncMap.get(key);
        const writeOpts: WriteFileConditionOptions = {};
        if (conflictAction !== "smart_conflict") {
          writeOpts.transferContent = true;
        }
        if (enableConditionalPut && prev?.etag) {
          writeOpts.ifMatch = prev.etag;
        }

        let ent: Entity;
        try {
          ent = await fsEncrypt.writeFile(
            key,
            content,
            mtimeCli,
            ctimeCli,
            writeOpts
          );
        } catch (err) {
          // Conditional PUT 412 -> never overwrite; route into unified safe conflict merge!
          if (err instanceof S3HttpError && err.status === 412) {
            const rawKey =
              fsEncrypt.cacheMapOrigToEnc[key] ?? prev?.keyRaw ?? key;
            preconditionConflicts.push({
              key,
              remoteEntry: {
                seq: 0,
                op: "put",
                key,
                keyRaw: rawKey,
                size: prev?.size ?? 0,
                sizeEnc: prev?.sizeEnc ?? 0,
                mtimeCli: Date.now(),
                mtimeSvr: Date.now(),
              },
            });
            return;
          }
          throw err;
        }

        const normalizedEnt: Entity = {
          ...ent,
          size: localStat.size ?? content.byteLength,
          mtimeCli: Math.floor(mtimeCli / 1000) * 1000,
          mtimeSvr: ent.mtimeSvr ?? Date.now(),
        };
        prevSyncBatch.upserts.push(normalizedEnt);
        if (conflictAction === "smart_conflict" && isMergable(normalizedEnt)) {
          await upsertFileContentHistoryByVaultAndProfile(
            db,
            vaultRandomID,
            profileID,
            normalizedEnt,
            content
          );
        }
        myNewJournalOps.push({
          op: "put",
          key,
          keyRaw: ent.keyRaw,
          size: normalizedEnt.size ?? content.byteLength,
          sizeEnc: ent.sizeEnc ?? ent.sizeRaw,
          mtimeCli: normalizedEnt.mtimeCli ?? Date.now(),
          mtimeSvr: normalizedEnt.mtimeSvr ?? Date.now(),
          etag: ent.etag,
        });
        ackDirtyKeys.push(key);
        pushed += 1;
      }
    );
    errors.push(...uploadErrs);
  }

  // Step 8: Concurrent same-key conflicts (journal conflicts + 412 conflicts)
  // Routes markdown through the EXACT SAME ActiveEditorSafeWriter pipeline as Step 4:
  // never interrupts typing, never jumps cursor, never injects `<<<<<<<` into live notes.
  const allConflicts = [...plan.conflicts, ...preconditionConflicts];
  for (const conflict of allConflicts) {
    const key = conflict.key;
    if (isSkipped(key)) {
      ackDirtyKeys.push(key);
      continue;
    }
    const remoteDeviceId = peerByKey.get(key) ?? "remote";
    try {
      const remoteEnt = applyJournalEntryToEntity(conflict.remoteEntry);
      if (isMergable(remoteEnt)) {
        if (turboOptions.safeWriteFile) {
          const remoteContent = await fsEncrypt.readFile(key);
          const mtime =
            conflict.remoteEntry.mtimeCli ||
            conflict.remoteEntry.mtimeSvr ||
            Date.now();
          const res = await turboOptions.safeWriteFile(
            key,
            remoteContent,
            mtime,
            remoteDeviceId,
            { isLocalModified: true }
          );
          if (res.status === "deferred") {
            deferred += 1;
            if (peerByKey.has(key)) {
              deferredPeers.add(remoteDeviceId);
            }
            // Do NOT ack dirty key — retry once typing pauses
            continue;
          }
          if (res.status === "merged" && res.mergedContent) {
            await pushMergedMarkdown(key, res.mergedContent);
            ackDirtyKeys.push(key);
            conflicts += 1;
            pushed += 1;
            continue;
          }
          if (res.status === "written" || res.status === "unchanged") {
            prevSyncBatch.upserts.push(remoteEnt);
            ackDirtyKeys.push(key);
            conflicts += 1;
            continue;
          }
          if (res.status === "conflict_saved") {
            // Hard same-line conflict: live note intact + silent sibling created.
            // Ack current dirty rev so we don't blindly overwrite remote on next pass;
            // next user edit after reviewing the sibling will push normally.
            ackDirtyKeys.push(key);
            conflicts += 1;
          }
        } else {
          // Headless fallback (e.g. unit tests without editor bridge)
          const origContent = await getFileContentHistoryByVaultAndProfile(
            db,
            vaultRandomID,
            profileID,
            remoteEnt
          );
          const { entity, content } = await mergeFile(
            key,
            fsLocal,
            fsEncrypt,
            origContent
          );
          echoFilter?.expectWrite(
            key,
            entity.mtimeCli ?? Date.now(),
            content.byteLength
          );
          prevSyncBatch.upserts.push(entity);
          if (conflictAction === "smart_conflict") {
            await upsertFileContentHistoryByVaultAndProfile(
              db,
              vaultRandomID,
              profileID,
              entity,
              content
            );
          }
          myNewJournalOps.push({
            op: "put",
            key,
            keyRaw: entity.keyRaw,
            size: content.byteLength,
            sizeEnc: entity.sizeEnc ?? entity.sizeRaw,
            mtimeCli: entity.mtimeCli ?? Date.now(),
            mtimeSvr: entity.mtimeSvr ?? Date.now(),
            etag: entity.etag,
          });
          ackDirtyKeys.push(key);
          conflicts += 1;
        }
      } else {
        // Non-markdown conflict: keep newer without dropping data
        const localStat = await fsLocal.stat(key);
        const localMtime = localStat.mtimeCli ?? 0;
        const remoteMtime =
          conflict.remoteEntry.mtimeCli ?? conflict.remoteEntry.mtimeSvr ?? 0;
        if (localMtime >= remoteMtime) {
          const content = await fsLocal.readFile(key);
          const ent = await fsEncrypt.writeFile(
            key,
            content,
            localMtime || Date.now(),
            localStat.ctimeCli ?? (localMtime || Date.now())
          );
          prevSyncBatch.upserts.push(ent);
          myNewJournalOps.push({
            op: "put",
            key,
            keyRaw: ent.keyRaw,
            size: content.byteLength,
            sizeEnc: ent.sizeEnc ?? ent.sizeRaw,
            mtimeCli: ent.mtimeCli ?? Date.now(),
            mtimeSvr: ent.mtimeSvr ?? Date.now(),
            etag: ent.etag,
          });
        } else {
          const content = await fsEncrypt.readFile(key);
          echoFilter?.expectWrite(key, remoteMtime, content.byteLength);
          await fsLocal.writeFile(key, content, remoteMtime, remoteMtime);
          prevSyncBatch.upserts.push(remoteEnt);
        }
        ackDirtyKeys.push(key);
        conflicts += 1;
      }
    } catch (err: any) {
      if (peerByKey.has(key)) {
        failedPeers.add(remoteDeviceId);
      }
      errors.push(new Error(`conflict ${key}: ${err?.message ?? err}`));
    }
  }

  // Push our own gzipped(+encrypted) ring-buffer journal (0 GETs needed!)
  if (myNewJournalOps.length > 0) {
    await pushMyJournal(
      fsRemote.s3Client,
      remotePrefix,
      state,
      myNewJournalOps,
      codec
    );
  }

  // Single native IDB transaction for all prevSync updates
  await commitPrevSyncBatchByVaultAndProfile(
    db,
    vaultRandomID,
    profileID,
    prevSyncBatch
  );

  // Advance cursors ONLY for peers that had neither errors nor deferred active-editor writes!
  const nextSeq = { ...state.peerLastSeenSeq };
  const nextEtags = { ...nextEtagsFromProbe };
  for (const [peerId, seq] of Object.entries(evalRes.nextPeerLastSeenSeq)) {
    if (!deferredPeers.has(peerId) && !failedPeers.has(peerId)) {
      nextSeq[peerId] = seq;
      if (evalRes.nextPeerEtags[peerId]) {
        nextEtags[peerId] = evalRes.nextPeerEtags[peerId];
      }
    }
  }
  state.peerLastSeenSeq = nextSeq;
  state.peerEtags = nextEtags;
  await saveJournalSyncState(db, vaultRandomID, profileID, state);

  // MVCC compare-and-ack: concurrent edits made while sync was in flight survive!
  dirtyTracker.acknowledge({
    dirtyKeys: ackDirtyKeys,
    deletedKeys: ackDeletedKeys,
    renameNewPaths: ackRenameNewPaths,
    expectedSnapshot: localDirtySnapshot,
  });

  if (deferred > 0) {
    turboOptions.onDeferredRetry?.();
  }

  if (errors.length > 0) {
    throw errors[0];
  }

  turboOptions.onSyncSummary?.({
    mode: "turbo",
    pulled,
    pushed,
    deleted,
    renamed,
    conflicts,
    deferred,
  });

  return {
    executed: true,
    noChange: false,
    pulled,
    pushed,
    deleted,
    renamed,
    conflicts,
    deferred,
  };
}
