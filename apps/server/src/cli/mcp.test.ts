import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import * as Bridge from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { mcpCommand } from "./mcp.ts";

const calls = vi.hoisted(() => ({ issue: [] as Array<{ access: string }>, revoked: 0 }));
vi.mock("../auth/EnvironmentAuth.ts", async (original) => {
  const actual = await original<typeof import("../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueMcpClientSession: (input) => {
        calls.issue.push(input);
        return Effect.map(DateTime.now, (expiresAt) => ({
          sessionId: AuthSessionId.make("local-mcp-test"),
          token: "synthetic-token",
          expiresAt,
        }));
      },
      revokeSession: () =>
        Effect.sync(() => {
          calls.revoked++;
          return true;
        }),
    }),
  };
});

it.effect("stdio uses the running owner's environment and revokes on EOF or bridge failure", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem,
      path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-mcp-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 43773,
      }),
    });
    const issued = calls.issue.length,
      revoked = calls.revoked;
    using bridge = vi.spyOn(Bridge, "runAcpMcpStdioBridge").mockImplementation((connection) => {
      assert.strictEqual(connection.endpoint, "http://127.0.0.1:43773/mcp");
      assert.strictEqual(connection.authorization, "Bearer synthetic-token");
      assert.strictEqual(connection.input, process.stdin);
      assert.strictEqual(connection.output, process.stdout);
      return Effect.void;
    });
    const run = (args: Array<string>) => Command.runWith(mcpCommand, { version: "0.0.0" })(args);
    yield* run(["--base-dir", baseDir]);
    bridge.mockReturnValueOnce(Effect.die(new Error("transport ended")));
    assert.strictEqual(Exit.isFailure(yield* run(["--base-dir", baseDir]).pipe(Effect.exit)), true);
    assert.strictEqual(calls.issue.length - issued, 2);
    assert.strictEqual(calls.revoked - revoked, 2);
    assert.strictEqual(calls.issue.at(-1)?.access, "full-access");
    yield* run(["--base-dir", baseDir, "--endpoint", "https://foreign.example/mcp"]).pipe(
      Effect.flip,
    );
    assert.strictEqual(calls.issue.length - issued, 2);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "43773" } })),
      ),
    ),
  ),
);
