#!/usr/bin/python3 -I
"""受限 SSH 发布入口。归档、目标路径和 GitHub 身份均由服务端验证。"""
import base64
import fcntl
import hashlib
import http.client
import io
import json
import os
import re
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from urllib.parse import urlsplit
from pathlib import Path

REPO = "SPCDTS/joule"
UNIT = "cua-directory-bridge.service"
ROOT = Path("/opt/cs-agent/cua")
FILES = {
    "reverse-mcp-bridge.cjs": ROOT / "reverse-mcp-bridge.cjs",
    UNIT: Path("/etc/systemd/system") / UNIT,
}
# Only these fixed, root-owned deployment files enter the transaction. Never archive
# site configuration, pairing keys, ledgers, grants, or spent-use markers.
ROUTE = "android-route.caddy"
ENV = "android-managed.env"
SITE = Path("/etc/cs-agent/cua/android.json")
SOCKET = Path("/run/cs-agent-cua/cua.sock")
PORT = 18876
FILES.update({ROUTE: ROOT / ROUTE, ENV: ROOT / ENV})
SOURCES = {UNIT: "deploy/cua/" + UNIT, ROUTE: "deploy/android/Caddyfile.inc",
           ENV: "deploy/cua/ci/" + ENV}
OPTIONAL = {ROUTE, ENV}
OFF = b"# Android disabled on this host.\n"
LIMIT = 8 * 1024 * 1024
READY = Path("/run/cs-agent-cua-bridge/connected")


def github(endpoint):
    url = f"https://api.github.com/repos/{REPO}/{endpoint}"
    with urllib.request.urlopen(url, timeout=10) as response:
        return json.load(response)


def verified_archive(artifact_id, data):
    if not 0 < len(data) <= LIMIT:
        raise ValueError("invalid archive size")
    artifact = github(f"actions/artifacts/{artifact_id}")
    origin = artifact["workflow_run"]
    run = github(f"actions/runs/{int(origin['id'])}")
    head = github("git/ref/heads/main")["object"]["sha"]
    if (artifact["expired"] or artifact["digest"] != "sha256:" + hashlib.sha256(data).hexdigest()
            or not re.fullmatch(r"cua-vps-" + str(run["id"]) + r"-[1-9][0-9]*", artifact["name"])
            or run["path"] != ".github/workflows/ci.yml" or run["event"] not in ("push", "workflow_dispatch")
            or run["head_branch"] != "main" or run["head_repository"]["full_name"].lower() != REPO.lower()
            or run["head_sha"] != head or origin["head_sha"] != head):
        raise ValueError("artifact does not match the trusted main workflow")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        items = archive.infolist()
        if (sorted(item.filename for item in items) != sorted(FILES)
                or sum(item.file_size for item in items) > LIMIT
                or any(not 0 < item.file_size <= LIMIT for item in items)):
            raise ValueError("unexpected archive contents")
        files = {item.filename: archive.read(item) for item in items}
    # systemd 以 root 解释 unit，额外比对已合并源码，构建工具只能提供桥程序。
    for name, path in SOURCES.items():
        source = github(f"contents/{path}?ref={head}")
        if source["encoding"] != "base64" or base64.b64decode(source["content"]) != files[name]:
            raise ValueError("deployment configuration does not match main")
    return head, files


def replace(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        name = Path(tmp.name)
        try:
            tmp.write(data)
            tmp.flush()
            os.fchmod(tmp.fileno(), 0o644)
            os.fsync(tmp.fileno())
            os.replace(name, path)
            directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            name.unlink(missing_ok=True)


def systemctl(*args):
    return subprocess.check_output(["systemctl", *args], text=True, timeout=40).strip()


def connected(pid):
    check = subprocess.run(["runuser", "-u", "cua-directory", "--", "grep", "-Fxq", "--", pid, str(READY)],
                           stderr=subprocess.DEVNULL, timeout=2)
    return pid != "0" and check.returncode == 0


def verify_android_listener(pid):
    # A competing process on the same port must not make a disabled/broken driver green.
    with open("/proc/net/tcp") as sockets:
        inodes = {row[9] for line in sockets.readlines()[1:] if (row := line.split())
                  and row[1] == f"0100007F:{PORT:04X}" and row[3] == "0A"}
    owned = set()
    for fd in Path(f"/proc/{int(pid)}/fd").iterdir():
        try:
            owned.add(os.readlink(fd))
        except FileNotFoundError:
            continue
    if not any(f"socket:[{inode}]" in owned for inode in inodes):
        raise RuntimeError("Android listener not owned by connected bridge")
def android_health(pid):
    verify_android_listener(pid)
    site = json.loads(SITE.read_bytes())
    url = urlsplit(site["relay"])
    if (url.scheme != "wss" or not url.hostname or url.username or url.password or
            url.path != "/relay/v1/connect" or url.query or url.fragment or site.get("port", PORT) != PORT):
        raise ValueError("invalid managed Android relay")
    # Test the real shared TLS site via loopback; never enroll, sign, consume a grant,
    # use a device key, or depend on any phone being online. A plain GET reaches
    # the Android HTTP server (404), with the response header added only by its proxy.
    with socket.create_connection(("127.0.0.1", url.port or 443), timeout=3) as sock:
        with ssl.create_default_context().wrap_socket(sock, server_hostname=url.hostname) as tls:
            tls.sendall((f"GET {url.path} HTTP/1.1\r\nHost: {url.netloc}\r\n"
                         "Upgrade: websocket\r\nSec-WebSocket-Protocol: joule-android-v1\r\n"
                         "Connection: close\r\n\r\n").encode("ascii"))
            with http.client.HTTPResponse(tls) as response:
                response.begin()
                if response.status != 404 or response.getheader("X-Joule-Android-Route") != "worker-caps-v1":
                    raise RuntimeError("Android TLS route did not reach driver")


def healthy(expect_connection):
    invocation = systemctl("show", "-p", "InvocationID", "--value", UNIT)
    if not re.fullmatch(r"[0-9a-f]{32}", invocation):
        raise RuntimeError("bridge has no running invocation")
    for _ in range(30):
        for unit in (UNIT, "cua-directory.service"):
            systemctl("is-active", "--quiet", unit)
        if (systemctl("show", "-p", "InvocationID", "--value", UNIT) != invocation
                or not SOCKET.is_socket()):
            raise RuntimeError("bridge restarted or directory socket unavailable")
        if not expect_connection:
            return
        pid = systemctl("show", "-p", "MainPID", "--value", UNIT)
        if connected(pid):
            if FILES[ROUTE].exists() and FILES[ROUTE].read_bytes() != OFF:
                android_health(pid)
            return
        time.sleep(2)
    raise RuntimeError("bridge did not connect to the Worker")


def restart():
    systemctl("daemon-reload")
    systemctl("restart", UNIT)


def site_matches(environment):
    # Exact, locally pinned authority contract. Never restart an old permission
    # implementation against a newly selected authority model after rollback.
    if not SITE.exists():
        return False
    try:
        site = json.loads(SITE.read_bytes())
    except (ValueError, OSError):
        return False
    profile = site.get("releaseProfile") if isinstance(site, dict) else None
    return (profile == "worker-caps-v1" and "policyFile" not in site
            and [line for line in environment.splitlines() if line.startswith(b"# profile=")] == [b"# profile=worker-caps-v1"])


def site_stamp():
    return b"# site-sha256=" + hashlib.sha256(SITE.read_bytes()).hexdigest().encode()


def install(head, files):
    # The site-specific opt-in lives outside the artifact and rollback directory.
    files = dict(files)
    if SITE.exists() and not site_matches(files[ENV]):
        # Recover pending deployment FIRST (below), then reject an incompatible candidate.
        incompatible = True
    else:
        incompatible = False
    if not SITE.exists() or incompatible:
        files[ENV] = b"CUA_ANDROID_CONFIG=\n"
        files[ROUTE] = OFF
    else:
        # A change to site-local settings must restart the driver, even on the same
        # code revision. Keep only the digest, never a snapshot of those settings.
        files[ENV] = files[ENV].rstrip(b"\n") + b"\n" + site_stamp() + b"\n"
    stamp = ROOT / ".ci-release"
    backup = ROOT / ".ci-rollback"
    pending = backup / "pending"
    backup.mkdir(mode=0o700, exist_ok=True)

    def route_active():
        return FILES[ROUTE].exists() and FILES[ROUTE].read_bytes() != OFF

    def restore():
        # Includes pending journals made by the pre-Android (two-file) receiver.
        reload_flag = backup / "reload-caddy"
        reload_route = route_active() or (reload_flag.exists() and reload_flag.read_bytes() == b"1")
        prior_env = backup / ENV
        old_env = prior_env.read_bytes() if prior_env.exists() else b""
        disable = incompatible or not (site_matches(old_env) and site_stamp() in old_env.splitlines())
        for name, path in FILES.items():
            saved = backup / name
            value = saved.read_bytes() if saved.exists() else None
            if name in OPTIONAL and not value:
                path.unlink(missing_ok=True)
            elif disable and name in OPTIONAL:
                replace(path, OFF if name == ROUTE else b"CUA_ANDROID_CONFIG=\n")
            elif value is None:
                raise RuntimeError("incomplete release journal")
            else:
                replace(path, value)
        previous_stamp = (backup / "release").read_bytes()
        restart()
        if reload_route or route_active():
            systemctl("reload", "caddy.service")
        healthy(True)
        if previous_stamp:
            replace(stamp, previous_stamp)
        else:
            stamp.unlink(missing_ok=True)
        pending.unlink()
        print("Previous bridge restored.", file=sys.stderr)

    if pending.exists():
        restore()
    if incompatible:
        raise ValueError("Android site profile does not match this release")
    previous = {name: (b"" if name in OPTIONAL and not path.exists() else path.read_bytes())
                for name, path in FILES.items()}
    if files[ROUTE] != OFF and route_active() and not site_matches(previous[ENV]):
        raise ValueError("disable previous Android profile and verify desktop before switching authority")
    previous_stamp = stamp.read_bytes() if stamp.exists() else b""
    if previous == files and previous_stamp:
        healthy(True)
        replace(stamp, (head + "\n").encode())
        return
    for name, content in previous.items():
        replace(backup / name, content)
    # Durable intent: after interruption, the running Caddy config can differ
    # from both the file on disk and the currently requested site mode.
    reload_route = files[ROUTE] != OFF or previous[ROUTE] not in (b"", OFF)
    replace(backup / "reload-caddy", b"1" if reload_route else b"0")
    replace(backup / "release", previous_stamp)
    replace(pending, b"1")
    try:
        for name, path in FILES.items():
            if files[name] != previous[name]:
                replace(path, files[name])
        if files[ROUTE] != previous[ROUTE] and (route_active() or previous[ROUTE] not in (b"", OFF)):
            systemctl("reload", "caddy.service")
        restart()
        healthy(True)
        replace(stamp, (head + "\n").encode())
        pending.unlink()
    except Exception:
        restore()
        raise


def main():
    signal.alarm(45)
    command = sys.stdin.buffer.readline(64).decode("ascii").removesuffix("\n")
    if command == "probe":
        print("OK cua-vps-deploy v1")
        return
    match = re.fullmatch(r"deploy ([1-9][0-9]{0,19})", command)
    if not match:
        raise ValueError("expected a GitHub artifact ID")
    data = sys.stdin.buffer.read(LIMIT + 1)
    with (ROOT / ".ci-deploy.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        head, files = verified_archive(match[1], data)
        signal.alarm(0)
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        install(head, files)
        print(f"OK Cua bridge ready at {head}")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        sys.exit(f"Cua deployment failed: {error}")
