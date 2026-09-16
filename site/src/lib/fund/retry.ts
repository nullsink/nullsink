import { asFailure, type ApiFailure } from "./contracts";

const MAX_TIMER_MS = 2_147_483_647;
const randomFraction = () => crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32;

/** In-memory cooldown and polling delay only. Calls are never queued or retried. */
export function createRetryPolicy({ now = Date.now, random = randomFraction }: {
  now?: () => number;
  random?: () => number;
} = {}) {
  let retryAt = 0;
  let cooldownFailure: ApiFailure | undefined;
  let failures = 0;
  const remainingMs = () => Math.max(0, retryAt - now());

  return {
    remainingMs,
    async run<T>(request: () => Promise<T>): Promise<T> {
      const remaining = remainingMs();
      if (remaining > 0 && cooldownFailure) {
        throw { ...cooldownFailure, retryAfterSec: Math.ceil(remaining / 1_000) } satisfies ApiFailure;
      }
      try {
        const result = await request();
        failures = 0;
        // An older concurrent request may succeed after another response imposed a cooldown.
        return result;
      } catch (caught) {
        const failure = asFailure(caught);
        failures = Math.min(failures + 1, 32);
        if (failure.retryAfterSec !== undefined) {
          const deadline = Math.min(Number.MAX_SAFE_INTEGER, now() + failure.retryAfterSec * 1_000);
          if (deadline >= retryAt) {
            retryAt = deadline;
            cooldownFailure = failure;
          }
        }
        throw failure;
      }
    },
    delayMs(interval: number): number {
      const base = Math.max(1, Math.min(MAX_TIMER_MS, Number.isFinite(interval) ? interval : MAX_TIMER_MS));
      let backoff = base;
      if (failures > 1) {
        const cap = Math.max(base, 60_000);
        const sample = random();
        const jitter = 0.9 + 0.2 * (Number.isFinite(sample) ? Math.max(0, Math.min(1, sample)) : 0.5);
        backoff = Math.min(cap, Math.min(cap, base * 2 ** (failures - 1)) * jitter);
      }
      // Long server cooldowns survive multiple timer-sized waits; clamping must not permit early I/O.
      return Math.ceil(Math.min(MAX_TIMER_MS, Math.max(base, remainingMs(), backoff)));
    },
  };
}
