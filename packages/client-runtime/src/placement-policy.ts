import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OwnerPlacementPolicy } from "@t3tools/contracts/settings";

/**
 * One enrolled machine as placement sees it. `os` is the descriptor's actual
 * `platform.os` — never a display label or a custom machine icon, either of
 * which a machine (or its owner) can set freely.
 */
export interface PlacementEnvironmentCandidate {
  readonly environmentId: string;
  readonly os: string | undefined;
}

/**
 * Whether this machine may receive a fresh draft under Automatic workers:
 * positively classified linux, an authorized worker when the owner configured
 * an allowlist, and never the configured workstation or a held machine.
 * Connection, provider, project, and link eligibility stay with the caller.
 */
export function isAutomaticWorkerEnvironment(
  candidate: PlacementEnvironmentCandidate,
  policy: OwnerPlacementPolicy,
): boolean {
  if (candidate.os !== "linux") return false;
  if (candidate.environmentId === policy.macbookEnvironmentId) return false;
  if (policy.heldEnvironmentIds.includes(candidate.environmentId as EnvironmentId)) return false;
  return (
    policy.workerEnvironmentIds.length === 0 ||
    policy.workerEnvironmentIds.includes(candidate.environmentId as EnvironmentId)
  );
}

/** Automatic worker IDs among `candidates`, in candidate order, deduplicated. */
export function automaticWorkerEnvironmentIds(
  candidates: ReadonlyArray<PlacementEnvironmentCandidate>,
  policy: OwnerPlacementPolicy,
): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.environmentId)) continue;
    seen.add(candidate.environmentId);
    if (isAutomaticWorkerEnvironment(candidate, policy)) ids.push(candidate.environmentId);
  }
  return ids;
}

/**
 * The configured workstation's ID when that exact enrolled identity reports
 * darwin. A darwin machine with any other identity — including the client's
 * primary environment — never stands in for it.
 */
export function macbookEnvironmentId(
  candidates: ReadonlyArray<PlacementEnvironmentCandidate>,
  policy: OwnerPlacementPolicy,
): string | null {
  const match = candidates.find(
    (candidate) =>
      candidate.environmentId === policy.macbookEnvironmentId && candidate.os === "darwin",
  );
  return match ? match.environmentId : null;
}
