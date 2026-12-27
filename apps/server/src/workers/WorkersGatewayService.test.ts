// oxlint-disable-next-line effecttsgo/node-builtin-import -- Fixture of the native request bytes held by the receiving journal.
import * as NodeCrypto from "node:crypto";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2CreateWorkersInput,
  OrchestrationV2WorkerReceiptInput,
} from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import {
  createCloudLinkWorkersGateway,
  createCloudLinkWorkersIdentityVerifier,
} from "./CloudLinkWorkersGateway.ts";
import {
  WorkersGatewayService,
  WorkersUnauthorizedError,
  type WorkersGatewayWireInput,
  type WorkersIdentityVerifier,
  type WorkersAuthorityIntent,
  type WorkersAuthorityKey,
} from "./WorkersGatewayService.ts";

const decodeWorkers = Schema.decodeSync(OrchestrationV2CreateWorkersInput);
const decodeUnknownWorkers = Schema.decodeUnknownSync(OrchestrationV2CreateWorkersInput);

const session = (overrides: Partial<AuthenticatedSession> = {}): AuthenticatedSession =>
  ({
    sessionId: "session-1",
    subject: "cloud-connect-generic",
    method: "cloud-connect",
    scopes: ["orchestration:operate", "orchestration:read"],
    proofKeyThumbprint: "owner-a-proof",
    ...overrides,
  }) as AuthenticatedSession;

const verifier: WorkersIdentityVerifier = {
  verify: async (candidate) =>
    candidate.proofKeyThumbprint === "owner-a-proof"
      ? "owner-a"
      : candidate.proofKeyThumbprint === "owner-b-proof"
        ? "owner-b"
        : null,
};

const bound = {
  Host: "hyde-linux-mini-m4-1",
  Environment_Id: "env-a",
  Native_Project_Id: "project-a",
};

const bodyFor = (intent: WorkersAuthorityIntent) =>
  Buffer.from(
    JSON.stringify({
      Command_Id: "macs-connect-issued-v1:fixture-issued-command",
      Request_Id: "fixture-issued-request",
      Host: bound.Host,
      intentFingerprint: intent.intentFingerprint,
    }),
  );
const issuedBindingFor = (intent: WorkersAuthorityIntent) => ({
  ...intent,
  issuedCommandId: "macs-connect-issued-v1:fixture-issued-command",
  issuedRequestId: "fixture-issued-request",
  issuerEpoch: "fixture-epoch",
  custodyOriginId: "a".repeat(64),
  inputSha256: NodeCrypto.createHash("sha256").update(bodyFor(intent)).digest("hex"),
});
const verified = (intent: WorkersAuthorityIntent) => ({
  binding: issuedBindingFor(intent),
  candidate: bound,
  threadId: "thread-1",
  custodyEpoch: "custody-1",
  nativeInputBytes: bodyFor(intent),
});
const accepted = (intent: WorkersAuthorityIntent) => ({
  ...intent,
  state: "accepted" as const,
  historyVerified: true as const,
  issuedBinding: issuedBindingFor(intent),
  boundCandidate: bound,
  receipt: {
    Action: "create",
    Status: "created",
    Mutation_Performed: true,
    Command_Id: issuedBindingFor(intent).issuedCommandId,
    Request_Id: issuedBindingFor(intent).issuedRequestId,
    Host: bound.Host,
    Environment_Id: bound.Environment_Id,
    Project_Id: bound.Native_Project_Id,
    Thread_Id: "thread-1",
    Run_Id: "run-1",
  },
});

function harness(
  createImpl?: (
    wire: WorkersGatewayWireInput,
    intent: WorkersAuthorityIntent,
    persist: (raw: unknown) => void,
  ) => Promise<unknown>,
) {
  // Synthetic authority lives outside the client service, modeling the
  // provisioned transport's durable history across instance recreation.
  const history = new Map<string, unknown>();
  const keyOf = ({ ownerAccountId, commandId }: WorkersAuthorityKey) =>
    JSON.stringify([ownerAccountId, commandId]);
  const create = vi.fn(async (wire: WorkersGatewayWireInput, intent: WorkersAuthorityIntent) => {
    const persist = (raw: unknown) => history.set(keyOf(intent), raw);
    if (createImpl) return createImpl(wire, intent, persist);
    const witness = accepted(intent);
    persist(witness);
    return witness;
  });
  const receipt = vi.fn(async (key: WorkersAuthorityKey): Promise<unknown> =>
    history.has(keyOf(key))
      ? history.get(keyOf(key))
      : { ...key, state: "verified_absent", historyVerified: true },
  );
  const candidatesFor = vi.fn(async () => [
    {
      host: "hyde-linux-mini-m4-1",
      environmentId: "env-a",
      nativeProjectId: "project-a",
      placement: "worker" as const,
    },
  ]);
  // Independent synthetic verifier models (but does not implement) the real
  // owner-issued durable mapping; it never trusts the raw claim as its answer.
  const issuedBindingVerifier = {
    verify: vi.fn(async (intent: WorkersAuthorityIntent, _raw: unknown) => verified(intent)),
  };
  const deps = {
    verifier,
    issuedBindingVerifier,
    transport: { create, receipt },
    mappings: { candidatesFor },
  };
  const service = new WorkersGatewayService(deps);
  return { service, deps, create, receipt, candidatesFor, history, keyOf };
}

const input = {
  commandId: "command-1",
  logicalProjectId: "github.com/example/repo",
  repoIdentity: "github.com/example/repo",
  title: "Project",
  message: "Hello workers",
};

const expectedAccepted = {
  status: "accepted",
  receipt: {
    host: "hyde-linux-mini-m4-1",
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    threadId: ThreadId.make("thread-1"),
    commandId: "command-1",
  },
};

describe("workers gateway service", () => {
  it("creates once through the ingress and replays the same command immutably", async () => {
    const { service, create, receipt, deps } = harness();
    expect(await service.createWorkers(session(), input)).toEqual(expectedAccepted);
    // No process-local durable cache; a recreated service checks the authority.
    expect(await new WorkersGatewayService(deps).createWorkers(session(), input)).toEqual(
      expectedAccepted,
    );
    expect(create).toHaveBeenCalledTimes(1);
    expect(receipt).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0]?.[0]).toEqual({
      Action: "create",
      Workers: {
        Logical_Project_Id: "github.com/example/repo",
        Repo_Identity: "github.com/example/repo",
        Candidates: [
          { Host: "hyde-linux-mini-m4-1", Environment_Id: "env-a", Native_Project_Id: "project-a" },
        ],
      },
      Title: "Project",
      Message: "Hello workers",
      Command_Id: "command-1",
    });
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty("Host");
    expect(create.mock.calls[0]?.[1]).toMatchObject({
      ownerAccountId: "owner-a",
      commandId: input.commandId,
      intentFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  it("requires verified proof and appropriate scope before any authority call", async () => {
    const { service, create, receipt } = harness();
    const { proofKeyThumbprint: _proof, ...withoutProof } = session();
    const denied = [
      session({ proofKeyThumbprint: "revoked-proof" }),
      withoutProof,
      session({ scopes: ["orchestration:read"] }),
    ];
    for (const candidate of denied) {
      await expect(service.createWorkers(candidate, input)).rejects.toBeInstanceOf(
        WorkersUnauthorizedError,
      );
    }
    await expect(
      service.workerReceipt(session({ scopes: ["orchestration:operate"] }), input),
    ).rejects.toBeInstanceOf(WorkersUnauthorizedError);
    expect(create).not.toHaveBeenCalled();
    expect(receipt).not.toHaveBeenCalled();
  });

  it("scopes receipts to their verified owner, rejecting a foreign witness", async () => {
    const { service, receipt, create } = harness();
    await service.createWorkers(session(), input);
    await expect(
      service.workerReceipt(session({ proofKeyThumbprint: "owner-b-proof" }), input),
    ).resolves.toMatchObject({ status: "unavailable", reason: "not_started" });
    const ownerAWitness = accepted(create.mock.calls[0]![1]);
    receipt.mockResolvedValue(ownerAWitness);
    await expect(
      service.workerReceipt(session({ proofKeyThumbprint: "owner-b-proof" }), input),
    ).resolves.toMatchObject({ status: "uncertain", reason: "receipt_unknown" });
    await expect(service.workerReceipt(session(), input)).resolves.toEqual(expectedAccepted);
  });

  it("requires complete immutable intent on receipt requests", () => {
    const decode = Schema.decodeUnknownSync(OrchestrationV2WorkerReceiptInput);
    expect(() => decode({ commandId: input.commandId })).toThrow();
    expect(decode(input)).toEqual(decodeWorkers(input));
  });

  it("reconciles only the original intent after a lost reply or process restart", async () => {
    const { service, create, receipt, deps, candidatesFor } = harness(
      async (_wire, intent, persist) => {
        persist(accepted(intent));
        throw new Error("lost response after dispatch");
      },
    );
    await expect(service.createWorkers(session(), input)).resolves.toMatchObject({
      status: "uncertain",
    });
    const restarted = new WorkersGatewayService(deps);
    await expect(restarted.workerReceipt(session(), input)).resolves.toEqual(expectedAccepted);
    for (const changed of [
      { ...input, message: "edited draft" },
      { ...input, logicalProjectId: "another-project" },
      { ...input, repoIdentity: "another-repo" },
      { ...input, title: "another title" },
      decodeWorkers({ ...input, modelSelection: { instanceId: "muse", model: "ember" } }),
    ]) {
      await expect(restarted.workerReceipt(session(), changed)).resolves.toMatchObject({
        status: "rejected",
        reason: "intent_conflict",
      });
    }
    await expect(restarted.workerReceipt(session(), input)).resolves.toEqual(expectedAccepted);
    expect(create).toHaveBeenCalledTimes(1);
    expect(candidatesFor).toHaveBeenCalledTimes(1);
    expect(receipt).toHaveBeenCalledTimes(8);
  });

  it("refuses changed receipt intent while the original command is in flight", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { service, create, receipt } = harness(async (_wire, intent, persist) => {
      entered.resolve();
      await release.promise;
      const witness = accepted(intent);
      persist(witness);
      return witness;
    });
    const active = service.createWorkers(session(), input);
    await entered.promise;
    await expect(service.workerReceipt(session(), input)).resolves.toMatchObject({
      status: "uncertain",
      reason: "pending",
    });
    await expect(
      service.workerReceipt(session(), { ...input, message: "edited" }),
    ).resolves.toMatchObject({
      status: "rejected",
      reason: "intent_conflict",
    });
    release.resolve();
    await expect(active).resolves.toEqual(expectedAccepted);
    expect(create).toHaveBeenCalledTimes(1);
    expect(receipt).toHaveBeenCalledTimes(1);
  });

  it("looks up an uncertain command receipt before any retry", async () => {
    const { service, create, receipt, deps } = harness(async (_wire, intent, persist) => {
      persist(accepted(intent));
      throw new Error("lost response after dispatch");
    });
    await expect(service.createWorkers(session(), input)).resolves.toMatchObject({
      status: "uncertain",
    });
    // Recreate the service to prove recovery depends on authority, not memory.
    const retry = await new WorkersGatewayService(deps).createWorkers(session(), input);
    expect(retry).toEqual(expectedAccepted);
    expect(create).toHaveBeenCalledTimes(1);
    expect(receipt).toHaveBeenCalledTimes(2);
  });

  it("does not redispatch an unresolved command with missing history", async () => {
    const { service, create, receipt } = harness(async (_wire, _intent, persist) => {
      persist(null);
      throw new Error("uncertain after dispatch");
    });
    await expect(service.createWorkers(session(), input)).resolves.toMatchObject({
      status: "uncertain",
    });
    await expect(service.createWorkers(session(), input)).resolves.toMatchObject({
      status: "uncertain",
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(receipt).toHaveBeenCalledTimes(2);
  });

  it("rejects malformed receipts, untrusted history, and unsupported attachments", async () => {
    const malformed = harness(async () => ({ status: "ok" }));
    await expect(malformed.service.createWorkers(session(), input)).resolves.toMatchObject({
      status: "uncertain",
      reason: "receipt_unknown",
    });

    const { service, create, receipt } = harness();
    const decoded = decodeWorkers({
      ...input,
      attachments: ["file"],
    });
    await expect(service.createWorkers(session(), decoded)).resolves.toMatchObject({
      status: "rejected",
      reason: "attachments_unsupported",
    });
    expect(() =>
      decodeUnknownWorkers({
        ...input,
        modelSelection: { model: 42 },
      }),
    ).toThrow();
    receipt.mockResolvedValue({
      ownerAccountId: "owner-a",
      commandId: input.commandId,
      state: "verified_absent",
      historyVerified: false,
    });
    await expect(service.createWorkers(session(), input)).resolves.toMatchObject({
      status: "uncertain",
      reason: "receipt_unknown",
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("fails closed without enrolled candidates", async () => {
    const { service, create, candidatesFor } = harness();
    candidatesFor.mockResolvedValue([]);
    await expect(service.createWorkers(session(), input)).resolves.toMatchObject({
      status: "unavailable",
      reason: "no_eligible_workers",
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("single-flights concurrent creates for the same owner and command", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { service, create, receipt } = harness(async (_wire, intent, persist) => {
      entered.resolve();
      await release.promise;
      const witness = accepted(intent);
      persist(witness);
      return witness;
    });
    const firstPending = service.createWorkers(session(), input);
    await entered.promise;
    const secondPending = service.createWorkers(session(), input);
    await Promise.resolve();
    await Promise.resolve();
    release.resolve();
    const [first, second] = await Promise.all([firstPending, secondPending]);
    expect(first).toEqual(expectedAccepted);
    expect(second).toEqual(expectedAccepted);
    expect(create).toHaveBeenCalledTimes(1);
    expect(receipt).toHaveBeenCalledTimes(1);
  });

  it("refuses changed intent using an already-bound owner command", async () => {
    const { service, create, deps } = harness();
    await service.createWorkers(session(), input);
    await expect(
      new WorkersGatewayService(deps).createWorkers(session(), {
        ...input,
        message: "different request",
      }),
    ).resolves.toMatchObject({ status: "rejected", reason: "intent_conflict" });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("refuses a different intent while the initial command is in flight", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { service, create } = harness(async (_wire, intent, persist) => {
      entered.resolve();
      await release.promise;
      const witness = accepted(intent);
      persist(witness);
      return witness;
    });
    const first = service.createWorkers(session(), input);
    await entered.promise;
    const other = service.createWorkers(session(), { ...input, message: "different" });
    expect(await other).toMatchObject({ status: "rejected", reason: "intent_conflict" });
    release.resolve();
    expect(await first).toEqual(expectedAccepted);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("keeps the app command distinct from the unchanged issued gateway receipt", async () => {
    const { service, create, receipt, deps } = harness();
    expect(await service.createWorkers(session(), input)).toEqual(expectedAccepted);
    const witness = accepted(create.mock.calls[0]![1]);
    expect(witness.receipt.Command_Id).not.toBe(input.commandId);
    receipt.mockResolvedValue(witness);
    expect(await new WorkersGatewayService(deps).workerReceipt(session(), input)).toEqual(
      expectedAccepted,
    );
    expect(witness.receipt.Command_Id).toBe(witness.issuedBinding.issuedCommandId);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("rejects missing or substituted issuance claims and unverified request/receipt custody", async () => {
    const { service, create, receipt, deps } = harness();
    await service.createWorkers(session(), input);
    const witness = accepted(create.mock.calls[0]![1]);
    for (const altered of [
      { ...witness, issuedBinding: undefined },
      { ...witness, issuedBinding: { ...witness.issuedBinding, issuedRequestId: "other-request" } },
      {
        ...witness,
        issuedBinding: {
          ...witness.issuedBinding,
          issuedCommandId: "macs-connect-issued-v1:other",
        },
      },
      { ...witness, issuedBinding: { ...witness.issuedBinding, issuerEpoch: "stale" } },
      { ...witness, receipt: { ...witness.receipt, Command_Id: input.commandId } },
      { ...witness, receipt: { ...witness.receipt, Request_Id: undefined } },
      { ...witness, receipt: { ...witness.receipt, Request_Id: "other-request" } },
    ]) {
      receipt.mockResolvedValue(altered);
      await expect(service.workerReceipt(session(), input)).resolves.toMatchObject({
        status: "uncertain",
        reason: "receipt_unknown",
      });
    }
    receipt.mockResolvedValue(witness);
    const unverified = new WorkersGatewayService({
      ...deps,
      issuedBindingVerifier: { verify: async () => null },
    });
    await expect(unverified.workerReceipt(session(), input)).resolves.toMatchObject({
      status: "uncertain",
      reason: "receipt_unknown",
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("does not retry when an absence witness also contains a prior receipt", async () => {
    const { service, create, receipt } = harness();
    receipt.mockImplementationOnce(async (key) => ({
      ...key,
      state: "verified_absent",
      historyVerified: true,
      receipt: { Thread_Id: "prior-thread" },
    }));
    await expect(service.createWorkers(session(), input)).resolves.toMatchObject({
      status: "uncertain",
      reason: "receipt_unknown",
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("keeps the original intent and mapping across asynchronous transport and verification", async () => {
    const original = { ...input };
    const { service, create, receipt, deps } = harness();
    const pending = service.createWorkers(session(), original);
    original.message = "changed after submission";
    expect(await pending).toEqual(expectedAccepted);
    expect(create.mock.calls[0]![0].Message).toBe(input.message);

    const witness = structuredClone(accepted(create.mock.calls[0]![1]));
    receipt.mockResolvedValue(witness);
    deps.issuedBindingVerifier.verify.mockImplementationOnce(async (intent) => {
      witness.boundCandidate.Host = "hyde-linux-mini-m1-1";
      witness.receipt.Host = "hyde-linux-mini-m1-1";
      return verified(intent);
    });
    expect(await service.workerReceipt(session(), input)).toEqual(expectedAccepted);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("rejects replay when the receipt and claimed worker change together after reservation", async () => {
    const { service, receipt, create } = harness();
    await service.createWorkers(session(), input);
    const witness = structuredClone(accepted(create.mock.calls[0]![1]));
    for (const changed of [
      {
        boundCandidate: { ...bound, Host: "hyde-linux-mini-m1-1" },
        receipt: { ...witness.receipt, Host: "hyde-linux-mini-m1-1" },
      },
      {
        boundCandidate: { ...bound, Environment_Id: "env-other" },
        receipt: { ...witness.receipt, Environment_Id: "env-other" },
      },
      {
        boundCandidate: { ...bound, Native_Project_Id: "other" },
        receipt: { ...witness.receipt, Project_Id: "other" },
      },
      { receipt: { ...witness.receipt, Thread_Id: "thread-other" } },
    ]) {
      receipt.mockResolvedValue({ ...witness, ...changed });
      expect(await service.workerReceipt(session(), input)).toMatchObject({
        status: "uncertain",
        reason: "receipt_unknown",
      });
    }
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("refuses production, local and unrecognized host mappings before dispatch", async () => {
    for (const host of [
      "hyde-alienware-1",
      "Alienware-1",
      "alienware",
      "macbook-pro-m1-pro",
      "hyde-alienware-2",
      "unknown",
    ]) {
      const { service, candidatesFor, create } = harness();
      candidatesFor.mockResolvedValue([
        { host, environmentId: "env-a", nativeProjectId: "project-a", placement: "worker" },
      ]);
      expect(await service.createWorkers(session(), input)).toMatchObject({
        status: "unavailable",
        reason: "no_eligible_workers",
      });
      expect(create).not.toHaveBeenCalled();
    }
  });

  it("checks original native bytes and custody generation on replay", async () => {
    const { service, create, deps } = harness();
    await service.createWorkers(session(), input);
    const proof = verified(create.mock.calls[0]![1]);
    for (const changed of [
      { nativeInputBytes: Buffer.concat([proof.nativeInputBytes, Buffer.from(" ")]) },
      { nativeInputBytes: Buffer.from(JSON.stringify(input)) },
      { custodyEpoch: "" },
    ]) {
      deps.issuedBindingVerifier.verify.mockResolvedValueOnce({ ...proof, ...changed });
      expect(await service.workerReceipt(session(), input)).toMatchObject({
        status: "uncertain",
        reason: "receipt_unknown",
      });
    }
    expect(create).toHaveBeenCalledOnce();
  });

  it("refuses missing issuer epochs even when the verifier returns the same incomplete claim", async () => {
    const { service, create, receipt, deps } = harness();
    await service.createWorkers(session(), input);
    const witness = accepted(create.mock.calls[0]![1]);
    Object.assign(witness.issuedBinding, { issuerEpoch: undefined });
    receipt.mockResolvedValue(witness);
    deps.issuedBindingVerifier.verify.mockResolvedValueOnce({
      ...verified(create.mock.calls[0]![1]),
      binding: witness.issuedBinding,
    });
    await expect(service.workerReceipt(session(), input)).resolves.toMatchObject({
      status: "uncertain",
      reason: "receipt_unknown",
    });
  });

  it("does not let the transport rewrite the submitted worker mapping", async () => {
    const { service } = harness(async (wire, intent) => {
      const witness = structuredClone(accepted(intent));
      Object.assign(wire.Workers.Candidates[0]!, { Host: "hyde-linux-mini-m1-1" });
      witness.boundCandidate.Host = "hyde-linux-mini-m1-1";
      witness.receipt.Host = "hyde-linux-mini-m1-1";
      return witness;
    });
    await expect(service.createWorkers(session(), input)).resolves.toMatchObject({
      status: "uncertain",
      reason: "receipt_unknown",
    });
  });

  it("does not adopt a created receipt outside the submitted candidate mapping", async () => {
    const { service, create } = harness(async (_wire, intent) => {
      const witness = accepted(intent);
      return {
        ...witness,
        boundCandidate: { ...bound, Host: "wrong-host" },
        receipt: { ...witness.receipt, Host: "wrong-host" },
      };
    });
    await expect(service.createWorkers(session(), input)).resolves.toMatchObject({
      status: "uncertain",
      reason: "receipt_unknown",
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("does not accept a replay shell instead of the original durable receipt", async () => {
    const { service } = harness(async (_wire, intent) => {
      const witness = accepted(intent);
      return { ...witness, receipt: { ...witness.receipt, Mutation_Performed: false } };
    });
    await expect(service.createWorkers(session(), input)).resolves.toMatchObject({
      status: "uncertain",
      reason: "receipt_unknown",
    });
  });
});

describe("current CloudLink Workers identity composition", () => {
  const owner = "t3-cloud-owner-v1:" + "a".repeat(64);
  const deviceA = session({
    subject: "cloud-connect",
    method: "dpop-access-token",
    proofKeyThumbprint: "A".repeat(43),
  });
  const deviceB = session({
    sessionId: AuthSessionId.make("session-2"),
    subject: "cloud-connect",
    method: "dpop-access-token",
    proofKeyThumbprint: "B".repeat(43),
  });
  const currentCloud = () => {
    // Synthetic identity provider only. Real CloudLink's signed mint, active
    // session, current trusted device/relink epoch are tested in CloudLink.test.
    const active = new Set([deviceA.sessionId, deviceB.sessionId]);
    const resolveConnectOwnerScope = vi.fn((candidate: AuthenticatedSession) =>
      Effect.sync(() => (active.has(candidate.sessionId) ? owner : null)),
    );
    return { active, link: { resolveConnectOwnerScope } };
  };

  it("remains unavailable without independent transport/custody/mapping or resolver", () => {
    const { link } = currentCloud();
    const { deps } = harness();
    expect(createCloudLinkWorkersGateway(link, Effect.runPromise)).toBeUndefined();
    expect(createCloudLinkWorkersGateway({}, Effect.runPromise, deps)).toBeUndefined();
    expect(link.resolveConnectOwnerScope).not.toHaveBeenCalled();
  });

  it("uses only fresh CloudLink identity for current DPoP sessions, not generic or local identity", async () => {
    const { active, link } = currentCloud();
    const verifier = createCloudLinkWorkersIdentityVerifier(link, Effect.runPromise);
    expect(await verifier.verify(deviceA)).toBe(owner);
    expect(await verifier.verify(deviceB)).toBe(owner);
    expect(await verifier.verify(session())).toBeNull();
    expect(await verifier.verify({ ...deviceA, subject: "local-owner" })).toBeNull();
    expect(await verifier.verify({ ...deviceA, proofKeyThumbprint: "bad" })).toBeNull();
    active.delete(deviceA.sessionId);
    expect(await verifier.verify(deviceA)).toBeNull();
    expect(await verifier.verify(deviceB)).toBe(owner);
    expect(link.resolveConnectOwnerScope).toHaveBeenCalledTimes(4);
  });

  it("denies revocation while canonical history or mapping is awaited before create", async () => {
    for (const stage of ["history", "mapping"] as const) {
      const { active, link } = currentCloud();
      const { deps, create, receipt, candidatesFor } = harness();
      if (stage === "history") {
        receipt.mockImplementationOnce(async (key) => {
          active.delete(deviceA.sessionId);
          return { ...key, state: "verified_absent", historyVerified: true };
        });
      } else {
        candidatesFor.mockImplementationOnce(async () => {
          active.delete(deviceA.sessionId);
          return [
            {
              host: "hyde-linux-mini-m4-1",
              environmentId: "env-a",
              nativeProjectId: "project-a",
              placement: "worker" as const,
            },
          ];
        });
      }
      const service = createCloudLinkWorkersGateway(link, Effect.runPromise, deps)!;
      await expect(service.createWorkers(deviceA, input)).rejects.toBeInstanceOf(
        WorkersUnauthorizedError,
      );
      expect(create).not.toHaveBeenCalled();
      if (stage === "history") expect(candidatesFor).not.toHaveBeenCalled();
    }
  });

  it("does not disclose a pending result after a coalesced requester's own identity is revoked", async () => {
    const { active, link } = currentCloud();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const joined = Promise.withResolvers<void>();
    const { deps, create } = harness(async (_wire, intent, persist) => {
      entered.resolve();
      await release.promise;
      const witness = accepted(intent);
      persist(witness);
      return witness;
    });
    const originalResolve = link.resolveConnectOwnerScope.getMockImplementation()!;
    link.resolveConnectOwnerScope.mockImplementation((candidate) =>
      originalResolve(candidate).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (candidate.sessionId === deviceB.sessionId) joined.resolve();
          }),
        ),
      ),
    );
    const service = createCloudLinkWorkersGateway(link, Effect.runPromise, deps)!;
    const original = service.createWorkers(deviceA, input);
    await entered.promise;
    const observer = service.createWorkers(deviceB, input);
    const denied = expect(observer).rejects.toBeInstanceOf(WorkersUnauthorizedError);
    await joined.promise;
    active.delete(deviceB.sessionId);
    release.resolve();
    await expect(original).resolves.toEqual(expectedAccepted);
    await denied;
    expect(create).toHaveBeenCalledTimes(1);
    await expect(service.workerReceipt(deviceA, input)).resolves.toEqual(expectedAccepted);
    await expect(service.workerReceipt(deviceB, input)).rejects.toBeInstanceOf(
      WorkersUnauthorizedError,
    );
  });

  it("withholds an accepted result when the initiating session is revoked during transport, preserving original receipt for a legitimate device", async () => {
    const { active, link } = currentCloud();
    const { deps, create } = harness(async (_wire, intent, persist) => {
      const witness = accepted(intent);
      persist(witness);
      active.delete(deviceA.sessionId);
      return witness;
    });
    const service = createCloudLinkWorkersGateway(link, Effect.runPromise, deps)!;
    await expect(service.createWorkers(deviceA, input)).rejects.toBeInstanceOf(
      WorkersUnauthorizedError,
    );
    await expect(service.createWorkers(deviceB, input)).resolves.toEqual(expectedAccepted);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("withholds a historical receipt when its read-scoped requester is revoked during lookup", async () => {
    const { active, link } = currentCloud();
    const { deps, create, receipt } = harness();
    const service = createCloudLinkWorkersGateway(link, Effect.runPromise, deps)!;
    await service.createWorkers(deviceA, input);
    const originalReceipt = receipt.getMockImplementation()!;
    receipt.mockImplementationOnce(async (key) => {
      const result = await originalReceipt(key);
      active.delete(deviceA.sessionId);
      return result;
    });
    await expect(service.workerReceipt(deviceA, input)).rejects.toBeInstanceOf(
      WorkersUnauthorizedError,
    );
    await expect(service.workerReceipt(deviceB, input)).resolves.toEqual(expectedAccepted);
    expect(create).toHaveBeenCalledTimes(1);
  });
});
