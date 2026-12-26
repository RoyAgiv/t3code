import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpThreadListInput,
} from "./orchestratorMcp.ts";
import { ThreadMetadataMcpUpdateInput } from "./threadMetadataMcp.ts";
const decodeKey = Schema.decodeUnknownSync(OrchestratorMcpClientRequestId);
const decodeMetadata = Schema.decodeUnknownSync(ThreadMetadataMcpUpdateInput);
const reserved = [
  "macs-connect-issued-v1:a",
  "macs-connect-issued-v2:b",
  " macs-connect-issued-v1:a ",
];
for (const value of reserved) {
  test("raw mutation key denies " + value, () => assert.throws(() => decodeKey(value)));
  test("metadata mutation key denies " + value, () =>
    assert.throws(() => decodeMetadata({ action: "rename", title: "new", clientRequestId: value })),
  );
}
test("ordinary mutation IDs unchanged", () => {
  assert.equal(decodeKey("ordinary-abc"), "ordinary-abc");
  assert.equal(
    decodeMetadata({ action: "rename", title: "new", clientRequestId: "ordinary-abc" })
      .clientRequestId,
    "ordinary-abc",
  );
});
test("historical list lookup retains reserved raw key", () =>
  assert.equal(
    Schema.decodeUnknownSync(OrchestratorMcpThreadListInput)({
      allProjects: true,
      clientRequestId: reserved[0],
    }).clientRequestId,
    reserved[0],
  ));
