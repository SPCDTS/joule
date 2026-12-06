# 早报技能发布与订阅源恢复

## 技能发布

技能修改先保存到 `/scratch` 工作台目录，再检查目录摘要并发布：

```javascript
const check = await tools.skill_inspect({ path: "/scratch/cs2-news-brief" });
text(await tools.skill_publish({
  path: "/scratch/cs2-news-brief",
  packageHash: check.packageHash,
  expectedRevision: check.expectedRevision,
}));
```

`skill_inspect` 返回结构化结果，可在同一 Code Mode 脚本内直接使用版本字段。发布按技能目录内容哈希（`packageHash`）及 Registry 版本比较，冲突时重新检查，不覆盖未知修改。附件转换为可跨 Durable Object RPC 传输的普通对象，同时保留特殊文件名为自有属性。

主人私聊或管理台发起的任务，在子任务汇报触发的父会话续轮中仍可检查、发布技能。每次操作重新核对原始用户输入、任务授权、身份、回复入口及会话代次；取消任务或重置会话后失效。子 agent 本身没有全局技能发布工具。

发布失败返回可识别的错误码；未知错误包含 `errorId`、失败阶段和异常类型。Worker 日志中的 `workspace_skill_failed` 使用同一 `errorId`，不记录技能正文、附件或可能带凭据的异常文本。

## 网页与订阅源

`web_page` 支持解析 HTML、纯文本、JSON、RSS、Atom 和 XML（当前出站请求 `Accept` 头发送 `text/html, text/plain, application/json;q=0.9`）。XML 保留原始链接与时间字段；返回 `truncated=true` 时不得认定已读完整。HTTP 失败保留状态码，以及服务器给出的 `retryAfterSeconds`；工具不立即循环重试。早报采集脚本本身随私密早报技能管理，不附带在平台仓库脚本中。

## 验证

`npm run check` 包括真实 Registry RPC 发布、QQ/网页父会话续轮、撤销授权与 HTTP/RSS 解析行为回归。

这些测试验证发布与恢复机制，不证明真实站点永久可访问或新闻召回率已改善。发布前还应对同一截止时间的新旧早报做证据对照。
