# 原生 Container 执行命令，官方 Files 通过同版本 sandbox-shim 操作文件。
FROM node:24-trixie-slim
COPY --from=docker.io/cloudflare/sandbox:1.0.3 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
COPY --from=ghcr.io/astral-sh/uv:0.6.14 /uv /usr/local/bin/uv
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git python3 fonts-wqy-microhei \
 && rm -rf /var/lib/apt/lists/* \
 && uv pip install --system --break-system-packages --no-cache httpx beautifulsoup4 lxml pypdf openpyxl pillow pyyaml \
 && usermod --login sandbox --home /home/sandbox --move-home --shell /bin/bash node \
 && groupmod --new-name sandbox node \
 && mkdir -p /scratch /out /opt/skill-state /opt/skill-out && chown -R sandbox:sandbox /scratch /out /opt/skill-state /opt/skill-out
COPY --chmod=0644 runtime.mjs workspace.mjs /opt/sandbox/
WORKDIR /scratch
CMD ["sleep", "infinity"]
