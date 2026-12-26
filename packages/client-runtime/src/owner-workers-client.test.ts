import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2CreateWorkersInput } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";
import {
  ownerWorkersLocalCanStart,
  registerOwnerWorkersPort,
  submitOwnerWorkers,
  type OwnerWorkersClientPort,
  type OwnerWorkersDraft,
  type OwnerWorkersLocalMarker,
  type OwnerWorkersSavedIntent,
} from "./owner-workers-client.ts";

const model = Schema.decodeSync(OrchestrationV2CreateWorkersInput)({
  commandId: "model",
  logicalProjectId: "project",
  repoIdentity: "repo",
  title: "title",
  message: "message",
  modelSelection: { instanceId: "muse", model: "ember" },
}).modelSelection!;
const draft: OwnerWorkersDraft = {
  draftId: "draft-1",
  environmentId: "env",
  projectId: "project",
  title: "title",
  message: "hello",
  modelSelection: model,
  unsupportedContext: false,
  workerEnvironmentIds: ["env-a2"],
  heldEnvironmentIds: ["a1"],
  macbookEnvironmentId: "mbp",
};
const accepted = {
  status: "accepted" as const,
  receipt: {
    host: "a2",
    environmentId: EnvironmentId.make("env-a2"),
    projectId: ProjectId.make("p-a2"),
    threadId: ThreadId.make("thread-a2"),
    commandId: "workers-draft-1",
  },
};

function fixture() {
  const modes = new Map<string, "workers" | "macbook">();
  const history = new Map<string, OwnerWorkersSavedIntent>();
  const local = new Set<string>();
  const calls: string[] = [];
  let receipt: Awaited<ReturnType<OwnerWorkersClientPort["workerReceipt"]>> = {
    status: "unavailable",
    commandId: "workers-draft-1",
    reason: "not_started",
  };
  const marker: OwnerWorkersLocalMarker = {
    read: async (id) => modes.get(id) ?? "absent",
    reserve: async (id, mode) => {
      if (modes.has(id) && modes.get(id) !== mode) return false;
      modes.set(id, mode);
      return true;
    },
  };
  const port: OwnerWorkersClientPort = {
    resolveProject: async () => {
      calls.push("resolve");
      return { logicalProjectId: "logical", repoIdentity: "repo" };
    },
    readIntent: async (id) => {
      calls.push("read");
      return history.get(id) ?? null;
    },
    rememberIntent: async (id, saved) => {
      calls.push("remember");
      if (local.has(id)) return "conflict";
      history.set(id, saved);
      return "stored";
    },
    reserveExplicitLocal: async (id) => {
      if (history.has(id)) return false;
      local.add(id);
      return true;
    },
    workerReceipt: async () => {
      calls.push("receipt");
      return receipt;
    },
    createWorkers: async () => {
      calls.push("create");
      receipt = accepted;
      throw Error("response lost after dispatch");
    },
  };
  return {
    marker,
    port,
    calls,
    modes,
    setReceipt: (value: typeof receipt) => {
      receipt = value;
    },
  };
}

describe("owner Workers client authority", () => {
  it("defaults unavailable Workers to no action, allows a deliberate unused local draft", async () => {
    const f = fixture();
    registerOwnerWorkersPort(null);
    expect(await submitOwnerWorkers(draft, f.marker)).toEqual({
      status: "blocked",
      reason: "not_provisioned",
    });
    expect(f.modes.has(draft.draftId)).toBe(false);
    expect(await ownerWorkersLocalCanStart("local", f.marker)).toBe(true);
    registerOwnerWorkersPort(f.port);
    expect(await submitOwnerWorkers({ ...draft, draftId: "local" }, f.marker)).toEqual({
      status: "blocked",
      reason: "local_mode_conflict",
    });
    registerOwnerWorkersPort(null);
  });

  it("persists before dispatch, reconciles the original exact intent, never falls back locally after loss", async () => {
    const f = fixture();
    registerOwnerWorkersPort(f.port);
    expect(await submitOwnerWorkers(draft, f.marker)).toMatchObject({ reason: "receipt_unknown" });
    expect(f.calls.indexOf("remember")).toBeLessThan(f.calls.indexOf("create"));
    expect(f.calls.lastIndexOf("read")).toBeLessThan(f.calls.indexOf("create"));
    expect(await ownerWorkersLocalCanStart(draft.draftId, f.marker)).toBe(false);
    registerOwnerWorkersPort(null);
    expect(await ownerWorkersLocalCanStart(draft.draftId, f.marker)).toBe(false);
    registerOwnerWorkersPort(f.port);
    expect(await submitOwnerWorkers(draft, f.marker)).toEqual(accepted);
    for (const changed of [
      { ...draft, message: "edited" },
      { ...draft, projectId: "other" },
      { ...draft, environmentId: "other" },
      { ...draft, title: "edited" },
    ])
      expect(await submitOwnerWorkers(changed, f.marker)).toMatchObject({
        reason: "intent_conflict",
      });
    expect(f.calls.filter((call) => call === "create")).toHaveLength(1);
    expect(f.calls.filter((call) => call === "resolve")).toHaveLength(1);
    registerOwnerWorkersPort(null);
  });

  it("never dispatches on pending, unknown, wrong command, or an invalid receipt mapping", async () => {
    const f = fixture();
    registerOwnerWorkersPort(f.port);
    await submitOwnerWorkers(draft, f.marker);
    for (const receipt of [
      { status: "uncertain", commandId: "workers-draft-1", reason: "pending" } as const,
      { status: "uncertain", commandId: "workers-draft-1", reason: "receipt_unknown" } as const,
      { status: "unavailable", commandId: "different", reason: "not_started" } as const,
      ...["a1", "mbp", "not-enrolled"].map((id) => ({
        ...accepted,
        receipt: { ...accepted.receipt, environmentId: EnvironmentId.make(id) },
      })),
    ]) {
      f.setReceipt(receipt);
      expect((await submitOwnerWorkers(draft, f.marker)).status).toBe("blocked");
    }
    expect(f.calls.filter((call) => call === "create")).toHaveLength(1);
    registerOwnerWorkersPort(null);
  });

  it("does not send without positive owner policy, unsupported context, or durable readback", async () => {
    const f = fixture();
    registerOwnerWorkersPort({ ...f.port, readIntent: async () => null });
    expect(
      await submitOwnerWorkers({ ...draft, workerEnvironmentIds: [] }, f.marker),
    ).toMatchObject({ reason: "owner_policy_unavailable" });
    expect(
      await submitOwnerWorkers({ ...draft, unsupportedContext: true }, f.marker),
    ).toMatchObject({ reason: "attachments_or_context_unsupported" });
    expect(await submitOwnerWorkers(draft, f.marker)).toMatchObject({
      reason: "intent_not_durable",
    });
    expect(f.calls).not.toContain("create");
    registerOwnerWorkersPort(null);
  });
});
