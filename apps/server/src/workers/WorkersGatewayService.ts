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

/**
 * Only a provisioned service-authenticated transport may issue these witnesses.
 * Verified absence means complete canonical history and positive no-dispatch
 * proof, not a missing local record. Accepted witnesses carry the original
 * durable created receipt and immutable bound candidate, not a replay shell.
 */
export type WorkersAuthorityWitness =
  | (WorkersAuthorityKey & { readonly state: "verified_absent"; readonly historyVerified: true })
  | (WorkersAuthorityIntent & { readonly state: "pending"; readonly historyVerified: true })
  | (WorkersAuthorityIntent & {
      readonly state: "accepted";
      readonly historyVerified: true;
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

export interface WorkersGatewayDeps {
  readonly verifier: WorkersIdentityVerifier;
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
    !isNonemptyString(raw.Host) ||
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
  commandId: string,
  bound: WorkersGatewayWireCandidate,
): OrchestrationV2WorkerReceipt | null {
  if (!isRecord(raw)) return null;
  if (
    raw.Action !== "create" ||
    raw.Status !== "created" ||
    raw.Mutation_Performed !== true ||
    raw.Command_Id !== commandId ||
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
    commandId,
  };
}

function observe(
  raw: unknown,
  key: WorkersAuthorityKey,
  submitted?: ReadonlyArray<WorkersGatewayWireCandidate>,
): AuthorityObservation {
  if (
    !isRecord(raw) ||
    raw.ownerAccountId !== key.ownerAccountId ||
    raw.commandId !== key.commandId ||
    raw.historyVerified !== true
  )
    return { state: "unknown" };
  if (raw.state === "verified_absent") return { state: "absent" };
  if (!isFingerprint(raw.intentFingerprint)) return { state: "unknown" };
  if (raw.state === "pending") return { state: "pending", fingerprint: raw.intentFingerprint };
  if (raw.state !== "accepted") return { state: "unknown" };
  const bound = readCandidate(raw.boundCandidate);
  if (!bound || (submitted && !submitted.some((candidate) => candidateMatches(candidate, bound))))
    return { state: "unknown" };
  const receipt = validateReceipt(raw.receipt, key.commandId, bound);
  return receipt
    ? { state: "accepted", fingerprint: raw.intentFingerprint, receipt }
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

  async #lookup(key: WorkersAuthorityKey): Promise<AuthorityObservation> {
    try {
      return observe(
        await this.#deps.transport.receipt({
          ownerAccountId: key.ownerAccountId,
          commandId: key.commandId,
        }),
        key,
      );
    } catch {
      return { state: "unknown" };
    }
  }

  async #createOrRecover(
    key: WorkersAuthorityIntent,
    input: OrchestrationV2CreateWorkersInput,
  ): Promise<OrchestrationV2WorkersOutcome> {
    // Every attempt, including the first after restart, reconciles history.
    const prior = await this.#lookup(key);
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
      !enrolled ||
      enrolled.length === 0 ||
      enrolled.length > 8 ||
      enrolled.some(
        (candidate) =>
          candidate.placement !== "worker" ||
          !isNonemptyString(candidate.host) ||
          !isNonemptyString(candidate.environmentId) ||
          !isNonemptyString(candidate.nativeProjectId),
      ) ||
      new Set(enrolled.map((candidate) => candidate.host)).size !== enrolled.length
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
    let raw: unknown;
    try {
      raw = await this.#deps.transport.create(wire, key);
    } catch {
      return { status: "uncertain", commandId: key.commandId, reason: "receipt_unknown" };
    }
    return outcomeFor(observe(raw, key, candidates), key.commandId, key.intentFingerprint);
  }

  async createWorkers(
    session: AuthenticatedSession,
    input: OrchestrationV2CreateWorkersInput,
  ): Promise<OrchestrationV2WorkersOutcome> {
    const ownerAccountId = await this.#ownerFor(session, AuthOrchestrationOperateScope);
    if (input.attachments && input.attachments.length > 0)
      return { status: "rejected", commandId: input.commandId, reason: "attachments_unsupported" };
    const intentFingerprint = fingerprint(input);
    const key = { ownerAccountId, commandId: input.commandId, intentFingerprint };
    const localKey = JSON.stringify([ownerAccountId, input.commandId]);
    const inFlight = this.#inflight.get(localKey);
    if (inFlight)
      return inFlight.fingerprint === intentFingerprint
        ? inFlight.operation
        : { status: "rejected", commandId: input.commandId, reason: "intent_conflict" };
    const operation = this.#createOrRecover(key, input);
    this.#inflight.set(localKey, { fingerprint: intentFingerprint, operation });
    try {
      return await operation;
    } finally {
      if (this.#inflight.get(localKey)?.operation === operation) this.#inflight.delete(localKey);
    }
  }

  async workerReceipt(
    session: AuthenticatedSession,
    commandId: string,
  ): Promise<OrchestrationV2WorkersOutcome> {
    const ownerAccountId = await this.#ownerFor(session, AuthOrchestrationReadScope);
    if (this.#inflight.has(JSON.stringify([ownerAccountId, commandId])))
      return { status: "uncertain", commandId, reason: "pending" };
    return outcomeFor(await this.#lookup({ ownerAccountId, commandId }), commandId);
  }
}
