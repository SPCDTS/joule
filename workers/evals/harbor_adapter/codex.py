"""复用 Harbor 原生 Codex 适配器，可选地离线安装固定版本的官方 Linux 包。"""
import os
from pathlib import Path

from harbor.agents.installed.codex import Codex


class NativeCodex(Codex):
    async def install(self, environment):
        package = os.getenv("HARBOR_CODEX_LINUX_PACKAGE")
        if not package:
            await super().install(environment)
            return
        await environment.upload_file(Path(package).resolve(strict=True), "/tmp/harbor-codex.tgz")
        await self.exec_as_root(environment, command="""
            set -eu
            mkdir -p /opt/harbor-codex
            tar -xzf /tmp/harbor-codex.tgz -C /opt/harbor-codex
            rm /tmp/harbor-codex.tgz
            for target in /opt/harbor-codex/package/vendor/*; do
              ln -sf "$target/bin/codex" /usr/local/bin/codex
              ln -sf "$target/codex-path/rg" /usr/local/bin/rg
            done
            codex --version
        """)
