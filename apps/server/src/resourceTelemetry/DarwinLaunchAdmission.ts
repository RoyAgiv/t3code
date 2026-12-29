import type { ResourceMonitorMemoryPressureEvent } from "@t3tools/contracts/resourceTelemetry";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";

const GiB = 1024 ** 3;
const MAX_AGE_MS = 15_000;

interface Reading {
  readonly level: number | null;
  readonly swap: ResourceMonitorMemoryPressureEvent["swap"];
  readonly diskFreeBytes: number | null;
  readonly loadPerCpu: number | null;
  readonly at: number;
}

// Shared by every worker on the execution host. Admission controls new claims only.
// A sleep/wake gap invalidates the last reading, including any unused recovery budget.
export function makeDarwinLaunchAdmission() {
  const turns = Latch.makeUnsafe();
  const titles = Latch.makeUnsafe();
  let last: Reading | undefined;
  let strained = false;
  let recovering = false;
  let calm = 0;
  let remaining = 0;

  const observe = Effect.fnUntraced(function* (sample: Reading) {
    const { level, swap, diskFreeBytes: disk, loadPerCpu: load, at } = sample;
    const recent = last && at > last.at && at - last.at <= MAX_AGE_MS ? last : undefined;
    const tightDisk = disk !== null && disk < 10 * GiB;
    const tightSwap = swap !== undefined && swap.freeBytes < GiB / 2;
    // A small swap pool is normal on Darwin. Look for churn and other signs of distress.
    const growing =
      swap !== undefined &&
      recent?.swap !== undefined &&
      swap.usedBytes - recent.swap.usedBytes >= GiB / 16;
    const falling =
      disk !== null &&
      recent != null &&
      recent.diskFreeBytes !== null &&
      recent.diskFreeBytes - disk >= GiB / 16;
    const backedUp = load !== null && load >= 2;
    const emergency =
      (disk !== null && disk < GiB / 4) ||
      (tightDisk && load !== null && load >= 6) ||
      (level === 4 && (tightDisk || backedUp || growing || tightSwap)) ||
      (growing && (tightDisk || tightSwap) && (falling || backedUp));
    const stress =
      level === 4 ||
      (level === 2 && (tightDisk || backedUp || growing || tightSwap)) ||
      (tightDisk && backedUp) ||
      (growing && tightSwap);
    const wasRecovering = recovering;
    if (emergency || (recent && strained && stress)) recovering = true;
    if (recovering) {
      // Require consecutive fresh, low-pressure readings. A missing monitor cannot
      // clear the hold by itself. A healthy disk and low load allow degraded recovery.
      const clear =
        !stress &&
        !emergency &&
        !growing &&
        level !== 2 &&
        disk !== null &&
        disk >= GiB &&
        load !== null &&
        load < 1.5 &&
        (level === 1 || (!tightDisk && load < 1));
      calm = clear ? (recent ? calm + 1 : 1) : 0;
      if (calm >= 7) recovering = false;
    } else calm = 0;
    strained = stress;
    last = sample;
    // Two clear samples before the first probe, then 1, 2, 4, 8, 16 turn
    // claims per sample. Existing daemon limits apply unchanged at steady state.
    remaining = !recovering ? Infinity : calm < 2 ? 0 : 2 ** (calm - 2);
    if (remaining > 0) turns.openUnsafe();
    else turns.closeUnsafe();
    if (recovering) titles.closeUnsafe();
    else titles.openUnsafe();
    if (wasRecovering !== recovering) {
      yield* recovering
        ? Effect.logWarning("Host pressure: queuing local provider work", {
            level,
            diskFreeBytes: disk,
            loadPerCpu: load,
            growing,
            tightSwap,
          })
        : Effect.logInfo("Host pressure cleared: resumed normal provider admission");
    }
  });

  function lane(title: boolean) {
    const latch = title ? titles : turns;
    function take(now: number, held?: Reading) {
      if (!last || now < last.at || now - last.at > MAX_AGE_MS) {
        latch.closeUnsafe();
        return;
      }
      if (!recovering || last === held) return last;
      if (title || remaining === 0) return;
      if (--remaining === 0) latch.closeUnsafe();
      return last;
    }

    return {
      ready: latch.await,
      // Recheck after acquiring a hard permit. All awakened fibers compete for
      // one budget. An empty probe returns its slot to the same sample only.
      reserve(now: number) {
        let held = take(now);
        if (!held) return;
        return {
          refund() {
            if (recovering && held === last) {
              remaining++;
              latch.openUnsafe();
            }
          },
          // A provider quota or worktree setup wait can outlive admission.
          // Revalidate without charging twice for a grant in the same sample.
          recheck: Effect.gen(function* () {
            while (true) {
              const next = take(yield* Clock.currentTimeMillis, held);
              if (next) {
                held = next;
                return;
              }
              yield* latch.await;
            }
          }),
        };
      },
    };
  }

  return { observe, turns: lane(false), titles: lane(true) };
}
