"""Real fake-child tests for the private gate, not live provider/systemd tests."""
import hashlib
import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

import managed_bootstrap as bootstrap

FAKE = """#!/usr/bin/env python3
import json, os, sys, time
print(json.dumps({'marker':'FAKE_MUSE','pid':os.getpid(),'argv':sys.argv[1:]}), flush=True)
time.sleep(0.15)
"""


def fixture_child(directory, digest):
    """Exercise real gate/launch in the test's cgroup.
    The production CLI never invokes this, and cannot bypass scope_witness.
    """
    directory, manifest = bootstrap.read_manifest(directory, digest)
    identity = bootstrap.process_identity(os.getpid())
    fd = bootstrap.open_muse(manifest)
    try:
        gate = bootstrap.PrivateReleaseGate(directory, manifest, digest)
        try:
            bootstrap.write_witness(directory, "bootstrap-ready.json",
                {"Manifest_SHA256": digest, **{key: manifest[key] for key in ("Command_Id", "Intent_Fingerprint", "Environment_Id", "Native_Project_Id", "Thread_Id", "Run_Id", "Attempt_Id")}, **identity, **gate.socket_witness()})
            released = gate.wait()
        finally:
            gate.close()
        return bootstrap.launch_fixed_muse(directory, manifest, fd, identity, released)
    finally:
        os.close(fd)


class BootstrapTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="muse-gate-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.muse = self.root / "muse"
        self.muse.write_text(FAKE)
        self.muse.chmod(0o700)
        self.directory = self.root / "private"
        self.directory.mkdir(mode=0o700)
        st = self.muse.stat()
        owner = bootstrap.process_identity(os.getpid())
        intent = hashlib.sha256(b"synthetic-intent").hexdigest()
        ids = ["fixture-thread", "fixture-run", "fixture-attempt"]
        scope = "hyde-native-t3-" + hashlib.sha256(json.dumps(
            [intent, *ids], separators=(",", ":")).encode()).hexdigest()[:32] + ".scope"
        self.manifest = {"Schema": bootstrap.SCHEMA, "Command_Id": "fixture-command",
            "Intent_Digest": intent, "Intent_Fingerprint": "f" * 64,
            "Environment_Id": "fixture-env", "Native_Project_Id": "fixture-project",
            "Thread_Id": ids[0], "Run_Id": ids[1], "Attempt_Id": ids[2], "Scope_Name": scope,
            "Authority_PID": owner["PID"], "Authority_UID": owner["UID"],
            "Authority_Start_Ticks": owner["PID_Start_Ticks"], "Boot_Id": owner["Boot_Id"],
            "Peak_Memory_Bytes": 3 * 1024**3, "Runtime_Mode": "auto",
            "Provider_Policy_Digest": "a" * 64,
            "Muse_Path": str(self.muse), "Muse_Device": str(st.st_dev), "Muse_Inode": str(st.st_ino)}
        self.save_manifest()
        self.child = None
        self.addCleanup(self.stop_child)

    def save_manifest(self):
        content = json.dumps(self.manifest, separators=(",", ":")).encode()
        self.digest = hashlib.sha256(content).hexdigest()
        file = self.directory / "launch.json"
        file.write_bytes(content)
        file.chmod(0o600)

    def stop_child(self):
        if self.child is not None and self.child.poll() is None:
            self.child.terminate()
            try:
                self.child.communicate(timeout=2)
            except subprocess.TimeoutExpired:
                self.child.kill()
                self.child.communicate(timeout=2)

    def start(self, fixture=True):
        cmd = [sys.executable, str(Path(__file__).resolve()), "--fixture", str(self.directory), self.digest] if fixture else [
            sys.executable, str(Path(bootstrap.__file__).resolve()), str(self.directory), self.digest]
        self.child = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        if fixture:
            ready = self.directory / "bootstrap-ready.json"
            deadline = time.monotonic() + 3
            while not ready.exists() and self.child.poll() is None and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(ready.exists(), "bootstrap readiness absent")
            self.ready = json.loads(ready.read_text())
            self.assertEqual(self.ready["PID"], self.child.pid)
            self.assertEqual(self.ready["Manifest_SHA256"], self.digest)
            self.assertEqual(self.ready["PID_Start_Ticks"], bootstrap.process_identity(self.child.pid)["PID_Start_Ticks"])
            self.assertFalse((Path("/proc") / str(self.child.pid) / "task" / str(self.child.pid) / "children").read_text().strip())
            self.assertFalse((self.directory / "provider-start.json").exists())
            self.assertEqual(stat.S_IMODE((self.directory / "release.sock").lstat().st_mode), 0o600)

    def release(self, data):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
            peer.settimeout(2)
            peer.connect(str(self.directory / "release.sock"))
            if data:
                peer.sendall(data)
            peer.shutdown(socket.SHUT_WR)

    def finish(self):
        out, err = self.child.communicate(timeout=5)
        return self.child.returncode, [json.loads(x) for x in out.splitlines() if x.strip()], err

    def test_exact_owner_once_and_real_child_birth(self):
        self.start()
        self.release(("GO:" + self.digest + "\n").encode())
        code, markers, err = self.finish()
        self.assertEqual(code, 0, err)
        self.assertEqual(len(markers), 1)
        marker = markers[0]
        self.assertEqual(marker["marker"], "FAKE_MUSE")
        self.assertEqual(marker["argv"], ["serve"])
        evidence = json.loads((self.directory / "provider-start.json").read_text())
        self.assertEqual(evidence["PID"], marker["pid"])
        self.assertNotEqual(evidence["PID"], self.ready["PID"])
        self.assertEqual(evidence["Cgroup"], self.ready["Cgroup"])
        self.assertEqual(evidence["Boot_Id"], self.ready["Boot_Id"])
        self.assertGreater(int(evidence["Observed_Monotonic_NS"]), int(evidence["Release_Monotonic_NS"]))
        self.assertTrue(evidence["PID_Start_Ticks"].isdigit())
        self.assertGreater(int(evidence["Spawn_Before_Monotonic_NS"]), int(evidence["Release_Monotonic_NS"]))
        self.assertGreaterEqual(int(evidence["Spawn_After_Monotonic_NS"]), int(evidence["Spawn_Before_Monotonic_NS"]))
        self.assertGreaterEqual(int(evidence["Observed_Monotonic_NS"]), int(evidence["Spawn_After_Monotonic_NS"]))
        self.assertEqual(evidence["PID_Clock_Ticks_Per_Second"], os.sysconf("SC_CLK_TCK"))
        self.assertEqual(evidence["PID_Start_Ticks_Source"], "/proc/PID/stat field 22")
        self.assertIn("CLOCK_MONOTONIC", evidence["Monotonic_Clock_Source"])
        self.assertNotIn("Startup_Monotonic_USec", evidence)
        self.assertEqual(evidence["Provider_Policy_Digest"], self.manifest["Provider_Policy_Digest"])
        self.assertRaises(OSError, self.release, ("GO:" + self.digest + "\n").encode())

    def test_cancel_before_release_never_spawns(self):
        self.start()
        self.release(b"")
        code, markers, _ = self.finish()
        self.assertEqual(code, 42)
        self.assertEqual(markers, [])
        self.assertFalse((self.directory / "provider-start.json").exists())

    def test_wrong_binding_never_spawns(self):
        self.start()
        self.release(b"GO:" + b"0" * 64 + b"\n")
        code, markers, _ = self.finish()
        self.assertEqual(code, 42)
        self.assertEqual(markers, [])

    def test_extra_commit_frame_never_spawns(self):
        self.start()
        frame = ("GO:" + self.digest + "\n").encode()
        self.release(frame + frame)
        code, markers, _ = self.finish()
        self.assertEqual(code, 42)
        self.assertEqual(markers, [])

    def test_wrong_peer_pid_never_spawns(self):
        self.start()
        subprocess.run([sys.executable, "-c",
            "import socket,sys;s=socket.socket(socket.AF_UNIX);s.connect(sys.argv[1]);s.sendall(sys.argv[2].encode());s.close()",
            str(self.directory / "release.sock"), "GO:" + self.digest + "\n"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3, check=False)
        code, markers, _ = self.finish()
        self.assertEqual(code, 42)
        self.assertEqual(markers, [])

    def test_production_entry_denies_non_deterministic_scope(self):
        self.start(fixture=False)
        code, markers, _ = self.finish()
        self.assertEqual(code, 42)
        self.assertEqual(markers, [])
        self.assertFalse((self.directory / "bootstrap-ready.json").exists())

    def test_full_access_manifest_denied_before_gate(self):
        self.manifest["Runtime_Mode"] = "full-access"
        self.save_manifest()
        with self.assertRaises(bootstrap.Denied):
            bootstrap.read_manifest(self.directory, self.digest)
        self.assertFalse((self.directory / "release.sock").exists())

    def test_unverified_policy_reference_denied_before_gate(self):
        del self.manifest["Provider_Policy_Digest"]
        self.save_manifest()
        with self.assertRaises(bootstrap.Denied):
            bootstrap.read_manifest(self.directory, self.digest)
        self.assertFalse((self.directory / "release.sock").exists())

    def test_group_writable_executable_denied_before_gate(self):
        self.muse.chmod(0o720)
        _, manifest = bootstrap.read_manifest(self.directory, self.digest)
        with self.assertRaises(bootstrap.Denied):
            bootstrap.open_muse(manifest)
        self.assertFalse((self.directory / "release.sock").exists())

    def test_wrong_executable_inode_denies_before_gate(self):
        self.manifest["Muse_Inode"] = "1"
        self.save_manifest()
        _, manifest = bootstrap.read_manifest(self.directory, self.digest)
        with self.assertRaises(bootstrap.Denied):
            bootstrap.open_muse(manifest)
        self.assertFalse((self.directory / "release.sock").exists())


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "--fixture":
        try:
            sys.exit(fixture_child(sys.argv[2], sys.argv[3]))
        except (bootstrap.Denied, OSError, ValueError, KeyError) as error:
            print("fixture denied: " + str(error), file=sys.stderr)
            sys.exit(42)
    unittest.main(verbosity=2)
