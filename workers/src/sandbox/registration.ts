import { EXEC_MAX_TIMEOUT_MS, OUT_ROOT, SCRATCH_ROOT, WORK_ROOT } from "./client";

export const CLOUDFLARE_INSTRUCTIONS =
  `沙箱工具 read / write / edit / bash 仅经 Code Mode 的 await tools.<名称>(参数) 调用，默认作用于本会话轻量 Debian 沙箱（256MiB 内存，内置 python3/uv 及 httpx/bs4/lxml/pypdf/openpyxl/pillow/pyyaml、node、git、curl、中文字体；单命令最长 ${EXEC_MAX_TIMEOUT_MS / 1000} 秒，不起常驻服务或装大包；指定其他已授权资源传 sandboxId）。` +
  `若已接入并在线自有 Cua 设备，大仓库克隆与完整开发、重型 pip/npm 依赖、大文件及长耗时任务优先派往 Cua 设备，不在云端沙箱硬跑。\n` +
  `容器空闲 3 分钟停机；路径契约（禁止经软链逃逸）：\n` +
  `- ${SCRATCH_ROOT}（默认 cwd）：任务工作台，停机后自动恢复，空闲 48 小时清空，遵循 .gitignore（不入快照缓存含 .git/node_modules/__pycache__/.venv 等）。临时源码审查、下载与多轮草稿放这里。\n` +
  `- ${WORK_ROOT}：显式持久区（单文件≤10MiB、新增总量上限 10MiB，禁符号链接与 .env/私钥/SQLite 明文凭据）。只放需跨周保留的精简源码与 Skill 草稿；owner 私聊可用 read({workspace:"group:群号",path:"/work/..."}) 零唤醒只读群文件（群不可跨群）。\n` +
  `- ${OUT_ROOT}：交付物出口；bash 正常退出后自动将其中文件转存 7 天 r2://.tmp/... 并清空，返回的 r2:// 引用可直接传 send_file({path})（最多 10 文件 / 总计 20MiB）。\n` +
  `- /tmp：纯临时缓存与含软链目录（UV_CACHE_DIR 默认在此），停机即丢。\n` +
  `Code Mode 无内置 fetch/fs，请写脚本经 bash 执行。read 返回 {kind:"text",text} 或 {kind:"image",image}，分别用 text(result.text) / image(result.image) 输出；r2_write({key,content}) 保存文本或传 /work path 上传，r2_read({key}) 读取，传 path 才复制到 /work，send_file({path,sandboxId?}) 发送。遇到 workspace_quota / workspace_sensitive_file / persistence_failed / operation_unknown 时容器已重置回滚、未提交变更已丢弃，不可宣称成功或盲目重跑有副作用命令。`;

export const CLOUDFLARE_RESOURCE_INSTRUCTIONS =
  " 用 sandbox_list 查看可用工作区；主人可用 sandbox_create 创建空工作区或传 sourceId 复制已存 /work 源码（不含缓存、/scratch 与进程）。";

export const CLOUDFLARE_DELEGATED_INSTRUCTIONS =
  `沙箱工具仅经 Code Mode 调用，目录契约如下（路由至父 agent 分配的资源 ID，先核对是否共享；256MiB 轻量沙箱，单条命令最长 ${EXEC_MAX_TIMEOUT_MS / 1000} 秒，勿安装大型工具链如 typescript/@types 或克隆整库，超时应拆步或改轻量检查，不反复重跑）：` +
  `${SCRATCH_ROOT} 为默认工作台（停机恢复、48h 过期）；${WORK_ROOT} 仅存精简长期源码（单文件≤10MiB、新增≤10MiB，禁软链与 .env/私钥/SQLite）；${OUT_ROOT} 产物在 bash 正常退出后自动转存 7 天 r2://.tmp/...；临时缓存与大下载放 /tmp。` +
  `read 返回 {kind:"text",text} 或 {kind:"image",image}，用 text(result.text) / image(result.image) 输出；write / edit / bash 完成后自动持久化，持久化失败或未知时容器已重置回滚，不得宣称已保存或盲目重跑。` +
  `r2_write({key,content}) 可独立保存文本或用 /work path 上传；r2_read({key,path}) 复制到 /work。汇报产物时附上 sandboxId 与路径或 r2:// 引用。`;
