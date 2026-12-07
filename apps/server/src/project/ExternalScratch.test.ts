import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { externalScratchConfig, makeExternalStorageGuards } from "./ExternalScratch.ts";

const uuid = "C179E497-B0E8-4B95-A673-61FF4E7A27C7";
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

describe("external scratch storage", () => {
  it("requires complete configuration when any external setting is present", () => {
    expect(externalScratchConfig(undefined, {})).toBeNull();
    expect(() =>
      externalScratchConfig(undefined, {
        T3CODE_EXTERNAL_SCRATCH_ROOT: "/tmp/root",
      }),
    ).toThrow();
  });

  it.live("loads a private persistent policy and refuses incomplete or unsafe policies", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-storage-policy-" });
      const dir = path.join(base, "userdata");
      const file = path.join(dir, "external-scratch.json");
      yield* fs.makeDirectory(dir);
      const policy = {
        root: "/external/scratch",
        node: "/usr/bin/node",
        helper: "/tool/status.mjs",
        uuid,
      };
      yield* fs.writeFileString(file, encode(policy));
      yield* fs.chmod(file, 0o600);
      expect(externalScratchConfig(base, {})).toEqual(policy);
      yield* fs.writeFileString(file, "{}");
      expect(() => externalScratchConfig(base, {})).toThrow();
      yield* fs.chmod(file, 0o666);
      expect(() => externalScratchConfig(base, {})).toThrow();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("accepts a verified root and rejects lost, substituted, and incoherent storage", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { verifyExternalScratch, isExternalStoragePath } = yield* makeExternalStorageGuards;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-storage-" });
      const mount = yield* fs.realPath(temp);
      const root = path.join(mount, "scratch");
      const helper = path.join(mount, "helper.cjs");
      yield* fs.makeDirectory(root);
      const config = { root, node: process.execPath, helper, uuid };
      const status = (data: object) =>
        fs.writeFileString(helper, `console.log(${encode(encode(data))})`);
      yield* status({
        ok: true,
        volumeUUID: uuid,
        mountPath: mount,
        mountLine: "/dev/test on x (apfs, local)",
      });
      yield* verifyExternalScratch(config);
      yield* status({ ok: false, volumeUUID: uuid, mountPath: mount });
      yield* Effect.flip(verifyExternalScratch(config));
      yield* status({
        ok: true,
        volumeUUID: uuid,
        mountPath: mount,
        mountLine: "//test on x (smbfs, x)",
        coherentClient: false,
      });
      yield* Effect.flip(verifyExternalScratch(config));
      yield* status({ ok: true, volumeUUID: "wrong", mountPath: mount, mountLine: "test" });
      yield* Effect.flip(verifyExternalScratch(config));
      yield* status({ ok: true, volumeUUID: uuid, mountPath: mount, mountLine: "test" });
      const link = path.join(mount, "link");
      yield* fs.symlink(root, link);
      expect(yield* isExternalStoragePath(root, path.join(link, "missing"))).toBe(true);
      yield* fs.remove(root, { recursive: true });
      expect(yield* isExternalStoragePath(root, path.join(link, "missing"))).toBe(true);
      yield* Effect.flip(verifyExternalScratch({ ...config, root: link }));
      yield* Effect.flip(verifyExternalScratch({ ...config, root: path.join(mount, "missing") }));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("uses the canonical pinned producer and rejects mount loss and replacement", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { verifyExternalScratch } = yield* makeExternalStorageGuards;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bound-storage-" });
      const mount = yield* fs.realPath(temp);
      const root = path.join(mount, "scratch");
      const helper = path.join(mount, "helper.cjs");
      const device = Number((yield* fs.stat(mount)).dev);
      const binding = {
        Host: "mac-mini-m4",
        Producer: "t3",
        Shared: false,
        Mount_Path: mount,
        Volume_UUID: uuid,
        Physical_Kind: "direct-external-apfs" as const,
        Registry_Id: "a003",
      };
      const config = { root, node: process.execPath, helper, uuid, binding };
      const health = {
        ok: true,
        mountPath: mount,
        volumeUUID: uuid,
        device,
        Physical_Kind: binding.Physical_Kind,
      };
      const write = (data: object) =>
        fs.writeFileString(
          helper,
          'if(process.argv[2]!=="verify-producer" || process.argv[3]!=="--host" || process.argv[4]!=="mac-mini-m4")process.exit(2);\n' +
            `console.log(${encode(encode(data))});\n`,
        );
      const accepted = { Status: "external", Path: root, Binding: binding, Health: health };
      yield* fs.makeDirectory(root);
      yield* write(accepted);
      yield* verifyExternalScratch(config);
      for (const bad of [
        { ...accepted, Status: "local" },
        { ...accepted, Binding: { ...binding, Volume_UUID: "substituted" } },
        { ...accepted, Health: { ...health, device: device + 1 } },
        { ...accepted, Health: { ...health, Physical_Kind: "internal" } },
        { ...accepted, Path: path.join(mount, "other") },
      ]) {
        yield* write(bad);
        yield* Effect.flip(verifyExternalScratch(config));
      }
      yield* write(accepted);
      yield* fs.remove(root, { recursive: true });
      yield* Effect.flip(verifyExternalScratch(config));
      const missing = yield* Effect.flip(fs.lstat(root));
      expect(missing.reason._tag).toBe("NotFound");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
