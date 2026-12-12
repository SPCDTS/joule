import baseWorker, {
  BridgeDO as BaseBridgeDO,
  CloudflareWorkspaceResourcesDO,
  DirectoryBackupGateway,
  EventsDO as BaseEventsDO,
  MindDO,
  RegistryDO as BaseRegistryDO,
  RequestsDO,
  SandboxDO as BaseSandboxDO,
  ScheduleDO,
  SubagentDO as BaseSubagentDO,
  ThreadDO as BaseThreadDO,
} from "../src/index";
import { authenticatedAdmin } from "../src/auth";
import { DeliveryStore } from "../src/delivery";
import type { Env } from "../src/env";
import { LocalPart, SendDraft, type MailSummary } from "../src/mail/model";
import { rawKey } from "../src/mail/messages";
import { Check } from "typebox/value";
import { notifyAdmin } from "../src/requests/live-hub";
import { sha256Hex } from "../src/shared/hash";
import { readAdminBody } from "../src/shared/http";
import { Type } from "typebox";

export { CloudflareWorkspaceResourcesDO, DirectoryBackupGateway, MindDO, RequestsDO, ScheduleDO };

type QqSimState = "ok" | "degraded" | "unconfigured";

export class BridgeDO extends BaseBridgeDO {
  async __devSetQqState(next: QqSimState): Promise<void> {
    await this.ctx.storage.put("__dev_qq_state", next);
    if (next === "degraded") {
      await this.ctx.storage.put("disconnectedAt", Date.now() - 360_000);
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO send_breakers(scope, until, tripped_at, reason) VALUES (?, ?, ?, ?)",
        "group:904182730",
        Date.now() + 8 * 60_000,
        Date.now(),
        "Simulated QQ 1006 disconnect guard",
      );
    } else {
      await this.ctx.storage.delete("disconnectedAt");
      this.ctx.storage.sql.exec("DELETE FROM send_breakers");
    }
    notifyAdmin(this.env, this.ctx, { topics: ["health"] });
  }

  async __devSeedBridge(): Promise<void> {
    await this.ctx.storage.put("__dev_qq_state", "ok");
    await this.ctx.storage.put("selfId", "3904210088");
    const now = Date.now();
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO threads(key, seen_at) VALUES (?, ?)", "group:904182730", now - 120_000);
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO threads(key, seen_at) VALUES (?, ?)", "group:618442910", now - 480_000);
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO threads(key, seen_at) VALUES (?, ?)", "private:2840917761", now - 90_000);
    await this.ctx.storage.put("qq_chats", {
      expires: now + 86_400_000,
      items: [
        { target: { kind: "group", groupId: "904182730" }, name: "Joule 开发者实验群" },
        { target: { kind: "group", groupId: "618442910" }, name: "Cloudflare Workers 研究组" },
        { target: { kind: "private", userId: "2840917761" }, name: "主人 (QQ)" },
      ],
    });
    const store = new DeliveryStore(this.ctx.storage);
    const items = [
      {
        id: "dlv-mock-001",
        state: "sent" as const,
        msgId: "18400291",
        text: "昨晚调度汇总：3 项记忆整理已完成，R2 归档正常。",
        target: { kind: "private" as const, userId: "2840917761" },
        at: now - 5400_000,
      },
      {
        id: "dlv-mock-002",
        state: "queued" as const,
        msgId: undefined,
        text: "群公告提醒：今天 18:00 自动执行 Workers 部署演练。",
        target: { kind: "group" as const, groupId: "904182730" },
        at: now - 300_000,
      },
      {
        id: "dlv-mock-003",
        state: "unknown" as const,
        msgId: undefined,
        text: "外部 GitHub PR #418 已合并到 main，请查收部署结果。",
        target: { kind: "group" as const, groupId: "618442910" },
        at: now - 1200_000,
      },
      {
        id: "dlv-mock-004",
        state: "sent" as const,
        msgId: "18400315",
        text: "Workers `feat/admin-spatial-d7` 构建产物体积 94.2 KB gzip，零警告。",
        target: { kind: "group" as const, groupId: "904182730" },
        at: now - 2400_000,
      },
      {
        id: "dlv-mock-005",
        state: "sent" as const,
        msgId: "18400342",
        text: "今日已完成 4 个定时维护唤醒周期，RequestsDO 用量正常。",
        target: { kind: "private" as const, userId: "2840917761" },
        at: now - 8200_000,
      },
      {
        id: "dlv-mock-006",
        state: "failed" as const,
        msgId: undefined,
        text: "测试发送至失效会话回执对账演示（已记录错误原因）。",
        target: { kind: "group" as const, groupId: "618442910" },
        at: now - 10800_000,
      },
    ];
    for (const item of items) {
      try {
        const stored = store.create(
          {
            id: item.id,
            operationAt: item.at,
            runId: "run-" + item.id,
            target: item.target,
            text: item.text,
            source: { thread: "owner", inputId: "web:seed", generation: 0, scope: "owner" },
          },
          item.at,
        );
        if (stored.receipt.state === "queued" && item.state !== "queued") {
          store.settle(
            item.id,
            item.state,
            item.msgId,
            item.state === "unknown"
              ? "napcat_ack_timeout"
              : item.state === "failed"
                ? "group_muted_or_rate_limited"
                : undefined,
          );
        }
      } catch {
        // Idempotent when re-seeded
      }
    }
  }

  override async status() {
    const base = await super.status();
    const sim = (await this.ctx.storage.get<QqSimState>("__dev_qq_state")) ?? "ok";
    if (sim === "ok") {
      return { ...base, connected: true, selfId: base.selfId ?? "3904210088" };
    }
    if (sim === "degraded") {
      return { ...base, connected: false, selfId: base.selfId ?? "3904210088" };
    }
    return { ...base, connected: false, selfId: undefined };
  }
}

export class SandboxDO extends BaseSandboxDO {
  override async status() {
    const raw = await super.status();
    return raw === "unavailable" && !this.ctx.container ? "running" : raw;
  }

  override async telemetry() {
    const base = await super.telemetry();
    if (!this.ctx.container) {
      return {
        ...base,
        status: "running" as const,
        bootCount: Math.max(base.bootCount, 4),
        lastBootMs: base.lastBootMs ?? 418,
        lastBootAt: base.lastBootAt ?? Date.now() - 1800_000,
        execCount: Math.max(base.execCount, 27),
      };
    }
    return base;
  }
}

export class EventsDO extends BaseEventsDO {
  override mailSettings() {
    return { ...super.mailSettings(), configured: true };
  }

  override async createMailbox(local: string) {
    const normalized = local.trim().toLowerCase();
    if (!Check(LocalPart, normalized)) throw new Error("mail_invalid");
    const domain = this.env.MAIL_DOMAIN || "mail.example.test";
    const address = `${normalized}@${domain}`;
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO mail_address(address) VALUES (?)", address);
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO event_source(id, settings_json, last_poll_at) VALUES ('mailbox', ?, ?)",
      JSON.stringify({ intervalS: 60, budgetPerHour: 60 }),
      Date.now(),
    );
    return address;
  }

  override async sendMail(draft: SendDraft): Promise<MailSummary> {
    if (!Check(SendDraft, draft)) throw new Error("mail_invalid");
    const id = sha256Hex(JSON.stringify(["out", draft.from, draft.idempotencyKey]));
    const domain = draft.from.split("@")[1] || "mail.example.test";
    const msgId = `<${id}@${domain}>`;
    const now = Date.now();
    const rawEml = [
      `From: ${draft.from}`,
      `To: ${draft.to}`,
      `Subject: ${draft.subject}`,
      `Date: ${new Date(now).toUTCString()}`,
      `Message-ID: ${msgId}`,
      `Content-Type: text/plain; charset=utf-8`,
      "",
      draft.text,
      "",
    ].join("\r\n");
    await this.env.ASSETS.put(rawKey(id), new TextEncoder().encode(rawEml));
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO mail_message(id,mailbox,sender,recipient,reply_to,envelope_from,subject,at,status,message_id,fingerprint,notified) VALUES(?,?,?,?,?,?,?,?,'sent',?,?,1)",
      id,
      draft.from,
      draft.from,
      draft.to,
      "",
      draft.from,
      draft.subject,
      now,
      msgId,
      sha256Hex(draft.to + "\0" + draft.subject + "\0" + draft.text),
    );
    const msg = this.mailMessage(id);
    if (!msg) throw new Error("mail_insert_failed");
    return msg;
  }

  async __devSeedEvents(): Promise<void> {
    this.health();
    const now = Date.now();
    const settingsJson = JSON.stringify({ intervalS: 120, budgetPerHour: 30, quietHours: [], maxBatch: 10 });
    for (const [id, cursor, lastPoll] of [
      ["gmail", "history:984210", now - 95_000],
      ["outlook", "delta:olv2-8812", now - 160_000],
      ["mailbox", "seq:3", now - 45_000],
      ["github", "delivery:gh-902", now - 210_000],
    ] as const) {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO event_source(id,enabled,cursor,failures,degraded,paused,pause_reason,settings_json,last_poll_at,last_error_code) VALUES(?,1,?,0,0,0,NULL,?,?,NULL)",
        id,
        cursor,
        settingsJson,
        lastPoll,
      );
    }

    const domain = this.env.MAIL_DOMAIN || "mail.example.test";
    const mainBox = `joule@${domain}`;
    const opsBox = `ops@${domain}`;
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO mail_address(address) VALUES (?)", mainBox);
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO mail_address(address) VALUES (?)", opsBox);

    const sampleMails = [
      {
        id: sha256Hex("mock-mail-1"),
        mailbox: mainBox,
        sender: "github-noreply@github.com",
        recipient: mainBox,
        replyTo: "noreply@github.com",
        subject: "[spcdts/cs-agent] Workers 检查通过：admin-spatial-d7 (#428)",
        at: now - 3600_000,
        status: "received",
        body: "All checks have passed on feat/admin-spatial-d7.\n\n- typecheck: 0 errors\n- test:ci: 100% pass\n- admin-bundle: 94.2 KB gzip",
      },
      {
        id: sha256Hex("mock-mail-2"),
        mailbox: mainBox,
        sender: "cloudflare-billing@notify.cloudflare.com",
        recipient: mainBox,
        replyTo: "support@cloudflare.com",
        subject: "Durable Objects SQLite 本月用量周报",
        at: now - 7200_000,
        status: "received",
        body: "您的 Workers 与 Durable Objects 运行健康。\n\n本周期 RequestsDO 行读取占比 18%，R2 ASSETS 对象共 42 MB。",
      },
      {
        id: sha256Hex("mock-mail-3"),
        mailbox: mainBox,
        sender: mainBox,
        recipient: "chrisj@example.com",
        replyTo: mainBox,
        subject: "Re: 管理台 D7 空间化改造验收报告",
        at: now - 1800_000,
        status: "sent",
        body: "已完成 D7 空间拓扑改造并在本地 workerd 环境中联调通过，请打开 http://127.0.0.1:8788/admin/ 体验。",
      },
      {
        id: sha256Hex("mock-mail-4"),
        mailbox: opsBox,
        sender: "alerts@spcdts.dev",
        recipient: opsBox,
        replyTo: "ops@spcdts.dev",
        subject: "[OpsDigest] 03:30 UTC 记忆整理与索引合并回执",
        at: now - 14_400_000,
        status: "received",
        body: "夜间整理管线执行完毕：\n- 归档旧草稿记忆 1 条\n- 合并相似项目约束 2 条\n- 更新全文检索索引耗时 48ms",
      },
      {
        id: sha256Hex("mock-mail-5"),
        mailbox: mainBox,
        sender: mainBox,
        recipient: "alex@example.com",
        replyTo: mainBox,
        subject: "Zero Trust Access 策略复核确认",
        at: now - 21_600_000,
        status: "sent",
        body: "已核实 /admin/* 策略仅允许主人账号与受信任 Service Token 通行，CUA 设备均走反向 WebSocket。",
      },
    ];
    for (const m of sampleMails) {
      const eml = [
        `From: ${m.sender}`,
        `To: ${m.recipient}`,
        `Reply-To: ${m.replyTo}`,
        `Subject: ${m.subject}`,
        `Date: ${new Date(m.at).toUTCString()}`,
        `Message-ID: <${m.id}@${domain}>`,
        `Content-Type: text/plain; charset=utf-8`,
        "",
        m.body,
        "",
      ].join("\r\n");
      await this.env.ASSETS.put(rawKey(m.id), new TextEncoder().encode(eml));
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO mail_message(id,mailbox,sender,recipient,reply_to,envelope_from,subject,at,status,message_id,fingerprint,notified) VALUES(?,?,?,?,?,?,?,?,?,?,?,1)",
        m.id,
        m.mailbox,
        m.sender,
        m.recipient,
        m.replyTo,
        m.sender,
        m.subject,
        m.at,
        m.status,
        `<${m.id}@${domain}>`,
        m.id,
      );
    }

    this.githubReceipt("__init");
    for (const [did, repo, ev, act, st, offMs, outcome] of [
      ["gh-dlv-901", "spcdts/cs-agent", "pull_request", "opened", "delivered", 3600_000, "dispatched"],
      ["gh-dlv-902", "spcdts/cs-agent", "check_suite", "completed", "delivered", 2400_000, "passed"],
      ["gh-dlv-903", "spcdts/cs-agent", "issue_comment", "created", "merged", 1500_000, "merged_window"],
      ["gh-dlv-904", "spcdts/cs-agent", "push", "main", "delivered", 900_000, "indexed"],
    ] as const) {
      const ts = now - offMs;
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO github_receipt(delivery_id,body_hash,repository,repository_id,event,action,received_at,updated_at,state,reason,event_key,input_key,outcome,installation_id,comment_subject,author_id,author_type,generic,quota) VALUES(?,?,?,?,?,?,?,?,?,NULL,?,?,?,1001,'',1,'Bot',0,1)",
        did,
        sha256Hex("hash-" + did),
        repo,
        1042881,
        ev,
        act,
        ts,
        ts + 450,
        st,
        `gh:${ev}:${did}`,
        `evt:${did}`,
        outcome,
      );
    }

    for (const [key, src, tags, delivAt, st, endAt] of [
      ["evt:gh-pr-428", "github", ["pr:428", "ci:pass"], now - 2400_000, "sent", now - 2395_000],
      ["evt:mail-cf-digest", "mailbox", ["cf-weekly", "ops@"], now - 5400_000, "sent", now - 5398_000],
      ["evt:gmail-merge-batch", "gmail", ["digest:daily", "3-threads"], now - 9000_000, "merged", now - 8996_000],
    ] as const) {
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO event_run(input_key,source,keys_json,delivered_at,status,ended_at) VALUES(?,?,?,?,?,?)",
        key,
        src,
        JSON.stringify(tags),
        delivAt,
        st,
        endAt,
      );
    }
  }
}

export class SubagentDO extends BaseSubagentDO {
  async __devSeedSubagent(opts: {
    id: string;
    task: string;
    summary: string;
    status: "done" | "running";
    createdAt: number;
    answer: string;
  }): Promise<void> {
    await this.subagentConversation().catch(() => {});
    const meta = {
      parent: "owner",
      id: opts.id,
      task: opts.task,
      summary: opts.summary,
      createdAt: opts.createdAt,
      domain: "owner",
      identity: { turn: "message", as: { userId: "owner", nickname: "主人", owner: true } },
      model: { provider: "faux", id: "deepseek-chat" },
      status: opts.status,
      ...(opts.status === "done" ? { endedAt: opts.createdAt + 4200 } : {}),
      progress: {
        kind: opts.status === "done" ? "result" : "progress",
        text: opts.status === "done" ? opts.answer : "正在扫描 Workers DO 指标与 R2 对象树…",
        updatedAt: opts.status === "done" ? opts.createdAt + 2400 : Date.now() - 10_000,
      },
      activityAt: opts.status === "done" ? opts.createdAt + 2400 : Date.now() - 10_000,
      reportCount: opts.status === "done" ? 1 : 0,
      version: 2,
    };
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta(key, value) VALUES ('subagent', ?)", JSON.stringify(meta));
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO inbox(request_id, text, received_at, status, answer, outcome) VALUES (?, ?, ?, ?, ?, ?)",
      "req-" + opts.id,
      opts.task,
      opts.createdAt,
      opts.status === "done" ? "reported" : "running",
      opts.answer,
      opts.status === "done" ? "done" : null,
    );
  }
}

export class ThreadDO extends BaseThreadDO {
  override async mcpHealth(_windowMs = 86_400_000) {
    const now = Date.now();
    return {
      github: {
        calls: 14,
        failed: 0,
        avgMs: 182,
        maxMs: 214,
        lastCallAt: now - 90_000,
        lastCallOk: true,
        consecutiveFailures: 0,
        catalogStatus: "ok",
      },
      cloudflare: {
        calls: 9,
        failed: 0,
        avgMs: 94,
        maxMs: 140,
        lastCallAt: now - 150_000,
        lastCallOk: true,
        consecutiveFailures: 0,
        catalogStatus: "ok",
      },
    };
  }

  async __devSeedThread(subIds: { doneId: string; runId: string }): Promise<void> {
    await this.chatView("owner");
    const now = Date.now();
    const turns = [
      {
        msgId: "web:seed-turn-01",
        turnId: "turn:mock-01",
        at: now - 45 * 60_000,
        userText: "检查今天 QQ 群消息流和 Workers 运行指标，有异常直接标注出来。",
        replyText:
          "已完成例行巡检：\n1. QQ 频道 `group:904182730` 在线稳定，近 1 小时收发正常；有 1 条历史回执处于 `unknown` 状态建议核验。\n2. `RequestsDO` 过去 24h P95 时延 1.18s，无 OOM 或超过 CPU 限额事件。",
      },
      {
        msgId: "web:seed-turn-02",
        turnId: "turn:mock-02",
        at: now - 15 * 60_000,
        userText: "帮我整理 D7 空间管理台端口和 DO Seed 测试边界。",
        replyText:
          "已整理并更新至沙箱文档 `notes/architecture.md`：\n- 主入口保持零改动，所有 mock 注入点收敛在 `scripts/dev-mock-entry.ts`。\n- 预览图已导出至 `captures/joule-preview.png`。",
      },
    ];

    for (const t of turns) {
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,turn_id,kind,reply_channel,session_generation)
         VALUES(?,?,?,?,?,?,'done','private','2840917761','主人','',?,'message','web',0)`,
        t.msgId,
        t.msgId,
        "owner",
        "3904210088",
        t.userText,
        t.at / 1000,
        t.turnId,
      );
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO web_outputs(id,input_id,text,at,assets_json) VALUES(?,?,?,?,?)",
        "out-" + t.msgId,
        t.msgId,
        t.replyText,
        t.at + 1850,
        "[]",
      );
    }

    // Seed two QQ messages visible in merged chat timeline
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO messages(scope,message_id,time,user_id,nickname,is_self,text) VALUES(?,?,?,?,?,0,?)",
      "group:904182730",
      "qq-msg-101",
      Math.floor((now - 30 * 60_000) / 1000),
      "1938472610",
      "Chris",
      "@Joule 帮我看下昨晚定时任务的归档日志。",
    );
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO messages(scope,message_id,time,user_id,nickname,is_self,text) VALUES(?,?,?,?,?,1,?)",
      "group:904182730",
      "qq-msg-102",
      Math.floor((now - 29 * 60_000) / 1000),
      "3904210088",
      "Joule",
      "昨晚定时维护正常执行：清理 0 条过期临时文件，归档记忆 4 条。",
    );

    const subOriginDone = JSON.stringify({
      sourceInputId: "web:seed-turn-01",
      generation: 0,
      replyChannel: "web",
      selfId: "3904210088",
      scopeName: "",
      target: { kind: "private", userId: "2840917761" },
      domain: "owner",
      model: { provider: "faux", id: "deepseek-chat" },
    });
    const subOriginRun = JSON.stringify({
      sourceInputId: "web:seed-turn-02",
      generation: 0,
      replyChannel: "web",
      selfId: "3904210088",
      scopeName: "",
      target: { kind: "private", userId: "2840917761" },
      domain: "owner",
      model: { provider: "faux", id: "gpt-5.3-codex" },
    });

    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO subagents(id,task,summary,created_at,status,ended_at,identity_json,last_report_at,origin_json,timeout_ms,deadline,child_version,last_progress_at)
       VALUES(?,?,?,?,'done',?,?,?,?,?,?,2,?)`,
      subIds.doneId,
      "统计过去 24h QQ 与网页渠道延迟分布并输出摘要",
      "统计过去 24h 通道延迟与错误分布",
      now - 42 * 60_000,
      now - 41 * 60_000,
      JSON.stringify({ turn: "message", as: { userId: "owner", nickname: "主人", owner: true } }),
      now - 41 * 60_000,
      subOriginDone,
      180_000,
      now + 120_000,
      now - 41 * 60_000,
    );
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO subagents(id,task,summary,created_at,status,ended_at,identity_json,last_report_at,origin_json,timeout_ms,deadline,child_version,last_progress_at)
       VALUES(?,?,?,?,'running',NULL,?,?,?,?,?,1,?)`,
      subIds.runId,
      "持续巡检 R2 对象树与 MCP 健康探测回执",
      "巡检 R2 工作区与 MCP 延迟",
      now - 45_000,
      JSON.stringify({ turn: "message", as: { userId: "owner", nickname: "主人", owner: true } }),
      now - 10_000,
      subOriginRun,
      600_000,
      now + 555_000,
      now - 10_000,
    );

    // Seed mcp_catalog counts for overview/health
    for (const [srv, tools] of [
      ["github", ["search_issues", "get_pull_request", "list_commits", "add_issue_comment"]],
      ["cloudflare", ["list_workers", "kv_get", "d1_query", "r2_head"]],
      ["cua", ["list_spaces", "list_tools", "call_tool"]],
    ] as const) {
      for (const tool of tools) {
        this.ctx.storage.sql.exec(
          "INSERT OR IGNORE INTO mcp_catalog(server_id,tool_name,remote_name,schema_json,digest,updated_at) VALUES(?,?,?,'{}','mock-digest',?)",
          srv,
          `${srv}_${tool}`,
          tool,
          now - 600_000,
        );
      }
    }

    // Seed audit events for EventsDO audit subtab (/admin/threads/owner/events)
    const existingEvents = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM events").one().n;
    if (existingEvents === 0) {
      const evRows: Array<[number, string, Record<string, unknown>]> = [
        [now - 50 * 60_000, "mcp_call", { server: "github", tool: "get_pull_request", result: "ok", ms: 214, turnId: "turn:mock-01" }],
        [now - 46 * 60_000, "mcp_call", { server: "github", tool: "list_commits", result: "ok", ms: 162, turnId: "turn:mock-01" }],
        [now - 44 * 60_000, "mcp_call", { server: "cloudflare", tool: "r2_head", result: "ok", ms: 88, turnId: "turn:mock-01" }],
        [now - 35 * 60_000, "mcp_call", { server: "cloudflare", tool: "d1_query", result: "error", code: "timeout", ms: 5002, turnId: "turn:mock-02" }],
        [now - 28 * 60_000, "mcp_catalog", { server: "github", status: "ok" }],
        [now - 27 * 60_000, "mcp_catalog", { server: "cloudflare", status: "ok" }],
        [now - 20 * 60_000, "delivery", { target: "private:2840917761", result: "ok", ms: 112 }],
        [now - 14 * 60_000, "tool_call", { tool: "sandbox_write", result: "ok", ms: 64, turnId: "turn:mock-02" }],
        [now - 5 * 60_000, "schedule_run", { schedule: "每日晨间汇报", result: "ok", sent: 1 }],
      ];
      for (const [at, kind, detail] of evRows) {
        this.ctx.storage.sql.exec("INSERT INTO events(at,kind,detail) VALUES(?,?,?)", at, kind, JSON.stringify(detail));
      }
    }
  }

  async __devPushChatMessage(text: string): Promise<void> {
    await this.chatView("owner");
    const id = "web:sim-" + crypto.randomUUID().slice(0, 8);
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,turn_id,kind,reply_channel,session_generation)
       VALUES(?,?,?,?,?,?,'done','private','2840917761','系统推送','',?,'message','web',0)`,
      id,
      id,
      "owner",
      "3904210088",
      text,
      now / 1000,
      "turn:sim-" + now,
    );
    this.ctx.storage.sql.exec(
      "INSERT INTO web_outputs(id,input_id,text,at,assets_json) VALUES(?,?,?,?,?)",
      "out-" + id,
      id,
      "已接收实时广播事件并在主线程记录上下文快照。",
      now + 320,
      "[]",
    );
    notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: "owner", actor: "thread" });
  }
}

export class RegistryDO extends BaseRegistryDO {
  async __devSeedRegistry(): Promise<void> {
    await this.updateModels({
      model: { provider: "faux", id: "gpt-5.3-codex", reasoningEffort: "medium" },
      subagentModel: { provider: "faux", id: "deepseek-chat" },
      backgroundModel: { provider: "faux", id: "deepseek-flash" },
      replyGuard: true,
    });

    const curPersona = this.persona();
    if (!curPersona.text) {
      this.setPersona(
        "你是 Joule，清醒、敏锐、简练的数字助手。\n只说核实过的事实；需要改系统状态或外部动作时走授权与审批流。",
        curPersona.revision,
      );
    }

    const skills: Array<{ name: string; description: string; body: string; files?: Record<string, string>; enabled: boolean }> = [
      {
        name: "cloudflare-deploy",
        description: "检查 wrangler 配置并在沙箱校验 Workers 发布清单。",
        enabled: true,
        body: "---\nname: cloudflare-deploy\ndescription: 检查 wrangler 配置并在沙箱校验 Workers 发布清单。\n---\n\n1. 先运行 `npm run typecheck`。\n2. 核对 DO 迁移历史未被改动。\n",
        files: { "scripts/preflight.mjs": "console.log('preflight ok');" },
      },
      {
        name: "incident-triage",
        description: "按诊断日志与 MCP 延迟快速定位 5xx 或 Bridge 断线根因。",
        enabled: true,
        body: "---\nname: incident-triage\ndescription: 按诊断日志与 MCP 延迟快速定位 5xx 或 Bridge 断线根因。\n---\n\n优先排查 `/admin/logs` error 级别条目与 QQ 断线时间线。\n",
      },
      {
        name: "daily-digest",
        description: "每日汇总 GitHub PR、邮箱重要通知与承诺待办。",
        enabled: false,
        body: "---\nname: daily-digest\ndescription: 每日汇总 GitHub PR、邮箱重要通知与承诺待办。\n---\n\n按优先级分三段推送。\n",
      },
    ];
    for (const s of skills) {
      if (!this.skillGet(s.name)) {
        this.skillPublish({ name: s.name, description: s.description, body: s.body, files: s.files ?? {} }, "absent");
        if (!s.enabled) this.skillSetEnabled(s.name, false);
      }
    }

    const existingMcp = new Set(this.mcpServersList().map((r) => r.server.id));
    if (!existingMcp.has("github")) {
      const gh = this.mcpServerPut(
        { id: "github", url: "https://mcp.example.test/github", auth: "none" },
        "absent",
      );
      if (gh) {
        const probed = this.mcpServerProbe("github", gh.revision, {
          tools: [
            { name: "search_issues", description: "Search repo issues", inputSchema: { type: "object", properties: {} } },
            { name: "get_pull_request", description: "Get PR detail", inputSchema: { type: "object", properties: {} } },
            { name: "list_commits", description: "List commits", inputSchema: { type: "object", properties: {} } },
          ],
        });
        if (probed) {
          this.mcpServerActivate("github", probed.revision, {
            allow: ["search_issues", "get_pull_request", "list_commits"],
            readOnly: ["search_issues", "get_pull_request", "list_commits"],
          });
        }
      }
    }
    if (!existingMcp.has("cloudflare")) {
      const cf = this.mcpServerPut(
        { id: "cloudflare", url: "https://mcp.example.test/cloudflare", auth: "token", headers: { "X-Zone": "spcdts" } },
        "absent",
      );
      if (cf) {
        const withCred = await this.mcpCredentialPut("cloudflare", cf.revision, {
          Authorization: "Bearer mock-cloudflare-mcp-token",
        });
        const probed = this.mcpServerProbe("cloudflare", withCred.revision, {
          tools: [
            { name: "list_workers", description: "List Workers scripts", inputSchema: { type: "object", properties: {} } },
            { name: "r2_head", description: "Head R2 object", inputSchema: { type: "object", properties: {} } },
          ],
        });
        if (probed) {
          this.mcpServerActivate("cloudflare", probed.revision, {
            allow: ["list_workers", "r2_head"],
            readOnly: ["list_workers", "r2_head"],
          });
        }
      }
    }

    if (!existingMcp.has("notion")) {
      const nt = this.mcpServerPut(
        { id: "notion", url: "https://mcp.example.test/notion", auth: "oauth" },
        "absent",
      );
      if (nt) {
        this.mcpServerProbe("notion", nt.revision, {
          tools: [
            { name: "notion-search", description: "Search workspace pages", inputSchema: { type: "object", properties: {} } },
            { name: "notion-fetch", description: "Read Notion page", inputSchema: { type: "object", properties: {} } },
          ],
        });
      }
    }

    if ((await this.cuaAndroidList()).length === 0) {
      await this.cuaAndroidPut({
        id: "pixel-9",
        name: "Pixel 9 Lab",
        url: "https://arc.example.test/pixel-9",
        auth: "token",
        token: "mock-arc-token-pixel9",
        enabled: true,
      });
    }

    // Seed resolved & acked alerts + active info/warn context so Alerts table stays rich without degrading green baseline
    if (this.alerts(10).length === 0) {
      const a1 = this.recordAlert({
        kind: "event_source",
        scope: "cloudflare",
        episode: "mock-ep-01",
        origin: "web",
        message: "Cloudflare 边缘缓存探测耗时偏高（已自动恢复）",
      });
      this.resolveAlertById(a1.id);
      const a2 = this.recordAlert({
        kind: "model_failures",
        scope: "owner",
        episode: "mock-ep-02",
        origin: "qq",
        message: "昨晚第 2 次重连时出现短暂 WebSocket 抖动",
      });
      this.ackAlert(a2.id);
      const a3 = this.recordAlert({
        kind: "credential_login",
        scope: "mcp",
        episode: "mock-ep-03",
        origin: "web",
        message: "Notion MCP OAuth 授权待更新，工具清单以只读模式展示",
      });
      this.ackAlert(a3.id);
      const a4 = this.recordAlert({
        kind: "schedule_paused",
        scope: "schedule",
        episode: "mock-ep-04",
        origin: "web",
        message: "「周五发布窗口冻结检查」处于主人手动暂停状态",
      });
      this.resolveAlertById(a4.id);
    }

    // Initialize cf_changes table & seed 3 Cloudflare change rows
    this.cloudflareChanges();
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO cf_changes(id,account,zone,domain,payload,expires,status) VALUES(?,?,?,?,?,?,?)",
      "cf-chg-mock-01",
      "acc_demo",
      "zone_demo",
      "spcdts.dev",
      JSON.stringify({ action: "cache_purge", urls: ["https://agent.spcdts.dev/"] }),
      now + 600_000,
      "pending",
    );
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO cf_changes(id,account,zone,domain,payload,expires,status) VALUES(?,?,?,?,?,?,?)",
      "cf-chg-mock-02",
      "acc_demo",
      "zone_demo",
      "spcdts.dev",
      JSON.stringify({ action: "dns_create", type: "CNAME", name: "preview.spcdts.dev", content: "joule.workers.dev" }),
      now + 3600_000,
      "executed",
    );
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO cf_changes(id,account,zone,domain,payload,expires,status) VALUES(?,?,?,?,?,?,?)",
      "cf-chg-mock-03",
      "acc_demo",
      "zone_demo",
      "spcdts.dev",
      JSON.stringify({ action: "worker_route_preview", pattern: "agent.spcdts.dev/admin/*", script: "cs-agent" }),
      now + 1800_000,
      "pending",
    );
  }
}

const SUBAGENT_DONE_ID = "11111111-2222-4333-8444-555555555501";
const SUBAGENT_RUN_ID = "11111111-2222-4333-8444-555555555502";

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

type DevEnv = Omit<Env, "REGISTRY" | "BRIDGE" | "EVENTS" | "THREAD" | "SUBAGENT"> & {
  REGISTRY: DurableObjectNamespace<RegistryDO>;
  BRIDGE: DurableObjectNamespace<BridgeDO>;
  EVENTS: DurableObjectNamespace<EventsDO>;
  THREAD: DurableObjectNamespace<ThreadDO>;
  SUBAGENT: DurableObjectNamespace<SubagentDO>;
};

const asDevEnv = (env: Env): DevEnv => env as unknown as DevEnv;

async function seedAll(baseEnv: Env, joulePngBase64?: string): Promise<void> {
  const env = asDevEnv(baseEnv);
  const now = Date.now();
  await env.ASSETS.put("__healthz_probe__", "ok");

  await env.REGISTRY.getByName("main").__devSeedRegistry();
  await env.BRIDGE.getByName("napcat").__devSeedBridge();
  await env.EVENTS.getByName("main").__devSeedEvents();
  await env.THREAD.getByName("owner").__devSeedThread({ doneId: SUBAGENT_DONE_ID, runId: SUBAGENT_RUN_ID });

  await Promise.all([
    env.SUBAGENT.getByName(`sub:owner:${SUBAGENT_DONE_ID}`).__devSeedSubagent({
      id: SUBAGENT_DONE_ID,
      task: "统计过去 24h QQ 与网页渠道延迟分布并输出摘要",
      summary: "统计过去 24h 通道延迟与错误分布",
      status: "done",
      createdAt: now - 42 * 60_000,
      answer: "Web 渠道平均 TTFT 190ms，QQ 渠道 P95 交付延迟 420ms，无失败投递。",
    }),
    env.SUBAGENT.getByName(`sub:owner:${SUBAGENT_RUN_ID}`).__devSeedSubagent({
      id: SUBAGENT_RUN_ID,
      task: "持续巡检 R2 对象树与 MCP 健康探测回执",
      summary: "巡检 R2 工作区与 MCP 延迟",
      status: "running",
      createdAt: now - 45_000,
      answer: "进行中",
    }),
  ]);

  // MindDO seeding (idempotent check via existing memories/people/proposals)
  const mind = env.MIND.getByName("main");
  const existingMem = await mind.listMemories({ limit: 5 });
  if (existingMem.total === 0) {
    await mind.updateSelf({
      name: "Joule",
      persona: "严谨、克制、工程优先的数字协同核心，负责管理 Workers、QQ 频道与个人长期记忆。",
      boundaries: "未经主人批准不得执行敏感外呼、删除生产 R2 数据或越权泄露跨会话隐私。",
      style: "直接给出结论与可验证坐标，少废话。",
    });
    await mind.updateOwnerProfile({
      summary: "Chris · 全栈与云原生开发者，偏好极简信息密度、可量化验证与低认知负荷工具界面。",
      preferences: "北京时间作息；回复用简体中文；涉及代码必须核实文件路径与实测命令结果。",
    });
    const p1 = await mind.upsertPerson({
      displayName: "Chris",
      relationship: "Owner",
      channel: "qq",
      externalId: "2840917761",
      notes: "主控账号，所有敏感策略默认仅限 owner 决策",
    });
    const p2 = await mind.upsertPerson({
      displayName: "Linus Bot",
      relationship: "CI 协作者",
      channel: "github",
      externalId: "spcdts-cr[bot]",
      notes: "自动代码评审机器人",
    });
    await mind.upsertPerson({
      displayName: "Alex",
      relationship: "Infra 同事",
      channel: "email",
      externalId: "alex@example.com",
      notes: "协助审查 Cloudflare Zero Trust 策略",
    });

    const seedMems: Array<{
      text: string;
      domain: "self" | "owner" | "person" | "world" | "project" | "commitment";
      visibility: "owner_private" | "shared_with_person" | "public_self";
      kind?: string;
      subjectPersonId?: string | null;
      forget?: boolean;
    }> = [
      { text: "Joule 主运行在 Cloudflare Workers + 10 个 SQLite Durable Objects 上，每条消息具备隔离执行域。", domain: "self", visibility: "public_self", kind: "fact" },
      { text: "记忆投影遵循严格隔离墙：external 投影绝不读取 owner_private 记忆与 commitments。", domain: "self", visibility: "public_self", kind: "boundary" },
      { text: "主人偏好用独立 worktree 开发并在本地 workerd 验证后再发 PR。", domain: "owner", visibility: "owner_private", kind: "preference" },
      { text: "主人日常最关注 QQ 私聊响应速度与 RequestsDO 的成本/Token 消耗。", domain: "owner", visibility: "owner_private", kind: "preference" },
      { text: "Chris 对 UI 的要求：克制、锐利、避免 AI slop 模板感，数据图表要有真实物理质感。", domain: "person", visibility: "owner_private", subjectPersonId: p1.id },
      { text: "spcdts-cr[bot] 仅拥有 pull_requests:write 与只读权限，不得代替作者批准。", domain: "person", visibility: "shared_with_person", subjectPersonId: p2.id },
      { text: "Cloudflare Workers Durable Object 单实例内存上限为 128 MiB，WS 帧上限 32 MiB。", domain: "world", visibility: "public_self", kind: "fact" },
      { text: "管理台 D7 版本采用双拍空间下潜动效、4×4 Bayer 抖动光环及 0°/45°/90° PCB 走线。", domain: "project", visibility: "owner_private", kind: "architecture" },
      { text: "Workers `npm run check` 与 CI 对 `workers` 测试池设有 36 个测试文件的数量预算上限。", domain: "project", visibility: "owner_private", kind: "constraint" },
      { text: "本周完成 D7 管理台真环境本地 Mock 验证后再评估合入 main。", domain: "commitment", visibility: "owner_private", kind: "task" },
      { text: "（旧草稿）临时调试端口 18940 的一次性原型静态脚本配置已过时。", domain: "project", visibility: "owner_private", kind: "note", forget: true },
    ];
    for (const m of seedMems) {
      const rec = await mind.remember({
        text: m.text,
        domain: m.domain,
        visibility: m.visibility,
        kind: m.kind,
        subjectPersonId: m.subjectPersonId ?? null,
        trust: "owner_direct",
        sourceThread: "owner",
        author: "seed",
      });
      if (m.forget) await mind.forgetMemory(rec.id);
    }

    await mind.createCommitment({
      title: "验证 D7 管理台真实 DO + R2 本地跑通",
      detail: "覆盖登录、11 个模块读写、Chat faux 回合、Trace 与移动端视图。",
      dueAt: now + 6 * 3600_000,
      thread: "owner",
    });
    await mind.createCommitment({
      title: "检查 Sandbox 对象上传与 blob PNG 预览",
      detail: "确保 Strict CSP 下无 inline img 与 console error。",
      dueAt: now + 24 * 3600_000,
      thread: "owner",
    });
    const cDone = await mind.createCommitment({
      title: "审计 RequestsDO 36 天保留与自动裁剪阈值",
      detail: "确认 details 表占满 80% 前自动清理陈旧 IO 快照。",
      dueAt: now - 12 * 3600_000,
      thread: "owner",
    });
    await mind.updateCommitmentStatus(cDone.id, "done");

    await mind.enqueueInbox({
      channel: "qq",
      sourceThread: "group:904182730",
      senderId: "1938472610",
      senderLabel: "Chris",
      summary: "群里询问今晚 20:00 是否暂停自动 PR 巡检。",
      rawExcerpt: "@Joule 今晚八点开会期间先暂停 GitHub 巡检推送。",
    });
    await mind.enqueueInbox({
      channel: "email",
      sourceThread: "owner",
      senderId: "security@cloudflare.com",
      senderLabel: "Cloudflare Security",
      summary: "Zero Trust 策略变更摘要等待审阅。",
      rawExcerpt: "Access Policy #14 updated for agent.spcdts.dev/admin/*.",
    });
    await mind.enqueueInbox({
      channel: "qq",
      sourceThread: "group:618442910",
      senderId: "742910388",
      senderLabel: "Mina",
      summary: "请求协助查询 Workers Durable Objects 128 MiB 限制说明。",
      rawExcerpt: "@Joule 麻烦把 DO 单实例内存和 WS 帧上限发一下，我们写文档引用。",
    });
    await mind.enqueueInbox({
      channel: "email",
      sourceThread: "owner",
      senderId: "noreply@github.com",
      senderLabel: "GitHub Actions",
      summary: "spcdts/cs-agentPR #428 typecheck 与 workers-test 全部通过。",
      rawExcerpt: "All checks passed on feat/admin-spatial-d7 (29m41s).",
    });

    const propDone = await mind.createProposal({
      tier: 1,
      action: "schedule.pause_night_window",
      summary: "在会议窗口 20:00–22:00 临时静默非紧急群通知",
      payload: { window: "20:00-22:00", channels: ["group:904182730"] },
      sourceThread: "owner",
    });
    await mind.decideProposal(propDone.id, "approved");
    const propRej = await mind.createProposal({
      tier: 2,
      action: "sandbox.purge_legacy",
      summary: "清理 experiment-ui 超过 14 天未访问的缓存目录",
      payload: { pool: "experiment-ui", olderThanDays: 14 },
      sourceThread: "owner",
    });
    await mind.decideProposal(propRej.id, "rejected");

    await mind.createProposal({
      tier: 2,
      action: "cloudflare.dns_create",
      summary: "为 D7 管理台预发环境新增 CNAME preview.spcdts.dev",
      payload: { type: "CNAME", name: "preview.spcdts.dev", target: "joule.workers.dev" },
      sourceThread: "owner",
    });
    await mind.createProposal({
      tier: 1,
      action: "memory.consolidate_batch",
      summary: "合并 2 条关于 D7 管理台布局约束的重复记忆条目",
      payload: { domain: "project", candidateCount: 2 },
      sourceThread: "owner",
    });
  }

  // RequestsDO seeding (use 36-char lowercase UUIDs matching /^\/admin\/requests\/(?<id>[0-9a-f-]{36})$/)
  const requests = env.REQUESTS.getByName("main");
  const existingReqs = await requests.list({ since: now - 7 * 86_400_000, until: now + 60_000, limit: 2 });
  if (existingReqs.requests.length === 0) {
    const models = [
      { provider: "faux", model: "gpt-5.3-codex", inTok: 3420, outTok: 680, cache: 2100, cost: 0.014, dur: 940, ttft: 195 },
      { provider: "faux", model: "claude-sonnet-4.5", inTok: 4180, outTok: 910, cache: 2800, cost: 0.021, dur: 1120, ttft: 240 },
      { provider: "faux", model: "deepseek-chat", inTok: 2890, outTok: 540, cache: 1600, cost: 0.004, dur: 760, ttft: 165 },
      { provider: "faux", model: "deepseek-flash", inTok: 1520, outTok: 240, cache: 900, cost: 0.001, dur: 430, ttft: 110 },
    ];
    for (let i = 0; i < 16; i++) {
      const m = models[i % models.length]!;
      const reqId = `aaaa0000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
      const callId = `call-mock-${i + 1}`;
      const startedAt = now - (15 - i) * 2050_000 - 120_000;
      const endedAt = startedAt + m.dur;
      const isTurn1 = i === 14;
      const isTurn2 = i === 15;
      const scale = [1, 1.4, 0.7, 1.8, 1.1, 2.2, 0.9, 1.6, 2.5, 1.3, 1.9, 0.8, 2.1, 1.5, 1.2, 1.7][i]!;
      const inTok = Math.round((m.inTok + i * 110) * scale);
      const outTok = Math.round((m.outTok + i * 35) * scale);
      const cacheRead = Math.round(m.cache * scale);
      const turnId = isTurn1 ? "turn:mock-01" : isTurn2 ? "turn:mock-02" : `turn:mock-hist-${i + 1}`;
      const inputId = isTurn1 ? "web:seed-turn-01" : isTurn2 ? "web:seed-turn-02" : `qq:msg-${i + 1}`;
      const purpose = i % 5 === 4 ? ("background" as const) : i === 7 ? ("subagent" as const) : ("conversation" as const);
      const sysText = "Joule 系统提示词 · owner 隔离执行域";
      const userPromptText = isTurn1 ? "检查今天 QQ 群消息流和 Workers 运行指标。" : "例行同步与健康确认";
      const replyBody = "已完成检索与回复投递，耗时分布处于 P50 区间。";
      await requests.record({
        request: {
          id: reqId,
          thread: "owner",
          actor: i === 7 ? SUBAGENT_DONE_ID : "thread",
          purpose,
          startedAt,
          endedAt,
          provider: m.provider,
          model: m.model,
          status: i === 4 ? "error" : "done",
          inputTokens: inTok,
          outputTokens: outTok,
          cacheRead,
          cacheWrite: i % 3 === 0 ? 320 : 0,
          reasoningTokens: m.model.includes("codex") ? 210 : 0,
          costUsd: m.cost,
          ttftMs: m.ttft,
          firstEventMs: m.ttft - 25,
          alarmWaitMs: 14,
          durationMs: m.dur,
          contextWindow: 128000,
          binding: { turnId, inputId, generation: 0 },
          toolCalls: [{ id: callId, name: i % 2 === 0 ? "search_memories" : "send_message" }],
          ...(i === 4 ? { error: "upstream_rate_limit_429" } : { stopReason: "stop" }),
        },
        context: {
          system: { text: sysText, chars: sysText.length, truncated: false },
          tools: [
            { name: "send_message", text: "向主人发送纯文本与图片消息", chars: 16, truncated: false },
            { name: "search_memories", text: "检索长期记忆投影", chars: 10, truncated: false },
            { name: "sandbox_write", text: "写入 R2 / 沙箱工作区文件", chars: 15, truncated: false },
          ],
          messages: [
            {
              role: "user",
              text: userPromptText,
              chars: userPromptText.length,
              truncated: false,
            },
          ],
          messageCount: 1,
          toolCount: 3,
          omittedMessages: 0,
          chars: { system: sysText.length, messages: userPromptText.length, tools: 41 },
          truncated: false,
        },
      });
      await requests.recordCompletion(
        {
          id: reqId,
          thread: "owner",
          actor: i === 7 ? SUBAGENT_DONE_ID : "thread",
          purpose,
          startedAt,
          endedAt,
          provider: m.provider,
          model: m.model,
          status: i === 4 ? "error" : "done",
          inputTokens: inTok,
          outputTokens: outTok,
          cacheRead,
          cacheWrite: i % 3 === 0 ? 320 : 0,
          reasoningTokens: m.model.includes("codex") ? 210 : 0,
          costUsd: m.cost,
          ttftMs: m.ttft,
          firstEventMs: m.ttft - 25,
          alarmWaitMs: 14,
          durationMs: m.dur,
          contextWindow: 128000,
          binding: { turnId, inputId, generation: 0 },
          toolCalls: [{ id: callId, name: i % 2 === 0 ? "search_memories" : "send_message" }],
        },
        {
          text: replyBody,
          chars: replyBody.length,
          truncated: false,
        },
      );
    }

    await requests.recordBatch([
      {
        id: "bbbb0000-0000-4000-8000-000000000001",
        thread: "owner",
        actor: "thread",
        callId: "call-mock-11",
        name: "search_memories",
        status: "done",
        startedAt: now - 45 * 60_000 + 220,
        endedAt: now - 45 * 60_000 + 340,
        binding: { turnId: "turn:mock-01", inputId: "web:seed-turn-01", generation: 0 },
        arguments: { text: "{\"domain\":\"project\",\"limit\":5}", chars: 31, truncated: false },
        result: { text: "matched 4 active memories", chars: 25, truncated: false },
      },
      {
        id: "bbbb0000-0000-4000-8000-000000000002",
        thread: "owner",
        actor: "thread",
        callId: "call-mock-11b",
        name: "update_steps",
        status: "done",
        startedAt: now - 45 * 60_000 + 360,
        endedAt: now - 45 * 60_000 + 390,
        binding: { turnId: "turn:mock-01", inputId: "web:seed-turn-01", generation: 0 },
        arguments: { text: "{\"steps\":2}", chars: 11, truncated: false },
        steps: [
          { title: "检查 QQ Bridge 与回执账本", status: "done" },
          { title: "核验 RequestsDO 时延统计", status: "done" },
        ],
      },
      {
        id: "bbbb0000-0000-4000-8000-000000000003",
        thread: "owner",
        actor: "thread",
        callId: "call-mock-12",
        name: "sandbox_write",
        status: "done",
        startedAt: now - 15 * 60_000 + 280,
        endedAt: now - 15 * 60_000 + 490,
        binding: { turnId: "turn:mock-02", inputId: "web:seed-turn-02", generation: 0 },
        arguments: { text: "{\"path\":\"notes/architecture.md\"}", chars: 32, truncated: false },
        result: { text: "wrote 1420 bytes to object storage", chars: 34, truncated: false },
      },
    ]);

    await requests.recordTurnTiming({
      thread: "owner",
      turnId: "turn:mock-01",
      inputId: "web:seed-turn-01",
      kind: "message",
      origin: "web",
      status: "done",
      receivedAt: now - 45 * 60_000,
      admittedAt: now - 45 * 60_000 + 28,
      firstDeliveredAt: now - 45 * 60_000 + 510,
      endedAt: now - 45 * 60_000 + 1850,
      queueWaitMs: 28,
      deliveryWaitMs: 14,
      totalMs: 1850,
    });
    await requests.recordTurnTiming({
      thread: "owner",
      turnId: "turn:mock-02",
      inputId: "web:seed-turn-02",
      kind: "message",
      origin: "web",
      status: "done",
      receivedAt: now - 15 * 60_000,
      admittedAt: now - 15 * 60_000 + 19,
      firstDeliveredAt: now - 15 * 60_000 + 430,
      endedAt: now - 15 * 60_000 + 1120,
      queueWaitMs: 19,
      deliveryWaitMs: 12,
      totalMs: 1120,
    });

    await requests.recordDiagBatch([
      { at: now - 3200_000, level: "warn", subsystem: "mcp", event: "mcp_call_slow", thread: "owner", code: "slow_probe", detail: { server: "cloudflare", ms: 1840 } },
      { at: now - 2100_000, level: "error", subsystem: "model", event: "model_rate_limit", thread: "owner", turnId: "turn:mock-hist-5", code: "http_429", status: 429, detail: { retryAfterMs: 1200 } },
      { at: now - 900_000, level: "warn", subsystem: "bridge", event: "delivery_reconcile_needed", thread: "owner", code: "unknown_receipt", detail: { deliveryId: "dlv-mock-003" } },
      { at: now - 540_000, level: "error", subsystem: "bridge", event: "qq_delivery_failed", thread: "group:618442910", code: "rate_limited", status: 429, detail: { deliveryId: "dlv-mock-006" } },
      { at: now - 360_000, level: "warn", subsystem: "sandbox", event: "container_cold_boot", thread: "owner", code: "boot_418ms", detail: { pool: "owner", ms: 418 } },
      { at: now - 240_000, level: "warn", subsystem: "events", event: "events_poll_empty", code: "no_delta", detail: { source: "outlook" } },
      { at: now - 150_000, level: "warn", subsystem: "schedule", event: "schedule_paused_skip", thread: "owner", code: "owner_paused", detail: { name: "周五发布窗口冻结检查" } },
      { at: now - 60_000, level: "warn", subsystem: "mcp", event: "oauth_refresh_pending", code: "token_missing", detail: { server: "notion" } },
    ]);
  }

  // ScheduleDO seeding
  const schedule = env.SCHEDULE.getByName("main");
  if ((await schedule.list()).length === 0) {
    const s1 = await schedule.create(
      {
        name: "每日晨间系统巡检",
        prompt: "汇总过去 24 小时 QQ 频道消息、Workers 错误日志和待审提案并发送简要晨报。",
        conversation: "owner",
        rule: { kind: "rrule", rrule: "FREQ=DAILY;BYHOUR=8;BYMINUTE=30", dtstart: now },
      },
      "owner",
    );
    const s1FireAt = now - 14 * 3600_000;
    await schedule.recordRun(s1.id, {
      fire_key: `${s1.id}@${s1FireAt}`,
      fire_at: s1FireAt,
      status: "sent",
      sent: 1,
      ended_at: s1FireAt + 1200,
      note: "正常发送 1 条晨报",
    });
    const s2 = await schedule.create(
      {
        name: "每 30 分钟 MCP 探活",
        prompt: "检查 github 与 cloudflare MCP 节点延迟，出现异常则告警。",
        conversation: "owner",
        rule: { kind: "rrule", rrule: "FREQ=MINUTELY;INTERVAL=30", dtstart: now },
      },
      "owner",
    );
    const s2a = now - 2100_000;
    const s2b = now - 300_000;
    await schedule.recordRun(s2.id, { fire_key: `${s2.id}@${s2a}`, fire_at: s2a, status: "sent", sent: 0, ended_at: s2a + 410, note: "github 182ms · cloudflare 94ms · 正常" });
    await schedule.recordRun(s2.id, { fire_key: `${s2.id}@${s2b}`, fire_at: s2b, status: "sent", sent: 0, ended_at: s2b + 380, note: "全节点 RTT < 220ms · 无超时" });
    const s4 = await schedule.create(
      {
        name: "每小时外部收件箱摘要",
        prompt: "汇总结算过去 1 小时内来自 QQ 群与邮箱的未读外部消息并生成摘要。",
        conversation: "owner",
        rule: { kind: "rrule", rrule: "FREQ=HOURLY;INTERVAL=1", dtstart: now },
      },
      "owner",
    );
    const s4a = now - 3600_000;
    await schedule.recordRun(s4.id, { fire_key: `${s4.id}@${s4a}`, fire_at: s4a, status: "sent", sent: 1, ended_at: s4a + 920, note: "合并外部 QQ/Mail 未读 4 条并生成摘要" });
    const s3 = await schedule.create(
      {
        name: "周五发布窗口冻结检查",
        prompt: "检查是否存在未合并的紧急 hotfix PR 与未执行 Cloudflare 变更。",
        conversation: "owner",
        rule: { kind: "rrule", rrule: "FREQ=WEEKLY;BYDAY=FR;BYHOUR=17;BYMINUTE=0", dtstart: now },
      },
      "owner",
    );
    await schedule.setStatus(s3.id, "paused", "owner_paused", "owner");
  }

  // CloudflareWorkspaceResourcesDO + SandboxDO objects
  const wsRes = await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").list("owner");
  if (wsRes.resources.length < 2) {
    await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").create("owner", "mock-ws-ui", {
      providerId: "cloudflare",
      label: "experiment-ui",
      storage: "scratch",
    });
  }

  const sandbox = env.SANDBOX.getByName("owner");
  const existingFiles = await sandbox.listObjects("", 20);
  if (existingFiles.files.length === 0) {
    await sandbox.writeObject(
      "notes/architecture.md",
      "# Joule Admin Console D7\n\n- Topology: 9 orbital nodes + central Joule pixel sprite\n- Dive transition: 2-beat carved corner notch badge + active PCB trace\n- State layer: real Worker Durable Objects & R2 ASSETS\n",
    );
    await sandbox.writeObject(
      "scripts/inspect.ts",
      "export function inspectHealth(ok: number, total: number): string {\n  return `${ok}/${total} subsystems nominal`;\n}\n",
    );
    await sandbox.writeObject(
      "reports/usage.json",
      JSON.stringify({ period: "24h", requests: 16, p95Ms: 1120, cacheHitRate: 0.61 }, null, 2),
    );
    await sandbox.writeObject(
      "config/wrangler-preview.jsonc",
      JSON.stringify({ name: "cs-agent-preview", compatibility_date: "2026-04-01", limits: { cpu_ms: 30000 } }, null, 2),
    );
    await sandbox.writeObject(
      "logs/nightly-consolidate.log",
      "2026-12-12T03:30:00Z [MIND] consolidated 2 memories, archived 1 draft (48ms)\n2026-12-12T03:30:01Z [SANDBOX] scratch R2 snapshot synced\n",
    );
    if (joulePngBase64) {
      await sandbox.writeObject("captures/joule-preview.png", base64ToBytes(joulePngBase64));
    }
  }
}

const SeedSchema = Type.Object({ joulePngBase64: Type.Optional(Type.String()) }, { additionalProperties: false });
const SimActionSchema = Type.Object({ action: Type.String({ minLength: 1, maxLength: 64 }) }, { additionalProperties: false });

export default {
  email: baseWorker.email,
  scheduled: baseWorker.scheduled,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/__dev/sim") {
      return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
    }
    if (request.method === "POST" && url.pathname === "/__dev/seed") {
      if (!(await authenticatedAdmin(request, env.ADMIN_TOKEN))) {
        return new Response("unauthorized", { status: 401 });
      }
      const body = await readAdminBody(request, SeedSchema, { maxBytes: 2 * 1024 * 1024 }).catch(() => ({}));
      await seedAll(env, "joulePngBase64" in body ? body.joulePngBase64 : undefined);
      return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
    }
    if (request.method === "POST" && url.pathname === "/__dev/sim") {
      if (!(await authenticatedAdmin(request, env.ADMIN_TOKEN))) {
        return new Response("unauthorized", { status: 401 });
      }
      const devEnv = asDevEnv(env);
      const { action } = await readAdminBody(request, SimActionSchema, { maxBytes: 4096 });
      const reqs = devEnv.REQUESTS.getByName("main");
      const reg = devEnv.REGISTRY.getByName("main");
      const bridge = devEnv.BRIDGE.getByName("napcat");

      if (action === "live:chat") {
        await devEnv.THREAD.getByName("owner").__devPushChatMessage("实时事件测试：GitHub main 分支刚触发新的构建验证，请留意进度。");
      } else if (action === "live:usage") {
        const now = Date.now();
        const id = crypto.randomUUID();
        await reqs.record({
          request: {
            id,
            thread: "owner",
            actor: "thread",
            purpose: "conversation",
            startedAt: now - 680,
            endedAt: now,
            provider: "faux",
            model: "gpt-5.3-codex",
            status: "done",
            inputTokens: 2140,
            outputTokens: 390,
            cacheRead: 1400,
            cacheWrite: 0,
            reasoningTokens: 120,
            costUsd: 0.008,
            ttftMs: 155,
            firstEventMs: 132,
            alarmWaitMs: 9,
            durationMs: 680,
            contextWindow: 128000,
            binding: { turnId: "turn:sim-" + now, inputId: "web:sim", generation: 0 },
          },
          context: {
            system: { text: "Joule 实时模拟请求", chars: 11, truncated: false },
            tools: [],
            messages: [{ role: "user", text: "实时模拟用量测试请求", chars: 11, truncated: false }],
            messageCount: 1,
            toolCount: 0,
            omittedMessages: 0,
            chars: { system: 11, messages: 11, tools: 0 },
            truncated: false,
          },
        });
        reqs.notifyAdmin({ topics: ["usage"] });
      } else if (action === "live:alert") {
        await reg.recordAlert({
          kind: "model_failures",
          scope: "owner",
          episode: "sim-" + Date.now(),
          origin: "web",
          message: "模拟告警：外部 MCP 工具响应超时（已自动重试）",
        });
        await reqs.recordDiag({
          at: Date.now(),
          level: "error",
          subsystem: "mcp",
          event: "sim_mcp_timeout",
          thread: "owner",
          code: "timeout_5000ms",
        });
      } else if (action === "qq:ready") {
        await bridge.__devSetQqState("ok");
        await reg.resolveAlert("qq_disconnect", "bridge", "qq");
        reqs.notifyAdmin({ topics: ["health"] });
      } else if (action === "qq:unconfigured") {
        await bridge.__devSetQqState("unconfigured");
        await reg.resolveAlert("qq_disconnect", "bridge", "qq");
        reqs.notifyAdmin({ topics: ["health"] });
      } else if (action === "qq:degraded") {
        await bridge.__devSetQqState("degraded");
        await reg.recordAlert({
          kind: "qq_disconnect",
          scope: "bridge",
          episode: "sim-qq-1006-" + Date.now(),
          origin: "qq",
          message: "模拟故障：QQ NapCat WebSocket 连接异常断开 (Code 1006)",
        });
        await reqs.recordDiag({
          at: Date.now(),
          level: "error",
          subsystem: "bridge",
          event: "qq_ws_closed_1006",
          code: "ws_1006",
          detail: { closeCode: 1006 },
        });
        reqs.notifyAdmin({ topics: ["health", "alert"] });
      } else {
        return Response.json({ error: "unknown_action" }, { status: 400 });
      }
      return Response.json({ ok: true, action }, { headers: { "Cache-Control": "no-store" } });
    }
    return baseWorker.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
