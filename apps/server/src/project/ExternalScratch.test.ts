import { describe, expect, it } from "vitest";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  externalScratchConfig,
  isExternalStoragePath,
  verifyExternalScratch,
} from "./ExternalScratch.ts";

const uuid = "C179E497-B0E8-4B95-A673-61FF4E7A27C7";

describe("external scratch storage", () => {
  it("requires complete configuration when any external setting is present", () => {
    expect(externalScratchConfig(undefined, {})).toBeNull();
    expect(() =>
      externalScratchConfig(undefined, { T3CODE_EXTERNAL_SCRATCH_ROOT: "/tmp/root" }),
    ).toThrow();
  });

  it("loads a private persistent policy and refuses incomplete or unsafe policies", async () => {
    const base = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-storage-policy-"));
    const dir = NodePath.join(base, "userdata");
    const file = NodePath.join(dir, "external-scratch.json");
    try {
      await NodeFSP.mkdir(dir);
      await NodeFSP.writeFile(
        file,
        JSON.stringify({
          root: "/external/scratch",
          node: "/usr/bin/node",
          helper: "/tool/status.mjs",
          uuid,
        }),
        { mode: 0o600 },
      );
      expect(externalScratchConfig(base, {})).toEqual({
        root: "/external/scratch",
        node: "/usr/bin/node",
        helper: "/tool/status.mjs",
        uuid,
      });
      await NodeFSP.writeFile(file, "{}");
      expect(() => externalScratchConfig(base, {})).toThrow();
      await import("node:fs/promises").then((fs) => fs.chmod(file, 0o666));
      expect(() => externalScratchConfig(base, {})).toThrow();
    } finally {
      await import("node:fs/promises").then((fs) => fs.rm(base, { recursive: true, force: true }));
    }
  });

  it("accepts a verified root and rejects lost, substituted, and incoherent storage", async () => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-storage-"));
    const mount = await import("node:fs/promises").then((fs) => fs.realpath(temp));
    const root = NodePath.join(mount, "scratch");
    const helper = NodePath.join(mount, "helper.cjs");
    await NodeFSP.mkdir(root);
    const config = { root, node: process.execPath, helper, uuid };
    const status = (data: object) =>
      NodeFSP.writeFile(helper, `console.log(${JSON.stringify(JSON.stringify(data))})`);
    await status({
      ok: true,
      volumeUUID: uuid,
      mountPath: mount,
      mountLine: "/dev/test on x (apfs, local)",
    });
    await expect(verifyExternalScratch(config)).resolves.toBeUndefined();
    await status({ ok: false, volumeUUID: uuid, mountPath: mount });
    await expect(verifyExternalScratch(config)).rejects.toThrow();
    await status({
      ok: true,
      volumeUUID: uuid,
      mountPath: mount,
      mountLine: "//test on x (smbfs, x)",
      coherentClient: false,
    });
    await expect(verifyExternalScratch(config)).rejects.toThrow();
    await status({ ok: true, volumeUUID: "wrong", mountPath: mount, mountLine: "test" });
    await expect(verifyExternalScratch(config)).rejects.toThrow();
    await status({ ok: true, volumeUUID: uuid, mountPath: mount, mountLine: "test" });
    const link = NodePath.join(mount, "link");
    await NodeFSP.symlink(root, link);
    await expect(isExternalStoragePath(root, NodePath.join(link, "missing"))).resolves.toBe(true);
    await NodeFSP.rm(root, { recursive: true });
    await expect(isExternalStoragePath(root, NodePath.join(link, "missing"))).resolves.toBe(true);
    await expect(verifyExternalScratch({ ...config, root: link })).rejects.toThrow();
    await expect(
      verifyExternalScratch({ ...config, root: NodePath.join(mount, "missing") }),
    ).rejects.toThrow();
  });
});
