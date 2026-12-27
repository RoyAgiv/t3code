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
 * The descriptor lacks a production role. Owner policy must name both admitted
 * workers and held production identities by stable enrollment ID or defer.
 * Never guess a worker or treat an empty allowlist as all Linux.
 */
export function hasAuthoritativePlacementPolicy(policy: OwnerPlacementPolicy): boolean {
  return policy.workerEnvironmentIds.length > 0 && policy.heldEnvironmentIds.length > 0;
}

/**
 * Fresh drafts require confirmed Linux and an admitted ID; held production
 * and the configured workstation always exclude. Unknown, missing or stale is not admission.
 * Caller checks connection/provider/project/measured resources/link; backend owns reservations.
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
