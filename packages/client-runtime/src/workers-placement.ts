import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";

/**
 * Measured capacity in whole free cores, mirroring the scorer's freshness
 * window. Stale, unmeasured, or disk-unknown evidence yields zero: unknown
 * defers instead of guessing. One reservation consumes one unit.
 */
export function workersCapacityUnits(
  snapshot: HostResourcesSnapshot | null,
  receivedAt: number,
  now: number,
): number {
  if (!snapshot) return 0;
  // Refreshing a cached row must not refresh its measurement.
  const fresh = (time: number) =>
    Number.isSafeInteger(time) && time > 0 && now - time <= 15_000 && time <= now + 5_000;
  if (
    !Number.isSafeInteger(now) ||
    !fresh(snapshot.sampledAt) ||
    (receivedAt !== 0 && !fresh(receivedAt))
  )
    return 0;
  if (
    snapshot.cpuUtilization === null ||
    !Number.isFinite(snapshot.cpuUtilization) ||
    snapshot.cpuUtilization < 0 ||
    snapshot.cpuUtilization > 1 ||
    !Number.isSafeInteger(snapshot.cpuCount) ||
    snapshot.cpuCount <= 0
  )
    return 0;
  if (
    snapshot.diskFreeBytes === undefined ||
    snapshot.diskFreeBytes === null ||
    !Number.isFinite(snapshot.diskFreeBytes) ||
    snapshot.diskFreeBytes <= 0
  )
    return 0;
  return Math.max(0, Math.floor(snapshot.cpuCount * (1 - snapshot.cpuUtilization)));
}

/**
 * Binds a stable command ID to its accepted worker by synchronous
 * check-and-set: adjacent attempts cannot spend the same last unit, and
 * replay keeps the original destination. Client-local only — cross-client
 * atomicity belongs to the server lane; telemetry remains the backstop.
 */
export class WorkersReservationLedger {
  readonly #bindings = new Map<string, string>();

  /** The destination `commandId` is already bound to, or null when unbound. */
  boundEnvironmentId(commandId: string): string | null {
    return this.#bindings.get(commandId) ?? null;
  }

  /** Active reservations against `environmentId` from other commands. */
  reservedCount(environmentId: string): number {
    let count = 0;
    for (const bound of this.#bindings.values()) {
      if (bound === environmentId) count += 1;
    }
    return count;
  }

  /**
   * Atomically bind `commandId` to `environmentId` when measured capacity
   * remains after active reservations. Replaying a bound command succeeds
   * only for its original destination; binding elsewhere never moves it.
   */
  tryBind(
    commandId: string,
    environmentId: string,
    capacityByEnvironment: ReadonlyMap<string, number>,
  ): boolean {
    const bound = this.#bindings.get(commandId);
    if (bound !== undefined) return bound === environmentId;
    const capacity = capacityByEnvironment.get(environmentId) ?? 0;
    if (!Number.isSafeInteger(capacity) || this.reservedCount(environmentId) >= capacity)
      return false;
    this.#bindings.set(commandId, environmentId);
    return true;
  }

  /** Bind unconditionally (an already-ranked acceptance); replay keeps the first destination. */
  bind(commandId: string, environmentId: string): string {
    const existing = this.#bindings.get(commandId);
    if (existing !== undefined) return existing;
    this.#bindings.set(commandId, environmentId);
    return environmentId;
  }

  /** Release `commandId`'s reservation. Returns whether one was held. */
  release(commandId: string): boolean {
    return this.#bindings.delete(commandId);
  }
}
