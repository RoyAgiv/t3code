// @effect-diagnostics-next-line nodeBuiltinImport:off -- This promise adapter invokes the installed native resolver outside the Effect service graph.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Physical device and symlink identity are part of the resolver boundary.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Private policy ownership is checked synchronously before constructing services.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- This standalone adapter also serves non-Effect startup path selection.
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

type ProducerBinding = {
  Host: string;
  Producer: string;
  Shared: boolean;
  Mount_Path: string;
  Volume_UUID: string;
  Physical_Kind: "direct-external-apfs" | "network-external";
  Registry_Id: string;
};

// This is an adapter to the installed authoritative resolver, not a placement
// policy. The resolver checks the pinned physical volume and existing directory
// chain without creating a replacement tree when a mount is unavailable.
const verifyProducer = `
import { pathToFileURL } from 'node:url';
const input = JSON.parse(process.argv[1]);
const { Verify_Host_Producer_Storage } = await import(pathToFileURL(input.helper).href);
const result = await Verify_Host_Producer_Storage({
  Host: input.binding.Host, Storage: input.binding, Kind: 'scratch'
});
process.stdout.write(JSON.stringify(result));
`;

/** Configuration is opt-in; incomplete configuration fails closed. */
export function externalScratchConfig(baseDir?: string, env: NodeJS.ProcessEnv = process.env) {
  let policy: Record<string, unknown> | undefined;
  if (baseDir) {
    const file = NodePath.join(baseDir, "userdata", "external-scratch.json");
    try {
      const stat = NodeFS.lstatSync(file);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size > 16_384 ||
        (stat.mode & 0o022) !== 0 ||
        (typeof process.getuid === "function" && stat.uid !== process.getuid())
      )
        throw new Error("External scratch policy is unsafe");
      policy = JSON.parse(NodeFS.readFileSync(file, "utf8")) as Record<string, unknown>;
      if (!policy || typeof policy !== "object" || Array.isArray(policy))
        throw new Error("Invalid external scratch policy");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const root = policy ? policy.root : env.T3CODE_EXTERNAL_SCRATCH_ROOT;
  const node = policy ? policy.node : env.T3CODE_STORAGE_NODE;
  const helper = policy ? policy.helper : env.T3CODE_STORAGE_HELPER;
  const uuid = policy ? policy.uuid : env.T3CODE_STORAGE_VOLUME_UUID;
  const worktreesRoot = policy ? policy.worktreesRoot : env.T3CODE_EXTERNAL_WORKTREES_ROOT;
  const binding = policy?.binding;
  if (!policy && ![root, node, helper, uuid].some(Boolean)) return null;
  if (
    typeof root !== "string" ||
    typeof node !== "string" ||
    typeof helper !== "string" ||
    typeof uuid !== "string" ||
    !root ||
    !node ||
    !helper ||
    !uuid ||
    !NodePath.isAbsolute(root) ||
    !NodePath.isAbsolute(node) ||
    !NodePath.isAbsolute(helper) ||
    NodePath.resolve(root) !== root ||
    NodePath.dirname(root) === root ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(uuid)
  ) {
    throw new Error("External scratch configuration is incomplete or invalid");
  }
  if (
    worktreesRoot !== undefined &&
    (typeof worktreesRoot !== "string" ||
      !NodePath.isAbsolute(worktreesRoot) ||
      NodePath.resolve(worktreesRoot) !== worktreesRoot ||
      NodePath.dirname(worktreesRoot) === worktreesRoot)
  )
    throw new Error("External worktree root is invalid");
  if (binding !== undefined) {
    if (!binding || typeof binding !== "object" || Array.isArray(binding))
      throw new Error("External producer binding is invalid");
    const pinned = binding as Record<string, unknown>;
    if (
      typeof pinned.Host !== "string" || !pinned.Host ||
      typeof pinned.Producer !== "string" || !/^[a-z][a-z0-9-]{0,59}$/.test(pinned.Producer) ||
      typeof pinned.Shared !== "boolean" ||
      typeof pinned.Mount_Path !== "string" || !NodePath.isAbsolute(pinned.Mount_Path) ||
      pinned.Volume_UUID !== uuid ||
      !["direct-external-apfs", "network-external"].includes(String(pinned.Physical_Kind)) ||
      typeof pinned.Registry_Id !== "string" || !pinned.Registry_Id
    ) throw new Error("External producer binding is incomplete");
  }
  return { root, node, helper, uuid,
    ...(binding === undefined ? {} : { binding: binding as ProducerBinding }),
    ...(worktreesRoot === undefined ? {} : { worktreesRoot }) };
}

/** Reuse the installed volume checker on every allocation and resume; never mkdir a missing mount. */
export async function verifyExternalScratch(
  config: NonNullable<ReturnType<typeof externalScratchConfig>>,
) {
  const args = config.binding
    ? ["--input-type=module", "--eval", verifyProducer,
       JSON.stringify({ helper: config.helper, binding: config.binding })]
    : [config.helper, "status"];
  const { stdout } = await execFileAsync(config.node, args, {
    timeout: 15_000,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024,
    windowsHide: true,
  });
  const status: unknown = JSON.parse(stdout);
  if (!status || typeof status !== "object") throw new Error("Invalid storage status");
  if (config.binding) {
    const result = status as Record<string, unknown>;
    const health = result.Health as Record<string, unknown> | undefined;
    const observed = result.Binding as ProducerBinding | undefined;
    if (result.Status !== "external" || result.Path !== config.root ||
        !health || health.ok !== true || !Number.isSafeInteger(health.device) ||
        !observed || Object.keys(config.binding).some((key) =>
          observed[key as keyof ProducerBinding] !== config.binding![key as keyof ProducerBinding]))
      throw new Error("Pinned external producer identity or path changed");
    const rootStat = await NodeFSP.lstat(config.root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.dev !== health.device ||
        (await NodeFSP.realpath(config.root)) !== config.root)
      throw new Error("External producer changed after verification");
    return;
  }
  const value = status as Record<string, unknown>;
  if (value.ok !== true || value.volumeUUID !== config.uuid || typeof value.mountPath !== "string")
    throw new Error("External storage identity or availability failed");
  if (
    typeof value.mountLine !== "string" ||
    (value.mountLine.includes("(smbfs,") && value.coherentClient !== true)
  )
    throw new Error("External storage coherency is unverified");
  const mount = value.mountPath;
  const relative = NodePath.relative(mount, config.root);
  if (
    !NodePath.isAbsolute(mount) ||
    NodePath.resolve(mount) !== mount ||
    !relative ||
    relative.startsWith(".." + NodePath.sep) ||
    relative === ".." ||
    NodePath.isAbsolute(relative)
  )
    throw new Error("External scratch root is outside the verified mount");
  const mountStat = await NodeFSP.lstat(mount);
  if (
    !mountStat.isDirectory() ||
    mountStat.isSymbolicLink() ||
    (await NodeFSP.realpath(mount)) !== mount
  )
    throw new Error("External mount path is unsafe");
  let current = mount;
  for (const part of relative.split(NodePath.sep)) {
    current = NodePath.join(current, part);
    const stat = await NodeFSP.lstat(current);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.dev !== mountStat.dev ||
      (await NodeFSP.realpath(current)) !== current
    )
      throw new Error("External scratch path is unsafe");
  }
}

/** Resolve existing ancestors and dangling links without creating anything. */
async function canonicalLocation(candidate: string, depth = 0): Promise<string> {
  if (depth > 40) throw new Error("Too many symbolic links");
  try {
    return await NodeFSP.realpath(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    const stat = await NodeFSP.lstat(candidate);
    if (stat.isSymbolicLink()) {
      const target = await NodeFSP.readlink(candidate);
      return canonicalLocation(NodePath.resolve(NodePath.dirname(candidate), target), depth + 1);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const parent = NodePath.dirname(candidate);
  if (parent === candidate) return candidate;
  return NodePath.join(await canonicalLocation(parent, depth + 1), NodePath.basename(candidate));
}

/** Match aliases, including dangling links after unmount, without writing to them. */
export async function isExternalStoragePath(root: string, candidate: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const [canonicalRoot, canonicalCandidate] = await Promise.race([
      Promise.all([canonicalLocation(root), canonicalLocation(candidate)]),
      new Promise<never>((_, reject) => {
        // @effect-diagnostics-next-line globalTimers:off -- Bound this standalone promise adapter before callers enter their Effect workflows.
        timer = setTimeout(() => reject(new Error("Storage path check timed out")), 5_000);
      }),
    ]);
    // Conservative case folding prevents an alias from bypassing the guard on
    // case-insensitive macOS and Windows volumes.
    const relative = NodePath.relative(
      canonicalRoot.toLowerCase(),
      canonicalCandidate.toLowerCase(),
    );
    return (
      relative === "" ||
      (relative !== ".." &&
        !relative.startsWith(".." + NodePath.sep) &&
        !NodePath.isAbsolute(relative))
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
