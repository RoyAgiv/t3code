import { describe, expect, it } from "vite-plus/test";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Exercise native inode, permission and symlink checks with disposable filesystem fixtures.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Match the standalone adapter's native path semantics in these fixtures.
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

  it("uses the canonical resolver with an exact physical binding and never creates a lost root", async () => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-pinned-storage-"));
    const mount = await NodeFSP.realpath(temp);
    const root = NodePath.join(mount, "scratch");
    const helper = NodePath.join(mount, "resolver.mjs");
    await NodeFSP.mkdir(root);
    const device = (await NodeFSP.stat(root)).dev;
    const binding = { Host: "mac-mini-m4", Producer: "t3", Shared: false,
      Mount_Path: mount, Volume_UUID: uuid, Physical_Kind: "direct-external-apfs" as const,
      Registry_Id: "a003" };
    const config = { root, node: process.execPath, helper, uuid, binding };
    const setResult = (result: object) => NodeFSP.writeFile(helper, `
export async function Verify_Host_Producer_Storage(input) {
  if (JSON.stringify(input) !== ${JSON.stringify(JSON.stringify({ Host: binding.Host, Storage: binding, Kind: "scratch" }))})
    throw new Error('wrong resolver input');
  return ${JSON.stringify(result)};
}`);
    const result = { Status: "external", Path: root, Binding: binding, Health: { ok: true, device } };
    try {
      await setResult(result);
      await expect(verifyExternalScratch(config)).resolves.toBeUndefined();
      await setResult({ ...result, Path: mount });
      await expect(verifyExternalScratch(config)).rejects.toThrow();
      await setResult({ ...result, Binding: { ...binding, Volume_UUID: "changed" } });
      await expect(verifyExternalScratch(config)).rejects.toThrow();
      await setResult({ ...result, Health: { ok: true, device: device + 1 } });
      await expect(verifyExternalScratch(config)).rejects.toThrow();
      await setResult(result);
      await NodeFSP.rmdir(root);
      await expect(verifyExternalScratch(config)).rejects.toThrow();
      await expect(NodeFSP.lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await NodeFSP.rm(mount, { recursive: true, force: true });
    }
  });

  it("loads the installed canonical binding and rejects a different volume", async () => {
    const base = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-pinned-policy-"));
    const dir = NodePath.join(base, "userdata");
    await NodeFSP.mkdir(dir);
    const file = NodePath.join(dir, "external-scratch.json");
    const policy = { root: "/external/scratch", node: "/usr/bin/node", helper: "/tool/resolver.mjs", uuid,
      binding: { Host: "mac-mini-m4", Producer: "t3", Shared: false,
        Mount_Path: "/external", Volume_UUID: uuid, Physical_Kind: "direct-external-apfs", Registry_Id: "a003" } };
    try {
      await NodeFSP.writeFile(file, JSON.stringify(policy), { mode: 0o600 });
      expect(externalScratchConfig(base, {})).toEqual(policy);
      await NodeFSP.writeFile(file, JSON.stringify({ ...policy, binding: { ...policy.binding, Volume_UUID: "other" } }));
      expect(() => externalScratchConfig(base, {})).toThrow();
    } finally {
      await NodeFSP.rm(base, { recursive: true, force: true });
    }
  });
});
