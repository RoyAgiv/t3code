import * as NodeAssert from "node:assert/strict";
import { test } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpThreadListInput,
} from "./orchestratorMcp.ts";
import { ThreadMetadataMcpUpdateInput } from "./threadMetadataMcp.ts";
const decodeKey = Schema.decodeUnknownSync(OrchestratorMcpClientRequestId);
const decodeMetadata = Schema.decodeUnknownSync(ThreadMetadataMcpUpdateInput);
const decodeList = Schema.decodeUnknownSync(OrchestratorMcpThreadListInput);
const reserved = [
  "macs-connect-issued-v1:a",
  "macs-connect-issued-v2:b",
  " macs-connect-issued-v1:a ",
];
test.each(reserved)("raw mutation key denies %s", (value) => {
  NodeAssert.throws(() => decodeKey(value));
});
test.each(reserved)("metadata mutation key denies %s", (value) => {
  NodeAssert.throws(() =>
    decodeMetadata({ action: "rename", title: "new", clientRequestId: value }),
  );
});
test("ordinary mutation IDs unchanged", () => {
  NodeAssert.equal(decodeKey("ordinary-abc"), "ordinary-abc");
  NodeAssert.equal(
    decodeMetadata({ action: "rename", title: "new", clientRequestId: "ordinary-abc" })
      .clientRequestId,
    "ordinary-abc",
  );
});
test("historical list lookup retains reserved raw key", () =>
  NodeAssert.equal(
    decodeList({
      allProjects: true,
      clientRequestId: reserved[0],
    }).clientRequestId,
    reserved[0],
  ));
