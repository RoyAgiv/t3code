import type {
  OrchestrationV2CreateWorkersInput,
  OrchestrationV2WorkersOutcome,
} from "./orchestrationV2.ts";

/** Private protocol contract. No endpoint, issuer, session or storage is installed. */
export const OWNER_WORKERS_JOURNAL_PROTOCOL = "owner-workers-journal/v1" as const;

/** Outer ceiling for this owner's native Workers feature. Live enrollment,
 * admission, holds and exact project mapping must further restrict it.
 * Never infer a destination from an alias, model or display name.
 */
export function isOwnerWorkerHost(value: unknown): value is string {
  return (
    value === "hyde-linux-mini-m4-1" ||
    value === "hyde-linux-mini-m1-1" ||
    value === "hyde-linux-corsair-2014" ||
    value === "hyde-xps-1"
  );
}

export interface OwnerWorkersJournalIntent {
  readonly environmentId: string;
  readonly projectId: string;
  readonly intent: OrchestrationV2CreateWorkersInput;
}

export interface OwnerWorkersJournalProjectRef {
  readonly environmentId: string;
  readonly projectId: string;
}

export interface OwnerWorkersJournalProjectMapping extends OwnerWorkersJournalProjectRef {
  readonly logicalProjectId: string;
  readonly repoIdentity: string;
}

export type OwnerWorkersJournalWorkersEntry = {
  readonly draftId: string;
  readonly mode: "workers";
  readonly saved: OwnerWorkersJournalIntent;
};
export type OwnerWorkersJournalLocalEntry = { readonly draftId: string; readonly mode: "macbook" };
export type OwnerWorkersJournalEntry =
  | OwnerWorkersJournalWorkersEntry
  | OwnerWorkersJournalLocalEntry;

export type OwnerWorkersJournalRequest =
  | { readonly operation: "read"; readonly draftId: string }
  | {
      readonly operation: "rememberWorkers";
      readonly draftId: string;
      readonly saved: OwnerWorkersJournalIntent;
    }
  | { readonly operation: "reserveExplicitLocal"; readonly draftId: string }
  | { readonly operation: "resolveProject"; readonly source: OwnerWorkersJournalProjectRef };

export type OwnerWorkersJournalResponse =
  | {
      readonly operation: "read";
      readonly draftId: string;
      readonly state: "verified_absent" | "unknown";
    }
  | {
      readonly operation: "read";
      readonly draftId: string;
      readonly state: "present";
      readonly entry: OwnerWorkersJournalEntry;
    }
  | {
      readonly operation: "rememberWorkers";
      readonly draftId: string;
      readonly state: "stored" | "existing";
      readonly entry: OwnerWorkersJournalWorkersEntry;
    }
  | {
      readonly operation: "reserveExplicitLocal";
      readonly draftId: string;
      readonly state: "stored" | "existing";
      readonly entry: OwnerWorkersJournalLocalEntry;
    }
  | {
      readonly operation: "rememberWorkers" | "reserveExplicitLocal";
      readonly draftId: string;
      readonly state: "conflict" | "unknown";
    }
  | {
      readonly operation: "resolveProject";
      readonly state: "verified";
      readonly mapping: OwnerWorkersJournalProjectMapping;
    }
  | { readonly operation: "resolveProject"; readonly state: "unknown" };

/** These fields describe an independently verified capability, not proof in themselves. */
export interface OwnerWorkersJournalReady {
  readonly protocol: typeof OWNER_WORKERS_JOURNAL_PROTOCOL;
  readonly journal: "canonical_owner_draft_atomic";
  readonly mapping: "owner_verified";
  readonly custody: "canonical_command_history";
}

/** Separately enrolled, authenticated canonical gateway connection.
 * The owner/session/issuer scope is established internally, not caller data.
 * Current gateway has no implementation of this contract.
 */
export interface OwnerWorkersCanonicalConnection {
  /** Checks session revocation, link/issuer epoch and canonical connection custody. */
  isCurrent(): Promise<boolean>;
  readiness(): Promise<unknown>;
  /** Independently verifies canonical authority; transport assertions alone are not proof. */
  verifyReadiness(witness: unknown): Promise<OwnerWorkersJournalReady | null>;
  /** Atomically compare-create owner/draft mode and exact intent across devices/restarts.
   * New entries validate the exact source logical repo mapping under the same transaction.
   * Existing exact entries are immutable; conflict and partial history never imply absence.
   */
  request(input: OwnerWorkersJournalRequest): Promise<unknown>;
  /** Independent canonical witness verification binds request, owner, generation and custody. */
  verifyResponse(
    input: OwnerWorkersJournalRequest,
    witness: unknown,
  ): Promise<OwnerWorkersJournalResponse | null>;
  /** Native receiver independently rechecks current authenticated claim and exact journal before effect. */
  createWorkers(input: OrchestrationV2CreateWorkersInput): Promise<OrchestrationV2WorkersOutcome>;
  workerReceipt(input: OrchestrationV2CreateWorkersInput): Promise<OrchestrationV2WorkersOutcome>;
}
