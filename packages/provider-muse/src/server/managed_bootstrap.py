"""Linux-only internal Muse bootstrap. Never invoke this until the native authority
has prepared the exact bounded scope; this child is NOT an admission authority.
MSP stdio is reserved for Muse. The private Unix socket carries a single release.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import signal
import socket
import stat
import struct
import subprocess
import sys
import time
from pathlib import Path

SCHEMA = "t3-muse-bootstrap/v1"
BOOT_ID = Path("/proc/sys/kernel/random/boot_id")
CGROUP_ROOT = Path("/sys/fs/cgroup")
MAX_MANIFEST = 16 * 1024
GATE_SECONDS = 8
ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,179}$")
HEX = re.compile(r"^[a-f0-9]{64}$")
MUSE_NAME = re.compile(r"^muse(?:-code)?(?:-[A-Za-z0-9._-]+)?$")
CANCELLED = False


class Denied(RuntimeError):
    """No provider launch was authorized by this bootstrap."""


def fail(message):
    raise Denied(message)


def process_identity(pid):
    proc = Path("/proc") / str(pid)
    ticks = (proc / "stat").read_text().rsplit(")", 1)[1].split()[19]
    groups = (proc / "cgroup").read_text().splitlines()
    v2 = [line[3:] for line in groups if line.startswith("0::")]
    if len(v2) != 1 or not v2[0].startswith("/"):
        fail("unverified cgroup")
    return {"PID": pid, "UID": proc.stat().st_uid, "PID_Start_Ticks": ticks,
            "Boot_Id": BOOT_ID.read_text().strip(), "Cgroup": v2[0]}


def exact_owner(manifest):
    current = process_identity(manifest["Authority_PID"])
    return (current["UID"] == manifest["Authority_UID"] == os.getuid()
            and current["PID_Start_Ticks"] == manifest["Authority_Start_Ticks"]
            and current["Boot_Id"] == manifest["Boot_Id"])


def checked_directory(directory):
    raw = Path(directory)
    if not raw.is_absolute() or raw.resolve(strict=True) != raw:
        fail("unsafe private directory")
    st = raw.lstat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) != 0o700:
        fail("private directory ownership/mode")
    return raw


def read_manifest(directory, expected):
    if not HEX.fullmatch(expected):
        fail("invalid digest")
    directory = checked_directory(directory)
    fd = os.open(directory / "launch.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) != 0o600 or st.st_size > MAX_MANIFEST:
            fail("unsafe manifest")
        with os.fdopen(fd, "rb", closefd=False) as file:
            raw = file.read(MAX_MANIFEST + 1)
        if len(raw) != st.st_size or hashlib.sha256(raw).hexdigest() != expected:
            fail("manifest digest mismatch")
    finally:
        os.close(fd)
    manifest = json.loads(raw)
    if manifest.get("Schema") != SCHEMA:
        fail("invalid manifest schema")
    for name in ("Command_Id", "Environment_Id", "Native_Project_Id", "Thread_Id", "Run_Id", "Attempt_Id"):
        if not isinstance(manifest.get(name), str) or not ID.fullmatch(manifest[name]):
            fail("invalid accepted identity")
    for name in ("Intent_Digest", "Intent_Fingerprint"):
        if not isinstance(manifest.get(name), str) or not HEX.fullmatch(manifest[name]):
            fail("invalid intent digest")
    scope = "hyde-native-t3-" + hashlib.sha256(json.dumps(
        [manifest["Intent_Digest"], manifest["Thread_Id"], manifest["Run_Id"], manifest["Attempt_Id"]],
        separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()[:32] + ".scope"
    if manifest.get("Scope_Name") != scope:
        fail("scope identity mismatch")
    if type(manifest.get("Authority_PID")) is not int or manifest["Authority_PID"] <= 1 or not exact_owner(manifest):
        fail("authority identity mismatch")
    if type(manifest.get("Peak_Memory_Bytes")) is not int or manifest["Peak_Memory_Bytes"] < 3 * 1024**3:
        fail("invalid managed peak")
    # Until the native authority provides an independently verified resolved
    # policy adapter, this primitive supports ONLY the conservative auto mode.
    # The fingerprint is an opaque exact reference bound into the private
    # manifest/release, not proof by itself; the native authority must verify
    # its provenance before giving a release. Never widen permissions here.
    if manifest.get("Runtime_Mode") != "auto" or not isinstance(manifest.get("Provider_Policy_Digest"), str) or not HEX.fullmatch(manifest["Provider_Policy_Digest"]):
        fail("unverified or unsupported managed provider policy")
    return directory, manifest


def open_muse(manifest):
    """The only executable is the private, exact resolved Muse provider.
    No caller-provided argv, shell or executable release operation is exposed.
    """
    path = Path(manifest["Muse_Path"])
    if not path.is_absolute() or path.resolve(strict=True) != path or not MUSE_NAME.fullmatch(path.name):
        fail("not an exact resolved Muse executable")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        st = os.fstat(fd)
        if (not stat.S_ISREG(st.st_mode) or not st.st_mode & 0o111
                or st.st_uid not in (0, os.getuid()) or st.st_mode & 0o022
                or str(st.st_dev) != manifest["Muse_Device"]
                or str(st.st_ino) != manifest["Muse_Inode"]):
            fail("Muse executable identity mismatch")
        return fd
    except BaseException:
        os.close(fd)
        raise


def scope_witness(manifest, identity):
    """Observed facts only. The same-process authority verifies nondelegation,
    full ancestor headroom and accepted custody separately before release.
    """
    group = identity["Cgroup"]
    parts = Path(group).parts
    if not group.startswith("/user.slice/") or any(p in (".", "..") for p in parts) or parts[-1] != manifest["Scope_Name"]:
        fail("not the exact dedicated managed scope")
    directory = CGROUP_ROOT / group.lstrip("/")
    st = directory.lstat()
    if not stat.S_ISDIR(st.st_mode) or directory.resolve(strict=True) != directory:
        fail("unverified managed cgroup directory")
    maximum = (directory / "memory.max").read_text().strip()
    current = (directory / "memory.current").read_text().strip()
    if not maximum.isdecimal() or not current.isdecimal() or not 0 < int(maximum) <= manifest["Peak_Memory_Bytes"] or int(current) > int(maximum):
        fail("unverified managed cgroup limit")
    return {"Cgroup_Device": str(st.st_dev), "Cgroup_Inode": str(st.st_ino),
            "Cgroup_Memory_Max_Bytes": int(maximum), "Cgroup_Memory_Current_Bytes": int(current)}


def write_witness(directory, name, value):
    fd = os.open(directory / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as file:
        json.dump(value, file, separators=(",", ":"))
        file.flush()
        os.fsync(file.fileno())


class PrivateReleaseGate:
    """One exact owner peer; no generic command, second accept, or fallback."""
    def __init__(self, directory, manifest, digest):
        self.directory, self.manifest, self.digest = directory, manifest, digest
        self.path = directory / "release.sock"
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.settimeout(GATE_SECONDS)
        self.server.bind(str(self.path))
        os.chmod(self.path, 0o600)
        self.inode = self.path.lstat().st_ino
        self.device = self.path.lstat().st_dev
        self.server.listen(1)
        self.used = False

    def socket_witness(self):
        st = self.path.lstat()
        if not stat.S_ISSOCK(st.st_mode) or st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) != 0o600 or (st.st_dev, st.st_ino) != (self.device, self.inode):
            fail("gate socket identity mismatch")
        return {"Socket_Device": str(self.device), "Socket_Inode": str(self.inode)}

    def wait(self):
        if self.used or CANCELLED:
            fail("gate unavailable")
        conn, _ = self.server.accept()
        self.used = True
        with conn:
            conn.settimeout(GATE_SECONDS)
            pid, uid, _ = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
            if pid != self.manifest["Authority_PID"] or uid != self.manifest["Authority_UID"] or not exact_owner(self.manifest):
                fail("wrong authority peer")
            self.socket_witness()
            # One exact frame followed by EOF. No second request or extra payload.
            expected = ("GO:" + self.digest + "\n").encode()
            data = bytearray()
            while len(data) <= len(expected):
                part = conn.recv(len(expected) + 1 - len(data))
                if not part:
                    break
                data.extend(part)
                if len(data) > len(expected):
                    break
            if bytes(data) != expected or CANCELLED or not exact_owner(self.manifest):
                fail("release absent or wrong binding")
            return time.monotonic_ns()

    def close(self):
        self.server.close()
        try:
            st = self.path.lstat()
            if stat.S_ISSOCK(st.st_mode) and (st.st_dev, st.st_ino) == (self.device, self.inode):
                self.path.unlink()
        except FileNotFoundError:
            pass


def launch_fixed_muse(directory, manifest, fd, bootstrap, release_ns):
    if CANCELLED or not exact_owner(manifest):
        fail("authority lost before spawn")
    # This conservative, unprovisioned managed path does not make either a
    # trust-workspace grant or sandbox relaxation. A future trusted policy
    # adapter must resolve the existing native policy; this helper never
    # manufactures it from a caller value.
    args = [manifest["Muse_Path"], "serve"]
    before_spawn = time.monotonic_ns()
    if before_spawn <= release_ns:
        fail("invalid pre-spawn clock bracket")
    child = subprocess.Popen(args, executable=f"/proc/self/fd/{fd}", pass_fds=(fd,))
    after_spawn = time.monotonic_ns()
    try:
        witness = process_identity(child.pid)
        now = time.monotonic_ns()
        if witness["Cgroup"] != bootstrap["Cgroup"] or witness["Boot_Id"] != bootstrap["Boot_Id"] or now <= release_ns:
            fail("provider birth witness mismatch")
        write_witness(directory, "provider-start.json", {"Intent_Fingerprint": manifest["Intent_Fingerprint"],
            "Command_Id": manifest["Command_Id"], "Environment_Id": manifest["Environment_Id"],
            "Native_Project_Id": manifest["Native_Project_Id"], "Thread_Id": manifest["Thread_Id"],
            "Run_Id": manifest["Run_Id"], "Attempt_Id": manifest["Attempt_Id"],
            "Release_Monotonic_NS": str(release_ns),
            "Spawn_Before_Monotonic_NS": str(before_spawn),
            "Spawn_After_Monotonic_NS": str(after_spawn),
            "Observed_Monotonic_NS": str(now),
            "Monotonic_Clock_Source": "Python time.monotonic_ns (CLOCK_MONOTONIC)",
            "PID_Start_Ticks_Source": "/proc/PID/stat field 22",
            "PID_Clock_Ticks_Per_Second": os.sysconf("SC_CLK_TCK"),
            "Provider_Policy_Digest": manifest["Provider_Policy_Digest"], **witness})
        return child.wait()
    finally:
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=2)


def run_managed(directory, digest):
    directory, manifest = read_manifest(directory, digest)
    bootstrap = process_identity(os.getpid())
    observed = scope_witness(manifest, bootstrap)
    fd = open_muse(manifest)
    try:
        gate = PrivateReleaseGate(directory, manifest, digest)
        try:
            write_witness(directory, "bootstrap-ready.json", {"Manifest_SHA256": digest,
                "Command_Id": manifest["Command_Id"], "Intent_Fingerprint": manifest["Intent_Fingerprint"],
                "Environment_Id": manifest["Environment_Id"], "Native_Project_Id": manifest["Native_Project_Id"],
                "Thread_Id": manifest["Thread_Id"], "Run_Id": manifest["Run_Id"], "Attempt_Id": manifest["Attempt_Id"],
                **bootstrap, **observed, **gate.socket_witness()})
            released = gate.wait()
        finally:
            gate.close()
        # Recheck exact scope and executable descriptor before invoking Muse.
        fresh = scope_witness(manifest, bootstrap)
        if process_identity(os.getpid()) != bootstrap or any(fresh[k] != observed[k] for k in ("Cgroup_Device", "Cgroup_Inode", "Cgroup_Memory_Max_Bytes")):
            fail("scope changed before provider spawn")
        return launch_fixed_muse(directory, manifest, fd, bootstrap, released)
    finally:
        os.close(fd)


def cancel(_signum, _frame):
    global CANCELLED
    CANCELLED = True
    raise Denied("bootstrap cancelled")


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, cancel)
    signal.signal(signal.SIGINT, cancel)
    try:
        if len(sys.argv) != 3:
            fail("exact private directory and manifest digest required")
        sys.exit(run_managed(sys.argv[1], sys.argv[2]))
    except (Denied, OSError, ValueError, KeyError) as error:
        print("managed Muse bootstrap denied: " + str(error), file=sys.stderr)
        sys.exit(42)
