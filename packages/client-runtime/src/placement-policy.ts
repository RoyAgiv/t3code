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
 * Whether automatic placement has authoritative evidence to run at all. The
 * environment descriptor carries no production role, so the owner policy must
 * positively name admitted workers AND held production identities by stable
 * enrollment ID. Until both are present, automatic placement defers — it
 * never guesses a worker, and never treats an empty allowlist as "all linux".
 */
export function hasAuthoritativePlacementPolicy(policy: OwnerPlacementPolicy): boolean {
  return policy.workerEnvironmentIds.length > 0 && policy.heldEnvironmentIds.length > 0;
}

/**
 * Whether this machine may receive a fresh draft under Automatic workers:
 * positively classified linux, positively admitted in the owner allowlist,
 * and never a held production identity — held wins even when the same ID is
 * allowlisted — nor the configured workstation. Unknown, missing, or stale
 * classification is not admission. Connection, provider, project, measured
 * resources, and link eligibility stay with the caller; this client-side
 * admission is not fleet-wide enforcement (backend reservations are separate).
 */
export function isAutomaticWorkerEnvironment(
  candidate: PlacementEnvironmentCandidate,
  policy: OwnerPlacementPolicy,
): boolean {
  if (!hasAuthoritativePlacementPolicy(policy)) return false;
  if (candidate.os !== "linux") return false;
  if (candidate.environmentId === policy.macbookEnvironmentId) return false;
  if (policy.heldEnvironmentIds.includes(candidate.environmentId as EnvironmentId)) return false;
  return policy.workerEnvironmentIds.includes(candidate.environmentId as EnvironmentId);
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
