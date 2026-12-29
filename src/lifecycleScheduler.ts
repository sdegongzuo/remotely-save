export type LifecycleTriggerReason =
  | "modify"
  | "structural"
  | "foreground"
  | "online"
  | "idle_probe"
  | "deferred_retry";

export interface LifecycleSchedulerOptions {
  onTrigger: (reason: LifecycleTriggerReason) => void;
  modifyDebounceMs?: number;
  modifyMaxWaitMs?: number;
  structuralDebounceMs?: number;
  foregroundCooldownMs?: number;
  onlineDelayMs?: number;
  idleBackoffStepsMs?: number[];
  isVisible?: () => boolean;
  isOnline?: () => boolean;
  now?: () => number;
}

export const DEFAULT_MODIFY_DEBOUNCE_MS = 1_500;
export const DEFAULT_MODIFY_MAX_WAIT_MS = 15_000;
export const DEFAULT_STRUCTURAL_DEBOUNCE_MS = 500;
export const DEFAULT_FOREGROUND_COOLDOWN_MS = 3_000;
export const DEFAULT_ONLINE_DELAY_MS = 1_000;
export const DEFAULT_IDLE_BACKOFF_STEPS_MS = [60_000, 180_000, 600_000];

/**
 * Event-driven sync scheduler tailored for Aliyun OSS low-cost seamless sync:
 * - Local edits debounce 1.5s (maxWait 15s); structural ops debounce 500ms.
 * - Foreground resume triggers immediate probe with 3s cooldown.
 * - Network recovery triggers flush after 1s.
 * - Idle background probing uses exponential backoff (60s -> 3m -> 10m) and
 *   pauses completely when hidden/backgrounded.
 */
export class LifecycleScheduler {
  private readonly onTrigger: (reason: LifecycleTriggerReason) => void;
  private readonly modifyDebounceMs: number;
  private readonly modifyMaxWaitMs: number;
  private readonly structuralDebounceMs: number;
  private readonly foregroundCooldownMs: number;
  private readonly onlineDelayMs: number;
  private readonly idleBackoffStepsMs: number[];
  private readonly isVisible: () => boolean;
  private readonly isOnline: () => boolean;
  private readonly nowFn: () => number;

  private modifyTimer?: ReturnType<typeof setTimeout>;
  private modifyFirstEventAtMs?: number;
  private structuralTimer?: ReturnType<typeof setTimeout>;
  private onlineTimer?: ReturnType<typeof setTimeout>;
  private deferredRetryTimer?: ReturnType<typeof setTimeout>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private lastForegroundTriggerAtMs = 0;
  private idleBackoffIndex = 0;
  private idleEnabled = true;
  private disposed = false;

  constructor(options: LifecycleSchedulerOptions) {
    this.onTrigger = options.onTrigger;
    this.modifyDebounceMs =
      options.modifyDebounceMs ?? DEFAULT_MODIFY_DEBOUNCE_MS;
    this.modifyMaxWaitMs =
      options.modifyMaxWaitMs ?? DEFAULT_MODIFY_MAX_WAIT_MS;
    this.structuralDebounceMs =
      options.structuralDebounceMs ?? DEFAULT_STRUCTURAL_DEBOUNCE_MS;
    this.foregroundCooldownMs =
      options.foregroundCooldownMs ?? DEFAULT_FOREGROUND_COOLDOWN_MS;
    this.onlineDelayMs = options.onlineDelayMs ?? DEFAULT_ONLINE_DELAY_MS;
    this.idleBackoffStepsMs =
      options.idleBackoffStepsMs ?? DEFAULT_IDLE_BACKOFF_STEPS_MS;
    this.isVisible =
      options.isVisible ??
      (() =>
        typeof document === "undefined"
          ? true
          : document.visibilityState !== "hidden");
    this.isOnline =
      options.isOnline ??
      (() => (typeof navigator === "undefined" ? true : navigator.onLine));
    this.nowFn = options.now ?? (() => Date.now());
  }

  private unrefTimer(timer: ReturnType<typeof setTimeout>): void {
    if (typeof (timer as any)?.unref === "function") {
      (timer as any).unref();
    }
  }

  private fire(reason: LifecycleTriggerReason): void {
    if (this.disposed) {
      return;
    }
    if (reason !== "idle_probe") {
      this.idleBackoffIndex = 0;
    }
    this.onTrigger(reason);
    this.scheduleNextIdleProbe();
  }

  notifyModify(): void {
    if (this.disposed) {
      return;
    }
    const now = this.nowFn();
    if (this.modifyFirstEventAtMs === undefined) {
      this.modifyFirstEventAtMs = now;
    }
    const elapsed = now - this.modifyFirstEventAtMs;
    if (elapsed >= this.modifyMaxWaitMs) {
      this.flushModify();
      return;
    }

    if (this.modifyTimer !== undefined) {
      clearTimeout(this.modifyTimer);
    }
    const remainingMax = Math.max(0, this.modifyMaxWaitMs - elapsed);
    const delay = Math.min(this.modifyDebounceMs, remainingMax);
    this.modifyTimer = setTimeout(() => {
      this.flushModify();
    }, delay);
    this.unrefTimer(this.modifyTimer);
  }

  private flushModify(): void {
    if (this.modifyTimer !== undefined) {
      clearTimeout(this.modifyTimer);
      this.modifyTimer = undefined;
    }
    this.modifyFirstEventAtMs = undefined;
    this.fire("modify");
  }

  notifyStructuralChange(): void {
    if (this.disposed) {
      return;
    }
    if (this.structuralTimer !== undefined) {
      clearTimeout(this.structuralTimer);
    }
    this.structuralTimer = setTimeout(() => {
      this.structuralTimer = undefined;
      this.fire("structural");
    }, this.structuralDebounceMs);
    this.unrefTimer(this.structuralTimer);
  }

  notifyForeground(): void {
    if (this.disposed || !this.isOnline()) {
      return;
    }
    const now = this.nowFn();
    if (
      this.lastForegroundTriggerAtMs > 0 &&
      now - this.lastForegroundTriggerAtMs < this.foregroundCooldownMs
    ) {
      this.scheduleNextIdleProbe();
      return;
    }
    this.lastForegroundTriggerAtMs = now;
    this.fire("foreground");
  }

  notifyVisibilityChange(): void {
    if (this.disposed) {
      return;
    }
    if (this.isVisible()) {
      this.notifyForeground();
    } else {
      // Pause idle probing immediately when backgrounded (saves battery & OSS requests)
      this.clearIdleTimer();
    }
  }

  notifyDeferredRetry(delayMs = 2_500): void {
    if (this.disposed) {
      return;
    }
    if (this.deferredRetryTimer !== undefined) {
      clearTimeout(this.deferredRetryTimer);
    }
    this.deferredRetryTimer = setTimeout(
      () => {
        this.deferredRetryTimer = undefined;
        this.fire("deferred_retry");
      },
      Math.max(100, delayMs)
    );
    this.unrefTimer(this.deferredRetryTimer);
  }

  notifyOnline(): void {
    if (this.disposed) {
      return;
    }
    if (this.onlineTimer !== undefined) {
      clearTimeout(this.onlineTimer);
    }
    this.onlineTimer = setTimeout(() => {
      this.onlineTimer = undefined;
      this.fire("online");
    }, this.onlineDelayMs);
    this.unrefTimer(this.onlineTimer);
  }

  setIdleProbeEnabled(enabled: boolean): void {
    this.idleEnabled = enabled;
    if (enabled) {
      this.scheduleNextIdleProbe();
    } else {
      this.clearIdleTimer();
    }
  }

  resetIdleBackoff(): void {
    this.idleBackoffIndex = 0;
    this.scheduleNextIdleProbe();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  scheduleNextIdleProbe(): void {
    this.clearIdleTimer();
    if (
      this.disposed ||
      !this.idleEnabled ||
      this.idleBackoffStepsMs.length === 0 ||
      !this.isVisible() ||
      !this.isOnline()
    ) {
      return;
    }
    const stepIdx = Math.min(
      this.idleBackoffIndex,
      this.idleBackoffStepsMs.length - 1
    );
    const delayMs = this.idleBackoffStepsMs[stepIdx];
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.disposed || !this.isVisible() || !this.isOnline()) {
        return;
      }
      this.idleBackoffIndex = Math.min(
        this.idleBackoffIndex + 1,
        this.idleBackoffStepsMs.length - 1
      );
      this.fire("idle_probe");
    }, delayMs);
    this.unrefTimer(this.idleTimer);
  }

  dispose(): void {
    this.disposed = true;
    if (this.modifyTimer !== undefined) {
      clearTimeout(this.modifyTimer);
      this.modifyTimer = undefined;
    }
    if (this.structuralTimer !== undefined) {
      clearTimeout(this.structuralTimer);
      this.structuralTimer = undefined;
    }
    if (this.onlineTimer !== undefined) {
      clearTimeout(this.onlineTimer);
      this.onlineTimer = undefined;
    }
    if (this.deferredRetryTimer !== undefined) {
      clearTimeout(this.deferredRetryTimer);
      this.deferredRetryTimer = undefined;
    }
    this.clearIdleTimer();
  }
}
