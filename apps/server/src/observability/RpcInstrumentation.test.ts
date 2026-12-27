import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "vite-plus/test";

import { RPC_METHOD_NAMES, STREAMING_RPC_METHODS } from "./RpcInstrumentation.ts";

describe("RPC instrumentation", () => {
  it("registers every declared RPC, including both unary Workers methods", () => {
    const declared = new Set([...WsRpcGroup.requests.values()].map((rpc) => rpc._tag));
    expect(RPC_METHOD_NAMES).toEqual(declared);
    for (const method of [
      ORCHESTRATION_V2_WS_METHODS.createWorkers,
      ORCHESTRATION_V2_WS_METHODS.workerReceipt,
    ]) {
      expect(RPC_METHOD_NAMES.has(method)).toBe(true);
      expect(STREAMING_RPC_METHODS.has(method)).toBe(false);
    }
  });
});
