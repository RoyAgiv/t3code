import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OwnerPlacementPolicy } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  automaticWorkerEnvironmentIds,
  isAutomaticWorkerEnvironment,
  macbookEnvironmentId,
  type PlacementEnvironmentCandidate,
} from "./placement-policy.ts";

const id = (value: string) => EnvironmentId.make(value);
const candidate = (
  environmentId: string,
  os: PlacementEnvironmentCandidate["os"],
): PlacementEnvironmentCandidate => ({ environmentId, os });

const macbook = id("env-macbook");
const workerA = id("env-worker-a");
const workerB = id("env-worker-b");
const held = id("env-held-production");
const policy: OwnerPlacementPolicy = {
  macbookEnvironmentId: macbook,
  workerEnvironmentIds: [workerA, workerB, held],
  heldEnvironmentIds: [held],
};

describe("automatic workers", () => {
  it("accepts only positively classified linux workers in the owner allowlist", () => {
    expect(isAutomaticWorkerEnvironment(candidate(workerA, "linux"), policy)).toBe(true);
    expect(isAutomaticWorkerEnvironment(candidate(workerB, "linux"), policy)).toBe(true);
    // The held production machine is never automatic, even when allowlisted.
    expect(isAutomaticWorkerEnvironment(candidate(held, "linux"), policy)).toBe(false);
    // The MacBook is never automatic, whatever its reported platform.
    expect(isAutomaticWorkerEnvironment(candidate(macbook, "darwin"), policy)).toBe(false);
    expect(isAutomaticWorkerEnvironment(candidate(macbook, "linux"), policy)).toBe(false);
    // Linux machines outside the allowlist are not authorized workers.
    expect(isAutomaticWorkerEnvironment(candidate("env-other-linux", "linux"), policy)).toBe(
      false,
    );
  });

  it("never classifies by label or icon: only the actual platform.os counts", () => {
    expect(isAutomaticWorkerEnvironment(candidate(workerA, "darwin"), policy)).toBe(false);
    expect(isAutomaticWorkerEnvironment(candidate(workerA, "windows"), policy)).toBe(false);
    expect(isAutomaticWorkerEnvironment(candidate(workerA, "unknown"), policy)).toBe(false);
    expect(isAutomaticWorkerEnvironment(candidate(workerA, undefined), policy)).toBe(false);
  });

  it("without an allowlist, every positively classified linux machine except held counts", () => {
    const openPolicy: OwnerPlacementPolicy = {
      macbookEnvironmentId: macbook,
      workerEnvironmentIds: [],
      heldEnvironmentIds: [held],
    };
    expect(isAutomaticWorkerEnvironment(candidate("env-any-linux", "linux"), openPolicy)).toBe(
      true,
    );
    expect(isAutomaticWorkerEnvironment(candidate(held, "linux"), openPolicy)).toBe(false);
    expect(isAutomaticWorkerEnvironment(candidate(macbook, "linux"), openPolicy)).toBe(false);
  });

  it("lists worker ids in candidate order without duplicates", () => {
    expect(
      automaticWorkerEnvironmentIds(
        [
          candidate(macbook, "darwin"),
          candidate(workerB, "linux"),
          candidate(held, "linux"),
          candidate(workerA, "linux"),
          candidate(workerA, "linux"),
          candidate("env-offline-linux", undefined),
        ],
        policy,
      ),
    ).toEqual([workerB, workerA]);
  });
});

describe("macbook placement", () => {
  it("resolves only the exact configured darwin identity", () => {
    expect(
      macbookEnvironmentId(
        [candidate(workerA, "linux"), candidate(macbook, "darwin")],
        policy,
      ),
    ).toBe(macbook);
  });

  it("never falls back to the primary or a darwin machine with another identity", () => {
    expect(
      macbookEnvironmentId([candidate(workerA, "linux"), candidate("env-other-mac", "darwin")], policy),
    ).toBeNull();
    // The configured identity reporting linux (or nothing yet) is not enrolled as the MacBook.
    expect(macbookEnvironmentId([candidate(macbook, "linux")], policy)).toBeNull();
    expect(macbookEnvironmentId([candidate(macbook, undefined)], policy)).toBeNull();
  });
});
