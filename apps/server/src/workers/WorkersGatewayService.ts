import type {
  OrchestrationV2CreateWorkersInput,
  OrchestrationV2WorkerReceipt,
} from "@t3tools/contracts/orchestrationV2";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";

/**
 * Capability seam for hostless Workers creation. Inert unless a trusted
 * verifier, the service-authenticated gateway transport, and the enrolled
 * mapping supplier are all injected; no endpoint or credential lives here.
 */

export class WorkersUnauthorizedError extends Schema.TaggedError<WorkersUnauthorizedError>()(
  "WorkersUnauthorizedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Workers requires a verified owner identity.";
  }
}

/** Returns the stable owner-sealed account ID for a verified session, or null. */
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
  readonly Model_Selection?: unknown;
  readonly Command_Id: string;
}

/** Narrow ingress transport: create (sole dispatch) and receipt lookup only. */
export interface WorkersGatewayTransport {
  create(input: WorkersGatewayWireInput, ownerAccountId: string): Promise<unknown>;
  receipt(commandId: string, ownerAccountId: string): Promise<unknown>;
}

/** Authoritative enrolled candidates; held/production identities excluded here. */
export interface WorkersEnrolledMappingSupplier {
  candidatesFor(
    ownerAccountId: string,
    logicalProjectId: string,
    repoIdentity: string,
  ): Promise<ReadonlyArray<{
    host: string;
    environmentId: string;
    nativeProjectId: string;
  }> | null>;
}

export interface WorkersGatewayDeps {
  readonly verifier: WorkersIdentityVerifier;
  readonly transport: WorkersGatewayTransport;
  readonly mappings: WorkersEnrolledMappingSupplier;
}

function validateReceipt(
  raw: unknown,
  commandId: string,
  submitted: ReadonlyArray<WorkersGatewayWireCandidate> | null,
): OrchestrationV2WorkerReceipt | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (record.Action !== "create" || record.Status !== "created") return null;
  if (record.Mutation_Performed !== true || record.Command_Id !== commandId) return null;
  const host = record.Host;
  const environmentId = record.Environment_Id;
  const projectId = record.Project_Id;
  const threadId = record.Thread_Id;
  if (typeof host !== "string" || !host) return null;
  if (typeof environmentId !== "string" || !environmentId) return null;
  if (typeof projectId !== "string" || !projectId) return null;
  if (typeof threadId !== "string" || !threadId) return null;
  if (submitted !== null) {
    const matched = submitted.some(
      (candidate) =>
        candidate.Host === host &&
        candidate.Environment_Id === environmentId &&
        candidate.Native_Project_Id === projectId,
    );
    if (!matched) return null;
  }
  return {
    host,
    environmentId: environmentId as EnvironmentId,
    projectId: projectId as ProjectId,
    threadId: threadId as ThreadId,
    commandId,
  };
}

export class WorkersGatewayService {
  readonly #deps: WorkersGatewayDeps;
  readonly #receipts = new Map<string, OrchestrationV2WorkerReceipt>();

  constructor(deps: WorkersGatewayDeps) {
    this.#deps = deps;
  }

  async #ownerFor(session: AuthenticatedSession): Promise<string> {
    const owner = await this.#deps.verifier.verify(session);
    if (!owner) throw new WorkersUnauthorizedError({ cause: new Error("unverified") });
    return owner;
  }

  /**
   * Create via the gateway ingress (sole dispatch). The same command always
   * resolves to its first accepted mapping; uncertain outcomes cache nothing
   * and resolve later through workerReceipt with the same command ID.
   */
  async createWorkers(
    session: AuthenticatedSession,
    input: OrchestrationV2CreateWorkersInput,
  ): Promise<OrchestrationV2WorkerReceipt | null> {
    const owner = await this.#ownerFor(session);
    // Attachments are unsupported on this path: refuse instead of dropping.
    if ((input as Record<string, unknown>).attachments !== undefined) return null;
    const key = `${owner}\n${input.commandId}`;
    const cached = this.#receipts.get(key);
    if (cached) return cached;
    const enrolled = await this.#deps.mappings.candidatesFor(
      owner,
      input.logicalProjectId,
      input.repoIdentity,
    );
    if (!enrolled || enrolled.length === 0) return null;
    if (
      enrolled.some(
        (candidate) => !candidate.host || !candidate.environmentId || !candidate.nativeProjectId,
      )
    )
      return null;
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
      raw = await this.#deps.transport.create(wire, owner);
    } catch {
      return null;
    }
    const receipt = validateReceipt(raw, input.commandId, candidates);
    if (!receipt) return null;
    this.#receipts.set(key, receipt);
    return receipt;
  }

  /** Owner-scoped receipt lookup: cache first, then the ingress by command. */
  async workerReceipt(
    session: AuthenticatedSession,
    commandId: string,
  ): Promise<OrchestrationV2WorkerReceipt | null> {
    const owner = await this.#ownerFor(session);
    const key = `${owner}\n${commandId}`;
    const cached = this.#receipts.get(key);
    if (cached) return cached;
    let raw: unknown;
    try {
      raw = await this.#deps.transport.receipt(commandId, owner);
    } catch {
      return null;
    }
    const receipt = validateReceipt(raw, commandId, null);
    if (!receipt) return null;
    this.#receipts.set(key, receipt);
    return receipt;
  }
}
