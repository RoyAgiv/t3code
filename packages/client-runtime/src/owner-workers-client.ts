import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { OwnerPlacementPolicy } from "@t3tools/contracts/settings";
import { isOwnerWorkerHost } from "@t3tools/contracts/ownerWorkersJournal";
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
    canDispatch?: () => boolean,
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
export type OwnerWorkersMarkerReservation = "created" | "existing" | "conflict" | "unknown";

export interface OwnerWorkersLocalMarker {
  read(draftId: string): Promise<"workers" | "macbook" | "absent" | "unknown">;
  /** One locked read/compare/write/readback, distinguishing new from existing. */
  reserve(draftId: string, mode: "workers" | "macbook"): Promise<OwnerWorkersMarkerReservation>;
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

/** Only the trusted owner session can supply a policy and a durable device marker.
 * Install the profile before enabling the composer, even if the port is offline. */
export interface OwnerWorkersProfile {
  readonly policy: OwnerPlacementPolicy;
  readonly marker: OwnerWorkersLocalMarker;
}
type OwnerWorkersRegistration = {
  readonly port: OwnerWorkersClientPort | null;
  readonly profile?: OwnerWorkersProfile;
};
const listeners = new Set<() => void>();
export function subscribeOwnerWorkers(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function ownerWorkersProfile(): OwnerWorkersProfile | null {
  return installedRegistration.profile ?? null;
}

let installedRegistration: OwnerWorkersRegistration = { port: null };
const acceptedRegistrations = new WeakMap<OrchestrationV2WorkerReceipt, OwnerWorkersRegistration>();
const isCurrent = (registration: OwnerWorkersRegistration): boolean =>
  installedRegistration === registration;

/** Check at the actual adoption point, not just while the RPC is awaiting. */
export function isCurrentOwnerWorkersReceipt(receipt: OrchestrationV2WorkerReceipt): boolean {
  return (
    installedRegistration.port !== null &&
    acceptedRegistrations.get(receipt) === installedRegistration
  );
}

/** Provisioning must use the authenticated owner scope + trusted authority transport.
 * No port is installed in this source candidate. A generic existing host RPC connection is not a port.
 */
export function registerOwnerWorkersPort(
  port: OwnerWorkersClientPort | null,
  profile?: OwnerWorkersProfile,
): void {
  // Every explicit registration is a new generation, including re-registering
  // the same object after disconnect. Only the trusted composition may install it.
  // A connection loss cannot turn a protected mobile draft into a generic
  // remembered-environment send. Keep the surface locked until re-enrollment.
  const active = profile ?? installedRegistration.profile;
  installedRegistration = active
    ? {
        port: profile ? port : null,
        profile: Object.freeze({
          policy: snapshot(active.policy),
          marker: active.marker,
        }),
      }
    : { port };
  for (const listener of listeners) listener();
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
  registration: OwnerWorkersRegistration,
): OwnerWorkersResult {
  if (!isCurrent(registration)) return blocked("owner_registration_changed");
  if (outcome.status !== "accepted")
    return blocked(outcome.commandId === commandId ? outcome.reason : "receipt_unknown");
  const r = outcome.receipt;
  if (
    r.commandId !== commandId ||
    !isOwnerWorkerHost(r.host) ||
    !nonempty(r.environmentId) ||
    !nonempty(r.projectId) ||
    !nonempty(r.threadId) ||
    r.environmentId === draft.macbookEnvironmentId ||
    draft.heldEnvironmentIds.includes(r.environmentId) ||
    !draft.workerEnvironmentIds.includes(r.environmentId)
  )
    return blocked("receipt_unknown");
  // Never tag the raw transport object: a new registration may receive the
  // same raw object. Each accepted snapshot belongs only to this generation.
  const receipt = Object.freeze({ ...r });
  acceptedRegistrations.set(receipt, registration);
  return { status: "accepted", receipt };
}

// One budget for the whole attempt, including marker locks and journal I/O.
// A timeout is never proof that the owner did not accept the command. Fence
// continuations as well as releasing the UI, including after a sleeping laptop wakes.
const sendBudgetMs = 30_000;
async function withinSendBudget<T>(
  registration: OwnerWorkersRegistration,
  expired: T,
  work: (current: () => boolean) => Promise<T>,
): Promise<T> {
  const deadline = DateTime.toEpochMillis(DateTime.nowUnsafe()) + sendBudgetMs;
  return Effect.runPromise(
    Effect.tryPromise({
      try: async (signal) => {
        const current = () =>
          !signal.aborted &&
          isCurrent(registration) &&
          DateTime.toEpochMillis(DateTime.nowUnsafe()) < deadline;
        const result = await work(current);
        return current() ? result : expired;
      },
      catch: () => expired,
    }).pipe(
      Effect.orElseSucceed(() => expired),
      Effect.timeoutOrElse({ duration: sendBudgetMs, orElse: () => Effect.succeed(expired) }),
    ),
  );
}

async function execute(
  port: OwnerWorkersClientPort,
  draft: OwnerWorkersDraft,
  registration: OwnerWorkersRegistration,
  recoverOnly: boolean,
  current: () => boolean,
): Promise<OwnerWorkersResult> {
  const commandId = commandFor(draft.draftId);
  if (!/^[A-Za-z0-9:_%.-]{1,300}$/.test(commandId)) return blocked("invalid_draft_identity");
  // Owner port and source project may have disappeared since the draft was opened.
  // Recover the original saved authority intent, never rank a replacement.
  const previous = snapshot(await port.readIntent(draft.draftId));
  if (!current()) return blocked("owner_registration_changed");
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
    // An existing Workers marker is not a new draft. A missing journal row
    // under this registration is not authority to recreate an earlier command.
    if (recoverOnly) return blocked("receipt_unknown");
    const project = await port.resolveProject({
      environmentId: draft.environmentId,
      projectId: draft.projectId,
    });
    if (!current()) return blocked("owner_registration_changed");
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
    const saved = snapshot({
      environmentId: draft.environmentId,
      projectId: draft.projectId,
      intent,
    });
    const stored = await port.rememberIntent(draft.draftId, saved);
    if (!current()) return blocked("owner_registration_changed");
    if (stored === "conflict" || stored === "unavailable") return blocked(stored);
    const readback = snapshot(await port.readIntent(draft.draftId));
    if (!current()) return blocked("owner_registration_changed");
    if (!readback || canonical(readback) !== canonical(saved)) return blocked("intent_not_durable");
    intent = readback.intent;
  }
  // Even first attempt reads canonical history. Only positive, complete
  // not-started witness from the owner service permits the sole create RPC.
  const receipt = await port.workerReceipt(intent);
  if (!current()) return blocked("owner_registration_changed");
  if (
    receipt.status !== "unavailable" ||
    receipt.reason !== "not_started" ||
    receipt.commandId !== commandId
  )
    return accepted(receipt, commandId, draft, registration);
  const created = await port.createWorkers(intent, current);
  if (!current()) return blocked("receipt_unknown");
  return accepted(created, commandId, draft, registration);
}

// Capture before the first await. Draft editors and mutable RPC buffers may
// change while a reservation is in flight. Never move the single-flight key.
function snapshot<T>(value: T): T {
  const copy = JSON.parse(canonical(value)) as T;
  function freeze(entry: unknown): void {
    if (entry === null || typeof entry !== "object") return;
    for (const child of Object.values(entry)) freeze(child);
    Object.freeze(entry);
  }
  freeze(copy);
  return copy;
}

export async function submitOwnerWorkers(
  source: OwnerWorkersDraft,
  marker: OwnerWorkersLocalMarker,
): Promise<OwnerWorkersResult> {
  const registration = installedRegistration;
  const port = registration.port;
  if (port === null || (registration.profile && marker !== registration.profile.marker))
    return blocked("not_provisioned");
  let draft: OwnerWorkersDraft;
  try {
    draft = snapshot(source);
  } catch {
    return blocked("incomplete_intent");
  }
  const policy = registration.profile?.policy;
  if (
    policy &&
    (policy.macbookEnvironmentId !== draft.macbookEnvironmentId ||
      canonical(policy.workerEnvironmentIds) !== canonical(draft.workerEnvironmentIds) ||
      canonical(policy.heldEnvironmentIds) !== canonical(draft.heldEnvironmentIds))
  ) {
    return blocked("owner_policy_unavailable");
  }
  if (draft.unsupportedContext) return blocked("attachments_or_context_unsupported");
  if (!draft.workerEnvironmentIds.length || !draft.heldEnvironmentIds.length)
    return blocked("owner_policy_unavailable");
  if (!nonempty(draft.message) || !nonempty(draft.title) || !draft.modelSelection)
    return blocked("incomplete_intent");
  // No local dispatch or fallback. The service also single-flights and
  // verifies immutable canonical history across devices/restarts.
  if (inFlight.has(draft.draftId)) return blocked("pending");
  const operation = withinSendBudget(registration, blocked("receipt_unknown"), async (current) => {
    // Only the marker's locked read/compare/create witness can establish that
    // this is a fresh draft. A pre-read may race another tab or owner.
    const reserved = await marker.reserve(draft.draftId, "workers");
    if (!current()) return blocked("owner_registration_changed");
    if (reserved === "conflict") return blocked("local_mode_conflict");
    if (reserved !== "created" && reserved !== "existing") return blocked("receipt_unknown");
    return execute(port, draft, registration, reserved === "existing", current);
  }).catch(() =>
    blocked(isCurrent(registration) ? "receipt_unknown" : "owner_registration_changed"),
  );
  inFlight.set(draft.draftId, operation);
  try {
    const result = await operation;
    return isCurrent(registration) ? result : blocked("owner_registration_changed");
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
  const registration = installedRegistration;
  const port = registration.port;
  if (
    inFlight.has(draftId) ||
    (registration.profile && (!port || marker !== registration.profile.marker))
  )
    return false;
  // The device-local draft marker is durably set before any Workers create.
  // A genuinely explicit local-only draft may use the existing local path
  // when no owner transport is provisioned. A previously marked Workers
  // draft never becomes local just because that transport disconnected.
  try {
    return await withinSendBudget(registration, false, async (current) => {
      const markerReservation = await marker.reserve(draftId, "macbook");
      if (!current() || (markerReservation !== "created" && markerReservation !== "existing"))
        return false;
      if (port === null) return registration.profile === undefined;
      const reserved = await port.reserveExplicitLocal(draftId);
      return current() && reserved;
    });
  } catch {
    return false;
  }
}
