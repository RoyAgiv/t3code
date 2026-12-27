import * as NodeAssert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Deferred from "effect/Deferred";
import * as Schema from "effect/Schema";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import {
  ORCHESTRATION_V2_WS_METHODS as tags,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2ThreadLaunchError,
} from "@t3tools/contracts/orchestrationV2";
import * as Ws from "./ws.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as RpcInstrumentation from "./observability/RpcInstrumentation.ts";
import * as Startup from "./serverRuntimeStartup.ts";
import * as Analytics from "./telemetry/AnalyticsService.ts";
import * as ThreadLaunch from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as Registry from "./orchestration-v2/ProviderAdapterRegistry.ts";
import { CodexProviderCapabilities } from "./orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ServerConfig from "./config.ts";
import * as Settings from "./serverSettings.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as Replay from "../testkit/ProviderReplayHarness.ts";

const reserved = "macs-connect-issued-v1:ws-fixture";
const reason = "Reserved Macs Connect command ID is not accepted for mutations.";
const scopes = [AuthOrchestrationOperateScope, AuthOrchestrationReadScope];
const session = {
  sessionId: "session:reserved-ws",
  subject: "fixture",
  method: "browser-session-cookie",
  scopes,
};
const modelSelection = { instanceId: "codex", model: "gpt-5.1-codex" };
const threadId = "thread:reserved-ws-fixture",
  projectId = "project:reserved-ws-fixture";

function findTag(value, tag) {
  if (value === null || typeof value !== "object") return undefined;
  if (value._tag === tag) return value;
  for (const child of Object.values(value)) {
    const found = findTag(child, tag);
    if (found !== undefined) return found;
  }
}
const decodeDispatchFailure = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2DispatchCommandError),
);
const decodeLaunchFailure = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadLaunchError),
);
const decodeCreateFailure = Schema.decodeUnknownSync(
  Schema.toCodecJson(EnvironmentAuthorizationError),
);
function failure(response, tag, decode) {
  NodeAssert.equal(response._tag, "Exit");
  NodeAssert.equal(response.exit._tag, "Failure");
  const item = findTag(response.exit, tag);
  NodeAssert.ok(item, JSON.stringify(response));
  NodeAssert.equal(findTag(response.exit, "Die"), undefined);
  return decode(item);
}
function success(response) {
  NodeAssert.equal(response._tag, "Exit");
  NodeAssert.equal(response.exit._tag, "Success", JSON.stringify(response));
  return response.exit.value;
}

it.live(
  "real serialized orchestration WS rejects reserved before effects and retains ordinary/historical behavior",
  () =>
    Effect.gen(function* () {
      const counters = {
        queue: 0,
        retry: 0,
        strategy: 0,
        base: 0,
        launch: 0,
        forward: 0,
        receipt: 0,
        provider: 0,
      };
      const seen = {};
      const adapter = {
        instanceId: "codex",
        driver: "codex",
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: () => {
          counters.provider++;
          return Effect.die("No provider process needed");
        },
      };
      const core = Replay.layerWithRegistry(
        { name: "reserved-ws-json" },
        Registry.layerFromAdapters([adapter]),
        { databaseLayer: Sqlite.layerMemory, runEffectWorker: false },
      );
      const program = Effect.gen(function* () {
        const orch = yield* Orchestrator.OrchestratorV2;
        yield* orch.dispatch({
          type: "thread.create",
          commandId: "ordinary-seed",
          threadId,
          projectId,
          title: "fixture",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const projection = yield* orch.getThreadProjection(threadId);
        const launchService = {
          retryPreparation: (command) => {
            counters.retry++;
            seen.retry = command;
            return Effect.succeed({ sequence: 23, replayed: true });
          },
          resolveClientWorkspaceStrategy: (input) => {
            counters.strategy++;
            return Effect.succeed(input.workspaceStrategy);
          },
          checkWorktreeBase: (input) => {
            counters.base++;
            seen.base = input;
            return Effect.void;
          },
          launch: (input) => {
            counters.launch++;
            seen.launch = input;
            return Effect.succeed({ threadId, projection, resumed: true, sequence: 24 });
          },
        };
        const workersGateway = {
          createWorkers: async (caller, input) => {
            counters.forward++;
            seen.forward = { caller, input };
            return { status: "unavailable", commandId: input.commandId, reason: "not_started" };
          },
          workerReceipt: async (caller, input) => {
            counters.receipt++;
            seen.receipt = { caller, input };
            return { status: "unavailable", commandId: input.commandId, reason: "not_started" };
          },
        };
        const responses = yield* Queue.unbounded();
        const receive = yield* Deferred.make();
        const protocol = yield* RpcServer.Protocol.make((write) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(receive, write);
            const serialization = yield* RpcSerialization.RpcSerialization;
            return {
              disconnects: yield* Queue.unbounded(),
              send: (_id, response) => Queue.offer(responses, response),
              end: () => Effect.void,
              clientIds: Effect.succeed(new Set([0])),
              initialMessage: Effect.succeedNone,
              supportsAck: true,
              supportsTransferables: false,
              supportsSpanPropagation: false,
              supportsNotifications: true,
              codecFor: serialization.codecFor,
            };
          }),
        ).pipe(Effect.provide(RpcSerialization.layerJson));
        const handlerLayer = Ws.layerOrchestrationDispatchWsRpc({
          currentSession: session,
          clientAnalyticsProps: {},
          workersGateway,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ThreadLaunch.ThreadLaunchService, launchService),
              Layer.succeed(Startup.ServerRuntimeStartup, {
                enqueueCommand: (effect) => {
                  counters.queue++;
                  return effect;
                },
              }),
              Layer.succeed(Analytics.AnalyticsService, { record: () => Effect.void }),
              Layer.succeed(ThreadManagement.ThreadManagementService, {}),
              Layer.succeed(ServerConfig.ServerConfig, {}),
              Layer.succeed(Settings.ServerSettingsService, {}),
              Layer.succeed(DocumentText.DocumentText, {}),
              NodeServices.layer,
            ),
          ),
        );
        yield* RpcServer.make(Ws.OrchestrationDispatchWsRpcGroup, Ws.WS_RPC_SERVER_OPTIONS).pipe(
          Effect.provide(
            Layer.mergeAll(
              handlerLayer,
              RpcAuthorization.layer(scopes),
              RpcInstrumentation.makeRpcInstrumentationLayer({
                userAgent: undefined,
                surface: undefined,
              }),
            ),
          ),
          Effect.provideService(RpcServer.Protocol, protocol),
          Effect.forkScoped,
        );
        const write = yield* Deferred.await(receive);
        let next = 1;
        const call = Effect.fn("ReservedCommandId.ws.call")(function* (tag, payload) {
          const id = String(next++);
          yield* write(0, { _tag: "Request", id, tag, payload, headers: [] });
          const response = yield* Queue.take(responses);
          NodeAssert.equal(response._tag, "Exit");
          return response;
        });
        const retry = {
          type: "prepared-run.retry",
          commandId: reserved,
          threadId,
          runId: "run:fixture",
        };
        const launch = {
          commandId: reserved,
          projectId,
          threadId,
          title: "fixture",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
        };
        const create = {
          commandId: reserved,
          logicalProjectId: "fixture",
          repoIdentity: "fixture/repo",
          title: "fixture",
          message: "fixture",
        };
        const dispatchFailure = failure(
          yield* call(tags.dispatchCommand, retry),
          "OrchestrationV2DispatchCommandError",
          decodeDispatchFailure,
        );
        NodeAssert.equal(dispatchFailure.commandId, reserved);
        NodeAssert.equal(dispatchFailure.commandType, "prepared-run.retry");
        NodeAssert.equal(dispatchFailure.message, reason);
        const launchFailure = failure(
          yield* call(tags.launchThread, launch),
          "OrchestrationV2ThreadLaunchError",
          decodeLaunchFailure,
        );
        NodeAssert.equal(launchFailure.commandId, reserved);
        NodeAssert.equal(launchFailure.projectId, projectId);
        NodeAssert.equal(launchFailure.message, reason);
        const createFailure = failure(
          yield* call(tags.createWorkers, create),
          "EnvironmentAuthorizationError",
          decodeCreateFailure,
        );
        NodeAssert.equal(createFailure.requiredScope, AuthOrchestrationOperateScope);
        NodeAssert.equal(createFailure.message, reason);
        NodeAssert.deepEqual(counters, {
          queue: 0,
          retry: 0,
          strategy: 0,
          base: 0,
          launch: 0,
          forward: 0,
          receipt: 0,
          provider: 0,
        });
        const ordinaryRetry = { ...retry, commandId: "ordinary-retry" };
        NodeAssert.deepEqual(success(yield* call(tags.dispatchCommand, ordinaryRetry)), {
          sequence: 23,
        });
        NodeAssert.deepEqual(seen.retry, ordinaryRetry);
        const ordinaryLaunch = { ...launch, commandId: "ordinary-launch" };
        const launched = success(yield* call(tags.launchThread, ordinaryLaunch));
        NodeAssert.equal(launched.threadId, threadId);
        NodeAssert.equal(launched.resumed, true);
        NodeAssert.equal(launched.sequence, 24);
        NodeAssert.equal(launched.projection.thread.id, threadId);
        NodeAssert.equal(seen.launch.commandId, ordinaryLaunch.commandId);
        NodeAssert.equal(seen.base.commandId, ordinaryLaunch.commandId);
        const ordinaryCreate = { ...create, commandId: "ordinary-workers" };
        NodeAssert.deepEqual(success(yield* call(tags.createWorkers, ordinaryCreate)), {
          status: "unavailable",
          commandId: ordinaryCreate.commandId,
          reason: "not_started",
        });
        NodeAssert.deepEqual(seen.forward.input, ordinaryCreate);
        NodeAssert.deepEqual(seen.forward.caller, session);
        NodeAssert.deepEqual(success(yield* call(tags.workerReceipt, create)), {
          status: "unavailable",
          commandId: reserved,
          reason: "not_started",
        });
        NodeAssert.deepEqual(seen.receipt.input, create);
        NodeAssert.deepEqual(seen.receipt.caller, session);
        NodeAssert.deepEqual(counters, {
          queue: 2,
          retry: 1,
          strategy: 1,
          base: 1,
          launch: 1,
          forward: 1,
          receipt: 1,
          provider: 0,
        });
      }).pipe(Effect.scoped, Effect.provide(core));
      yield* program;
    }),
);
