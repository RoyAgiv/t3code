import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import packageJson from "../../package.json" with { type: "json" };
import { Command } from "effect/cli";

import { runAcpMcpStdioBridge } from "../mcp/AcpMcpStdioBridge.ts";
import { projectLocationFlags } from "./config.ts";
import { withOwnerMcpSession } from "./ownerMcpSession.ts";

/** Owner-local MCP, reusing the CLI's scoped session and existing protocol bridge. */
export const mcpCommand = Command.make("mcp", projectLocationFlags).pipe(
  Command.withDescription("Expose this host's T3 Code tools over MCP stdio without OAuth."),
  Command.withHandler((flags) =>
    withOwnerMcpSession({ ...flags, json: true, clientLabel: "t3 owner-local MCP" }, (connection) =>
      runAcpMcpStdioBridge({
        endpoint: connection.endpoint,
        authorization: connection.authorization,
        input: process.stdin,
        output: process.stdout,
      }),
    ),
  ),
);

/** Dispatch before the full server/CLI command graph initializes. */
export const runOwnerMcpCli = (args: ReadonlyArray<string>) =>
  NodeRuntime.runMain(
    Command.runWith(mcpCommand, { version: packageJson.version })([...args]).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
    ),
  );
