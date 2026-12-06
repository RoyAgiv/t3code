// @effect-diagnostics nodeBuiltinImport:off - Startup policy also feeds synchronous path selectors; live verification uses injected services.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";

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
  const rawBinding = policy?.binding;
  let binding:
    | {
        Host: string;
        Producer: string;
        Shared: boolean;
        Mount_Path: string;
        Volume_UUID: string;
        Physical_Kind: "direct-external-apfs" | "network-external";
        Registry_Id: string;
      }
    | undefined;
  if (rawBinding !== undefined) {
    if (!rawBinding || typeof rawBinding !== "object" || Array.isArray(rawBinding))
      throw new Error("Invalid producer binding");
    const value = rawBinding as Record<string, unknown>;
    if (
      typeof value.Host !== "string" ||
      typeof value.Producer !== "string" ||
      typeof value.Shared !== "boolean" ||
      typeof value.Mount_Path !== "string" ||
      !NodePath.isAbsolute(value.Mount_Path) ||
      NodePath.resolve(value.Mount_Path) !== value.Mount_Path ||
      value.Volume_UUID !== uuid ||
      (value.Physical_Kind !== "direct-external-apfs" &&
        value.Physical_Kind !== "network-external") ||
      typeof value.Registry_Id !== "string"
    )
      throw new Error("Invalid producer binding");
    binding = {
      Host: value.Host,
      Producer: value.Producer,
      Shared: value.Shared,
      Mount_Path: value.Mount_Path,
      Volume_UUID: uuid,
      Physical_Kind: value.Physical_Kind,
      Registry_Id: value.Registry_Id,
    };
  }
  return {
    root,
    node,
    helper,
    uuid,
    ...(worktreesRoot === undefined ? {} : { worktreesRoot }),
    ...(binding === undefined ? {} : { binding }),
  };
}

class ExternalStorageError extends Schema.TaggedError<ExternalStorageError>()(
  "ExternalStorageError",
  { message: Schema.String },
) {}

const jsonCodec = Schema.fromJsonString(Schema.Unknown);
const encodeBinding = Schema.encodeUnknownEffect(jsonCodec);
const decodeStatus = Schema.decodeEffect(jsonCodec);

/** Use the server's existing native services; verification owns its bounded child scope. */
export const makeExternalStorageGuards = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const verifyExternalScratch = Effect.fn("ExternalScratch.verify")(function* (
    config: NonNullable<ReturnType<typeof externalScratchConfig>>,
  ) {
    const args = config.binding
      ? [
          config.helper,
          "verify-producer",
          "--host",
          config.binding.Host,
          "--kind",
          "scratch",
          "--binding",
          yield* encodeBinding(config.binding),
        ]
      : [config.helper, "status"];
    const stdout = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(config.node, args, {
            stdin: "ignore",
            stderr: "ignore",
          }),
        );
        let bytes = 0;
        const stdout = yield* child.stdout.pipe(
          Stream.decodeText(),
          Stream.mapEffect((chunk) => {
            bytes += Buffer.byteLength(chunk);
            return bytes <= 64 * 1024
              ? Effect.succeed(chunk)
              : Effect.fail(
                  new ExternalStorageError({ message: "Storage status exceeded its bound" }),
                );
          }),
          Stream.runFold(
            () => "",
            (text, chunk) => text + chunk,
          ),
        );
        const exit = yield* child.exitCode;
        if (exit !== 0)
          return yield* new ExternalStorageError({ message: "Storage verification failed" });
        return stdout;
      }),
    ).pipe(Effect.timeout("15 seconds"));
    const status: unknown = yield* decodeStatus(stdout);
    if (!status || typeof status !== "object")
      return yield* new ExternalStorageError({ message: "Invalid storage status" });
    const response = status as Record<string, unknown>;
    let value = response;
    if (config.binding) {
      const observedBinding = response.Binding;
      if (
        response.Status !== "external" ||
        !observedBinding ||
        typeof observedBinding !== "object" ||
        !Object.entries(config.binding).every(
          ([key, value]) => (observedBinding as Record<string, unknown>)[key] === value,
        ) ||
        !response.Health ||
        typeof response.Health !== "object" ||
        typeof response.Path !== "string" ||
        !NodePath.isAbsolute(response.Path)
      )
        return yield* new ExternalStorageError({
          message: "Pinned producer storage is unverified",
        });
      const relative = NodePath.relative(response.Path, config.root);
      if (
        relative === ".." ||
        relative.startsWith(".." + NodePath.sep) ||
        NodePath.isAbsolute(relative)
      )
        return yield* new ExternalStorageError({ message: "Scratch path is outside its producer" });
      value = response.Health as Record<string, unknown>;
      if (
        value.Physical_Kind !== config.binding.Physical_Kind ||
        !Number.isInteger(value.device) ||
        value.mountPath !== config.binding.Mount_Path
      )
        return yield* new ExternalStorageError({
          message: "Pinned producer storage identity changed",
        });
    }
    if (
      value.ok !== true ||
      value.volumeUUID !== config.uuid ||
      typeof value.mountPath !== "string"
    )
      return yield* new ExternalStorageError({
        message: "External storage identity or availability failed",
      });
    if (
      (!config.binding && typeof value.mountLine !== "string") ||
      ((value.Physical_Kind === "network-external" ||
        (typeof value.mountLine === "string" && value.mountLine.includes("(smbfs,"))) &&
        value.coherentClient !== true)
    )
      return yield* new ExternalStorageError({
        message: "External storage coherency is unverified",
      });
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
      return yield* new ExternalStorageError({
        message: "External scratch root is outside the verified mount",
      });
    const mountStat = yield* fileSystem.lstat(mount);
    if (
      mountStat.type !== "Directory" ||
      (config.binding !== undefined && mountStat.dev !== BigInt(value.device as number)) ||
      (yield* fileSystem.realPath(mount)) !== mount
    )
      return yield* new ExternalStorageError({ message: "External mount path is unsafe" });
    let current = mount;
    for (const part of relative.split(NodePath.sep)) {
      current = NodePath.join(current, part);
      const stat = yield* fileSystem.lstat(current);
      if (
        stat.type !== "Directory" ||
        stat.dev !== mountStat.dev ||
        (yield* fileSystem.realPath(current)) !== current
      )
        return yield* new ExternalStorageError({ message: "External scratch path is unsafe" });
    }
  });

  /** Resolve existing ancestors and dangling links without creating anything. */
  function canonicalLocation(
    candidate: string,
    depth = 0,
  ): Effect.Effect<string, ExternalStorageError | PlatformError.PlatformError> {
    if (depth > 40)
      return Effect.fail(new ExternalStorageError({ message: "Too many symbolic links" }));
    return fileSystem.realPath(candidate).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          Effect.gen(function* () {
            const stat = yield* fileSystem.lstat(candidate).pipe(
              Effect.catchIf(
                (error) => error.reason._tag === "NotFound",
                () => Effect.succeed(null),
              ),
            );
            if (stat?.type === "SymbolicLink") {
              const target = yield* fileSystem.readLink(candidate);
              return yield* canonicalLocation(
                NodePath.resolve(NodePath.dirname(candidate), target),
                depth + 1,
              );
            }
            const parent = NodePath.dirname(candidate);
            if (parent === candidate) return candidate;
            return NodePath.join(
              yield* canonicalLocation(parent, depth + 1),
              NodePath.basename(candidate),
            );
          }),
      ),
    );
  }

  /** Match aliases, including dangling links after unmount, without writing to them. */
  const isExternalStoragePath = Effect.fn("ExternalScratch.matches")(function* (
    root: string,
    candidate: string,
  ) {
    const [canonicalRoot, canonicalCandidate] = yield* Effect.all(
      [canonicalLocation(root), canonicalLocation(candidate)],
      { concurrency: 2 },
    ).pipe(Effect.timeout("5 seconds"));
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
  });
  return { verifyExternalScratch, isExternalStoragePath };
});
