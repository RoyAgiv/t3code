// Actual installed SDK + real Python inert bootstrap/fake Muse process.
// The fixture does not create or qualify a managed systemd scope.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeCrypto from "node:crypto";
import * as sdk from "@muse-code/sdk";
import * as shared from "@t3tools/shared/AgentScope";
import { runManagedBootstrapHandshake, managedScopeName } from "./managedMuseHost.ts";
import { createMuseSdkHost } from "./sdk.ts";

const HERE = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const sha = (x) => NodeCrypto.createHash("sha256").update(JSON.stringify(x)).digest("hex");
const fixtureGroup = (await NodeFSP.readFile("/proc/self/cgroup", "utf8"))
  .split("\n")
  .find((x) => x.startsWith("0::"))
  .slice(3);
const INIT = {
  clientInfo: { name: "t3_fixture", title: "fixture", version: "1" },
  capabilities: { requestedCapabilities: [] },
};
const FAKE = [
  "#!/usr/bin/env python3",
  "import os,sys,json",
  'with open(os.environ["MUSE_FIXTURE_MARKER"], "x") as f:',
  ' json.dump({"pid":os.getpid(),"argv":sys.argv[1:]},f)',
  "for line in sys.stdin:",
  " req=json.loads(line)",
  ' if req.get("method")=="initialize":',
  '  with open(os.environ["MUSE_FIXTURE_MARKER"]+".initialized","x") as f:f.write("initialized")',
  '  print(json.dumps({"jsonrpc":"2.0","id":req["id"],"result":{"schema":{"version":1,"fingerprint":"fixture-fingerprint"},"grantedCapabilities":[]}}),flush=True)',
  "",
].join("\n");
async function exists(p) {
  try {
    await NodeFSP.stat(p);
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}
async function fixture(t, behavior = "success", cancel) {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-managed-sdk-"));
  t.after(() => NodeFSP.rm(root, { recursive: true, force: true }));
  const folder = NodePath.join(root, "private"),
    muse = NodePath.join(root, "muse"),
    marker = NodePath.join(root, "marker");
  await NodeFSP.mkdir(folder, { mode: 0o700 });
  await NodeFSP.writeFile(muse, FAKE, { mode: 0o700 });
  const st = await NodeFSP.stat(muse, { bigint: true });
  const proc = await NodeFSP.readFile("/proc/self/stat", "utf8");
  const identity = {
    Host: NodeOS.hostname(),
    Command_Id: "fixture-command",
    Intent_Digest: sha("fixture-intent"),
    Intent_Fingerprint: "f".repeat(64),
    Environment_Id: "fixture-env",
    Native_Project_Id: "fixture-project",
    Thread_Id: "fixture-thread",
    Run_Id: "fixture-run",
    Attempt_Id: "fixture-attempt",
    Peak_Memory_Bytes: 3 * 1024 ** 3,
    Peak_Storage_Bytes: 12 * 1024 ** 3,
  };
  const manifest = {
    Schema: "t3-muse-bootstrap/v1",
    ...identity,
    Scope_Name: managedScopeName(identity),
    Authority_PID: process.pid,
    Authority_UID: process.getuid(),
    Authority_Start_Ticks: proc.slice(proc.lastIndexOf(")") + 2).split(" ")[19],
    Boot_Id: (await NodeFSP.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
    Muse_Path: muse,
    Muse_Device: String(st.dev),
    Muse_Inode: String(st.ino),
    Runtime_Mode: "auto",
    Provider_Policy_Digest: "a".repeat(64),
  };
  const raw = JSON.stringify(manifest),
    manifestDigest = NodeCrypto.createHash("sha256").update(raw).digest("hex");
  await NodeFSP.writeFile(NodePath.join(folder, "launch.json"), raw, { mode: 0o600 });
  let releaseCalls = 0,
    bindCalls = 0,
    observed;
  const bound = {
    Schema: "macs-connect-native-t3-claim/v1",
    Host: identity.Host,
    Job_Id: "job-native-t3-" + sha([identity.Host, identity.Command_Id]),
    Command_Id: identity.Command_Id,
    Intent_Fingerprint: identity.Intent_Fingerprint,
    Phase: "bound",
    Dispatch_Allowed: false,
    Replay: false,
    Reservation: {
      Type: "agent",
      Memory_Bytes: identity.Peak_Memory_Bytes,
      Storage_Bytes: identity.Peak_Storage_Bytes,
    },
    Thread_Id: identity.Thread_Id,
    Run_Id: identity.Run_Id,
    Attempt_Id: identity.Attempt_Id,
  };
  const plan = {
    identity,
    privateDirectory: folder,
    manifestDigest,
    pythonExecutable: "/usr/bin/python3",
    bootstrapScript: NodePath.join(HERE, "managed_bootstrap.py"),
    scope: {
      systemdRun: "/usr/bin/systemd-run",
      slice: "app-t3code-agents.slice",
      runtimeDir: "/run/user/" + process.getuid(),
    },
    agentScopeCommand: shared.agentScopeCommand,
    authority: {
      async bindAndDispatch(ready, release) {
        bindCalls++;
        NodeAssert.equal(await exists(marker), false, "provider born before authority");
        NodeAssert.equal(ready.Cgroup, fixtureGroup);
        if (behavior === "replay") return { ...bound, Replay: true };
        if (behavior === "cancel") {
          cancel.abort();
          await NodeAssert.rejects(release());
          return bound;
        }
        releaseCalls++;
        observed = await release();
        if (behavior === "double") await NodeAssert.rejects(release(), /release already invoked/);
        return bound;
      },
    },
  };
  const fixtureCommand = {
    command: "/usr/bin/python3",
    args: [NodePath.join(HERE, "test_managed_bootstrap.py"), "--fixture", folder, manifestDigest],
  };
  const options = {
    spawn: sdk.spawnMspConnection,
    initializeParams: INIT,
    startupTimeoutMs: 4000,
    shutdownTimeoutMs: 250,
    environment: { ...process.env, MUSE_FIXTURE_MARKER: marker },
    signal: cancel?.signal,
  };
  const verifyFixture = async (_p, ready) => NodeAssert.equal(ready.Cgroup, fixtureGroup);
  return {
    plan,
    options,
    fixtureCommand,
    verifyFixture,
    marker,
    get releaseCalls() {
      return releaseCalls;
    },
    get bindCalls() {
      return bindCalls;
    },
    get observed() {
      return observed;
    },
  };
}

NodeTest.test(
  "real SDK initializes only after original private release and actual child witness",
  async (t) => {
    const f = await fixture(t, "double");
    const host = await runManagedBootstrapHandshake(
      f.plan,
      f.options,
      f.fixtureCommand,
      f.verifyFixture,
    );
    t.after(() => host.close());
    NodeAssert.equal(f.bindCalls, 1);
    NodeAssert.equal(f.releaseCalls, 1);
    NodeAssert.equal(host.initializeResult.schema.version, 1);
    NodeAssert.equal(await exists(f.marker + ".initialized"), true);
    const marker = JSON.parse(await NodeFSP.readFile(f.marker, "utf8"));
    NodeAssert.equal(marker.pid, f.observed.PID);
    NodeAssert.deepEqual(marker.argv, ["serve"]);
    NodeAssert.equal(f.observed.Cgroup, fixtureGroup);
    NodeAssert.ok(
      BigInt(f.observed.Spawn_Before_Monotonic_NS) > BigInt(f.observed.Release_Monotonic_NS),
    );
    await host.close();
  },
);
NodeTest.test(
  "real SDK replay receipt without original release never births provider",
  async (t) => {
    const f = await fixture(t, "replay");
    await NodeAssert.rejects(
      runManagedBootstrapHandshake(f.plan, f.options, f.fixtureCommand, f.verifyFixture),
      /did not dispatch original bootstrap/,
    );
    NodeAssert.equal(f.bindCalls, 1);
    NodeAssert.equal(f.releaseCalls, 0);
    NodeAssert.equal(await exists(f.marker), false);
  },
);
NodeTest.test("real SDK cancel before release never births provider", async (t) => {
  const cancel = new AbortController();
  const f = await fixture(t, "cancel", cancel);
  await NodeAssert.rejects(
    runManagedBootstrapHandshake(f.plan, f.options, f.fixtureCommand, f.verifyFixture),
    /cancel/,
  );
  NodeAssert.equal(await exists(f.marker), false);
});
NodeTest.test(
  "strict production path builds deterministic nondelegated bounded command and denies fixture scope",
  async (t) => {
    const f = await fixture(t);
    let seen = 0;
    const spawnFixture = (options) => {
      seen++;
      NodeAssert.ok(options.args.includes("--unit=" + managedScopeName(f.plan.identity)));
      NodeAssert.ok(options.args.includes("--property=Delegate=no"));
      NodeAssert.ok(
        options.args.includes("--property=MemoryMax=" + f.plan.identity.Peak_Memory_Bytes),
      );
      NodeAssert.ok(!options.args.includes("--property=Delegate=yes"));
      // Substitute only the real test-contained bootstrap process; still use
      // the pinned real SDK, and do NOT assert a dedicated scope for this test.
      return sdk.spawnMspConnection({ ...options, ...f.fixtureCommand });
    };
    await NodeAssert.rejects(
      createMuseSdkHost(
        {
          binaryPath: "/fixture-only-not-provider",
          environment: f.options.environment,
          startupTimeoutMs: 4000,
          managedBootstrap: f.plan,
        },
        spawnFixture,
      ),
      /dedicated managed scope/,
    );
    NodeAssert.equal(seen, 1);
    NodeAssert.equal(f.bindCalls, 0);
    NodeAssert.equal(await exists(f.marker), false);
  },
);

NodeTest.test("wrong builder output cannot invoke SDK spawn", async (t) => {
  const f = await fixture(t);
  let count = 0;
  const spy = () => {
    count++;
    throw new Error("SDK spawn reached");
  };
  const wrong = {
    ...f.plan,
    agentScopeCommand: () => ({ command: "/bin/sh", args: ["-c", "exit 0"] }),
  };
  await NodeAssert.rejects(
    async () => createMuseSdkHost({ binaryPath: "/unused", managedBootstrap: wrong }, spy),
    /builder output mismatch/,
  );
  NodeAssert.equal(count, 0);
  const extra = {
    ...f.plan,
    agentScopeCommand: (input) => {
      const result = shared.agentScopeCommand(input);
      return { ...result, args: [...result.args, "extra"] };
    },
  };
  await NodeAssert.rejects(
    async () => createMuseSdkHost({ binaryPath: "/unused", managedBootstrap: extra }, spy),
    /builder output mismatch/,
  );
  NodeAssert.equal(count, 0);
  NodeAssert.equal(await exists(f.marker), false);
});
NodeTest.test("wrong native host cannot invoke SDK spawn", async (t) => {
  const f = await fixture(t);
  let count = 0;
  const spy = () => {
    count++;
    throw new Error("SDK spawn reached");
  };
  const wrong = { ...f.plan, identity: { ...f.plan.identity, Host: "wrong-host" } };
  await NodeAssert.rejects(
    async () => createMuseSdkHost({ binaryPath: "/unused", managedBootstrap: wrong }, spy),
    /managed local host mismatch/,
  );
  NodeAssert.equal(count, 0);
  NodeAssert.equal(await exists(f.marker), false);
});
