import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildWorkersGatewayCreateInput,
  registerWorkersGatewayTransport,
  sendWorkersGatewayCreate,
  validateWorkersGatewayAccepted,
  type WorkersGatewayCreateInput,
} from "./workers-gateway.ts";

const baseArgs = {
  commandId: "command-1",
  logicalProjectId: "github.com/example/repo",
  repoIdentity: "github.com/example/repo",
  candidates: [
    { host: "worker-a", hostTrusted: true, environmentId: "env-a", projectId: "project-a" },
    { host: "worker-b", hostTrusted: true, environmentId: "env-b", projectId: "project-b" },
  ],
  title: "Project",
  message: "Hello workers",
  modelSelection: { model: "gpt-test" },
};

afterEach(() => {
  registerWorkersGatewayTransport(null);
});

describe("workers gateway input", () => {
  it("builds the exact hostless create shape with no top-level host fields", () => {
    const input = buildWorkersGatewayCreateInput(baseArgs);
    expect(input).toEqual({
      Action: "create",
      Workers: {
        Logical_Project_Id: "github.com/example/repo",
        Repo_Identity: "github.com/example/repo",
        Candidates: [
          { Host: "worker-a", Environment_Id: "env-a", Native_Project_Id: "project-a" },
          { Host: "worker-b", Environment_Id: "env-b", Native_Project_Id: "project-b" },
        ],
      },
      Title: "Project",
      Message: "Hello workers",
      Model_Selection: { model: "gpt-test" },
      Command_Id: "command-1",
    });
    expect(input).not.toHaveProperty("Host");
    expect(input).not.toHaveProperty("Project_Id");
    expect(input).not.toHaveProperty("Workspace_Root");
  });

  it("fails closed without logical project, repo identity, candidates, or message", () => {
    expect(buildWorkersGatewayCreateInput({ ...baseArgs, logicalProjectId: null })).toBeNull();
    expect(buildWorkersGatewayCreateInput({ ...baseArgs, repoIdentity: null })).toBeNull();
    expect(buildWorkersGatewayCreateInput({ ...baseArgs, candidates: [] })).toBeNull();
    expect(buildWorkersGatewayCreateInput({ ...baseArgs, message: "  " })).toBeNull();
    expect(buildWorkersGatewayCreateInput({ ...baseArgs, commandId: "" })).toBeNull();
    // Display-label hosts are never trusted registered identities.
    expect(
      buildWorkersGatewayCreateInput({
        ...baseArgs,
        candidates: [
          { host: "worker-a", hostTrusted: false, environmentId: "env-a", projectId: "project-a" },
        ],
      }),
    ).toBeNull();
  });

  it("omits Model_Selection when none was selected", () => {
    const input = buildWorkersGatewayCreateInput({ ...baseArgs, modelSelection: null });
    expect(input).not.toBeNull();
    expect(input).not.toHaveProperty("Model_Selection");
  });
});

describe("workers gateway send", () => {
  const input: WorkersGatewayCreateInput = buildWorkersGatewayCreateInput(baseArgs)!;

  it("is unsupported (fail-closed) with no registered transport", async () => {
    await expect(sendWorkersGatewayCreate(input)).resolves.toEqual({
      ok: false,
      reason: "unsupported",
    });
  });

  it("accepts only a validated immutable mapping echoing the command", async () => {
    const receipt = {
      Action: "create",
      Status: "created",
      Mutation_Performed: true,
      Command_Id: "command-1",
      Host: "worker-b",
      Environment_Id: "env-b",
      Project_Id: "project-b",
      Thread_Id: "thread-1",
      Run_Id: "run-1",
    };
    const send = vi.fn(async () => receipt);
    registerWorkersGatewayTransport({ send });
    await expect(sendWorkersGatewayCreate(input)).resolves.toEqual({
      ok: true,
      mapping: {
        host: "worker-b",
        environmentId: "env-b",
        projectId: "project-b",
        threadId: "thread-1",
      },
    });
    expect(send).toHaveBeenCalledWith(input);
  });

  it("rejects mismatched, incomplete, or error responses without accepting a mapping", async () => {
    registerWorkersGatewayTransport({
      send: async () => ({ Command_Id: "other", Environment_Id: "env-b", Native_Project_Id: "p" }),
    });
    await expect(sendWorkersGatewayCreate(input)).resolves.toEqual({
      ok: false,
      reason: "invalid_response",
    });

    registerWorkersGatewayTransport({
      send: async () => {
        throw new Error("denied");
      },
    });
    await expect(sendWorkersGatewayCreate(input)).resolves.toEqual({
      ok: false,
      reason: "rejected",
    });
  });

  it("checks the original command and candidates even if the transport changes the input", async () => {
    const original = buildWorkersGatewayCreateInput(baseArgs)!;
    registerWorkersGatewayTransport({
      send: async (request) => {
        Object.assign(request, { Command_Id: "changed" });
        Object.assign(request.Workers.Candidates[0]!, { Host: "redirect" });
        return {
          Action: "create",
          Status: "created",
          Mutation_Performed: true,
          Command_Id: "changed",
          Host: "redirect",
          Environment_Id: "env-a",
          Project_Id: "project-a",
          Thread_Id: "thread-2",
        };
      },
    });
    await expect(sendWorkersGatewayCreate(original)).resolves.toEqual({
      ok: false,
      reason: "invalid_response",
    });
    expect(original).toEqual(input);
  });

  it("rejects a late receipt after the same transport is re-registered", async () => {
    const transport = {
      send: async () => {
        registerWorkersGatewayTransport(null);
        registerWorkersGatewayTransport(transport);
        return {
          Action: "create",
          Status: "created",
          Mutation_Performed: true,
          Command_Id: "command-1",
          Host: "worker-a",
          Environment_Id: "env-a",
          Project_Id: "project-a",
          Thread_Id: "thread-1",
        };
      },
    };
    registerWorkersGatewayTransport(transport);
    await expect(sendWorkersGatewayCreate(input)).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  it("validates accepted mappings strictly", () => {
    const candidates = input.Workers.Candidates;
    const receipt = {
      Action: "create",
      Status: "created",
      Mutation_Performed: true,
      Command_Id: "command-1",
      Host: "worker-b",
      Environment_Id: "env-b",
      Project_Id: "project-b",
      Thread_Id: "thread-1",
    };
    expect(validateWorkersGatewayAccepted(null, "command-1", candidates)).toBeNull();
    expect(
      validateWorkersGatewayAccepted({ Environment_Id: "env-b" }, "command-1", candidates),
    ).toBeNull();
    expect(
      validateWorkersGatewayAccepted({ ...receipt, Status: "pending" }, "command-1", candidates),
    ).toBeNull();
    expect(
      validateWorkersGatewayAccepted(
        { ...receipt, Mutation_Performed: false },
        "command-1",
        candidates,
      ),
    ).toBeNull();
    // Triple must match a submitted candidate exactly.
    expect(
      validateWorkersGatewayAccepted({ ...receipt, Host: "other" }, "command-1", candidates),
    ).toBeNull();
    const { Project_Id: _projectId, ...withoutProject } = receipt;
    expect(validateWorkersGatewayAccepted(withoutProject, "command-1", candidates)).toBeNull();
    expect(validateWorkersGatewayAccepted(receipt, "command-1", candidates)).toEqual({
      host: "worker-b",
      environmentId: "env-b",
      projectId: "project-b",
      threadId: "thread-1",
    });
  });
});
