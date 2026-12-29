import type { InternalDBs } from "./localdb";

export interface RenameHint {
  oldPath: string;
  newPath: string;
  mtime?: number;
  size?: number;
  ts: number;
  rev?: number;
}

export interface DirtyTrackerSnapshot {
  dirtyKeys: string[];
  deletedKeys: string[];
  renames: RenameHint[];
  dirtyRevs?: Record<string, number>;
  deletedRevs?: Record<string, number>;
}

const getStorageKey = (vaultRandomID: string, profileID: string) =>
  `${vaultRandomID}\t${profileID}\tdirty_queue`;

/**
 * Normalize a vault path so folder keys always carry a trailing "/".
 */
export function toCanonicalVaultPath(path: string, isFolder: boolean): string {
  if (!path || path === "/") {
    return "";
  }
  const clean = path.startsWith("/") ? path.slice(1) : path;
  if (isFolder) {
    return clean.endsWith("/") ? clean : `${clean}/`;
  }
  return clean;
}

/**
 * State-based echo filter to distinguish sync-initiated local filesystem operations
 * from genuine user edits — without a blind time window that could drop real edits.
 *
 * - Writes match on (mtimeSec, size): if a user modifies the file 100ms after a remote
 *   pull, the stat no longer matches and the user edit is immediately allowed through.
 * - Renames, deletes, and folder creations consume exact one-shot expectations.
 * - A generous GC TTL only cleans up entries if Obsidian never emits an event.
 */
export class SyncEchoFilter {
  private readonly gcTtlMs: number;
  private readonly nowFn: () => number;

  private expectedWrites = new Map<
    string,
    { mtimeSec?: number; size?: number; expiresAt: number }
  >();
  private expectedDeletes = new Map<string, { expiresAt: number }>();
  private expectedMkdirs = new Map<string, { expiresAt: number }>();
  private expectedRenames = new Map<
    string,
    { oldPath: string; newPath: string; expiresAt: number }
  >();

  constructor(options?: { gcTtlMs?: number; now?: () => number }) {
    this.gcTtlMs = options?.gcTtlMs ?? 30_000;
    this.nowFn = options?.now ?? (() => Date.now());
  }

  expectWrite(path: string, mtimeMs?: number, size?: number): void {
    const mtimeSec =
      mtimeMs !== undefined && mtimeMs > 0
        ? Math.floor(mtimeMs / 1000)
        : undefined;
    this.expectedWrites.set(path, {
      mtimeSec,
      size,
      expiresAt: this.nowFn() + this.gcTtlMs,
    });
  }

  expectDelete(path: string): void {
    this.expectedDeletes.set(path, {
      expiresAt: this.nowFn() + this.gcTtlMs,
    });
  }

  expectMkdir(folderPath: string): void {
    const canonical = toCanonicalVaultPath(folderPath, true);
    if (!canonical) {
      return;
    }
    this.expectedMkdirs.set(canonical, {
      expiresAt: this.nowFn() + this.gcTtlMs,
    });
  }

  expectRename(oldPath: string, newPath: string): void {
    this.expectedRenames.set(`${oldPath}\0${newPath}`, {
      oldPath,
      newPath,
      expiresAt: this.nowFn() + this.gcTtlMs,
    });
  }

  /**
   * Returns true if this modify/create event matches our expected sync write.
   * Always clears the expectation if the observed stat differs (real user edit!).
   */
  consumeWriteEcho(
    path: string,
    stat?: { mtime?: number; size?: number }
  ): boolean {
    const exp = this.expectedWrites.get(path);
    if (!exp) {
      return false;
    }
    if (this.nowFn() > exp.expiresAt) {
      this.expectedWrites.delete(path);
      return false;
    }
    // If both expected & observed stat exist, verify fingerprint strictly!
    if (exp.size !== undefined && stat?.size !== undefined) {
      if (exp.size !== stat.size) {
        // Real user edit changed file size -> do NOT suppress!
        this.expectedWrites.delete(path);
        return false;
      }
    }
    if (exp.mtimeSec !== undefined && stat?.mtime !== undefined) {
      const obsSec = Math.floor(stat.mtime / 1000);
      // Allow +-1s filesystem granularity tolerance (FAT/HFS/APFS/NTFS rounding)
      if (Math.abs(obsSec - exp.mtimeSec) > 1) {
        // Real user edit changed mtime -> do NOT suppress!
        this.expectedWrites.delete(path);
        return false;
      }
    }
    // Matched expected sync echo! Keep briefly? No — consume one-shot so subsequent user edits pass.
    // Note: Obsidian may fire create + modify back-to-back for a new file, or a single modify for existing.
    // Even if a second identical stat event fires later, we only consume when stat differs or once matched:
    // Actually keep matching ONLY while exact (mtimeSec, size) stays identical within 3s,
    // and immediately evict the moment stat differs!
    exp.expiresAt = Math.min(exp.expiresAt, this.nowFn() + 3_000);
    return true;
  }

  consumeMkdirEcho(folderPath: string): boolean {
    const canonical = toCanonicalVaultPath(folderPath, true);
    const exp = this.expectedMkdirs.get(canonical);
    if (!exp) {
      return false;
    }
    this.expectedMkdirs.delete(canonical);
    return this.nowFn() <= exp.expiresAt;
  }

  consumeDeleteEcho(path: string): boolean {
    const exp = this.expectedDeletes.get(path);
    if (!exp) {
      return false;
    }
    this.expectedDeletes.delete(path);
    return this.nowFn() <= exp.expiresAt;
  }

  consumeRenameEcho(oldPath: string, newPath: string): boolean {
    const key = `${oldPath}\0${newPath}`;
    const exp = this.expectedRenames.get(key);
    if (!exp) {
      return false;
    }
    this.expectedRenames.delete(key);
    return this.nowFn() <= exp.expiresAt;
  }

  clear(): void {
    this.expectedWrites.clear();
    this.expectedDeletes.clear();
    this.expectedMkdirs.clear();
    this.expectedRenames.clear();
  }
}

/**
 * Lightweight persistent dirty-set & rename tracker with per-key MVCC revisions.
 * - In-memory hot path: O(1) mark/unmark/collapse.
 * - Compare-and-ack via monotonic revision numbers guarantees concurrent edits
 *   occurring while a sync is in flight are NEVER silently dropped.
 * - Async persistence to simpleKVForMiscTbl survives Obsidian restarts.
 */
export class DirtyTracker {
  private dirtyRevs = new Map<string, number>();
  private deletedRevs = new Map<string, number>();
  // Keyed by newPath for O(1) collapse and lookup
  private renamesByNew = new Map<string, RenameHint>();
  private nextRev = 1;
  private persistTimer?: ReturnType<typeof setTimeout>;
  private dirtyForPersist = false;
  private db?: InternalDBs;
  private vaultRandomID = "";
  private profileID = "";
  private loadedProfileKey?: string;

  private bumpRev(): number {
    const r = this.nextRev;
    this.nextRev += 1;
    return r;
  }

  getProfileKey(): string {
    return `${this.vaultRandomID}\t${this.profileID}`;
  }

  attachDB(db: InternalDBs, vaultRandomID: string, profileID: string): void {
    const nextKey = `${vaultRandomID}\t${profileID}`;
    const prevKey = this.getProfileKey();
    const profileChanged =
      this.vaultRandomID !== "" && this.profileID !== "" && prevKey !== nextKey;

    this.db = db;
    this.vaultRandomID = vaultRandomID;
    this.profileID = profileID;

    if (profileChanged) {
      if (this.persistTimer !== undefined) {
        clearTimeout(this.persistTimer);
        this.persistTimer = undefined;
      }
      this.dirtyForPersist = false;
      this.dirtyRevs.clear();
      this.deletedRevs.clear();
      this.renamesByNew.clear();
      this.loadedProfileKey = undefined;
    }
  }

  async ensureLoaded(
    db: InternalDBs,
    vaultRandomID: string,
    profileID: string
  ): Promise<void> {
    this.attachDB(db, vaultRandomID, profileID);
    if (this.loadedProfileKey === this.getProfileKey()) {
      return;
    }
    await this.load();
  }

  async load(): Promise<void> {
    if (!this.db || !this.vaultRandomID || !this.profileID) {
      return;
    }
    const profileKey = this.getProfileKey();
    const raw = (await this.db.simpleKVForMiscTbl.getItem(
      getStorageKey(this.vaultRandomID, this.profileID)
    )) as DirtyTrackerSnapshot | null | undefined;
    this.loadedProfileKey = profileKey;
    if (!raw) {
      return;
    }
    for (const k of raw.dirtyKeys ?? []) {
      if (!this.dirtyRevs.has(k)) {
        this.dirtyRevs.set(k, this.bumpRev());
      }
    }
    for (const k of raw.deletedKeys ?? []) {
      if (!this.deletedRevs.has(k)) {
        this.deletedRevs.set(k, this.bumpRev());
      }
    }
    for (const r of raw.renames ?? []) {
      if (r?.oldPath && r?.newPath && !this.renamesByNew.has(r.newPath)) {
        this.renamesByNew.set(r.newPath, {
          ...r,
          rev: this.bumpRev(),
        });
      }
    }
  }

  async persistNow(): Promise<void> {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    this.dirtyForPersist = false;
    if (!this.db || !this.vaultRandomID || !this.profileID) {
      return;
    }
    const key = getStorageKey(this.vaultRandomID, this.profileID);
    if (this.isEmpty()) {
      await this.db.simpleKVForMiscTbl.removeItem(key);
      return;
    }
    await this.db.simpleKVForMiscTbl.setItem(key, this.snapshot());
  }

  private schedulePersist(): void {
    this.dirtyForPersist = true;
    if (!this.db || this.persistTimer !== undefined) {
      return;
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      if (this.dirtyForPersist) {
        void this.persistNow().catch((err) => {
          console.warn("DirtyTracker persist failed:", err);
        });
      }
    }, 300);
    if (typeof (this.persistTimer as any)?.unref === "function") {
      (this.persistTimer as any).unref();
    }
  }

  markCreate(path: string): void {
    if (!path || path === "/") {
      return;
    }
    this.deletedRevs.delete(path);
    this.dirtyRevs.set(path, this.bumpRev());
    this.schedulePersist();
  }

  markModify(path: string): void {
    if (!path || path === "/") {
      return;
    }
    this.deletedRevs.delete(path);
    // If file was renamed and then edited before sync, fall back to full upload + delete
    const pendingRename = this.renamesByNew.get(path);
    if (pendingRename !== undefined) {
      this.renamesByNew.delete(path);
      this.deletedRevs.set(pendingRename.oldPath, this.bumpRev());
    }
    this.dirtyRevs.set(path, this.bumpRev());
    this.schedulePersist();
  }

  markDelete(path: string): void {
    if (!path || path === "/") {
      return;
    }
    this.dirtyRevs.delete(path);
    const pendingRename = this.renamesByNew.get(path);
    if (pendingRename !== undefined) {
      this.renamesByNew.delete(path);
      this.deletedRevs.set(pendingRename.oldPath, this.bumpRev());
    } else {
      this.deletedRevs.set(path, this.bumpRev());
    }
    this.schedulePersist();
  }

  markRename(
    oldPath: string,
    newPath: string,
    stat?: { mtime?: number; size?: number },
    nowMs = Date.now()
  ): void {
    if (!oldPath || !newPath || oldPath === newPath) {
      return;
    }

    // If oldPath itself was modified/created locally before sync, do NOT treat as pure remote copy
    if (this.dirtyRevs.has(oldPath)) {
      this.dirtyRevs.delete(oldPath);
      this.deletedRevs.set(oldPath, this.bumpRev());
      this.dirtyRevs.set(newPath, this.bumpRev());
      this.deletedRevs.delete(newPath);
      this.renamesByNew.delete(newPath);
      this.schedulePersist();
      return;
    }

    // Chain collapse: A -> B then B -> C becomes A -> C
    const prevChain = this.renamesByNew.get(oldPath);
    if (prevChain !== undefined) {
      this.renamesByNew.delete(oldPath);
      if (prevChain.oldPath === newPath) {
        // A -> B -> A cancels out completely!
        this.deletedRevs.delete(newPath);
        this.schedulePersist();
        return;
      }
      this.renamesByNew.set(newPath, {
        oldPath: prevChain.oldPath,
        newPath,
        mtime: stat?.mtime ?? prevChain.mtime,
        size: stat?.size ?? prevChain.size,
        ts: nowMs,
        rev: this.bumpRev(),
      });
    } else {
      this.renamesByNew.set(newPath, {
        oldPath,
        newPath,
        mtime: stat?.mtime,
        size: stat?.size,
        ts: nowMs,
        rev: this.bumpRev(),
      });
    }

    this.deletedRevs.delete(newPath);
    this.dirtyRevs.delete(oldPath);
    this.schedulePersist();
  }

  isEmpty(): boolean {
    return (
      this.dirtyRevs.size === 0 &&
      this.deletedRevs.size === 0 &&
      this.renamesByNew.size === 0
    );
  }

  pendingCount(): number {
    return this.dirtyRevs.size + this.deletedRevs.size + this.renamesByNew.size;
  }

  snapshot(): DirtyTrackerSnapshot {
    const dirtyRevsObj: Record<string, number> = {};
    for (const [k, rev] of this.dirtyRevs.entries()) {
      dirtyRevsObj[k] = rev;
    }
    const deletedRevsObj: Record<string, number> = {};
    for (const [k, rev] of this.deletedRevs.entries()) {
      deletedRevsObj[k] = rev;
    }
    return {
      dirtyKeys: Array.from(this.dirtyRevs.keys()),
      deletedKeys: Array.from(this.deletedRevs.keys()),
      renames: Array.from(this.renamesByNew.values()).map((r) => ({ ...r })),
      dirtyRevs: dirtyRevsObj,
      deletedRevs: deletedRevsObj,
    };
  }

  /**
   * Compare-and-ack: remove only items whose revision has NOT advanced since
   * `expectedSnapshot` was captured. Any concurrent user edit that arrived
   * while sync was in flight has a higher revision and is preserved!
   */
  acknowledge(ack: {
    dirtyKeys?: Iterable<string>;
    deletedKeys?: Iterable<string>;
    renameNewPaths?: Iterable<string>;
    expectedSnapshot?: DirtyTrackerSnapshot;
  }): void {
    let changed = false;
    const expectedDirtyRevs = ack.expectedSnapshot?.dirtyRevs;
    const expectedDeletedRevs = ack.expectedSnapshot?.deletedRevs;
    const expectedRenameRevs = ack.expectedSnapshot
      ? new Map(ack.expectedSnapshot.renames.map((r) => [r.newPath, r.rev]))
      : undefined;

    if (ack.dirtyKeys) {
      for (const k of ack.dirtyKeys) {
        const curRev = this.dirtyRevs.get(k);
        if (curRev === undefined) {
          continue;
        }
        const expRev = expectedDirtyRevs?.[k];
        if (expRev === undefined || curRev === expRev) {
          this.dirtyRevs.delete(k);
          changed = true;
        }
      }
    }
    if (ack.deletedKeys) {
      for (const k of ack.deletedKeys) {
        const curRev = this.deletedRevs.get(k);
        if (curRev === undefined) {
          continue;
        }
        const expRev = expectedDeletedRevs?.[k];
        if (expRev === undefined || curRev === expRev) {
          this.deletedRevs.delete(k);
          changed = true;
        }
      }
    }
    if (ack.renameNewPaths) {
      for (const np of ack.renameNewPaths) {
        const cur = this.renamesByNew.get(np);
        if (cur === undefined) {
          continue;
        }
        const expRev = expectedRenameRevs?.get(np);
        if (expRev === undefined || cur.rev === expRev) {
          this.renamesByNew.delete(np);
          changed = true;
        }
      }
    }
    if (changed) {
      this.schedulePersist();
    }
  }

  /**
   * Acknowledge an entire pre-scan snapshot after a full scan completes,
   * preserving any concurrent user edits made during the scan.
   */
  acknowledgeSnapshot(snap: DirtyTrackerSnapshot): void {
    this.acknowledge({
      dirtyKeys: snap.dirtyKeys,
      deletedKeys: snap.deletedKeys,
      renameNewPaths: snap.renames.map((r) => r.newPath),
      expectedSnapshot: snap,
    });
  }

  clear(): void {
    this.dirtyRevs.clear();
    this.deletedRevs.clear();
    this.renamesByNew.clear();
    this.schedulePersist();
  }

  dispose(): void {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
  }
}
