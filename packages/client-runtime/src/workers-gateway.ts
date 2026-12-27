/**
 * Hostless Workers ingress adapter. One stable Command_Id per draft; the
 * ingress ranks admitted candidates and returns an immutable mapping. No
 * transport is registered today: sends fail closed as unsupported, and no
 * credentials or URLs live in this shared code.
 */

export interface WorkersGatewayCandidateInput {
  readonly Host: string;
  readonly Environment_Id: string;
  readonly Native_Project_Id: string;
}

export interface WorkersGatewayCreateInput {
  readonly Action: "create";
  readonly Workers: {
    readonly Logical_Project_Id: string;
    readonly Repo_Identity: string;
    readonly Scratch?: boolean;
    readonly Candidates: ReadonlyArray<WorkersGatewayCandidateInput>;
  };
  readonly Title: string;
  readonly Message: string;
  readonly Model_Selection?: unknown;
  readonly Command_Id: string;
}

export interface WorkersGatewayMapping {
  readonly host: string;
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId: string;
}

/** Host-registered trusted transport. Implementations own auth and endpoints. */
export interface WorkersGatewayTransport {
  send(input: WorkersGatewayCreateInput): Promise<unknown>;
}

export type WorkersGatewayResult =
  | { readonly ok: true; readonly mapping: WorkersGatewayMapping }
  | {
      readonly ok: false;
      readonly reason: "unsupported" | "unavailable" | "rejected" | "invalid_response";
    };

export interface WorkersGatewayCandidate {
  /** Trusted registered host identity — never a display label or icon kind. */
  readonly host: string;
  readonly hostTrusted: boolean;
  readonly environmentId: string;
  readonly projectId: string;
}

let registration: { readonly transport: WorkersGatewayTransport } | null = null;

/** Register the host's trusted ingress transport, or null to fail closed. */
export function registerWorkersGatewayTransport(transport: WorkersGatewayTransport | null): void {
  // Even reconnecting the same transport starts a new authorization generation.
  registration = transport ? { transport } : null;
}

/**
 * Build the exact hostless create input, or null when evidence is missing
 * (no logical project, repo identity, trusted-host candidates, or message).
 * Never emits top-level Host/Project_Id/Scratch/Workspace_Root fields.
 */
export function buildWorkersGatewayCreateInput(args: {
  readonly commandId: string;
  readonly logicalProjectId: string | null;
  readonly repoIdentity: string | null;
  readonly candidates: ReadonlyArray<WorkersGatewayCandidate>;
  readonly title: string;
  readonly message: string;
  readonly modelSelection?: unknown;
}): WorkersGatewayCreateInput | null {
  if (
    !args.commandId ||
    !args.logicalProjectId ||
    !args.repoIdentity ||
    args.candidates.length === 0 ||
    args.candidates.some((candidate) => !candidate.hostTrusted || !candidate.host) ||
    !args.message.trim()
  )
    return null;
  return {
    Action: "create",
    Workers: {
      Logical_Project_Id: args.logicalProjectId,
      Repo_Identity: args.repoIdentity,
      Candidates: args.candidates.map((candidate) => ({
        Host: candidate.host,
        Environment_Id: candidate.environmentId,
        Native_Project_Id: candidate.projectId,
      })),
    },
    Title: args.title,
    Message: args.message,
    ...(args.modelSelection === undefined || args.modelSelection === null
      ? {}
      : { Model_Selection: args.modelSelection }),
    Command_Id: args.commandId,
  };
}

/**
 * Validate a raw create receipt, or null when uncertain. Requires the exact
 * created receipt whose Host+Environment+Project triple matches a candidate.
 */
export function validateWorkersGatewayAccepted(
  raw: unknown,
  commandId: string,
  submitted: ReadonlyArray<WorkersGatewayCandidateInput>,
): WorkersGatewayMapping | null {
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
  const matched = submitted.some(
    (candidate) =>
      candidate.Host === host &&
      candidate.Environment_Id === environmentId &&
      candidate.Native_Project_Id === projectId,
  );
  if (!matched) return null;
  return { host, environmentId, projectId, threadId };
}

/**
 * Send one hostless create through the registered transport. Replaying the
 * same Command_Id is the server ledger's concern; this client always reuses
 * the draft's stable command ID and accepts only a validated mapping.
 */
export async function sendWorkersGatewayCreate(
  input: WorkersGatewayCreateInput,
): Promise<WorkersGatewayResult> {
  const active = registration;
  if (!active) return { ok: false, reason: "unsupported" };
  // Keep independent copies for the wire and the receipt check. Neither the
  // caller nor the transport may change the submitted mapping while awaiting.
  const commandId = input.Command_Id;
  const candidates = input.Workers.Candidates.map((candidate) => ({ ...candidate }));
  let raw: unknown;
  try {
    raw = await active.transport.send({
      ...input,
      Command_Id: commandId,
      Workers: {
        ...input.Workers,
        Candidates: candidates.map((candidate) => ({ ...candidate })),
      },
    });
  } catch {
    return { ok: false, reason: "rejected" };
  }
  if (active !== registration) return { ok: false, reason: "unavailable" };
  const mapping = validateWorkersGatewayAccepted(raw, commandId, candidates);
  if (!mapping) return { ok: false, reason: "invalid_response" };
  return { ok: true, mapping };
}
