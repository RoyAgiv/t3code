import { runOwnerMcpCli } from "./cli/mcp.ts";
import { extendConnectionAttemptTimeout, ignoreMacosTypeOfServiceEinval } from "./outboundHttp.ts";

export function runCliCommand() {
  ignoreMacosTypeOfServiceEinval();
  extendConnectionAttemptTimeout();
  runOwnerMcpCli(process.argv.slice(3));
}
