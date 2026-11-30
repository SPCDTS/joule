"""将每次 Harbor trial 的题面和容器连接到独立的 Joule workerd 实例。"""

import asyncio
import base64
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
import secrets
import shlex
import signal
import tempfile

from aiohttp import web
from harbor.agents.base import BaseAgent

WORKERS = Path(__file__).resolve().parents[2]
MAX_FILE = 10 * 1024 * 1024


async def checked(env, command):
    result = await env.exec(command)
    if result.return_code:
        raise RuntimeError("Harbor 容器操作失败")
    return (result.stdout or "").strip()


async def read_file(env, path):
    # 通过容器内的进程读取符号链接的目标，宿主仅接收 stdout。
    result = await env.exec(f"test -f {path} && wc -c < {path}")
    if result.return_code:
        raise ValueError("not_found")
    if int(result.stdout.strip()) > MAX_FILE:
        raise ValueError("too_large")
    raw = base64.b64decode(await checked(env, f"head -c {MAX_FILE + 1} -- {path} | base64"))
    if len(raw) > MAX_FILE:
        raise ValueError("too_large")
    return raw


async def write_file(env, path, data, create_only=False):
    if len(data) > MAX_FILE:
        raise ValueError("too_large")
    with tempfile.TemporaryDirectory() as directory:
        source = Path(directory) / "content"
        source.write_bytes(data)
        target = "/tmp/joule-upload-" + secrets.token_hex(16)
        await env.upload_file(source, target)
        try:
            guard = "set -C; " if create_only else ""
            await checked(env, f'mkdir -p -- "$(dirname -- {path})" && ({guard}cat {target} > {path})')
        finally:
            await env.exec(f"rm -f {target}")


def apply_edits(data, edits):
    text = data.decode("utf-8")
    spans = []
    for edit in edits:
        old = edit["oldText"]
        at = text.find(old)
        if not old or at < 0:
            raise ValueError("edit_not_found")
        if text.find(old, at + 1) >= 0:
            raise ValueError("edit_ambiguous")
        spans.append((at, at + len(old), edit["newText"]))
    spans.sort()
    if any(a[1] > b[0] for a, b in zip(spans, spans[1:])):
        raise ValueError("edit_overlap")
    for start, end, replacement in reversed(spans):
        text = text[:start] + replacement + text[end:]
    return text.encode()


async def operate(env, op):
    kind = op["kind"]
    if kind == "exec":
        seconds = max(1, min(120, (op.get("timeoutMs", 60_000) + 999) // 1000))
        # 使用题目自身的 shell，输出上限与 Joule 的 bash 工具一致。
        command = "timeout -k 2s " + str(seconds) + "s bash -c " + shlex.quote(op["command"])
        # 在容器端截断输出，stdout 头一行由包装层记录原始字节数。
        wrapped = (
            """d=$(mktemp -d) || exit 1; trap 'rm -rf "$d"' EXIT; """
            + command + ' >"$d/out" 2>"$d/err"; rc=$?; '
            + 'wc -c < "$d/out"; wc -c < "$d/err"; '
            + 'tail -c 65536 "$d/out"; tail -c 65536 "$d/err" >&2; exit "$rc"'
        )
        result = await env.exec(wrapped, cwd=op.get("cwd") or "/work", timeout_sec=seconds + 10)
        out_size, err_size, stdout = (result.stdout or "").split("\n", 2)
        return dict(stdout=stdout, stderr=result.stderr or "", code=result.return_code,
                    timedOut=result.return_code == 124, truncated=max(int(out_size), int(err_size)) > 65536)

    path = shlex.quote(op["path"])
    if kind == "read":
        return base64.b64encode(await read_file(env, path)).decode()
    if kind in ("write", "writeBytes"):
        data = op["text"].encode() if kind == "write" else base64.b64decode(op["data"], validate=True)
        await write_file(env, path, data, op.get("createOnly", False))
        return {"bytes": len(data)}
    if kind == "edit":
        data = apply_edits(await read_file(env, path), op["edits"])
        await write_file(env, path, data)
        return {"replaced": len(op["edits"])}
    if kind in ("mkdir", "remove"):
        await checked(env, ("mkdir -p -- " if kind == "mkdir" else "rm -rf -- ") + path)
        return {"done": True}
    raise ValueError("invalid_request")


@asynccontextmanager
async def bridge(environment):
    path = "/" + secrets.token_urlsafe(32)
    lock = asyncio.Lock()

    async def handle(request):
        op = await request.json()
        try:
            async with lock:
                return web.json_response({"result": await operate(environment, op)})
        except ValueError as error:
            return web.json_response({"error": str(error)})

    app = web.Application(client_max_size=16 * 1024 * 1024)
    app.router.add_post(path, handle)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    try:
        await web.TCPSite(runner, "127.0.0.1", 0).start()
        yield f"http://127.0.0.1:{runner.addresses[0][1]}{path}"
    finally:
        await runner.cleanup()


class Joule(BaseAgent):
    @staticmethod
    def name():
        return "joule"

    def version(self):
        return "1"

    async def setup(self, environment):
        # Joule 默认工具路径 /work 映射到官方题目镜像的 WORKDIR。
        await checked(environment, 'test "$(pwd -P)" = /work || { if test -e /work; then test /work -ef .; else ln -s "$(pwd -P)" /work; fi; }')

    async def run(self, instruction, environment, context):
        model = (self.model_name or "").removeprefix("openai/")
        if not model:
            raise ValueError("请显式选择订阅模型")
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        snapshot = (self.logs_dir / "joule.json").resolve()
        async with bridge(environment) as endpoint:
            variables = {k: os.environ[k] for k in ("HOME", "PATH", "CODEX_HOME", "TMPDIR") if k in os.environ}
            variables.update(EVAL_CASE="harbor", EVAL_PROFILE="codex", EVAL_MODEL=model,
                             EVAL_MAX_CALLS="64", EVAL_RAW=str(snapshot), EVAL_HARBOR_PROMPT=instruction,
                             EVAL_HARBOR_BRIDGE=endpoint)
            with (self.logs_dir / "workerd.log").open("wb") as log:
                proc = await asyncio.create_subprocess_exec(
                    "node", "node_modules/vitest/vitest.mjs", "run", "--config", "evals/vitest.config.mts",
                    cwd=WORKERS, env=variables, stdout=log, stderr=log, start_new_session=True)
                try:
                    if await proc.wait():
                        raise RuntimeError("Joule 运行中断，参见 workerd.log")
                finally:
                    if proc.returncode is None:
                        os.killpg(proc.pid, signal.SIGKILL)
                        await proc.wait()
        raw = json.loads(snapshot.read_text())
        if raw["execution"] != "complete" or not raw["gatewayCalls"] or raw["commands"] != [202]:
            raise RuntimeError(f"Joule 执行未完成 ({raw['execution']}, {raw['diagnostic']})")
        observations = {row["id"]: row for trace in raw["traces"] for row in trace["observations"]
                        if row["kind"] == "model"}
        for field, target in (("input", "n_input_tokens"), ("cached", "n_cache_tokens"), ("output", "n_output_tokens")):
            counts = [row.get(field) for row in observations.values()]
            if counts and all(isinstance(n, int) for n in counts):
                setattr(context, target, sum(counts))
