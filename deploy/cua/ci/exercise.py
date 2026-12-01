"""Local-only release exercise. Real receiver, packaged bridge, TLS proxy and sockets.
Only the service manager, Worker and desktop relay peers are test doubles.
"""
import json
import os
import socket
import selectors
import sys
import subprocess
import tempfile
import time
import uuid
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

import receive

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
NODE = ["node", str(HERE / "release-peer.mjs")]
TOKEN = "rc3-public-loopback-test-value-only"


def free():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def stop(p):
    if p and p.poll() is None:
        p.terminate()
        try:
            p.wait(2)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()


def exercise(d, stack):
    root = d / "release"
    state = d / "state"
    root.mkdir()
    state.mkdir(mode=0o700)
    site = d / "android.json"
    ready = d / "connected"
    paths = {name: root / name for name in receive.FILES}
    for key, value in dict(ROOT=root, FILES=paths, SITE=site, SOCKET=d/"cua.sock", READY=ready).items():
        stack.enter_context(patch.object(receive, key, value))
    stage = d / "stage"
    stage.mkdir()
    subprocess.run(["sh", str(HERE/"stage.sh"), str(stage)], cwd=REPO, check=True)
    good = {f.name:f.read_bytes() for f in stage.iterdir()}
    assert good.keys() == paths.keys()
    for name in set(paths) - receive.OPTIONAL:  # existing desktop-only installation
        paths[name].write_bytes(good[name])
    subprocess.run(["openssl","req","-x509","-newkey","rsa:2048","-nodes","-days","1",
                    "-subj","/CN=localhost","-addext","subjectAltName=IP:127.0.0.1",
                    "-keyout",str(d/"site.key"),"-out",str(d/"site.pem")],check=True,stderr=subprocess.DEVNULL)
    stack.enter_context(patch.dict(os.environ, {"SSL_CERT_FILE":str(d/"site.pem")}))
    peer = subprocess.Popen([*NODE,"serve",str(d)],stdout=subprocess.PIPE,stdin=subprocess.PIPE,text=True)
    stack.callback(stop,peer)
    def response(label):
        with selectors.DefaultSelector() as sel:
            sel.register(peer.stdout,selectors.EVENT_READ)
            if not sel.select(10):
                raise TimeoutError("loopback peer stalled: "+label)
            line=peer.stdout.readline().strip()
            if not line:
                raise RuntimeError("loopback peer exited: "+label)
            return line
    worker, desktop = json.loads(response("startup"))

    pub, admin = free(), free()
    config = d / "Caddyfile"
    snippet = (HERE.parent/"Caddyfile").read_text().split("(join) {",1)[1].split("\n}\n",1)[0]
    config.write_text(f"""{{
 admin 127.0.0.1:{admin}
 auto_https off
 grace_period 1s
}}
(join) {{{snippet}
}}
https://127.0.0.1:{pub} {{
 bind 127.0.0.1
 tls {d}/site.pem {d}/site.key
 import {root}/android-route*.caddy
 import join desktop {desktop}
 handle {{
  respond 404
 }}
}}
""")
    cmd = os.environ.get("CADDY_BIN","caddy")
    caddy_env = {**os.environ,"XDG_CONFIG_HOME":str(d),"XDG_DATA_HOME":str(d)}
    def caddy(action):
        args = [cmd,action,"--config",str(config),"--adapter","caddyfile"]
        if action == "reload":
            subprocess.run(args+["--address",f"127.0.0.1:{admin}"],env=caddy_env,check=True,stderr=subprocess.DEVNULL,timeout=8)
        else:
            proc = subprocess.Popen(args,env=caddy_env,stderr=subprocess.DEVNULL)
            stack.callback(stop,proc)
            for _ in range(150):
                if proc.poll() is not None:
                    raise RuntimeError("fixture Caddy exited")
                try:
                    with socket.create_connection(("127.0.0.1",admin),timeout=.1):
                        return
                except OSError:
                    time.sleep(.03)
            raise RuntimeError("Caddy did not start")
    caddy("run")
    def probe(which):
        peer.stdin.write(f"{which} {pub}\n")
        peer.stdin.flush()
        assert response(which)=="ok"
    proc, invocation = None, None
    stack.callback(lambda: stop(proc))
    def systemctl(*a):
        nonlocal proc, invocation
        if a == ("reload","caddy.service"):
            return caddy("reload")
        if a == ("daemon-reload",):
            return
        if a == ("restart",receive.UNIT):
            stop(proc)
            env = dict(PATH=os.environ["PATH"],HOME=str(d),RUNTIME_DIRECTORY=str(d),
                       NODE_EXTRA_CA_CERTS=str(d/"site.pem"),CUA_SOCKET_PATH=str(d/"cua.sock"),
                       REVERSE_MCP_URL=f"wss://127.0.0.1:{worker}/mcp/reverse/cua",REVERSE_MCP_TOKEN=TOKEN)
            if paths[receive.ENV].exists() and b"CUA_ANDROID_CONFIG=/etc/cs-agent/cua/android.json" in paths[receive.ENV].read_bytes().splitlines():
                env["CUA_ANDROID_CONFIG"] = str(site)
            invocation = uuid.uuid4().hex
            proc = subprocess.Popen(["node",str(paths["reverse-mcp-bridge.cjs"])],env=env)
            return
        if a == ("is-active","--quiet","cua-directory.service"):
            assert peer.poll() is None
        elif a == ("is-active","--quiet",receive.UNIT):
            assert proc.poll() is None
        elif a == ("show","-p","InvocationID","--value",receive.UNIT):
            return invocation
        elif a == ("show","-p","MainPID","--value",receive.UNIT):
            return str(proc.pid)
        else:
            raise AssertionError(a)
    stack.enter_context(patch.object(receive,"systemctl",systemctl))
    def connected(pid):
        for _ in range(120):
            if ready.exists() and ready.read_text()==pid:
                return True
            if proc.poll() is not None:
                raise RuntimeError("fixture bridge exited")
            time.sleep(.03)
        return False
    stack.enter_context(patch.object(receive,"connected",connected))
    if sys.platform=="darwin":
        # Production uses Linux /proc. On macOS verify the same listener against the actual PID;
        # do not stub TLS health, Caddy reload, file installation or service restart.
        def listener(pid):
            check=subprocess.run(["/usr/sbin/lsof","-nP","-a","-p",pid,"-iTCP@127.0.0.1:"+str(receive.PORT),"-sTCP:LISTEN","-Fn"],capture_output=True,text=True,timeout=3)
            if "n127.0.0.1:"+str(receive.PORT) not in check.stdout.splitlines():
                raise RuntimeError("Android listener not owned by connected bridge")
        stack.enter_context(patch.object(receive,"verify_android_listener",listener))
    origin=dict(state=str(state),relay=f"wss://127.0.0.1:{pub}/relay/v1/connect",space="android:fixture")
    legacy={**good,**{n:good[n].replace(b"worker-caps-v1",b"native-v1") for n in receive.OPTIONAL}}
    legacy_bin=os.environ.get("RC3_LEGACY_BRIDGE")
    if legacy_bin:
        # Optional previously-frozen real bridge. Use an EMPTY historical policy only to
        # start the legacy binary. Never use it to simulate a grant or post-update revocation.
        legacy["reverse-mcp-bridge.cjs"]=Path(legacy_bin).read_bytes()
        policy=d/"disabled-historical-policy.json";policy.write_text("{}")
        site.write_text(json.dumps(dict(**origin,releaseProfile="native-v1",policyFile=str(policy))))
        for n,f in paths.items():f.write_bytes(legacy[n])
        caddy("reload");receive.restart();assert connected(str(proc.pid))
        probe("desktop");probe("android")
        try:receive.install("premature",good)
        except ValueError as err:assert "profile" in str(err)
        else:raise AssertionError("mismatched authority installed")
        probe("android")
        site.unlink()
        receive.install("quiesced",legacy)
        probe("off");probe("desktop")
        print("historical bridge: mismatch refused without changing running service; controlled disable verified Android 404 + desktop WSS",flush=True)
    receive.install("desktop",good)
    probe("desktop");probe("off")
    print("desktop-only default: WSS echo + Android 404",flush=True)
    site.write_text(json.dumps(dict(**origin,releaseProfile="worker-caps-v1")))
    receive.install("both",good)
    probe("desktop");probe("android");probe("authorize")
    print("signed handshake separate from ThreadMcp/CuaGrants check: ungranted zero; exactly one authorized dispatch; replay and revoked snapshot zero",flush=True)
    installed={n:f.read_bytes() for n,f in paths.items()}
    def ledger():
        return {f.relative_to(state):f.read_bytes() for f in state.rglob("*") if f.is_file()} | {
          "markers":sorted(str(p.relative_to(state)) for p in (state/"online-claims").glob("*/*"))}
    before=ledger()
    assert len(before["markers"])==1
    bad=dict(good)
    bad["reverse-mcp-bridge.cjs"]=b"delete process.env.CUA_ANDROID_CONFIG;\n"+good["reverse-mcp-bridge.cjs"]
    try:receive.install("broken",bad)
    except RuntimeError as err:
        if "listener not owned" not in str(err):raise
    else:raise AssertionError("broken optional driver passed deployment health")
    assert (root/".ci-release").read_text()=="both\n" and not (root/".ci-rollback/pending").exists()
    assert all(f.read_bytes()==installed[n] for n,f in paths.items()) and ledger()==before
    probe("desktop");probe("android");probe("revoked");assert ledger()==before
    print("failed candidate rolled back: both handshakes; real original subject and retired grant_id denied, zero new wire/device calls; binding/clock/spent bytes unchanged",flush=True)
    # A site edit invalidates the saved opt-in even when the executable/profile is
    # otherwise unchanged. Failing this candidate must restore only desktop.
    site.write_text(json.dumps(dict(**origin,releaseProfile="worker-caps-v1",maxDevices=2)))
    try:receive.install("broken-new-site",bad)
    except RuntimeError as err:assert "listener not owned" in str(err)
    else:raise AssertionError("bad changed-site candidate passed")
    assert paths[receive.ROUTE].read_bytes()==receive.OFF
    assert paths[receive.ENV].read_bytes()==b"CUA_ANDROID_CONFIG=\n"
    assert paths["reverse-mcp-bridge.cjs"].read_bytes()==installed["reverse-mcp-bridge.cjs"]
    assert (root/".ci-release").read_text()=="both\n"
    probe("off");probe("desktop");assert ledger()==before
    print("incompatible site rollback: actual previous executable with Android explicitly OFF; desktop WSS recovered; ledger unchanged",flush=True)
    # An incompatible downgrade must not reactivate native-v1, even via a pending journal.
    try:receive.install("unsafe-downgrade",legacy)
    except ValueError as err:assert "profile" in str(err)
    else:raise AssertionError("incompatible downgrade accepted")
    site.unlink();receive.install("desktop-downgrade",legacy)
    probe("off");probe("desktop");assert ledger()==before
    print("downgrade: only desktop restored, Android 404, no authorization/binding/ledger restoration",flush=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp, ExitStack() as stack:
        exercise(Path(temp),stack)
