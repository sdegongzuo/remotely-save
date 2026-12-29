import { mergeTextWithConflictFlag } from "../pro/src/conflictLogic";

export interface EditorCursorPos {
  line: number;
  ch: number;
}

export interface SafeWriteResult {
  status: "written" | "merged" | "deferred" | "conflict_saved" | "unchanged";
  conflictPath?: string;
  /** Present when status === "merged" so the sync engine can push the merged content back in the same pass. */
  mergedContent?: ArrayBuffer;
}

export interface ActiveEditorBridge {
  /** Return active vault-relative path, or undefined if no active markdown editor. */
  getActivePath(): string | undefined;
  /** Read current live buffer text & cursor from active editor. */
  getActiveEditorState(): { text: string; cursor: EditorCursorPos } | undefined;
  /** Apply text atomically (e.g. vault.process) and restore clamped cursor. */
  applyToActiveEditor(
    path: string,
    newText: string,
    restoreCursor: EditorCursorPos
  ): Promise<void>;
  /** Write raw binary directly for non-active files (must ensure parent dirs exist). */
  writeBinary(
    path: string,
    content: ArrayBuffer,
    mtime?: number
  ): Promise<void>;
  /** Read current on-disk UTF-8 text for a markdown file (used to detect untouched open editors & non-active merges). */
  readText?(path: string): Promise<string | undefined>;
  /** Check if a path already exists (for conflict sibling dedup). */
  exists(path: string): Promise<boolean>;
  /** Optional base text lookup (from fileContentHistory) for true 3-way merge. */
  getBaseText?(path: string): Promise<string | undefined>;
}

export function getConflictSiblingPath(
  path: string,
  deviceId: string,
  suffixIndex = 0
): string {
  const safeDev = (deviceId || "remote")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 12);
  const tag =
    suffixIndex > 0
      ? `conflict-${safeDev}-${suffixIndex}`
      : `conflict-${safeDev}`;
  const slashIdx = path.lastIndexOf("/");
  const dir = slashIdx >= 0 ? path.slice(0, slashIdx + 1) : "";
  const fileName = slashIdx >= 0 ? path.slice(slashIdx + 1) : path;
  const dotIdx = fileName.lastIndexOf(".");
  if (dotIdx > 0) {
    return `${dir}${fileName.slice(0, dotIdx)}.${tag}${fileName.slice(dotIdx)}`;
  }
  return `${dir}${fileName}.${tag}`;
}

export function clampCursorPosition(
  text: string,
  pos: EditorCursorPos
): EditorCursorPos {
  const lines = text.split("\n");
  if (lines.length === 0) {
    return { line: 0, ch: 0 };
  }
  const line = Math.max(0, Math.min(pos.line, lines.length - 1));
  const ch = Math.max(0, Math.min(pos.ch, lines[line].length));
  return { line, ch };
}

/**
 * Unified local markdown apply & conflict resolver.
 * Never spawns detached timers outside the sync engine's transaction boundary:
 * when the user is actively typing, returns { status: "deferred" } so the sync
 * engine keeps the peer cursor un-advanced and schedules a clean retry via LifecycleScheduler.
 */
export class ActiveEditorSafeWriter {
  private lastKeystrokeAtMs = 0;
  private readonly typingPauseMs: number;
  private readonly nowFn: () => number;
  private readonly getExternalKeystrokeAtMs?: () => number;
  private readonly decoder = new TextDecoder("utf-8");
  private readonly encoder = new TextEncoder();

  constructor(options?: {
    typingPauseMs?: number;
    now?: () => number;
    getLastKeystrokeAtMs?: () => number;
  }) {
    this.typingPauseMs = options?.typingPauseMs ?? 2000;
    this.nowFn = options?.now ?? (() => Date.now());
    this.getExternalKeystrokeAtMs = options?.getLastKeystrokeAtMs;
  }

  recordKeystroke(atMs = this.nowFn()): void {
    this.lastKeystrokeAtMs = atMs;
  }

  private getEffectiveLastKeystrokeAtMs(): number {
    const ext = this.getExternalKeystrokeAtMs?.() ?? 0;
    return Math.max(this.lastKeystrokeAtMs, ext);
  }

  isTypingRecently(): boolean {
    const last = this.getEffectiveLastKeystrokeAtMs();
    if (last <= 0) {
      return false;
    }
    return this.nowFn() - last < this.typingPauseMs;
  }

  private encodeText(text: string): ArrayBuffer {
    const bytes = this.encoder.encode(text);
    return bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength
    );
  }

  private async saveConflictSibling(
    path: string,
    remoteText: string,
    remoteMtime: number | undefined,
    remoteDeviceId: string,
    bridge: ActiveEditorBridge
  ): Promise<SafeWriteResult> {
    let idx = 0;
    let conflictPath = getConflictSiblingPath(path, remoteDeviceId, idx);
    while (await bridge.exists(conflictPath)) {
      idx += 1;
      conflictPath = getConflictSiblingPath(path, remoteDeviceId, idx);
    }
    await bridge.writeBinary(
      conflictPath,
      this.encodeText(remoteText),
      remoteMtime
    );
    return { status: "conflict_saved", conflictPath };
  }

  async applyRemoteFile(
    path: string,
    remoteContent: ArrayBuffer,
    remoteMtime: number | undefined,
    remoteDeviceId: string,
    bridge: ActiveEditorBridge,
    options?: { isLocalModified?: boolean }
  ): Promise<SafeWriteResult> {
    const isMarkdown = path.endsWith(".md") || path.endsWith(".markdown");
    const activePath = bridge.getActivePath();
    const isActive = isMarkdown && activePath === path;
    const isLocalModified = options?.isLocalModified ?? false;

    // Non-markdown or non-active un-modified file: silent direct write
    if (!isMarkdown || (!isActive && !isLocalModified)) {
      await bridge.writeBinary(path, remoteContent, remoteMtime);
      return { status: "written" };
    }

    const remoteText = this.decoder.decode(remoteContent);

    // Non-active markdown with concurrent local modification: safe merge without conflict markers
    if (!isActive && isLocalModified) {
      const localText = await bridge.readText?.(path);
      if (localText === undefined) {
        await bridge.writeBinary(path, remoteContent, remoteMtime);
        return { status: "written" };
      }
      if (localText === remoteText) {
        return { status: "unchanged" };
      }
      const baseText = (await bridge.getBaseText?.(path)) ?? undefined;
      const { mergedText, hasConflict } = mergeTextWithConflictFlag(
        localText,
        remoteText,
        baseText
      );
      if (!hasConflict) {
        const mergedBuf = this.encodeText(mergedText);
        await bridge.writeBinary(path, mergedBuf, this.nowFn());
        return { status: "merged", mergedContent: mergedBuf };
      }
      return await this.saveConflictSibling(
        path,
        remoteText,
        remoteMtime,
        remoteDeviceId,
        bridge
      );
    }

    // Active markdown while user is typing: defer cleanly inside sync state machine
    if (this.isTypingRecently()) {
      return { status: "deferred" };
    }

    const editorState = bridge.getActiveEditorState();
    if (!editorState) {
      await bridge.writeBinary(path, remoteContent, remoteMtime);
      return { status: "written" };
    }

    if (remoteText === editorState.text) {
      return { status: "unchanged" };
    }

    // If local was NOT modified and live editor buffer still equals on-disk text,
    // apply remote directly via vault.process (preserving cursor & avoiding LCS deleted-line resurrection!).
    if (!isLocalModified && bridge.readText) {
      const diskText = await bridge.readText(path);
      if (diskText !== undefined && editorState.text === diskText) {
        const nextCursor = clampCursorPosition(remoteText, editorState.cursor);
        await bridge.applyToActiveEditor(path, remoteText, nextCursor);
        return { status: "written" };
      }
    }

    // Both sides have edits (or live buffer has unsaved typing): 3-way merge without conflict markers
    const baseText = (await bridge.getBaseText?.(path)) ?? undefined;
    const { mergedText, hasConflict } = mergeTextWithConflictFlag(
      editorState.text,
      remoteText,
      baseText
    );

    if (!hasConflict) {
      const nextCursor = clampCursorPosition(mergedText, editorState.cursor);
      await bridge.applyToActiveEditor(path, mergedText, nextCursor);
      return { status: "merged", mergedContent: this.encodeText(mergedText) };
    }

    // Hard same-line conflict: preserve live note intact, save remote as silent conflict sibling
    return await this.saveConflictSibling(
      path,
      remoteText,
      remoteMtime,
      remoteDeviceId,
      bridge
    );
  }

  dispose(): void {
    // Stateless with respect to timers; retries are owned by LifecycleScheduler
  }
}
