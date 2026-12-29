import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2CreateWorkersInput } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";
import {
  isCurrentOwnerWorkersReceipt,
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
  workerEnvironmentIds: ["env-m4"],
  heldEnvironmentIds: ["a1"],
  macbookEnvironmentId: "mbp",
};
const accepted = {
  status: "accepted" as const,
  receipt: {
    host: "hyde-linux-mini-m4-1",
    environmentId: EnvironmentId.make("env-m4"),
    projectId: ProjectId.make("p-m4"),
    threadId: ThreadId.make("thread-m4"),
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
      const previous = modes.get(id);
      if (previous !== undefined && previous !== mode) return "conflict";
      if (previous !== undefined) return "existing";
      modes.set(id, mode);
      return "created";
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
  it("releases Send on deadline without allowing a tardy history read to launch", async () => {
    const f = fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.useFakeTimers();
    try {
      registerOwnerWorkersPort({
        ...f.port,
        workerReceipt: async (intent) => {
          entered.resolve();
          await release.promise;
          return f.port.workerReceipt(intent);
        },
      });
      const sending = submitOwnerWorkers(draft, f.marker);
      await entered.promise;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await Promise.race([sending, Promise.resolve("stuck")])).toMatchObject({
        reason: "receipt_unknown",
      });
      release.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.calls).not.toContain("create");
      expect(await ownerWorkersLocalCanStart(draft.draftId, f.marker)).toBe(false);
      registerOwnerWorkersPort(f.port);
      f.setReceipt(accepted);
      expect(await submitOwnerWorkers(draft, f.marker)).toEqual(accepted);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      registerOwnerWorkersPort(null);
      release.resolve();
      vi.useRealTimers();
    }
  });

  it("does not hold explicit local Send forever on an unresponsive journal", async () => {
    const f = fixture();
    vi.useFakeTimers();
    try {
      registerOwnerWorkersPort({ ...f.port, reserveExplicitLocal: () => new Promise(() => {}) });
      const result = ownerWorkersLocalCanStart("local", f.marker);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await Promise.race([result, Promise.resolve("stuck")])).toBe(false);
    } finally {
      registerOwnerWorkersPort(null);
      vi.useRealTimers();
    }
  });

  it("reports an exhausted roster and never dispatches when no worker can start", async () => {
    const f = fixture();
    registerOwnerWorkersPort(f.port);
    f.setReceipt({
      status: "unavailable",
      commandId: "workers-draft-1",
      reason: "no_eligible_workers",
    });
    expect(await submitOwnerWorkers(draft, f.marker)).toMatchObject({
      reason: "no_eligible_workers",
    });
    expect(f.calls).not.toContain("create");
    expect(await ownerWorkersLocalCanStart(draft.draftId, f.marker)).toBe(false);
    registerOwnerWorkersPort(null);
  });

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

  it("keeps the original draft, command key and roster when the caller edits during a marker write", async () => {
    const f = fixture();
    registerOwnerWorkersPort(f.port);
    const pending = { ...draft, workerEnvironmentIds: [...draft.workerEnvironmentIds] };
    const operation = submitOwnerWorkers(pending, f.marker);
    pending.draftId = "another-draft";
    pending.message = "changed";
    pending.workerEnvironmentIds.length = 0;
    expect(await operation).toMatchObject({ reason: "receipt_unknown" });
    expect((await f.port.readIntent(draft.draftId))?.intent.message).toBe(draft.message);
    expect(await submitOwnerWorkers(draft, f.marker)).toEqual(accepted);
    registerOwnerWorkersPort(null);
  });

  it("never adopts a production host even under an allowed environment id", async () => {
    const f = fixture();
    registerOwnerWorkersPort(f.port);
    f.setReceipt({ ...accepted, receipt: { ...accepted.receipt, host: "hyde-alienware-1" } });
    expect(await submitOwnerWorkers(draft, f.marker)).toMatchObject({ reason: "receipt_unknown" });
    expect(f.calls).not.toContain("create");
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

  it("holds a command when registration changes during history lookup, and only resumes its original journal", async () => {
    const first = fixture(),
      second = fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const oldPort = {
      ...first.port,
      workerReceipt: async (intent: Parameters<OwnerWorkersClientPort["workerReceipt"]>[0]) => {
        entered.resolve();
        await release.promise;
        return first.port.workerReceipt(intent);
      },
    };
    registerOwnerWorkersPort(oldPort);
    const pending = submitOwnerWorkers(draft, first.marker);
    await entered.promise;
    registerOwnerWorkersPort(second.port);
    expect(await submitOwnerWorkers(draft, first.marker)).toMatchObject({ reason: "pending" });
    expect(await ownerWorkersLocalCanStart(draft.draftId, first.marker)).toBe(false);
    release.resolve();
    expect(await pending).toMatchObject({ reason: "owner_registration_changed" });
    expect(first.modes.get(draft.draftId)).toBe("workers");
    expect(first.calls).not.toContain("create");
    expect(await submitOwnerWorkers(draft, first.marker)).toMatchObject({
      reason: "receipt_unknown",
    });
    expect(second.calls).toEqual(["read"]);
    registerOwnerWorkersPort(first.port);
    expect(await submitOwnerWorkers(draft, first.marker)).toMatchObject({
      reason: "receipt_unknown",
    });
    expect(await submitOwnerWorkers(draft, first.marker)).toEqual(accepted);
    expect(first.calls.filter((call) => call === "create")).toHaveLength(1);
    registerOwnerWorkersPort(null);
  });

  it("does not adopt a delayed create after unregister, and reconciles the same original command", async () => {
    const f = fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const port = {
      ...f.port,
      createWorkers: async () => {
        f.calls.push("create");
        f.setReceipt(accepted);
        entered.resolve();
        await release.promise;
        return accepted;
      },
    };
    registerOwnerWorkersPort(port);
    const pending = submitOwnerWorkers(draft, f.marker);
    await entered.promise;
    registerOwnerWorkersPort(null);
    release.resolve();
    expect(await pending).toMatchObject({ reason: "owner_registration_changed" });
    expect(await ownerWorkersLocalCanStart(draft.draftId, f.marker)).toBe(false);
    registerOwnerWorkersPort(port);
    const result = await submitOwnerWorkers(draft, f.marker);
    expect(result).toEqual(accepted);
    expect(f.calls.filter((call) => call === "create")).toHaveLength(1);
    if (result.status !== "accepted") throw Error("expected original receipt");
    expect(isCurrentOwnerWorkersReceipt(result.receipt)).toBe(true);
    registerOwnerWorkersPort(null);
  });

  it("invalidates old receipt snapshots at UI adoption even after the same port is re-registered", async () => {
    const f = fixture();
    registerOwnerWorkersPort(f.port);
    await submitOwnerWorkers(draft, f.marker);
    const first = await submitOwnerWorkers(draft, f.marker);
    if (first.status !== "accepted") throw Error("expected original receipt");
    expect(isCurrentOwnerWorkersReceipt(first.receipt)).toBe(true);
    expect(isCurrentOwnerWorkersReceipt(accepted.receipt)).toBe(false);
    registerOwnerWorkersPort(null);
    expect(isCurrentOwnerWorkersReceipt(first.receipt)).toBe(false);
    registerOwnerWorkersPort(f.port);
    const second = await submitOwnerWorkers(draft, f.marker);
    if (second.status !== "accepted") throw Error("expected original receipt");
    expect(isCurrentOwnerWorkersReceipt(first.receipt)).toBe(false);
    expect(isCurrentOwnerWorkersReceipt(second.receipt)).toBe(true);
    expect(second.receipt).not.toBe(first.receipt);
    expect(f.calls.filter((call) => call === "create")).toHaveLength(1);
    registerOwnerWorkersPort(null);
  });

  it("stops before the next remote effect after registration changes at each awaited journal stage", async () => {
    for (const stage of ["read", "resolve", "remember", "readback"] as const) {
      const f = fixture();
      let reads = 0;
      registerOwnerWorkersPort({
        ...f.port,
        readIntent: async (id) => {
          const result = await f.port.readIntent(id);
          reads++;
          if ((stage === "read" && reads === 1) || (stage === "readback" && reads === 2))
            registerOwnerWorkersPort(null);
          return result;
        },
        resolveProject: async (reference) => {
          const result = await f.port.resolveProject(reference);
          if (stage === "resolve") registerOwnerWorkersPort(null);
          return result;
        },
        rememberIntent: async (id, saved) => {
          const result = await f.port.rememberIntent(id, saved);
          if (stage === "remember") registerOwnerWorkersPort(null);
          return result;
        },
      });
      expect(await submitOwnerWorkers(draft, f.marker)).toMatchObject({
        reason: "owner_registration_changed",
      });
      expect(f.calls).not.toContain("receipt");
      expect(f.calls).not.toContain("create");
      expect(f.modes.get(draft.draftId)).toBe("workers");
    }
  });

  it("never converts a stale explicit-local reservation into permission from a different registration", async () => {
    const first = fixture(),
      second = fixture();
    registerOwnerWorkersPort({
      ...first.port,
      reserveExplicitLocal: async (id) => {
        const result = await first.port.reserveExplicitLocal(id);
        registerOwnerWorkersPort(second.port);
        return result;
      },
    });
    expect(await ownerWorkersLocalCanStart("explicit-local", first.marker)).toBe(false);
    expect(first.modes.get("explicit-local")).toBe("macbook");
    expect(await ownerWorkersLocalCanStart("explicit-local", first.marker)).toBe(true);
    registerOwnerWorkersPort(null);
    expect(await ownerWorkersLocalCanStart("unused-explicit-local", first.marker)).toBe(true);
  });

  it("uses atomic reservation outcome rather than a stale pre-read when another tab won the same mode", async () => {
    const f = fixture();
    registerOwnerWorkersPort(f.port);
    const marker: OwnerWorkersLocalMarker = {
      read: async () => "absent",
      reserve: async (id, mode) => {
        // Another tab wins after a stale read and before this lock is acquired.
        f.modes.set(id, mode);
        return f.marker.reserve(id, mode);
      },
    };
    expect(await submitOwnerWorkers(draft, marker)).toMatchObject({ reason: "receipt_unknown" });
    expect(f.calls).toEqual(["read"]);
    expect(f.modes.get(draft.draftId)).toBe("workers");
    expect(await ownerWorkersLocalCanStart(draft.draftId, f.marker)).toBe(false);
    registerOwnerWorkersPort(null);
  });

  it("distinguishes newly created, already reserved, opposite mode and unknown marker outcomes", async () => {
    const f = fixture();
    expect(await f.marker.reserve("shared", "workers")).toBe("created");
    expect(await f.marker.reserve("shared", "workers")).toBe("existing");
    expect(await f.marker.reserve("shared", "macbook")).toBe("conflict");
    registerOwnerWorkersPort(f.port);
    const unknown: OwnerWorkersLocalMarker = {
      read: async () => "unknown",
      reserve: async () => "unknown",
    };
    expect(await submitOwnerWorkers(draft, unknown)).toMatchObject({ reason: "receipt_unknown" });
    expect(f.calls).toEqual([]);
    expect(await ownerWorkersLocalCanStart("unknown", unknown)).toBe(false);
    registerOwnerWorkersPort(null);
    expect(await ownerWorkersLocalCanStart("explicit-local", f.marker)).toBe(true);
    expect(await ownerWorkersLocalCanStart("explicit-local", f.marker)).toBe(true);
  });
});
