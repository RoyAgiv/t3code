import type {
  OrchestrationV2CreateWorkersInput,
  OrchestrationV2WorkerReceipt,
  OrchestrationV2WorkersOutcome,
} from "@t3tools/contracts/orchestrationV2";

export interface OwnerWorkersSavedIntent {
  readonly environmentId: string;
  readonly projectId: string;
  readonly intent: OrchestrationV2CreateWorkersInput;
}

/** Bound by the owner-authenticated client composition, never a selected worker or display label. */
export interface OwnerWorkersClientPort {
  readonly resolveProject: (reference: {
    readonly environmentId: string;
    readonly projectId: string;
  }) => Promise<{ readonly logicalProjectId: string; readonly repoIdentity: string } | null>;
  readonly createWorkers: (
    intent: OrchestrationV2CreateWorkersInput,
  ) => Promise<OrchestrationV2WorkersOutcome>;
  readonly workerReceipt: (
    intent: OrchestrationV2CreateWorkersInput,
  ) => Promise<OrchestrationV2WorkersOutcome>;
  /** Owner-scoped durable compare-and-create. Must survive process restart and reject conflicting writes. */
  readonly rememberIntent: (
    draftId: string,
    saved: OwnerWorkersSavedIntent,
  ) => Promise<"stored" | "existing" | "conflict" | "unavailable">;
  /** null only after a verified journal read; error/unknown must throw. */
  readonly readIntent: (draftId: string) => Promise<OwnerWorkersSavedIntent | null>;
  /** Same owner-global draft journal: atomically reserve explicit local mode before a local launch.
   * Must conflict with any Workers intent and be idempotent only for already reserved local mode.
   */
  readonly reserveExplicitLocal: (draftId: string) => Promise<boolean>;
}

/** Device-private durable draft marker. No remote destination is inferred from it.
 * The owner-global journal still governs every provisioned Workers command.
 */
export interface OwnerWorkersLocalMarker {
  read(draftId: string): Promise<"workers" | "macbook" | "absent" | "unknown">;
  reserve(draftId: string, mode: "workers" | "macbook"): Promise<boolean>;
}

export interface OwnerWorkersDraft {
  readonly draftId: string;
  readonly environmentId: string;
  readonly projectId: string;
  readonly title: string;
  readonly message: string;
  readonly modelSelection?: OrchestrationV2CreateWorkersInput["modelSelection"];
  readonly unsupportedContext: boolean;
  readonly workerEnvironmentIds: ReadonlyArray<string>;
  readonly heldEnvironmentIds: ReadonlyArray<string>;
  readonly macbookEnvironmentId: string;
}

export type OwnerWorkersResult =
  | { readonly status: "accepted"; readonly receipt: OrchestrationV2WorkerReceipt }
  | { readonly status: "blocked"; readonly reason: string };

let installedPort: OwnerWorkersClientPort | null = null;

/** Provisioning must use the authenticated owner scope + trusted authority transport.
 * No port is installed in this source candidate. A generic existing host RPC connection is not a port.
 */
export function registerOwnerWorkersPort(port: OwnerWorkersClientPort | null): void {
  installedPort = port;
}

const canonical = (value: unknown) =>
  JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === "object" && entry !== null && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : entry,
  );

const blocked = (reason: string): OwnerWorkersResult => ({ status: "blocked", reason });
const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const commandFor = (draftId: string) => "workers-" + draftId;
const inFlight = new Map<string, Promise<OwnerWorkersResult>>();

function accepted(
  outcome: OrchestrationV2WorkersOutcome,
  commandId: string,
  draft: OwnerWorkersDraft,
): OwnerWorkersResult {
  if (outcome.status !== "accepted")
    return blocked(outcome.commandId === commandId ? outcome.reason : "receipt_unknown");
  const r = outcome.receipt;
  if (
    r.commandId !== commandId ||
    !nonempty(r.host) ||
    !nonempty(r.environmentId) ||
    !nonempty(r.projectId) ||
    !nonempty(r.threadId) ||
    r.environmentId === draft.macbookEnvironmentId ||
    draft.heldEnvironmentIds.includes(r.environmentId) ||
    !draft.workerEnvironmentIds.includes(r.environmentId)
  )
    return blocked("receipt_unknown");
  return { status: "accepted", receipt: r };
}

async function execute(
  port: OwnerWorkersClientPort,
  draft: OwnerWorkersDraft,
): Promise<OwnerWorkersResult> {
  const commandId = commandFor(draft.draftId);
  if (!/^[A-Za-z0-9:_%.-]{1,300}$/.test(commandId)) return blocked("invalid_draft_identity");
  // Owner port and source project may have disappeared since the draft was opened.
  // Recover the original saved authority intent, never rank a replacement.
  const previous = await port.readIntent(draft.draftId);
  let intent: OrchestrationV2CreateWorkersInput;
  if (previous !== null) {
    if (
      previous.environmentId !== draft.environmentId ||
      previous.projectId !== draft.projectId ||
      previous.intent.commandId !== commandId ||
      previous.intent.title !== draft.title ||
      previous.intent.message !== draft.message ||
      canonical(previous.intent.modelSelection ?? null) !== canonical(draft.modelSelection ?? null)
    )
      return blocked("intent_conflict");
    intent = previous.intent;
  } else {
    const project = await port.resolveProject({
      environmentId: draft.environmentId,
      projectId: draft.projectId,
    });
    if (!project || !nonempty(project.logicalProjectId) || !nonempty(project.repoIdentity))
      return blocked("no_verified_project");
    intent = {
      commandId,
      logicalProjectId: project.logicalProjectId,
      repoIdentity: project.repoIdentity,
      title: draft.title,
      message: draft.message,
      ...(draft.modelSelection === undefined ? {} : { modelSelection: draft.modelSelection }),
    };
    const saved = { environmentId: draft.environmentId, projectId: draft.projectId, intent };
    const stored = await port.rememberIntent(draft.draftId, saved);
    if (stored === "conflict" || stored === "unavailable") return blocked(stored);
    const readback = await port.readIntent(draft.draftId);
    if (!readback || canonical(readback) !== canonical(saved)) return blocked("intent_not_durable");
    intent = readback.intent;
  }
  // Even first attempt reads canonical history. Only positive, complete
  // not-started witness from the owner service permits the sole create RPC.
  const receipt = await port.workerReceipt(intent);
  if (
    receipt.status !== "unavailable" ||
    receipt.reason !== "not_started" ||
    receipt.commandId !== commandId
  )
    return accepted(receipt, commandId, draft);
  return accepted(await port.createWorkers(intent), commandId, draft);
}

export async function submitOwnerWorkers(
  draft: OwnerWorkersDraft,
  marker: OwnerWorkersLocalMarker,
): Promise<OwnerWorkersResult> {
  const port = installedPort;
  if (port === null) return blocked("not_provisioned");
  if (draft.unsupportedContext) return blocked("attachments_or_context_unsupported");
  if (!draft.workerEnvironmentIds.length || !draft.heldEnvironmentIds.length)
    return blocked("owner_policy_unavailable");
  if (!nonempty(draft.message) || !nonempty(draft.title) || !draft.modelSelection)
    return blocked("incomplete_intent");
  // No local dispatch or fallback. The service also single-flights and
  // verifies immutable canonical history across devices/restarts.
  if (inFlight.has(draft.draftId)) return blocked("pending");
  const operation = (async () => {
    if (!(await marker.reserve(draft.draftId, "workers"))) return blocked("local_mode_conflict");
    return execute(port, draft);
  })().catch(() => blocked("receipt_unknown"));
  inFlight.set(draft.draftId, operation);
  try {
    return await operation;
  } finally {
    if (inFlight.get(draft.draftId) === operation) inFlight.delete(draft.draftId);
  }
}

/** Local opt-in is not a fallback for an existing Workers command.
 * A missing/unavailable owner journal is not proof of absence.
 */
export async function ownerWorkersLocalCanStart(
  draftId: string,
  marker: OwnerWorkersLocalMarker,
): Promise<boolean> {
  const port = installedPort;
  if (inFlight.has(draftId)) return false;
  // The device-local draft marker is durably set before any Workers create.
  // A genuinely explicit local-only draft may use the existing local path
  // when no owner transport is provisioned. A previously marked Workers
  // draft never becomes local just because that transport disconnected.
  try {
    if (!(await marker.reserve(draftId, "macbook"))) return false;
    return port === null || (await port.reserveExplicitLocal(draftId));
  } catch {
    return false;
  }
}
