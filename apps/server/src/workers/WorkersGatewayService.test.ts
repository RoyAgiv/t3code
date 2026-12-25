import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import {
  WorkersGatewayService,
  WorkersUnauthorizedError,
  type WorkersGatewayWireInput,
  type WorkersIdentityVerifier,
} from "./WorkersGatewayService.ts";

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

const receiptFor = (input: WorkersGatewayWireInput) => ({
  Action: "create",
  Status: "created",
  Mutation_Performed: true,
  Command_Id: input.Command_Id,
  Host: "worker-a",
  Environment_Id: "env-a",
  Project_Id: "project-a",
  Thread_Id: "thread-1",
  Run_Id: "run-1",
});

function harness(createImpl?: (input: WorkersGatewayWireInput, owner: string) => Promise<unknown>) {
  const create = vi.fn(createImpl ?? (async (input: WorkersGatewayWireInput) => receiptFor(input)));
  const receipt = vi.fn(async (_commandId: string, _owner: string): Promise<unknown> => null);
  const candidatesFor = vi.fn(async () => [
    { host: "worker-a", environmentId: "env-a", nativeProjectId: "project-a" },
  ]);
  const service = new WorkersGatewayService({
    verifier,
    transport: { create, receipt },
    mappings: { candidatesFor },
  });
  return { service, create, receipt, candidatesFor };
}

const input = {
  commandId: "command-1",
  logicalProjectId: "github.com/example/repo",
  repoIdentity: "github.com/example/repo",
  title: "Project",
  message: "Hello workers",
};

describe("workers gateway service", () => {
  it("creates once through the ingress and replays the same command immutably", async () => {
    const { service, create } = harness();
    const first = await service.createWorkers(session(), input);
    expect(first).toMatchObject({
      host: "worker-a",
      environmentId: EnvironmentId.make("env-a"),
      projectId: ProjectId.make("project-a"),
      threadId: ThreadId.make("thread-1"),
      commandId: "command-1",
    });
    const second = await service.createWorkers(session(), input);
    expect(second).toBe(first);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).toEqual({
      Action: "create",
      Workers: {
        Logical_Project_Id: "github.com/example/repo",
        Repo_Identity: "github.com/example/repo",
        Candidates: [{ Host: "worker-a", Environment_Id: "env-a", Native_Project_Id: "project-a" }],
      },
      Title: "Project",
      Message: "Hello workers",
      Command_Id: "command-1",
    });
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty("Host");
  });

  it("never derives owner from subject, session, or device key", async () => {
    const { service, create } = harness();
    await expect(
      service.createWorkers(session({ proofKeyThumbprint: "revoked-proof" }), input),
    ).rejects.toBeInstanceOf(WorkersUnauthorizedError);
    expect(create).not.toHaveBeenCalled();
  });

  it("scopes receipts to their owner with no foreign data", async () => {
    const { service } = harness();
    await service.createWorkers(session(), input);
    await expect(
      service.workerReceipt(session({ proofKeyThumbprint: "owner-b-proof" }), "command-1"),
    ).resolves.toBeNull();
    await expect(service.workerReceipt(session(), "command-1")).resolves.toMatchObject({
      threadId: ThreadId.make("thread-1"),
    });
  });

  it("preserves uncertain outcomes for same-command receipt lookup", async () => {
    const { service, create, receipt } = harness(async () => {
      throw new Error("network uncertain");
    });
    await expect(service.createWorkers(session(), input)).resolves.toBeNull();
    expect(create).toHaveBeenCalledTimes(1);
    receipt.mockImplementation(async (commandId: string) =>
      commandId === "command-1"
        ? {
            Action: "create",
            Status: "created",
            Mutation_Performed: true,
            Command_Id: "command-1",
            Host: "worker-a",
            Environment_Id: "env-a",
            Project_Id: "project-a",
            Thread_Id: "thread-9",
          }
        : null,
    );
    await expect(service.workerReceipt(session(), "command-1")).resolves.toMatchObject({
      threadId: ThreadId.make("thread-9"),
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed receipts and unsupported attachments without dispatch", async () => {
    const malformed = harness(async () => ({ status: "ok" }));
    await expect(malformed.service.createWorkers(session(), input)).resolves.toBeNull();

    const { service, create } = harness();
    await expect(
      service.createWorkers(session(), {
        ...input,
        ...({ attachments: ["file"] } as Record<string, unknown>),
      } as typeof input),
    ).resolves.toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it("fails closed without enrolled candidates", async () => {
    const { service, create, candidatesFor } = harness();
    candidatesFor.mockResolvedValue([]);
    await expect(service.createWorkers(session(), input)).resolves.toBeNull();
    expect(create).not.toHaveBeenCalled();
  });
});
