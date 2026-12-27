/**
 * Internal managed Muse startup.  The SDK launches only the inert bootstrap;
 * the actual provider is born behind the original host-local authority's
 * single-use release.  This module is not an authority or an MCP tool.
 */
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { sha256Text } from "@t3tools/shared/fileContentRevision";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The witness must open with O_NOFOLLOW | O_NONBLOCK, then compare device and inode on the same open descriptor.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import { agentScopeCommand as trustedAgentScopeCommand } from "@t3tools/shared/AgentScope";
import type { spawnMspConnection } from "@muse-code/sdk";

type Spawn = typeof spawnMspConnection;
type Handshake = ReturnType<Spawn>;
type InitializeParams = Parameters<Handshake["initialize"]>[0];
type Json = Record<string, unknown>;
const schema = "macs-connect-native-t3-claim/v1";
const hex = /^[a-f0-9]{64}$/u;
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,179}$/u;
const digest = (x: unknown) => sha256Text(JSON.stringify(x));
const path = Effect.runSync(Effect.provide(Path.Path, Path.layer));
const deny = (reason: string): never => {
  throw new Error("managed Muse startup denied: " + reason);
};
const record = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

export interface ManagedMuseIdentity {
  readonly Host: string;
  readonly Command_Id: string;
  readonly Intent_Fingerprint: string;
  readonly Intent_Digest: string;
  readonly Environment_Id: string;
  readonly Native_Project_Id: string;
  readonly Thread_Id: string;
  readonly Run_Id: string;
  readonly Attempt_Id: string;
  readonly Peak_Memory_Bytes: number;
  readonly Peak_Storage_Bytes: number;
}
export interface ManagedMuseBootstrapPlan {
  readonly identity: ManagedMuseIdentity;
  readonly privateDirectory: string;
  readonly manifestDigest: string;
  readonly pythonExecutable: string;
  readonly bootstrapScript: string;
  /** Proven existing local AgentScope capability, never a caller-supplied shell. */
  readonly scope: {
    readonly systemdRun: string;
    readonly slice: string;
    readonly runtimeDir: string;
  };
  readonly agentScopeCommand: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly scope: {
      readonly systemdRun: string;
      readonly slice: string;
      readonly unit: string;
      readonly runtimeDir: string;
      readonly options: ReadonlyArray<string>;
    };
  }) => { readonly command: string; readonly args: ReadonlyArray<string> };
  /** Internal same-process authority: its original dispatch permit invokes release.
   * No remotely reconstructible token, no ordinary provider spawn fallback. */
  readonly authority: {
    bindAndDispatch(ready: Json, release: () => Promise<Json>): Promise<unknown>;
  };
}
type StartupOptions = {
  readonly spawn: Spawn;
  readonly initializeParams: InitializeParams;
  readonly signal?: AbortSignal;
  readonly startupTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly environment?: NodeJS.ProcessEnv;
  readonly onProcessExit?: Parameters<Spawn>[0]["onProcessExit"];
  /** Raw SDK bootstrap PID only; never use it as provider birth evidence. */
  readonly onBootstrapSpawn?: Parameters<Spawn>[0]["onProcessSpawn"];
};
export function managedScopeName(i: ManagedMuseIdentity): string {
  return (
    "hyde-native-t3-" +
    digest([i.Intent_Digest, i.Thread_Id, i.Run_Id, i.Attempt_Id]).slice(0, 32) +
    ".scope"
  );
}
function validatePlan(p: ManagedMuseBootstrapPlan) {
  const i = p.identity;
  if (
    ![
      i.Host,
      i.Command_Id,
      i.Environment_Id,
      i.Native_Project_Id,
      i.Thread_Id,
      i.Run_Id,
      i.Attempt_Id,
    ].every((x) => id.test(x)) ||
    i.Host === "hyde-alienware-1" ||
    i.Host === "macbook-pro-m1-pro" ||
    !hex.test(i.Intent_Digest) ||
    !hex.test(i.Intent_Fingerprint) ||
    !hex.test(p.manifestDigest) ||
    !Number.isSafeInteger(i.Peak_Memory_Bytes) ||
    i.Peak_Memory_Bytes < 3 * 1024 ** 3 ||
    !Number.isSafeInteger(i.Peak_Storage_Bytes) ||
    i.Peak_Storage_Bytes < 12 * 1024 ** 3 ||
    !path.isAbsolute(p.privateDirectory) ||
    !path.isAbsolute(p.pythonExecutable) ||
    !/^python3(?:\.\d+)?$/u.test(path.basename(p.pythonExecutable)) ||
    !path.isAbsolute(p.bootstrapScript) ||
    path.basename(p.bootstrapScript) !== "managed_bootstrap.py" ||
    p.scope.systemdRun !== "/usr/bin/systemd-run" ||
    !/^[A-Za-z0-9_.-]+\.slice$/u.test(p.scope.slice) ||
    !path.isAbsolute(p.scope.runtimeDir) ||
    typeof p.agentScopeCommand !== "function" ||
    typeof p.authority?.bindAndDispatch !== "function"
  )
    deny("unverified bootstrap plan");
}
/** Reuse the existing AgentScope command constructor, but no random scope,
 * delegation, shared session, or unscoped fallback on this managed path. */
function managedBootstrapCommand(p: ManagedMuseBootstrapPlan) {
  validatePlan(p);
  const input = {
    command: p.pythonExecutable,
    args: [p.bootstrapScript, p.privateDirectory, p.manifestDigest],
    scope: {
      ...p.scope,
      unit: managedScopeName(p.identity),
      options: [
        "--property=Delegate=no",
        "--property=MemoryMax=" + p.identity.Peak_Memory_Bytes,
        "--property=TimeoutStopSec=10s",
      ],
    },
  };
  // Compare the complete returned command/argv against the existing concrete
  // AgentScope implementation, not a subset of flags or caller assertion.
  // Never dispatch a mutable arbitrary builder result or an unscoped fallback.
  const expected = trustedAgentScopeCommand(input);
  const result = p.agentScopeCommand(input);
  if (
    !result ||
    result.command !== expected.command ||
    !Array.isArray(result.args) ||
    result.args.length !== expected.args.length ||
    !expected.args.every((value, index) => value === result.args[index])
  )
    deny("managed bootstrap builder output mismatch");
  return { command: expected.command, args: [...expected.args] };
}

async function privateDirectory(directory: string) {
  const s = await NodeFS.promises.lstat(directory);
  if (
    !s.isDirectory() ||
    s.isSymbolicLink() ||
    s.uid !== process.getuid?.() ||
    (s.mode & 0o777) !== 0o700 ||
    (await NodeFS.promises.realpath(directory)) !== directory
  )
    deny("private directory identity");
  return s;
}
async function readWitness(directory: string, name: string): Promise<Json | null> {
  let fd;
  try {
    fd = await NodeFS.promises.open(
      path.join(directory, name),
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw cause;
  }
  try {
    const s = await fd.stat();
    if (!s.isFile() || s.uid !== process.getuid?.() || (s.mode & 0o777) !== 0o600 || s.size > 16384)
      deny("unsafe bootstrap witness");
    const body = await fd.readFile();
    const after = await fd.stat();
    if (
      body.length !== s.size ||
      after.ino !== s.ino ||
      after.dev !== s.dev ||
      after.size !== s.size
    )
      deny("witness changed");
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (!record(parsed)) return deny("malformed bootstrap witness");
    return parsed;
  } finally {
    await fd.close();
  }
}
function matches(i: ManagedMuseIdentity, r: Json) {
  return ["Command_Id", "Intent_Fingerprint", "Thread_Id", "Run_Id", "Attempt_Id"].every(
    (k) => r[k] === i[k as keyof ManagedMuseIdentity],
  );
}
async function verifyProcess(w: Json) {
  if (
    !Number.isSafeInteger(w.PID) ||
    Number(w.PID) <= 1 ||
    typeof w.PID_Start_Ticks !== "string" ||
    typeof w.Boot_Id !== "string" ||
    typeof w.Cgroup !== "string"
  )
    deny("missing process birth evidence");
  const p = "/proc/" + w.PID;
  const s = await NodeFS.promises.stat(p);
  const statText = await NodeFS.promises.readFile(p + "/stat", "utf8");
  const ticks = statText.slice(statText.lastIndexOf(")") + 2).split(" ")[19];
  const boot = (await NodeFS.promises.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  const group = (await NodeFS.promises.readFile(p + "/cgroup", "utf8"))
    .split("\n")
    .find((x) => x.startsWith("0::"))
    ?.slice(3);
  if (
    s.uid !== process.getuid?.() ||
    s.uid !== w.UID ||
    ticks !== w.PID_Start_Ticks ||
    boot !== w.Boot_Id ||
    group !== w.Cgroup
  )
    deny("process witness changed");
}
async function strictScope(plan: ManagedMuseBootstrapPlan, ready: Json) {
  if (
    typeof ready.Cgroup !== "string" ||
    !ready.Cgroup.startsWith("/user.slice/") ||
    path.basename(ready.Cgroup) !== managedScopeName(plan.identity) ||
    !/^\d+$/u.test(String(ready.Cgroup_Device)) ||
    !/^\d+$/u.test(String(ready.Cgroup_Inode)) ||
    !Number.isSafeInteger(ready.Cgroup_Memory_Max_Bytes) ||
    Number(ready.Cgroup_Memory_Max_Bytes) > plan.identity.Peak_Memory_Bytes ||
    Number(ready.Cgroup_Memory_Max_Bytes) <= 0
  )
    deny("unverified dedicated managed scope");
  // Authority must independently prove nondelegation/ancestor headroom before release.
}
function validBound(i: ManagedMuseIdentity, r: unknown) {
  if (
    !record(r) ||
    r.Schema !== schema ||
    r.Host !== i.Host ||
    r.Command_Id !== i.Command_Id ||
    r.Job_Id !== "job-native-t3-" + digest([i.Host, i.Command_Id]) ||
    r.Intent_Fingerprint !== i.Intent_Fingerprint ||
    r.Phase !== "bound" ||
    r.Replay !== false ||
    r.Dispatch_Allowed !== false ||
    !matches(i, r) ||
    !record(r.Reservation) ||
    r.Reservation.Type !== "agent" ||
    r.Reservation.Memory_Bytes !== i.Peak_Memory_Bytes ||
    r.Reservation.Storage_Bytes !== i.Peak_Storage_Bytes
  )
    deny("bound claim receipt unverified");
}

/** Source orchestration shared by the strict launch path and the real-child
 * fixture. Fixture verifier proves only its own contained test process;
 * it cannot enable the strict production path. */
export async function runManagedBootstrapHandshake(
  plan: ManagedMuseBootstrapPlan,
  options: StartupOptions,
  command: { readonly command: string; readonly args: ReadonlyArray<string> },
  verifyReady: (plan: ManagedMuseBootstrapPlan, ready: Json) => Promise<void>,
) {
  validatePlan(plan);
  const initialDirectory = await privateDirectory(plan.privateDirectory);
  const controller = new AbortController();
  const abort = () => controller.abort(new Error("managed startup cancelled"));
  const signal = controller.signal;
  const deadline = AbortSignal.timeout(options.startupTimeoutMs ?? 20000);
  deadline.addEventListener("abort", abort, { once: true });
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  let handshake: Handshake | undefined;
  let success = false;
  let released = false;
  let child: Json | undefined;
  const notCancelled = () => signal.throwIfAborted();
  const race = <T>(promise: Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      const cancel = () => reject(signal.reason);
      if (signal.aborted) return cancel();
      signal.addEventListener("abort", cancel, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
    });
  const waitWitness = async (name: string): Promise<Json> => {
    while (!signal.aborted) {
      const current = await privateDirectory(plan.privateDirectory);
      if (current.dev !== initialDirectory.dev || current.ino !== initialDirectory.ino)
        deny("private directory changed");
      const w = await readWitness(plan.privateDirectory, name);
      if (w !== null) return w;
      await race(Effect.runPromise(Effect.sleep(15), { signal }));
    }
    return deny("bootstrap timeout");
  };
  try {
    notCancelled();
    // The command targets the inert bootstrap, never Muse directly.
    handshake = options.spawn({
      command: command.command,
      args: command.args,
      ...(options.environment !== undefined ? { env: options.environment } : {}),
      shutdownTimeoutMs: options.shutdownTimeoutMs ?? 10000,
      ...(options.onProcessExit !== undefined ? { onProcessExit: options.onProcessExit } : {}),
      ...(options.onBootstrapSpawn !== undefined
        ? { onProcessSpawn: options.onBootstrapSpawn }
        : {}),
    });
    const ready = await waitWitness("bootstrap-ready.json");
    if (
      ready.Manifest_SHA256 !== plan.manifestDigest ||
      !matches(plan.identity, ready) ||
      ready.Environment_Id !== plan.identity.Environment_Id ||
      ready.Native_Project_Id !== plan.identity.Native_Project_Id
    )
      deny("accepted bootstrap identity mismatch");
    await verifyProcess(ready);
    await verifyReady(plan, ready);
    // Never expose a release path to the caller. The original authority alone
    // receives this one-use callback, while it holds its original permit.
    const receipt = await race(
      plan.authority.bindAndDispatch(ready, async () => {
        notCancelled();
        if (released) deny("bootstrap release already invoked");
        released = true;
        await verifyProcess(ready);
        const socketPath = path.join(plan.privateDirectory, "release.sock");
        const s = await NodeFS.promises.lstat(socketPath);
        if (
          !s.isSocket() ||
          s.uid !== process.getuid?.() ||
          (s.mode & 0o777) !== 0o600 ||
          String(s.dev) !== ready.Socket_Device ||
          String(s.ino) !== ready.Socket_Inode
        )
          deny("private release socket changed");
        await race(
          new Promise<void>((resolve, reject) => {
            const sock = NodeNet.createConnection({ path: socketPath });
            const stop = () => {
              sock.destroy();
              reject(signal.reason);
            };
            signal.addEventListener("abort", stop, { once: true });
            sock.once("error", (error) => {
              signal.removeEventListener("abort", stop);
              reject(error);
            });
            sock.once("connect", () => {
              if (signal.aborted) return stop();
              sock.end("GO:" + plan.manifestDigest + "\n", () => {
                signal.removeEventListener("abort", stop);
                resolve();
              });
            });
          }),
        );
        child = await waitWitness("provider-start.json");
        if (
          !matches(plan.identity, child) ||
          child.Environment_Id !== plan.identity.Environment_Id ||
          child.Native_Project_Id !== plan.identity.Native_Project_Id ||
          child.PID === ready.PID ||
          child.Cgroup !== ready.Cgroup ||
          child.Boot_Id !== ready.Boot_Id ||
          BigInt(String(child.Spawn_Before_Monotonic_NS)) <=
            BigInt(String(child.Release_Monotonic_NS)) ||
          BigInt(String(child.Spawn_After_Monotonic_NS)) <
            BigInt(String(child.Spawn_Before_Monotonic_NS))
        )
          deny("provider birth witness unverified");
        await verifyProcess(child);
        return child;
      }),
    );
    if (!released || child === undefined) deny("authority did not dispatch original bootstrap");
    validBound(plan.identity, receipt);
    // Only now can the actual MSP initialize reach the provider. There is no
    // second call to spawn and no fallback to the legacy provider launch.
    const initialized = await race(handshake.initialize(options.initializeParams));
    if (initialized.initializeResult.schema?.version !== 1) deny("unsupported MSP schema");
    success = true;
    return {
      connection: initialized.connection,
      initializeResult: initialized.initializeResult,
      exited: initialized.exited,
      stderrTail: () => handshake!.child.stderrTail,
      close: async () => {
        await handshake!.close();
      },
    };
  } finally {
    deadline.removeEventListener("abort", abort);
    options.signal?.removeEventListener("abort", abort);
    if (!success) {
      abort();
      await handshake?.close().catch(() => {});
    }
  }
}

/** The real managed launch path always checks the exact dedicated scope.
 * No source-only fixture can provision this or supply a generic launch. */
export function launchManagedMuseHost(plan: ManagedMuseBootstrapPlan, options: StartupOptions) {
  if (
    Effect.runSync(HostProcess.Platform) !== "linux" ||
    Effect.runSync(HostProcess.Hostname) !== plan.identity.Host
  )
    deny("managed local host mismatch");
  return runManagedBootstrapHandshake(plan, options, managedBootstrapCommand(plan), strictScope);
}
