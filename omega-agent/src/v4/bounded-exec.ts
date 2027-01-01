/**
 * Bounded execution helpers — prevent indefinite hangs at request, investigation, and job levels.
 */

export class DeadlineExceededError extends Error {
  constructor(label: string, budgetMs: number) {
    super(`Deadline exceeded: ${label} (budgetMs=${budgetMs})`);
    this.name = "DeadlineExceededError";
  }
}

export type Deadline = {
  label: string;
  deadlineMs: number;
  signal: AbortSignal;
  /** Clear the deadline timer without aborting (call after successful work). */
  dispose: () => void;
};

export function createDeadline(label: string, budgetMs: number, parent?: AbortSignal): Deadline {
  const ctrl = new AbortController();
  const deadlineMs = Date.now() + Math.max(1, budgetMs);
  // Do NOT unref — unref'd hang/deadline timers let Node exit before abort fires.
  const timer = setTimeout(() => ctrl.abort(new DeadlineExceededError(label, budgetMs)), Math.max(1, budgetMs));
  const dispose = () => clearTimeout(timer);
  if (parent) {
    if (parent.aborted) ctrl.abort(parent.reason);
    else
      parent.addEventListener(
        "abort",
        () => {
          dispose();
          ctrl.abort(parent.reason);
        },
        { once: true }
      );
  }
  ctrl.signal.addEventListener(
    "abort",
    () => {
      dispose();
    },
    { once: true }
  );
  return { label, deadlineMs, signal: ctrl.signal, dispose };
}

export function remainingMs(deadline: Deadline, now = Date.now()): number {
  return Math.max(0, deadline.deadlineMs - now);
}

/** Combine parent signals so any abort cancels downstream HTTP/provider work. */
export function linkAbortSignals(...signals: Array<AbortSignal | undefined | null>): AbortSignal {
  const ctrl = new AbortController();
  for (const s of signals) {
    if (!s) continue;
    if (s.aborted) {
      ctrl.abort(s.reason);
      return ctrl.signal;
    }
    s.addEventListener(
      "abort",
      () => {
        if (!ctrl.signal.aborted) ctrl.abort(s.reason);
      },
      { once: true }
    );
  }
  return ctrl.signal;
}

/** Child timeout linked to an optional parent (cancellation reaches fetch when passed through). */
export function timeoutSignal(ms: number, parent?: AbortSignal | null): AbortSignal {
  return createDeadline(`timeout-${ms}`, ms, parent || undefined).signal;
}

export async function withTimeout<T>(
  label: string,
  budgetMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal
): Promise<T> {
  const d = createDeadline(label, budgetMs, parent);
  try {
    return await fn(d.signal);
  } finally {
    d.dispose();
  }
}

/**
 * Race work against a hang watchdog.
 * Prefer `(signal) => Promise` so deadline abort propagates to cancellable fetch/work.
 * Bare Promise form remains supported but cannot cancel the underlying task.
 */
export async function raceHangWatchdog<T>(
  work: Promise<T> | ((signal: AbortSignal) => Promise<T>),
  hangMs: number,
  label = "hang-watchdog",
  parent?: AbortSignal
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  const deadline = createDeadline(label, hangMs, parent);
  const promise = typeof work === "function" ? work(deadline.signal) : work;
  try {
    const value = await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        if (deadline.signal.aborted) {
          reject(deadline.signal.reason || new DeadlineExceededError(label, hangMs));
          return;
        }
        deadline.signal.addEventListener(
          "abort",
          () => reject(deadline.signal.reason || new DeadlineExceededError(label, hangMs)),
          { once: true }
        );
      })
    ]);
    return { ok: true, value };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message || e) };
  } finally {
    deadline.dispose();
  }
}

/** True when an abort/cancel should stop further attempts. */
export function isAbortError(err: unknown): boolean {
  const msg = String((err as Error)?.message || err || "");
  return /AbortError|aborted|cancelled|Deadline exceeded/i.test(msg);
}

export type TerminalStatus =
  | "completed"
  | "abstained"
  | "failed"
  | "blocked_quota"
  | "blocked_timeout"
  | "cancelled"
  | "interrupted"
  | "partial_persisted";

export function classifyTerminalFromError(message: string): TerminalStatus {
  const m = String(message || "");
  if (/rpd_exhausted|requests per day/i.test(m)) return "blocked_quota";
  if (/tpm_exhausted|tokens per minute/i.test(m)) return "blocked_quota";
  if (/429|rate_limit/i.test(m)) return "blocked_quota";
  if (/Deadline exceeded|timeout|aborterror/i.test(m)) return "blocked_timeout";
  if (/cancel/i.test(m)) return "cancelled";
  return "failed";
}
