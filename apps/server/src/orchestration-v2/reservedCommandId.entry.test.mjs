import * as NodeAssert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { dispatchCommand, launchThread } from "./ThreadMessageIntake.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import { launchCommandId, historicalLaunchCommandId } from "../mcp/threadAccess.ts";
import * as Metadata from "../mcp/ThreadMetadataMcpService.ts";
const reserved = "macs-connect-issued-v1:example";
const result = Effect.result;
function assertDenied(r) {
  NodeAssert.equal(r._tag, "Failure");
  NodeAssert.equal(r.failure._tag, "OrchestratorCommandRejectedError");
}
it.live("direct send denied before any attachment or dispatch service", () =>
  Effect.gen(function* () {
    let calls = 0;
    const fake = {
      dispatch: () => {
        calls++;
        return Effect.succeed("accepted");
      },
    };
    assertDenied(
      yield* result(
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
    NodeAssert.equal(calls, 0);
  }),
);
it.live("direct launch denied before launch or attachment service", () =>
  Effect.gen(function* () {
    let calls = 0;
    const fake = {
      launch: () => {
        calls++;
        return Effect.succeed("accepted");
      },
    };
    const denied = yield* result(
      launchThread({
        commandId: reserved,
        projectId: "project:fixture",
        initialMessage: { attachments: [{ type: "image", id: "missing" }] },
      }).pipe(Effect.provideService(ThreadLaunch.ThreadLaunchService, fake)),
    );
    NodeAssert.equal(denied._tag, "Failure");
    NodeAssert.equal(denied.failure._tag, "ThreadLaunchError");
    NodeAssert.equal(calls, 0);
  }),
);
it.live("ordinary direct dispatch unchanged", () =>
  Effect.gen(function* () {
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
    const r = yield* result(
      dispatchCommand(command, { managesProviders: true }).pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, fake),
      ),
    );
    NodeAssert.equal(r._tag, "Success");
    NodeAssert.equal(r.success, "accepted");
    NodeAssert.deepEqual(received, command);
  }),
);
it.live("reserved raw launch hash denied; historical read hash preserved", () =>
  Effect.gen(function* () {
    const denied = yield* result(launchCommandId("owner", reserved));
    NodeAssert.equal(denied._tag, "Failure");
    NodeAssert.equal(denied.failure.code, "invalid_request");
    const actual = yield* historicalLaunchCommandId("owner", reserved).pipe(
      Effect.provide(NodeCrypto.layer),
    );
    const digest = yield* Effect.promise(() => import("node:crypto"));
    NodeAssert.equal(
      actual,
      "mcp:launch:" +
        digest
          .createHash("sha256")
          .update(JSON.stringify(["owner", reserved]))
          .digest("hex"),
    );
    const ordinary = yield* launchCommandId("owner", "ordinary").pipe(
      Effect.provide(NodeCrypto.layer),
    );
    NodeAssert.equal(
      ordinary,
      "mcp:launch:" +
        digest
          .createHash("sha256")
          .update(JSON.stringify(["owner", "ordinary"]))
          .digest("hex"),
    );
  }),
);

it.live("direct metadata rejects reserved before target lookup and accepts ordinary", () =>
  Effect.gen(function* () {
    let reads = 0,
      writes = 0;
    const DateTime = yield* Effect.promise(() => import("effect/DateTime"));
    const Layer = yield* Effect.promise(() => import("effect/Layer"));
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
              event: {
                type: "thread.metadata-updated",
                payload: { ...shell, title: command.title },
              },
            },
          ],
        });
      },
    };
    const layer = Metadata.layer.pipe(
      Layer.provide(
        Layer.merge(
          NodeCrypto.layer,
          Layer.succeed(ThreadManagement.ThreadManagementService, fake),
        ),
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
    const denied = yield* run(reserved);
    NodeAssert.equal(denied._tag, "Failure");
    NodeAssert.equal(denied.failure.code, "invalid_request");
    NodeAssert.equal(reads, 0);
    NodeAssert.equal(writes, 0);
    const ordinary = yield* run("ordinary-key");
    NodeAssert.equal(ordinary._tag, "Success");
    NodeAssert.equal(ordinary.success.title, "fresh");
    NodeAssert.equal(reads, 1);
    NodeAssert.equal(writes, 1);
  }),
);
it.live(
  "actual common orchestrator rejects before receipt or thread effects, ordinary unchanged, historical receipt readable",
  () =>
    Effect.gen(function* () {
      const Layer = yield* Effect.promise(() => import("effect/Layer"));
      const DateTime = yield* Effect.promise(() => import("effect/DateTime"));
      const SqlitePersistence = yield* Effect.promise(() => import("../persistence/Sqlite.ts"));
      const Orchestrator = yield* Effect.promise(() => import("./Orchestrator.ts"));
      const ProjectionStore = yield* Effect.promise(() => import("./ProjectionStore.ts"));
      const CommandReceiptStore = yield* Effect.promise(() => import("./CommandReceiptStore.ts"));
      const ProviderAdapterRegistry = yield* Effect.promise(
        () => import("./ProviderAdapterRegistry.ts"),
      );
      const ProviderReplayHarness = yield* Effect.promise(
        () => import("../../testkit/ProviderReplayHarness.ts"),
      );
      const { CodexProviderCapabilities } = yield* Effect.promise(
        () => import("./Adapters/CodexAdapterSupport.ts"),
      );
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
      yield* Effect.gen(function* () {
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
        NodeAssert.equal((yield* receipts.getByCommandId(reserved))._tag, "None");
        NodeAssert.equal(yield* projections.getThreadShell(command.threadId), null);
        const ordinary = yield* orch.dispatch({
          ...command,
          commandId: "ordinary-create",
          threadId: "thread:ordinary-test",
          title: "ordinary",
        });
        NodeAssert.equal((yield* receipts.getByCommandId("ordinary-create"))._tag, "Some");
        NodeAssert.equal(
          (yield* projections.getThreadShell("thread:ordinary-test")).title,
          "ordinary",
        );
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
        NodeAssert.equal(old._tag, "Some");
        NodeAssert.equal(old.value.commandId, reserved);
        assertDenied(yield* Effect.result(orch.dispatch(command)));
        NodeAssert.equal(
          (yield* receipts.getByCommandId(reserved)).value.resultSequence,
          ordinary.sequence,
        );
        NodeAssert.equal(yield* projections.getThreadShell(command.threadId), null);
        NodeAssert.equal(providerStarts, 0);
      }).pipe(Effect.provide(layer));
    }),
);

it.live("actual management service rejects before legacy hydration or worktree restore", () =>
  Effect.gen(function* () {
    const Layer = yield* Effect.promise(() => import("effect/Layer"));
    const SqlitePersistence = yield* Effect.promise(() => import("../persistence/Sqlite.ts"));
    const Orchestrator = yield* Effect.promise(() => import("./Orchestrator.ts"));
    const ReceiptStore = yield* Effect.promise(() => import("./CommandReceiptStore.ts"));
    const ProviderAdapterRegistry = yield* Effect.promise(
      () => import("./ProviderAdapterRegistry.ts"),
    );
    const ProviderReplayHarness = yield* Effect.promise(
      () => import("../../testkit/ProviderReplayHarness.ts"),
    );
    const Legacy = yield* Effect.promise(() => import("./legacy/LegacyV1ThreadImporter.ts"));
    const Restore = yield* Effect.promise(() => import("../workspace/restoreMissingWorktree.ts"));
    const Hub = yield* Effect.promise(() => import("./CommandOutputHub.ts"));
    const Settings = yield* Effect.promise(() => import("../serverSettings.ts"));
    const { CodexProviderCapabilities } = yield* Effect.promise(
      () => import("./Adapters/CodexAdapterSupport.ts"),
    );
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
    yield* Effect.gen(function* () {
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
      NodeAssert.equal(hydrates, 0);
      NodeAssert.equal(restores, 0);
      NodeAssert.equal(starts, 0);
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: "ordinary-update-management",
        threadId,
        title: "accepted",
      });
      NodeAssert.equal(hydrates, 1);
      NodeAssert.equal(restores, 0);
      NodeAssert.equal((yield* orch.getThreadShell(threadId)).title, "accepted");
    }).pipe(Effect.provide(mgmt), Effect.provide(core));
  }),
);
