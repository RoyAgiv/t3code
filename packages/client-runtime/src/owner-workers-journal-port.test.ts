import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2CreateWorkersInput,
  type OrchestrationV2WorkersOutcome,
} from "@t3tools/contracts/orchestrationV2";
import {
  OWNER_WORKERS_JOURNAL_PROTOCOL,
  type OwnerWorkersCanonicalConnection,
  type OwnerWorkersJournalEntry,
  type OwnerWorkersJournalIntent,
  type OwnerWorkersJournalReady,
  type OwnerWorkersJournalRequest,
  type OwnerWorkersJournalResponse,
} from "@t3tools/contracts/ownerWorkersJournal";
import * as Schema from "effect/Schema";
import {
  isCurrentOwnerWorkersReceipt,
  ownerWorkersLocalCanStart,
  submitOwnerWorkers,
  type OwnerWorkersLocalMarker,
} from "./owner-workers-client.ts";
import {
  bindOwnerWorkersSession,
  createCanonicalOwnerWorkersPort,
} from "./owner-workers-journal-port.ts";

const decode = Schema.decodeUnknownSync(OrchestrationV2CreateWorkersInput);
const saved = (draftId: string): OwnerWorkersJournalIntent => ({
  environmentId: "source-env",
  projectId: "source-project",
  intent: decode({
    commandId: "workers-" + draftId,
    logicalProjectId: "logical-project",
    repoIdentity: "github.com/example/fixture",
    title: "Fixture",
    message: "Synthetic work only",
    modelSelection: { instanceId: "muse", model: "ember" },
  }),
});
const readiness: OwnerWorkersJournalReady = {
  protocol: OWNER_WORKERS_JOURNAL_PROTOCOL,
  journal: "canonical_owner_draft_atomic",
  mapping: "owner_verified",
  custody: "canonical_command_history",
};

function fixture() {
  // SYNTHETIC ONLY: this synchronous Map transaction represents the required
  // canonical gateway transaction across adapter instances; it implements no
  // real durable storage, issuer, native provider or authenticated authority.
  const entries = new Map<string, OwnerWorkersJournalEntry>();
  const receipts = new Map<string, OrchestrationV2WorkersOutcome>();
  const commandOwners = new Map<string, string>();
  let dispatches = 0;
  let historyComplete = true;
  const connect = (owner: string) => {
    let current = true;
    const witnesses = new WeakMap<
      object,
      { input: OwnerWorkersJournalRequest; response: OwnerWorkersJournalResponse }
    >();
    const key = (draftId: string) => JSON.stringify([owner, draftId]);
    const accepted = (input: OrchestrationV2CreateWorkersInput): OrchestrationV2WorkersOutcome => ({
      status: "accepted",
      receipt: {
        commandId: input.commandId,
        host: "hyde-linux-mini-m4-1",
        environmentId: EnvironmentId.make("fixture-env"),
        projectId: ProjectId.make("fixture-project"),
        threadId: ThreadId.make("fixture-thread"),
      },
    });
    const connection: OwnerWorkersCanonicalConnection = {
      isCurrent: async () => current,
      readiness: async () => ({ ...readiness }),
      verifyReadiness: async () => (current ? readiness : null),
      request: async (input) => {
        let response: OwnerWorkersJournalResponse;
        if (!current) {
          return input.operation === "resolveProject"
            ? { operation: "resolveProject", state: "unknown" }
            : { operation: input.operation, draftId: input.draftId, state: "unknown" };
        }
        if (input.operation === "resolveProject") {
          response =
            input.source.environmentId === "source-env" &&
            input.source.projectId === "source-project"
              ? {
                  operation: "resolveProject",
                  state: "verified",
                  mapping: {
                    ...input.source,
                    logicalProjectId: "logical-project",
                    repoIdentity: "github.com/example/fixture",
                  },
                }
              : { operation: "resolveProject", state: "unknown" };
        } else {
          const prior = entries.get(key(input.draftId));
          if (input.operation === "read") {
            response = prior
              ? { operation: "read", draftId: input.draftId, state: "present", entry: prior }
              : {
                  operation: "read",
                  draftId: input.draftId,
                  state: historyComplete ? "verified_absent" : "unknown",
                };
          } else {
            const proposed: OwnerWorkersJournalEntry =
              input.operation === "rememberWorkers"
                ? { draftId: input.draftId, mode: "workers", saved: input.saved }
                : { draftId: input.draftId, mode: "macbook" };
            const committed = (
              state: "stored" | "existing",
              entry: OwnerWorkersJournalEntry,
            ): OwnerWorkersJournalResponse => {
              if (input.operation === "rememberWorkers" && entry.mode === "workers")
                return { operation: input.operation, draftId: input.draftId, state, entry };
              if (input.operation === "reserveExplicitLocal" && entry.mode === "macbook")
                return { operation: input.operation, draftId: input.draftId, state, entry };
              throw Error("synthetic transaction mode mismatch");
            };
            if (!prior && !historyComplete) {
              response = { operation: input.operation, draftId: input.draftId, state: "unknown" };
            } else if (!prior) {
              if (
                proposed.mode === "workers" &&
                (proposed.saved.environmentId !== "source-env" ||
                  proposed.saved.projectId !== "source-project" ||
                  proposed.saved.intent.logicalProjectId !== "logical-project" ||
                  proposed.saved.intent.repoIdentity !== "github.com/example/fixture")
              ) {
                response = {
                  operation: input.operation,
                  draftId: input.draftId,
                  state: "conflict",
                };
              } else {
                entries.set(key(input.draftId), proposed);
                response = committed("stored", proposed);
              }
            } else if (JSON.stringify(prior) === JSON.stringify(proposed)) {
              response = committed("existing", prior);
            } else {
              response = { operation: input.operation, draftId: input.draftId, state: "conflict" };
            }
          }
        }
        const witness = JSON.parse(JSON.stringify(response)) as OwnerWorkersJournalResponse;
        witnesses.set(witness, { input, response });
        return witness;
      },
      verifyResponse: async (input, raw) => {
        if (!current || typeof raw !== "object" || raw === null) return null;
        const original = witnesses.get(raw);
        return original && JSON.stringify(original.input) === JSON.stringify(input)
          ? original.response
          : null;
      },
      createWorkers: async (input) => {
        const uncertain: OrchestrationV2WorkersOutcome = {
          status: "uncertain",
          commandId: input.commandId,
          reason: "receipt_unknown",
        };
        if (!current || !historyComplete) return uncertain;
        const journal = entries.get(key(input.commandId.slice(8)));
        if (
          journal?.mode !== "workers" ||
          JSON.stringify(journal.saved.intent) !== JSON.stringify(input)
        )
          return uncertain;
        const boundOwner = commandOwners.get(input.commandId);
        if (boundOwner !== undefined && boundOwner !== owner) return uncertain;
        const prior = receipts.get(key(input.commandId));
        if (prior) return prior;
        // Test-only stand-in for the canonical global command claim.
        commandOwners.set(input.commandId, owner);
        dispatches++;
        const result = accepted(input);
        receipts.set(key(input.commandId), result);
        return result;
      },
      workerReceipt: async (input) => {
        const uncertain: OrchestrationV2WorkersOutcome = {
          status: "uncertain",
          commandId: input.commandId,
          reason: "receipt_unknown",
        };
        if (!current || !historyComplete) return uncertain;
        const journal = entries.get(key(input.commandId.slice(8)));
        if (
          journal?.mode !== "workers" ||
          JSON.stringify(journal.saved.intent) !== JSON.stringify(input)
        )
          return uncertain;
        const boundOwner = commandOwners.get(input.commandId);
        if (boundOwner !== undefined && boundOwner !== owner) return uncertain;
        return (
          receipts.get(key(input.commandId)) ?? {
            status: "unavailable",
            commandId: input.commandId,
            reason: "not_started",
          }
        );
      },
    };
    return {
      connection,
      revoke: () => {
        current = false;
      },
    };
  };
  return {
    connect,
    dispatches: () => dispatches,
    incomplete: () => {
      historyComplete = false;
    },
  };
}

describe("canonical owner Workers port contract", () => {
  it("retains custody across an incompatible session, rollback and stale disconnect", async () => {
    const f = fixture();
    const records = new Map<string, "workers" | "macbook">();
    const marker: OwnerWorkersLocalMarker = {
      read: async (key) => records.get(key) ?? "absent",
      reserve: async (key, mode) => {
        const old = records.get(key);
        if (old) return old === mode ? "existing" : "conflict";
        records.set(key, mode);
        return "created";
      },
    };
    const policy = {
      macbookEnvironmentId: EnvironmentId.make("fixture-local"),
      workerEnvironmentIds: [EnvironmentId.make("fixture-env")],
      heldEnvironmentIds: [EnvironmentId.make("fixture-held")],
    };
    const profile = { marker, policy };
    const entry = saved("restore");
    const draft = {
      draftId: "restore",
      environmentId: entry.environmentId,
      projectId: entry.projectId,
      title: entry.intent.title,
      message: entry.intent.message,
      modelSelection: entry.intent.modelSelection,
      unsupportedContext: false,
      ...policy,
    };
    const first = new AbortController();
    const next = new AbortController();
    const rollback = new AbortController();
    const connect = () => f.connect("fixture-owner").connection;
    expect(await bindOwnerWorkersSession(connect(), profile, first.signal)).toBe(true);
    const accepted = await submitOwnerWorkers(draft, marker);
    if (accepted.status !== "accepted") throw Error("missing original receipt: " + accepted.reason);
    expect(isCurrentOwnerWorkersReceipt(accepted.receipt)).toBe(true);
    expect(
      await bindOwnerWorkersSession(
        {
          ...connect(),
          readiness: async () => ({ ...readiness, protocol: "incompatible" }),
        },
        profile,
        next.signal,
      ),
    ).toBe(false);
    expect(isCurrentOwnerWorkersReceipt(accepted.receipt)).toBe(false);
    expect(await submitOwnerWorkers(draft, marker)).toMatchObject({ reason: "not_provisioned" });
    expect(await ownerWorkersLocalCanStart(draft.draftId, marker)).toBe(false);
    expect(await bindOwnerWorkersSession(connect(), profile, rollback.signal)).toBe(true);
    first.abort();
    next.abort();
    expect(await submitOwnerWorkers(draft, marker)).toEqual(accepted);
    expect(f.dispatches()).toBe(1);
    rollback.abort();
    expect(await submitOwnerWorkers(draft, marker)).toMatchObject({ reason: "not_provisioned" });
  });

  it("recovers a lost acknowledgement with a single read, including across an adapter restart", async () => {
    const f = fixture();
    const { connection } = f.connect("fixture-owner");
    const entry = saved("reply-loss");
    let writes = 0;
    let reads = 0;
    const port = await createCanonicalOwnerWorkersPort({
      ...connection,
      createWorkers: async (intent) => {
        writes++;
        await connection.createWorkers(intent);
        throw Error("lost after acceptance");
      },
      workerReceipt: async (intent) => {
        reads++;
        return connection.workerReceipt(intent);
      },
    });
    expect(await port!.rememberIntent("reply-loss", entry)).toBe("stored");
    const result = await port!.createWorkers(entry.intent);
    expect(result.status).toBe("accepted");
    expect([writes, reads, f.dispatches()]).toEqual([1, 1, 1]);
    const restored = await createCanonicalOwnerWorkersPort(f.connect("fixture-owner").connection);
    expect(await restored!.workerReceipt(entry.intent)).toEqual(result);
    expect(f.dispatches()).toBe(1);
  });

  it("never provisions without a verified current canonical connection", async () => {
    const f = fixture(),
      { connection } = f.connect("fixture-owner");
    expect(await createCanonicalOwnerWorkersPort()).toBeNull();
    expect(
      await createCanonicalOwnerWorkersPort({ ...connection, verifyReadiness: async () => null }),
    ).toBeNull();
    expect(
      await createCanonicalOwnerWorkersPort({ ...connection, isCurrent: async () => false }),
    ).toBeNull();
    expect(
      await createCanonicalOwnerWorkersPort({
        ...connection,
        readiness: async () => ({ ...readiness, extra: true }),
      }),
    ).toBeNull();
  });

  it("serially conflicts opposite modes across two clients and only exact same intent replays", async () => {
    const f = fixture();
    const a = (await createCanonicalOwnerWorkersPort(f.connect("fixture-owner").connection))!;
    const b = (await createCanonicalOwnerWorkersPort(f.connect("fixture-owner").connection))!;
    expect(await a.readIntent("d")).toBeNull();
    const d = saved("d");
    expect(await Promise.all([a.rememberIntent("d", d), b.reserveExplicitLocal("d")])).toEqual([
      "stored",
      false,
    ]);
    expect(await b.rememberIntent("d", d)).toBe("existing");
    expect(
      await b.rememberIntent("d", { ...d, intent: { ...d.intent, message: "different" } }),
    ).toBe("conflict");
    const second = saved("local");
    expect(
      await Promise.all([b.reserveExplicitLocal("local"), a.rememberIntent("local", second)]),
    ).toEqual([true, "conflict"]);
    expect(await a.reserveExplicitLocal("local")).toBe(true);
    await expect(a.readIntent("local")).rejects.toThrow("owner draft journal unavailable");
    expect(await b.createWorkers(second.intent)).toMatchObject({ status: "uncertain" });
    expect(f.dispatches()).toBe(0);
  });

  it("holds incomplete history and never manufactures not-started from missing journal", async () => {
    const f = fixture();
    const a = (await createCanonicalOwnerWorkersPort(f.connect("fixture-owner").connection))!;
    expect(await a.workerReceipt(saved("d").intent)).toMatchObject({ status: "uncertain" });
    f.incomplete();
    await expect(a.readIntent("d")).rejects.toThrow("owner draft journal unavailable");
    expect(await a.rememberIntent("d", saved("d"))).toBe("unavailable");
    expect(await a.reserveExplicitLocal("d")).toBe(false);
    expect(f.dispatches()).toBe(0);
  });

  it("recovers the same original immutable command after adapter restart and rejects a foreign journal", async () => {
    const f = fixture();
    const first = f.connect("fixture-owner");
    const a = (await createCanonicalOwnerWorkersPort(first.connection))!;
    const d = saved("d");
    expect(
      await a.resolveProject({ environmentId: d.environmentId, projectId: d.projectId }),
    ).toEqual({
      logicalProjectId: d.intent.logicalProjectId,
      repoIdentity: d.intent.repoIdentity,
    });
    expect(await a.resolveProject({ environmentId: "wrong", projectId: d.projectId })).toBeNull();
    expect(await a.rememberIntent("d", d)).toBe("stored");
    const initial = await a.createWorkers(d.intent);
    expect(initial.status).toBe("accepted");
    first.revoke();
    expect(await a.workerReceipt(d.intent)).toMatchObject({ status: "uncertain" });
    const b = (await createCanonicalOwnerWorkersPort(f.connect("fixture-owner").connection))!;
    const foreign = (await createCanonicalOwnerWorkersPort(f.connect("another-owner").connection))!;
    expect(await b.readIntent("d")).toEqual(d);
    expect(await b.workerReceipt(d.intent)).toEqual(initial);
    expect(await b.createWorkers(d.intent)).toEqual(initial);
    expect(await foreign.createWorkers(d.intent)).toMatchObject({ status: "uncertain" });
    // Even an independently valid foreign owner journal cannot claim the
    // same globally unique command accepted under the original owner.
    expect(await foreign.rememberIntent("d", d)).toBe("stored");
    expect(await foreign.workerReceipt(d.intent)).toMatchObject({ status: "uncertain" });
    expect(await foreign.createWorkers(d.intent)).toMatchObject({ status: "uncertain" });
    expect(f.dispatches()).toBe(1);
  });

  it("rejects tampered or stale response witnesses after an awaited canonical call", async () => {
    const f = fixture();
    const first = f.connect("fixture-owner");
    const a = (await createCanonicalOwnerWorkersPort({
      ...first.connection,
      request: async (input) => {
        const raw = await first.connection.request(input);
        first.revoke();
        return raw;
      },
    }))!;
    expect(await a.rememberIntent("d", saved("d"))).toBe("unavailable");
    const second = f.connect("fixture-owner");
    const b = (await createCanonicalOwnerWorkersPort({
      ...second.connection,
      request: async (input) => {
        const raw = await second.connection.request(input);
        return { ...(raw as object), extra: true };
      },
    }))!;
    await expect(b.readIntent("d")).rejects.toThrow("owner draft journal unavailable");
    expect(await b.createWorkers(saved("d").intent)).toMatchObject({ status: "uncertain" });
    expect(f.dispatches()).toBe(0);
  });

  it("denies a new mismatched project mapping and holds an existing journal if command history becomes incomplete", async () => {
    const f = fixture();
    const { connection } = f.connect("fixture-owner");
    const a = (await createCanonicalOwnerWorkersPort(connection))!;
    const d = saved("d");
    expect(
      await a.rememberIntent("d", {
        ...d,
        intent: { ...d.intent, repoIdentity: "github.com/foreign/fixture" },
      }),
    ).toBe("conflict");
    expect(await a.readIntent("d")).toBeNull();
    expect(await a.rememberIntent("d", d)).toBe("stored");
    f.incomplete();
    expect(await a.readIntent("d")).toEqual(d);
    expect(await a.workerReceipt(d.intent)).toMatchObject({ status: "uncertain" });
    expect(await a.createWorkers(d.intent)).toMatchObject({ status: "uncertain" });
    expect(f.dispatches()).toBe(0);
  });
});
