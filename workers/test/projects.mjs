// 不依赖 cloudflare:test / workerd 运行时的纯逻辑单测划入轻量 node 项目，加快反馈。
export const NODE_TESTS = [
  "test/admin-sync.test.ts",
  "test/chat-navigation-layout.test.ts",
  "test/events-model.test.ts",
  "test/github-logic.test.ts",
  "test/layerfs-gateway.test.ts",
  "test/mcp-logic.test.ts",
  "test/memory-search.test.ts",
  "test/policy-logic.test.ts",
  "test/sandbox-lifecycle.test.ts",
  "test/shared-logic.test.ts",
  "test/skill-runtime-manifest.test.ts",
  "test/subagent-watch.test.ts",
  "test/tail-consumer.test.ts",
  "test/web-tools.test.ts",
];

// 直接测试 ThreadDO 等模块而未显式 import cloudflare:test，但会间接触发 cloudflare:workers 运行时解析的测试（当前已全部归并至显式导入 cloudflare:test 的域测试文件）。
export const WORKERS_RUNTIME_ONLY = [];
