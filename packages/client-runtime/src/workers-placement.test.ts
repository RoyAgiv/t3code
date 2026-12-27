import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it } from "vite-plus/test";

import { WorkersReservationLedger, workersCapacityUnits } from "./workers-placement.ts";

const NOW = 100_000;
const fresh = (overrides: Partial<HostResourcesSnapshot> = {}): HostResourcesSnapshot => ({
  sampledAt: NOW,
  cpuUtilization: 0.25,
  cpuCount: 8,
  availableMemoryBytes: 8_000_000_000,
  totalMemoryBytes: 16_000_000_000,
  diskFreeBytes: 500_000_000_000,
  ...overrides,
});

describe("workers capacity", () => {
  it("counts whole free cores from a fresh measured snapshot", () => {
    expect(workersCapacityUnits(fresh(), NOW, NOW)).toBe(6);
    expect(workersCapacityUnits(fresh({ cpuUtilization: 0.99 }), NOW, NOW)).toBe(0);
    expect(workersCapacityUnits(fresh({ cpuUtilization: 0 }), NOW, NOW)).toBe(8);
  });

  it("defers on stale, skewed, null, or missing evidence", () => {
    expect(workersCapacityUnits(null, 0, NOW)).toBe(0);
    expect(workersCapacityUnits(fresh({ sampledAt: NOW - 15_001 }), NOW, NOW)).toBe(0);
    expect(workersCapacityUnits(fresh({ sampledAt: NOW + 5_001 }), NOW, NOW)).toBe(0);
    expect(workersCapacityUnits(fresh({ cpuUtilization: Number.NaN }), NOW, NOW)).toBe(0);
    expect(workersCapacityUnits(fresh({ diskFreeBytes: Number.NaN }), NOW, NOW)).toBe(0);
    expect(workersCapacityUnits(fresh(), NOW - 15_001, NOW)).toBe(0);
    expect(workersCapacityUnits(fresh(), NOW + 5_001, NOW)).toBe(0);
    expect(workersCapacityUnits(fresh({ cpuUtilization: null }), NOW, NOW)).toBe(0);
    const { diskFreeBytes: _diskFreeBytes, ...withoutDisk } = fresh();
    expect(workersCapacityUnits(withoutDisk, NOW, NOW)).toBe(0);
    expect(workersCapacityUnits(fresh({ diskFreeBytes: null }), NOW, NOW)).toBe(0);
    expect(workersCapacityUnits(fresh({ diskFreeBytes: 0 }), NOW, NOW)).toBe(0);
  });
});

describe("workers reservation ledger", () => {
  it("reserves the last unit atomically for the first adjacent attempt only", () => {
    const ledger = new WorkersReservationLedger();
    expect(ledger.tryBind("unknown", "worker-a", new Map([["worker-a", Number.NaN]]))).toBe(false);
    const capacity = new Map([["worker-a", 1]]);
    expect(ledger.tryBind("command-1", "worker-a", capacity)).toBe(true);
    expect(ledger.tryBind("command-2", "worker-a", capacity)).toBe(false);
    expect(ledger.reservedCount("worker-a")).toBe(1);
    expect(ledger.boundEnvironmentId("command-2")).toBeNull();
  });

  it("keeps the original destination on replay and never moves a bound command", () => {
    const ledger = new WorkersReservationLedger();
    const capacity = new Map([
      ["worker-a", 4],
      ["worker-b", 4],
    ]);
    expect(ledger.tryBind("command-1", "worker-a", capacity)).toBe(true);
    // Same command replayed (lost receipt / retry): same destination, no rerank.
    expect(ledger.tryBind("command-1", "worker-a", capacity)).toBe(true);
    expect(ledger.tryBind("command-1", "worker-b", capacity)).toBe(false);
    expect(ledger.bind("command-1", "worker-b")).toBe("worker-a");
    expect(ledger.boundEnvironmentId("command-1")).toBe("worker-a");
  });

  it("releases at terminal or pre-start abandonment so the unit can be reused", () => {
    const ledger = new WorkersReservationLedger();
    const capacity = new Map([["worker-a", 1]]);
    expect(ledger.tryBind("command-1", "worker-a", capacity)).toBe(true);
    expect(ledger.release("command-1")).toBe(true);
    expect(ledger.release("command-1")).toBe(false);
    expect(ledger.tryBind("command-2", "worker-a", capacity)).toBe(true);
  });

  it("refuses admission with zero measured capacity", () => {
    const ledger = new WorkersReservationLedger();
    expect(ledger.tryBind("command-1", "worker-a", new Map([["worker-a", 0]]))).toBe(false);
    expect(ledger.tryBind("command-1", "worker-a", new Map())).toBe(false);
  });
});
