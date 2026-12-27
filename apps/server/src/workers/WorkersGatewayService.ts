// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous digest binds intent before entering the process-local single-flight gate.
import * as NodeCrypto from "node:crypto";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import type {
  OrchestrationV2CreateWorkersInput,
  OrchestrationV2WorkerReceipt,
  OrchestrationV2WorkersOutcome,
} from "@t3tools/contracts/orchestrationV2";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import {
  isOwnerWorkerHost,
  type OwnerWorkersJournalRequest,
} from "@t3tools/contracts/ownerWorkersJournal";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";

export class WorkersUnauthorizedError extends Schema.TaggedError<WorkersUnauthorizedError>()(
  "WorkersUnauthorizedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Workers requires a verified owner identity.";
  }
}

/** Private, owner-sealed account mapping; validates device proof and revocation. */
export interface WorkersIdentityVerifier {
  verify(session: AuthenticatedSession): Promise<string | null>;
}

export interface WorkersGatewayWireCandidate {
  readonly Host: string;
  readonly Environment_Id: string;
  readonly Native_Project_Id: string;
}

/** Application-side create intent; transport allocates and substitutes the
 * issued gateway Command_Id and Request_Id inside the authenticated bridge.
 * Never submit this application envelope directly to gateway_t3_conversations.
 */
export interface WorkersGatewayWireInput {
  readonly Action: "create";
  readonly Workers: {
    readonly Logical_Project_Id: string;
    readonly Repo_Identity: string;
    readonly Candidates: ReadonlyArray<WorkersGatewayWireCandidate>;
  };
  readonly Title: string;
  readonly Message: string;
  readonly Model_Selection?: OrchestrationV2CreateWorkersInput["modelSelection"];
  readonly Command_Id: string;
}

export interface WorkersAuthorityKey {
  readonly ownerAccountId: string;
  readonly commandId: string;
}

export interface WorkersAuthorityIntent extends WorkersAuthorityKey {
  readonly intentFingerprint: string;
}

/** Exact owner-scoped, attested durable app↔issued command binding. */
export interface WorkersIssuedBinding extends WorkersAuthorityIntent {
  readonly issuedCommandId: string;
  readonly issuedRequestId: string;
  readonly issuerEpoch: string;
  readonly custodyOriginId: string;
  readonly inputSha256: string;
}

/** Provisioned verifier must independently verify issuer attestation, immutable
 * owner/global allocation and request-to-original-receipt custody. For pending
 * it verifies that request's exact allocation; for accepted it proves that the
 * unmodified native receipt belongs to the issued request. No default verifier.
 */
export interface VerifiedWorkersReservation {
  readonly binding: WorkersIssuedBinding;
  /** Original issued native input held in custody, never the service-proof
   * envelope or the application intent. The verifier checks its semantics
   * and active custody generation before returning this private snapshot. */
  readonly nativeInputBytes: Uint8Array;
  readonly custodyEpoch: string;
  readonly candidate: WorkersGatewayWireCandidate;
  /** From the independent durable receipt. Null only while pending. */
  readonly threadId: string | null;
}

export interface WorkersIssuedBindingVerifier {
  verify(key: WorkersAuthorityIntent, witness: unknown): Promise<VerifiedWorkersReservation | null>;
}

/**
 * Only a provisioned service-authenticated transport may issue these witnesses.
 * Verified absence means complete canonical history and positive no-dispatch
 * proof, not a missing local record. Accepted witnesses carry the original
 * durable created receipt and immutable bound candidate, not a replay shell.
 */
export type WorkersAuthorityWitness =
  | (WorkersAuthorityKey & { readonly state: "verified_absent"; readonly historyVerified: true })
  | (WorkersAuthorityIntent & {
      readonly state: "pending";
      readonly historyVerified: true;
      readonly issuedBinding: WorkersIssuedBinding;
    })
  | (WorkersAuthorityIntent & {
      readonly state: "accepted";
      readonly historyVerified: true;
      readonly issuedBinding: WorkersIssuedBinding;
      readonly boundCandidate: WorkersGatewayWireCandidate;
      readonly receipt: unknown;
    });

/**
 * Create is the sole dispatch. Its implementation must atomically recheck
 * custody and intent before dispatch across processes/restarts; a read followed
 * by a create is not itself a durable lock. No implementation is installed.
 */
export interface WorkersGatewayTransport {
  create(input: WorkersGatewayWireInput, intent: WorkersAuthorityIntent): Promise<unknown>;
  receipt(key: WorkersAuthorityKey): Promise<unknown>;
}

export interface WorkersEnrolledMappingSupplier {
  candidatesFor(
    ownerAccountId: string,
    logicalProjectId: string,
    repoIdentity: string,
  ): Promise<ReadonlyArray<{
    host: string;
    environmentId: string;
    nativeProjectId: string;
    placement: "worker";
  }> | null>;
}

type JournalResponse =
  typeof import("@t3tools/contracts/orchestrationV2").OrchestrationV2RpcSchemas.ownerDraftRead.output.Type;
export interface WorkersGatewayDeps {
  readonly journal?: (input: OwnerWorkersJournalRequest) => Promise<JournalResponse>;
  readonly verifier: WorkersIdentityVerifier;
  readonly issuedBindingVerifier: WorkersIssuedBindingVerifier;
  readonly transport: WorkersGatewayTransport;
  readonly mappings: WorkersEnrolledMappingSupplier;
}

type AuthorityObservation =
  | { readonly state: "absent" }
  | { readonly state: "pending"; readonly fingerprint: string }
  | {
      readonly state: "accepted";
      readonly fingerprint: string;
      readonly receipt: OrchestrationV2WorkerReceipt;
    }
  | { readonly state: "unknown" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNonemptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const isFingerprint = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function fingerprint(input: OrchestrationV2CreateWorkersInput): string {
  const value = {
    project: input.logicalProjectId,
    repo: input.repoIdentity,
    title: input.title,
    message: input.message,
    model: input.modelSelection ?? null,
  };
  const stable = JSON.stringify(value, (_key, entry: unknown) =>
    isRecord(entry)
      ? Object.fromEntries(
          Object.entries(entry).sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        )
      : entry,
  );
  return NodeCrypto.createHash("sha256").update(stable).digest("hex");
}

function candidateMatches(
  left: WorkersGatewayWireCandidate,
  right: WorkersGatewayWireCandidate,
): boolean {
  return (
    left.Host === right.Host &&
    left.Environment_Id === right.Environment_Id &&
    left.Native_Project_Id === right.Native_Project_Id
  );
}

function readCandidate(raw: unknown): WorkersGatewayWireCandidate | null {
  if (
    !isRecord(raw) ||
    !isOwnerWorkerHost(raw.Host) ||
    !isNonemptyString(raw.Environment_Id) ||
    !isNonemptyString(raw.Native_Project_Id)
  )
    return null;
  return {
    Host: raw.Host,
    Environment_Id: raw.Environment_Id,
    Native_Project_Id: raw.Native_Project_Id,
  };
}

function validateReceipt(
  raw: unknown,
  binding: WorkersIssuedBinding,
  bound: WorkersGatewayWireCandidate,
): OrchestrationV2WorkerReceipt | null {
  if (!isRecord(raw)) return null;
  if (
    raw.Action !== "create" ||
    raw.Status !== "created" ||
    raw.Mutation_Performed !== true ||
    raw.Command_Id !== binding.issuedCommandId ||
    raw.Request_Id !== binding.issuedRequestId ||
    raw.Host !== bound.Host ||
    raw.Environment_Id !== bound.Environment_Id ||
    raw.Project_Id !== bound.Native_Project_Id ||
    !isNonemptyString(raw.Thread_Id)
  )
    return null;
  return {
    host: bound.Host,
    environmentId: bound.Environment_Id as EnvironmentId,
    projectId: bound.Native_Project_Id as ProjectId,
    threadId: raw.Thread_Id as ThreadId,
    commandId: binding.commandId,
  };
}

// Keep a private snapshot across verification. The transport may reuse its
// response object, and the verifier must not rewrite the evidence it checks.
function freezeEvidence(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) freezeEvidence(child);
}

async function observe(
  response: unknown,
  key: WorkersAuthorityKey,
  verifier: WorkersIssuedBindingVerifier,
  submitted?: ReadonlyArray<WorkersGatewayWireCandidate>,
): Promise<AuthorityObservation> {
  let raw: unknown;
  try {
    raw = structuredClone(response);
    freezeEvidence(raw);
  } catch {
    return { state: "unknown" };
  }
  if (
    !isRecord(raw) ||
    raw.ownerAccountId !== key.ownerAccountId ||
    raw.commandId !== key.commandId ||
    raw.historyVerified !== true
  )
    return { state: "unknown" };
  if (raw.state === "verified_absent")
    return Object.keys(raw).length === 4 ? { state: "absent" } : { state: "unknown" };
  if (
    !isFingerprint(raw.intentFingerprint) ||
    (raw.state !== "pending" && raw.state !== "accepted")
  )
    return { state: "unknown" };
  const claim = raw.issuedBinding;
  if (!isRecord(claim)) return { state: "unknown" };
  const intent = { ...key, intentFingerprint: raw.intentFingerprint };
  let proof: VerifiedWorkersReservation | null;
  try {
    proof = structuredClone(await verifier.verify(Object.freeze(intent), raw));
  } catch {
    return { state: "unknown" };
  }
  const binding = proof?.binding;
  const reserved = readCandidate(proof?.candidate);
  if (
    !proof ||
    !reserved ||
    (submitted && !submitted.some((candidate) => candidateMatches(candidate, reserved))) ||
    !binding ||
    binding.ownerAccountId !== key.ownerAccountId ||
    binding.commandId !== key.commandId ||
    binding.intentFingerprint !== raw.intentFingerprint ||
    !isNonemptyString(binding.issuedCommandId) ||
    !isNonemptyString(binding.issuedRequestId) ||
    !isNonemptyString(binding.issuerEpoch) ||
    !/^macs-connect-issued-v1:[A-Za-z0-9:_.%-]{1,220}$/.test(binding.issuedCommandId) ||
    !/^[A-Za-z0-9][A-Za-z0-9:_.@%-]{0,199}$/.test(binding.issuedRequestId) ||
    binding.issuedRequestId === binding.issuedCommandId ||
    !/^[A-Za-z0-9][A-Za-z0-9:_.@%-]{0,199}$/.test(binding.issuerEpoch) ||
    !isFingerprint(binding.custodyOriginId) ||
    !isFingerprint(binding.inputSha256) ||
    !isNonemptyString(proof.custodyEpoch) ||
    !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(proof.custodyEpoch) ||
    !(proof.nativeInputBytes instanceof Uint8Array) ||
    !proof.nativeInputBytes.byteLength ||
    proof.nativeInputBytes.byteLength > 262144 ||
    NodeCrypto.createHash("sha256").update(proof.nativeInputBytes).digest("hex") !==
      binding.inputSha256 ||
    Object.keys(claim).length !== 8 ||
    (
      [
        "ownerAccountId",
        "commandId",
        "intentFingerprint",
        "issuedCommandId",
        "issuedRequestId",
        "issuerEpoch",
        "custodyOriginId",
        "inputSha256",
      ] as const
    ).some((field) => !Object.hasOwn(claim, field) || claim[field] !== binding[field])
  )
    return { state: "unknown" };
  if (raw.state === "pending") {
    if (
      proof.threadId !== null ||
      Object.hasOwn(raw, "receipt") ||
      Object.hasOwn(raw, "boundCandidate")
    )
      return { state: "unknown" };
    return { state: "pending", fingerprint: raw.intentFingerprint };
  }
  const bound = readCandidate(raw.boundCandidate);
  if (!bound || !candidateMatches(reserved, bound)) return { state: "unknown" };
  const receipt = validateReceipt(raw.receipt, binding, bound);
  return receipt && proof.threadId === receipt.threadId
    ? { state: "accepted", fingerprint: raw.intentFingerprint, receipt: Object.freeze(receipt) }
    : { state: "unknown" };
}

function outcomeFor(
  observation: AuthorityObservation,
  commandId: string,
  expected?: string,
): OrchestrationV2WorkersOutcome {
  if (
    (observation.state === "accepted" || observation.state === "pending") &&
    expected !== undefined &&
    observation.fingerprint !== expected
  )
    return { status: "rejected", commandId, reason: "intent_conflict" };
  if (observation.state === "accepted") return { status: "accepted", receipt: observation.receipt };
  if (observation.state === "pending") return { status: "uncertain", commandId, reason: "pending" };
  if (observation.state === "absent")
    return { status: "unavailable", commandId, reason: "not_started" };
  return { status: "uncertain", commandId, reason: "receipt_unknown" };
}

export class WorkersGatewayService {
  readonly #deps: WorkersGatewayDeps;
  // Process-local coalescing only; durable identity, history, and intent stay
  // with the provisioned authority. Never infer absence after a restart.
  readonly #inflight = new Map<
    string,
    { fingerprint: string; operation: Promise<OrchestrationV2WorkersOutcome> }
  >();

  constructor(deps: WorkersGatewayDeps) {
    this.#deps = deps;
  }

  async #ownerFor(session: AuthenticatedSession, scope: AuthEnvironmentScope): Promise<string> {
    if (!session.scopes.includes(scope) || !isNonemptyString(session.proofKeyThumbprint))
      throw new WorkersUnauthorizedError({ cause: new Error("missing scope or device proof") });
    const owner = await this.#deps.verifier.verify(session);
    if (!isNonemptyString(owner))
      throw new WorkersUnauthorizedError({ cause: new Error("unverified owner") });
    return owner;
  }

  async #assertCurrentOwner(
    session: AuthenticatedSession,
    scope: AuthEnvironmentScope,
    owner: string,
  ): Promise<void> {
    if ((await this.#ownerFor(session, scope)) !== owner)
      throw new WorkersUnauthorizedError({ cause: new Error("owner identity changed") });
  }

  async #lookup(key: WorkersAuthorityKey): Promise<AuthorityObservation> {
    try {
      return await observe(
        await this.#deps.transport.receipt({
          ownerAccountId: key.ownerAccountId,
          commandId: key.commandId,
        }),
        key,
        this.#deps.issuedBindingVerifier,
      );
    } catch {
      return { state: "unknown" };
    }
  }

  async #createOrRecover(
    session: AuthenticatedSession,
    key: WorkersAuthorityIntent,
    input: OrchestrationV2CreateWorkersInput,
  ): Promise<OrchestrationV2WorkersOutcome> {
    // Every attempt, including the first after restart, reconciles history.
    const prior = await this.#lookup(key);
    await this.#assertCurrentOwner(session, AuthOrchestrationOperateScope, key.ownerAccountId);
    if (prior.state !== "absent") return outcomeFor(prior, key.commandId, key.intentFingerprint);
    let enrolled;
    try {
      enrolled = await this.#deps.mappings.candidatesFor(
        key.ownerAccountId,
        input.logicalProjectId,
        input.repoIdentity,
      );
    } catch {
      return { status: "unavailable", commandId: key.commandId, reason: "no_eligible_workers" };
    }
    if (
      !Array.isArray(enrolled) ||
      enrolled.length === 0 ||
      enrolled.length > 8 ||
      enrolled.some(
        (candidate) =>
          candidate.placement !== "worker" ||
          !isOwnerWorkerHost(candidate.host) ||
          !isNonemptyString(candidate.environmentId) ||
          !isNonemptyString(candidate.nativeProjectId),
      ) ||
      new Set(enrolled.map((candidate) => candidate.host)).size !== enrolled.length ||
      new Set(enrolled.map((candidate) => candidate.environmentId)).size !== enrolled.length
    )
      return { status: "unavailable", commandId: key.commandId, reason: "no_eligible_workers" };
    const candidates: WorkersGatewayWireCandidate[] = enrolled.map((candidate) => ({
      Host: candidate.host,
      Environment_Id: candidate.environmentId,
      Native_Project_Id: candidate.nativeProjectId,
    }));
    const wire: WorkersGatewayWireInput = {
      Action: "create",
      Workers: {
        Logical_Project_Id: input.logicalProjectId,
        Repo_Identity: input.repoIdentity,
        Candidates: candidates,
      },
      Title: input.title,
      Message: input.message,
      ...(input.modelSelection === undefined ? {} : { Model_Selection: input.modelSelection }),
      Command_Id: input.commandId,
    };
    // Check the actual requesting session again, after all asynchronous history/mapping work.
    // This is not a remote dispatch grant: the transport's authenticated receiver must independently fence its authority.
    await this.#assertCurrentOwner(session, AuthOrchestrationOperateScope, key.ownerAccountId);
    let raw: unknown;
    try {
      // The transport may allocate an issued command but must never edit
      // the original owner intent or the candidates used for receipt checks.
      freezeEvidence(wire);
      raw = await this.#deps.transport.create(wire, Object.freeze(key));
    } catch {
      return { status: "uncertain", commandId: key.commandId, reason: "receipt_unknown" };
    }
    return outcomeFor(
      await observe(raw, key, this.#deps.issuedBindingVerifier, candidates),
      key.commandId,
      key.intentFingerprint,
    );
  }

  async ownerDraft(
    session: AuthenticatedSession,
    request: OwnerWorkersJournalRequest,
  ): Promise<JournalResponse> {
    const input = structuredClone(request);
    if (!this.#deps.journal) return null;
    const scope =
      input.operation === "read" || input.operation === "resolveProject"
        ? AuthOrchestrationReadScope
        : AuthOrchestrationOperateScope;
    const owner = await this.#ownerFor(session, scope);
    const reply = structuredClone(await this.#deps.journal(input));
    await this.#assertCurrentOwner(session, scope, owner);
    return reply;
  }

  async createWorkers(
    session: AuthenticatedSession,
    request: OrchestrationV2CreateWorkersInput,
  ): Promise<OrchestrationV2WorkersOutcome> {
    const input = structuredClone(request);
    const ownerAccountId = await this.#ownerFor(session, AuthOrchestrationOperateScope);
    if (input.attachments && input.attachments.length > 0)
      return { status: "rejected", commandId: input.commandId, reason: "attachments_unsupported" };
    const intentFingerprint = fingerprint(input);
    const key = { ownerAccountId, commandId: input.commandId, intentFingerprint };
    const localKey = JSON.stringify([ownerAccountId, input.commandId]);
    const inFlight = this.#inflight.get(localKey);
    if (inFlight) {
      if (inFlight.fingerprint !== intentFingerprint)
        return { status: "rejected", commandId: input.commandId, reason: "intent_conflict" };
      const result = await inFlight.operation;
      await this.#assertCurrentOwner(session, AuthOrchestrationOperateScope, ownerAccountId);
      return result;
    }
    const operation = this.#createOrRecover(session, key, input);
    this.#inflight.set(localKey, { fingerprint: intentFingerprint, operation });
    try {
      const result = await operation;
      await this.#assertCurrentOwner(session, AuthOrchestrationOperateScope, ownerAccountId);
      return result;
    } finally {
      if (this.#inflight.get(localKey)?.operation === operation) this.#inflight.delete(localKey);
    }
  }

  async workerReceipt(
    session: AuthenticatedSession,
    request: OrchestrationV2CreateWorkersInput,
  ): Promise<OrchestrationV2WorkersOutcome> {
    const input = structuredClone(request);
    const ownerAccountId = await this.#ownerFor(session, AuthOrchestrationReadScope);
    const commandId = input.commandId;
    if (input.attachments && input.attachments.length > 0)
      return { status: "rejected", commandId, reason: "attachments_unsupported" };
    const expected = fingerprint(input);
    const inFlight = this.#inflight.get(JSON.stringify([ownerAccountId, commandId]));
    if (inFlight)
      return inFlight.fingerprint === expected
        ? { status: "uncertain", commandId, reason: "pending" }
        : { status: "rejected", commandId, reason: "intent_conflict" };
    const observed = await this.#lookup({ ownerAccountId, commandId });
    await this.#assertCurrentOwner(session, AuthOrchestrationReadScope, ownerAccountId);
    return outcomeFor(observed, commandId, expected);
  }
}
