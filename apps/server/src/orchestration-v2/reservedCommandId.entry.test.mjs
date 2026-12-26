import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { dispatchCommand, launchThread } from "./ThreadMessageIntake.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import { launchCommandId, historicalLaunchCommandId } from "../mcp/threadAccess.ts";
import * as Metadata from "../mcp/ThreadMetadataMcpService.ts";
const reserved = "macs-connect-issued-v1:example";
const result = (effect) => Effect.runPromise(Effect.result(effect));
function assertDenied(r) {
  assert.equal(r._tag, "Failure");
  assert.equal(r.failure._tag, "OrchestratorCommandRejectedError");
}
test("direct send denied before any attachment or dispatch service", async () => {
  let calls = 0;
  const fake = {
    dispatch: () => {
      calls++;
      return Effect.succeed("accepted");
    },
  };
  assertDenied(
    await result(
      dispatchCommand(
        {
          type: "message.dispatch",
          commandId: reserved,
          attachments: [{ type: "image", id: "missing" }],
        },
        { managesProviders: true },
      ).pipe(Effect.provideService(ThreadManagement.ThreadManagementService, fake)),
    ),
  );
  assert.equal(calls, 0);
});
test("direct launch denied before launch or attachment service", async () => {
  let calls = 0;
  const fake = {
    launch: () => {
      calls++;
      return Effect.succeed("accepted");
    },
  };
  const denied = await result(
    launchThread({
      commandId: reserved,
      projectId: "project:fixture",
      initialMessage: { attachments: [{ type: "image", id: "missing" }] },
    }).pipe(Effect.provideService(ThreadLaunch.ThreadLaunchService, fake)),
  );
  assert.equal(denied._tag, "Failure");
  assert.equal(denied.failure._tag, "ThreadLaunchError");
  assert.equal(calls, 0);
});
test("ordinary direct dispatch unchanged", async () => {
  const command = {
    type: "thread.metadata.update",
    commandId: "ordinary-123",
    threadId: "t",
    title: "x",
  };
  let received;
  const fake = {
    dispatch: (value) => {
      received = value;
      return Effect.succeed("accepted");
    },
  };
  const r = await result(
    dispatchCommand(command, { managesProviders: true }).pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, fake),
    ),
  );
  assert.equal(r._tag, "Success");
  assert.equal(r.success, "accepted");
  assert.deepEqual(received, command);
});
test("reserved raw launch hash denied; historical read hash preserved", async () => {
  const denied = await result(launchCommandId("owner", reserved));
  assert.equal(denied._tag, "Failure");
  assert.equal(denied.failure.code, "invalid_request");
  const actual = await Effect.runPromise(
    historicalLaunchCommandId("owner", reserved).pipe(Effect.provide(NodeCrypto.layer)),
  );
  const digest = await import("node:crypto");
  assert.equal(
    actual,
    "mcp:launch:" +
      digest
        .createHash("sha256")
        .update(JSON.stringify(["owner", reserved]))
        .digest("hex"),
  );
  const ordinary = await Effect.runPromise(
    launchCommandId("owner", "ordinary").pipe(Effect.provide(NodeCrypto.layer)),
  );
  assert.equal(
    ordinary,
    "mcp:launch:" +
      digest
        .createHash("sha256")
        .update(JSON.stringify(["owner", "ordinary"]))
        .digest("hex"),
  );
});

test("direct metadata rejects reserved before target lookup and accepts ordinary", async () => {
  let reads = 0,
    writes = 0;
  const DateTime = await import("effect/DateTime");
  const Layer = await import("effect/Layer");
  const now = DateTime.makeUnsafe("2026-12-26T00:00:00Z");
  const shell = { id: "thread:metadata", title: "old", deletedAt: null, updatedAt: now };
  const fake = {
    getThreadShell: () => {
      reads++;
      return Effect.succeed(shell);
    },
    dispatch: (command) => {
      writes++;
      return Effect.succeed({
        sequence: 1,
        storedEvents: [
          {
            event: { type: "thread.metadata-updated", payload: { ...shell, title: command.title } },
          },
        ],
      });
    },
  };
  const layer = Metadata.layer.pipe(
    Layer.provide(
      Layer.merge(NodeCrypto.layer, Layer.succeed(ThreadManagement.ThreadManagementService, fake)),
    ),
  );
  const run = (key) =>
    result(
      Effect.gen(function* () {
        const service = yield* Metadata.ThreadMetadataMcpService;
        return yield* service.update(
          { capabilities: new Set(["orchestration"]), requestNamespace: "fixture" },
          { threadId: "thread:metadata", action: "rename", title: "fresh", clientRequestId: key },
        );
      }).pipe(Effect.provide(layer)),
    );
  const denied = await run(reserved);
  assert.equal(denied._tag, "Failure");
  assert.equal(denied.failure.code, "invalid_request");
  assert.equal(reads, 0);
  assert.equal(writes, 0);
  const ordinary = await run("ordinary-key");
  assert.equal(ordinary._tag, "Success");
  assert.equal(ordinary.success.title, "fresh");
  assert.equal(reads, 1);
  assert.equal(writes, 1);
});
test("actual common orchestrator rejects before receipt or thread effects, ordinary unchanged, historical receipt readable", async () => {
  const Layer = await import("effect/Layer");
  const DateTime = await import("effect/DateTime");
  const SqlitePersistence = await import("../persistence/Sqlite.ts");
  const Orchestrator = await import("./Orchestrator.ts");
  const ProjectionStore = await import("./ProjectionStore.ts");
  const CommandReceiptStore = await import("./CommandReceiptStore.ts");
  const ProviderAdapterRegistry = await import("./ProviderAdapterRegistry.ts");
  const ProviderReplayHarness = await import("../../testkit/ProviderReplayHarness.ts");
  const { CodexProviderCapabilities } = await import("./Adapters/CodexAdapterSupport.ts");
  const instanceId = "codex",
    modelSelection = { instanceId, model: "gpt-5.1-codex" };
  let providerStarts = 0;
  const fake = {
    instanceId,
    driver: "codex",
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => {
      providerStarts++;
      return Effect.die("No provider process needed");
    },
  };
  const db = SqlitePersistence.layerMemory;
  const layer = Layer.mergeAll(
    db,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(db)),
    CommandReceiptStore.layer.pipe(Layer.provide(db)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "reserved-command-denial" },
      ProviderAdapterRegistry.layerFromAdapters([fake]),
      { databaseLayer: db, runEffectWorker: false },
    ),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const orch = yield* Orchestrator.OrchestratorV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const command = {
        type: "thread.create",
        commandId: reserved,
        threadId: "thread:reserved-test",
        projectId: "project:reserved-test",
        title: "reserved",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      };
      const denied = yield* Effect.result(orch.dispatch(command));
      assertDenied(denied);
      assert.equal((yield* receipts.getByCommandId(reserved))._tag, "None");
      assert.equal(yield* projections.getThreadShell(command.threadId), null);
      const ordinary = yield* orch.dispatch({
        ...command,
        commandId: "ordinary-create",
        threadId: "thread:ordinary-test",
        title: "ordinary",
      });
      assert.equal((yield* receipts.getByCommandId("ordinary-create"))._tag, "Some");
      assert.equal((yield* projections.getThreadShell("thread:ordinary-test")).title, "ordinary");
      yield* receipts.upsert({
        commandId: reserved,
        threadId: command.threadId,
        commandType: "thread.create",
        acceptedAt: DateTime.makeUnsafe("2026-12-26T00:00:00Z"),
        resultSequence: ordinary.sequence,
        status: "accepted",
        error: null,
      });
      const old = yield* receipts.getByCommandId(reserved);
      assert.equal(old._tag, "Some");
      assert.equal(old.value.commandId, reserved);
      assertDenied(yield* Effect.result(orch.dispatch(command)));
      assert.equal(
        (yield* receipts.getByCommandId(reserved)).value.resultSequence,
        ordinary.sequence,
      );
      assert.equal(yield* projections.getThreadShell(command.threadId), null);
      assert.equal(providerStarts, 0);
    }).pipe(Effect.provide(layer)),
  );
});

test("actual management service rejects before legacy hydration or worktree restore", async () => {
  const Layer = await import("effect/Layer");
  const SqlitePersistence = await import("../persistence/Sqlite.ts");
  const Orchestrator = await import("./Orchestrator.ts");
  const ReceiptStore = await import("./CommandReceiptStore.ts");
  const ProviderAdapterRegistry = await import("./ProviderAdapterRegistry.ts");
  const ProviderReplayHarness = await import("../../testkit/ProviderReplayHarness.ts");
  const Legacy = await import("./legacy/LegacyV1ThreadImporter.ts");
  const Restore = await import("../workspace/restoreMissingWorktree.ts");
  const Hub = await import("./CommandOutputHub.ts");
  const Settings = await import("../serverSettings.ts");
  const { CodexProviderCapabilities } = await import("./Adapters/CodexAdapterSupport.ts");
  let hydrates = 0,
    restores = 0,
    starts = 0;
  const db = SqlitePersistence.layerMemory;
  const modelSelection = { instanceId: "codex", model: "gpt-5.1-codex" };
  const adapter = {
    instanceId: "codex",
    driver: "codex",
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => {
      starts++;
      return Effect.die("no provider starts");
    },
  };
  const core = ProviderReplayHarness.layerWithRegistry(
    { name: "reserved-management" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: db, runEffectWorker: false },
  );
  const receipts = ReceiptStore.layer.pipe(Layer.provide(db));
  const legacy = Layer.succeed(Legacy.LegacyV1ThreadImporter, {
    ensureTranscript: () => {
      hydrates++;
      return Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 });
    },
  });
  const restore = Layer.succeed(Restore.ThreadWorktreeRestore, {
    restore: () => {
      restores++;
      return Effect.void;
    },
  });
  const hub = Layer.succeed(Hub.CommandOutputHub, { withLiveOutput: Effect.succeed });
  const mgmt = Layer.fresh(ThreadManagement.layerWithLegacyImporter).pipe(
    Layer.provide(legacy),
    Layer.provide(restore),
    Layer.provide(hub),
    Layer.provide(Layer.mergeAll(core, receipts, Settings.layerTest())),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const orch = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const threadId = "thread:reserved-management",
        projectId = "project:reserved-management";
      yield* orch.dispatch({
        type: "thread.create",
        commandId: "ordinary-create-management",
        threadId,
        projectId,
        title: "ordinary",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      assertDenied(
        yield* Effect.result(
          threads.dispatch({
            type: "thread.metadata.update",
            commandId: reserved,
            threadId,
            title: "blocked",
          }),
        ),
      );
      assertDenied(
        yield* Effect.result(
          threads.sendToThread({
            commandId: reserved,
            threadId,
            projectId,
            mode: "queue",
            messageId: "message:reserved-management",
            text: "blocked",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          }),
        ),
      );
      assert.equal(hydrates, 0);
      assert.equal(restores, 0);
      assert.equal(starts, 0);
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: "ordinary-update-management",
        threadId,
        title: "accepted",
      });
      assert.equal(hydrates, 1);
      assert.equal(restores, 0);
      assert.equal((yield* orch.getThreadShell(threadId)).title, "accepted");
    }).pipe(Effect.provide(mgmt), Effect.provide(core)),
  );
});
