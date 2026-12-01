"""Local-only release exercise. Real receiver, packaged bridge, TLS proxy and sockets.
Only the service manager, Worker and desktop relay peers are test doubles.
"""
import json
import os
import socket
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
    used = state / "used"
    used.mkdir(mode=0o700)
    policy = d / "policy.json"
    policy.write_text("{}")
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
    worker, desktop = json.loads(peer.stdout.readline())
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
        assert peer.stdout.readline().strip()=="ok"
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
            if paths[receive.ENV].exists() and good[receive.ENV] in paths[receive.ENV].read_bytes():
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
    receive.install("desktop",good)
    probe("desktop"); probe("off")
    print("desktop-only release: existing WSS join verified; Android unavailable",flush=True)
    site.write_text(json.dumps(dict(releaseProfile="native-v1",state=str(state),policyFile=str(policy),relay=f"wss://127.0.0.1:{pub}/relay/v1/connect",space="android:fixture")))
    receive.install("both",good)
    probe("desktop"); probe("android")
    print("updated release: desktop WSS echo + Ed25519 Android signed ready via shared TLS",flush=True)
    installed = {n:f.read_bytes() for n,f in paths.items()}
    before = (state/"binding.json").read_bytes()
    # Simulate an operator revocation and an already-consumed authorization after promotion.
    policy.write_text('{"revoked":true}')
    (used/"spent").write_text("already consumed")
    bad = dict(good)
    bad["reverse-mcp-bridge.cjs"] = b"delete process.env.CUA_ANDROID_CONFIG;\n" + good["reverse-mcp-bridge.cjs"]
    try:
        receive.install("broken",bad)
    except RuntimeError as err:
        if "listener not owned" not in str(err):
            raise
    else:
        raise AssertionError("broken optional driver passed deployment health")
    assert (root/".ci-release").read_text()=="both\n"
    assert not (root/".ci-rollback/pending").exists()
    assert all(f.read_bytes()==installed[n] for n,f in paths.items())
    assert before==(state/"binding.json").read_bytes() and (used/"spent").read_text()=="already consumed"
    assert policy.read_text()=='{"revoked":true}'
    probe("desktop"); probe("android")
    print("automatic rollback: previous bridge restored; both handshakes verified; external binding/revocation/spent marker unchanged")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp, ExitStack() as stack:
        exercise(Path(temp),stack)
