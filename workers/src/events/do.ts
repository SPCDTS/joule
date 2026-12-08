import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { diagnoseConnect } from "../github/app";
import { GitHubCapabilities } from "../github/capabilities";
import { GitHubConnections } from "../github/connections";
import { GitHubInbox } from "../github/inbox";
import { DEFAULT_GITHUB, type GitHubDelivery } from "../github/model";
import { errorKind, GmailClient, type GmailErrorKind, type SendRequest } from "../gmail/client";
import { GmailAuth } from "../gmail/oauth";
import type { Incoming } from "../mail/messages";
import { MAIL_RATE_LIMIT, mailThreadKey } from "../mail/guard";
import type { SendDraft } from "../mail/model";
import { MailStore } from "../mail/store";
import { redactInPlace } from "../shared/redact";
import { OutlookAuth, type Outgoing, type OutlookAuthFailure } from "../outlook/auth";
import { OutlookMail } from "../outlook/mail";
import { ownerDeliveryTarget, ownerQqId } from "../identity";
import { type InboundInput } from "../policy";
import { logDiag } from "../shared/diagnostics";
import { DEFAULT_SETTINGS, eventKey, normalizeEvent, parseSettings, quietRemaining, renderEventInput, suppressed, type EventRunStatus, type EventSource, type ExternalEvent, type HeldReason, type SourceSettings } from "./model";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, SEEN_RETENTION = 30 * DAY, RECEIPT_RETENTION = 7 * DAY, HELD_LIMIT = 200, BATCH = 10, PAGES = 5, POLL_LIMIT = 50, WATCH_RENEW_BEFORE = DAY, RECONCILE_AFTER = 15 * MINUTE;
type SourceRow = { id: string; enabled: number; cursor: string | null; failures: number; degraded: number; paused: number; pause_reason: string | null; settings_json: string; last_poll_at: number | null; last_error_code: string | null };
type HeldRow = { key: string; source: string; event_json: string; received_at: number; reason: HeldReason; input_key: string | null };
type RunRow = { input_key: string; source: string; keys_json: string; delivered_at: number; status: EventRunStatus; ended_at: number | null };
export type GmailResult = { ok: true; text: string } | { ok: false; error: GmailErrorKind };
type GmailSendRequest = SendRequest & { idempotencyKey: string };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS event_seen (key TEXT PRIMARY KEY, source TEXT NOT NULL, delivered_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS event_held (key TEXT PRIMARY KEY, source TEXT NOT NULL, event_json TEXT NOT NULL, received_at INTEGER NOT NULL, reason TEXT NOT NULL CHECK (reason IN ('merge', 'quiet', 'budget')), input_key TEXT);
CREATE INDEX IF NOT EXISTS event_held_input ON event_held(input_key);
CREATE TABLE IF NOT EXISTS event_source (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, cursor TEXT, failures INTEGER NOT NULL DEFAULT 0, degraded INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0, pause_reason TEXT, settings_json TEXT NOT NULL, last_poll_at INTEGER, last_error_code TEXT);
CREATE TABLE IF NOT EXISTS event_run (input_key TEXT PRIMARY KEY, source TEXT NOT NULL, keys_json TEXT NOT NULL, delivered_at INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'silent', 'failed')), ended_at INTEGER);
CREATE INDEX IF NOT EXISTS event_run_source ON event_run(source, delivered_at);
CREATE TABLE IF NOT EXISTS outlook_auth_alert (episode TEXT PRIMARY KEY, recovered INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS gmail_auth (id TEXT PRIMARY KEY, access_token_enc TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS gmail_watch (id TEXT PRIMARY KEY, history_id TEXT NOT NULL, expiration INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS gmail_send_receipts (key TEXT PRIMARY KEY, message_id TEXT NOT NULL, sent_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS mail_rate_limit (sender TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL);`;

export class EventsDO extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;
  private readonly github: GitHubInbox;
  private readonly githubCapabilities: GitHubCapabilities;
  private readonly githubConnections: GitHubConnections;
  private readonly auth: GmailAuth;
  private readonly gmail: GmailClient;
  private readonly outlookAuth: OutlookAuth;
  private readonly outlook: OutlookMail;
  private outlookAlertSync = Promise.resolve();
  private readonly mail: MailStore;
  private readonly sources: Map<string, EventSource>;
  private readonly polls = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private readonly sends = new Map<string, Promise<GmailResult>>();
  private flushing: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(SCHEMA);
    this.githubConnections = new GitHubConnections(this.ctx.storage, env, () => this.github.reauthorize());
    this.githubCapabilities = new GitHubCapabilities(this.ctx.storage, env, () => this.githubConnections.capabilityTargets());
    this.github = new GitHubInbox(this.ctx.storage, {
      authorization: (inst, repo) => this.githubConnections.authorization(inst, repo),
      authorized: (inst, repo) => this.githubConnections.authorized(inst, repo),
      connectedUser: id => this.githubConnections.connectedUser(id),
      related: d => this.githubConnections.related(d), lifecycle: d => this.githubConnections.lifecycle(d),
    });
    this.mail = new MailStore(this.sql, env); this.auth = new GmailAuth(this.sql, env); this.gmail = new GmailClient(this.auth);
    this.sources = new Map<string, EventSource>([["gmail", { id: "gmail", configured: () => this.auth.configured(), poll: (c, l, s) => this.gmail.events(c, l, s) }], ["github", { id: "github", configured: () => this.githubConnections.configured() }]]);
    this.outlookAuth = new OutlookAuth(this.sql, env, code => this.ctx.waitUntil(this.outlookAuthorizationLost(code)));
    this.outlook = new OutlookMail(this.sql, this.outlookAuth, count => logDiag(env, ctx, { event: "outlook_delta_skipped", level: "warn", thread: "owner", detail: { count } }));
    if (this.outlookAuth.available()) this.sources.set("outlook", { id: "outlook", configured: () => { const s = this.outlookAuth.status(); return !!s.address && !s.reauth; }, poll: (c, l, s) => this.outlook.poll(c, l, s) });
    if (this.mail.settings().addresses.length) this.registerMailSource();
    for (const id of this.sources.keys()) this.sql.exec("INSERT OR IGNORE INTO event_source (id, settings_json) VALUES (?, ?)", id, JSON.stringify(id === "github" ? DEFAULT_GITHUB.settings : DEFAULT_SETTINGS));
  }
  private resolveAlerts(scope: string) {
    const reg = this.env.REGISTRY.getByName("main");
    this.ctx.waitUntil(Promise.all([reg.resolveAlert("event_source", scope, "qq"), reg.resolveAlert("event_source", scope, "web")]).catch(() => {}));
  }
  startOutlook() { return this.outlookAuth.start(); }
  async completeOutlook(state: string, code: string) { const r = await this.outlookAuth.complete(state, code); await this.syncOutlookAlerts(); return r; }
  private outlookAuthorizationLost(code: OutlookAuthFailure) {
    if (!this.sql.exec("SELECT 1 FROM outlook_auth_alert WHERE recovered=0 LIMIT 1").toArray().length) {
      this.sql.exec("INSERT INTO outlook_auth_alert(episode) VALUES(?)", crypto.randomUUID());
      this.sql.exec("UPDATE event_source SET degraded=1, failures=failures+1, last_error_code=?, last_poll_at=? WHERE id='outlook'", code, Date.now());
    }
    return this.syncOutlookAlerts();
  }
  private syncOutlookAlerts() {
    this.outlookAlertSync = this.outlookAlertSync.then(async () => {
      const registry = this.env.REGISTRY.getByName("main");
      if (!this.outlookAuth.status().reauth && this.sql.exec("UPDATE outlook_auth_alert SET recovered=1 WHERE recovered=0").rowsWritten) {
        this.sql.exec("UPDATE event_source SET degraded=0, failures=0, last_error_code=NULL, last_poll_at=NULL WHERE id='outlook'");
      }
      const closed = this.sql.exec<{ last: number | null }>("SELECT MAX(rowid) AS last FROM outlook_auth_alert WHERE recovered=1").one().last;
      if (closed !== null) {
        await Promise.all([registry.resolveAlert("event_source", "outlook_auth", "qq"), registry.resolveAlert("event_source", "outlook", "web")]);
        this.sql.exec("DELETE FROM outlook_auth_alert WHERE recovered=1 AND rowid<=?", closed);
      }
      const active = this.sql.exec<{ episode: string }>("SELECT episode FROM outlook_auth_alert WHERE recovered=0 LIMIT 1").toArray()[0];
      if (active) {
        await registry.recordAlert({ kind: "event_source", scope: "outlook_auth", origin: "qq", episode: active.episode, message: "Outlook 邮箱授权已失效，请在管理台的事件来源中重新授权。" });
        this.ctx.waitUntil(registry.opsTick().catch(error => logDiag(this.env, this.ctx, { event: "outlook_alert_delivery", error })));
      }
    }).catch(error => { logDiag(this.env, this.ctx, { event: "outlook_alert_sync", error }); });
    return this.outlookAlertSync;
  }
  outlookRead(id: string) { return this.outlook.read(id); }
  outlookSend(mail: Outgoing) { return this.outlook.send(mail); }
  private registerMailSource() { this.sources.set("mailbox", { id: "mailbox", configured: () => true }); this.sql.exec("INSERT OR IGNORE INTO event_source(id,settings_json) VALUES('mailbox',?)", JSON.stringify(DEFAULT_SETTINGS)); }
  mailSettings() { return this.mail.settings(); }
  async createMailbox(local: string) { const addr = await this.mail.create(local); this.registerMailSource(); return addr; }
  hasMailbox(address: string) { return this.mail.has(address); }
  mailList(address: string, before?: number) { return this.mail.list(address, before); }
  mailMessage(id: string) { return this.mail.message(id); }
  sendMail(draft: SendDraft) { return this.mail.send(draft); }
  async receiveMail(message: Incoming) {
    const cleanSubject = redactInPlace(message.subject).text;
    if (!this.mail.receive({ ...message, subject: cleanSubject })) return;
    await this.accept("mailbox", [{ source: "mailbox", externalId: message.id, ref: message.id, occurredAt: Date.now(), kind: "email", title: cleanSubject, actor: message.sender, summary: "寄给 " + message.mailbox, labels: ["INBOX"] }], message.id);
    this.mail.markNotified(message.id); await this.schedule();
    if (message.loop) return;
    const envelopeSender = (message.envelopeFrom || message.sender).trim().toLowerCase(), now = Date.now();
    const row = this.sql.exec<{ window_start: number; count: number }>("SELECT window_start,count FROM mail_rate_limit WHERE sender=?", envelopeSender).toArray()[0];
    const inWindow = row && now - row.window_start < MAIL_RATE_LIMIT.windowMs;
    if (inWindow && row.count >= MAIL_RATE_LIMIT.maxPerWindow) {
      logDiag(this.env, this.ctx, { level: "warn", event: "mail_rate_limited", detail: { sender: envelopeSender, mailbox: message.mailbox } });
      return;
    }
    this.sql.exec("INSERT INTO mail_rate_limit(sender,window_start,count) VALUES(?,?,1) ON CONFLICT(sender) DO UPDATE SET count=CASE WHEN ?-window_start<? THEN count+1 ELSE 1 END, window_start=CASE WHEN ?-window_start<? THEN window_start ELSE ? END",
      envelopeSender, now, now, MAIL_RATE_LIMIT.windowMs, now, MAIL_RATE_LIMIT.windowMs, now);
    const thread = mailThreadKey(message.mailbox, envelopeSender, cleanSubject);
    const body = redactInPlace(message.previewText || cleanSubject || "（无正文）").text;
    const prompt = `收到来自 ${envelopeSender} 寄给 ${message.mailbox} 的邮件（主题：${cleanSubject || "无主题"}）：\n\n${body}`;
    await this.env.THREAD.getByName(thread).deliverWork({
      thread, messageId: `mail:${message.id}`, kind: "message", text: prompt,
      sender: envelopeSender, senderLabel: message.sender, mailbox: message.mailbox, mailId: message.id, subject: cleanSubject,
    }).catch(() => {});
  }
  refreshGitHubCapabilities(force = false) { return this.githubCapabilities.refresh(force); }
  startGitHubConnect(admin: string, browser: string, requestId: string) { return diagnoseConnect(requestId, "start", m => this.githubConnections.start(admin, browser, m)); }
  completeGitHubConnect(state: string, code: string, admin: string, browser: string, requestId: string) { return diagnoseConnect(requestId, "complete", m => this.githubConnections.complete(state, code, admin, browser, m)); }
  async syncGitHubConnect(userId?: number) { await this.githubConnections.sync(userId, true); return this.githubConnections.snapshot(); }
  disconnectGitHubConnect(kind: "user" | "installation", id: number) { if (kind === "user") this.githubConnections.disconnectUser(id); else this.githubConnections.disconnectInstallation(id); return this.githubConnections.snapshot(); }
  async receiveGitHub(delivery: GitHubDelivery) {
    if (!this.githubConnections.configured()) return { status: 503, code: "unconfigured" };
    const result = this.github.receive(delivery);
    if (result.code === "received") { const alarm = await this.ctx.storage.getAlarm(); if (alarm === null || alarm > Date.now() + 1000) await this.ctx.storage.setAlarm(Date.now() + 1000); }
    await this.ctx.storage.sync(); return result;
  }
  async putGitHubConfig(value: unknown, expectedRevision: string) {
    const wasPaused = !!this.source("github")?.paused, result = this.github.put(value, expectedRevision);
    if (result.ok && wasPaused && !result.current.value.paused) { await this.ctx.storage.put("resumed:github", Date.now()); this.resolveAlerts("github"); }
    if (result.ok) {
      await this.ctx.storage.setAlarm(Date.now() + 1000);
      const keys = this.sql.exec<{ input_key: string }>("SELECT DISTINCT input_key FROM github_receipt WHERE input_key IS NOT NULL AND state IN ('enqueued','suppressed') AND EXISTS (SELECT 1 FROM event_run r WHERE r.input_key=github_receipt.input_key AND r.status='queued') LIMIT 200").toArray();
      this.ctx.waitUntil(Promise.all(keys.map(r => this.env.THREAD.getByName("owner").eventOutcome(r.input_key))).catch(error => logDiag(this.env, this.ctx, { event: "github_resume_wake_failed", thread: "owner", error })));
    }
    return result;
  }
  githubReceipt(id: string) { return this.github.receipt(id); }
  claimGitHubRun(key: string) { return this.github.claim(key); }
  private source(id: string) { return this.sql.exec<SourceRow>("SELECT * FROM event_source WHERE id = ?", id).toArray()[0]; }
  private settings(row: SourceRow): SourceSettings {
    let value: unknown; try { value = JSON.parse(row.settings_json); } catch { value = undefined; }
    return parseSettings(value) ?? (row.id === "github" ? DEFAULT_GITHUB.settings : DEFAULT_SETTINGS);
  }
  async poll(id: string, force = false): Promise<void> {
    const running = this.polls.get(id); if (running) { if (force) this.again.add(id); return running; }
    const task = (async () => {
      for (let first = true; first || this.again.has(id); first = false) { this.again.delete(id); await this.pollOnce(id, force || !first); }
      if (id === "gmail") await this.renewWatch();
      await this.flush();
    })().finally(() => { this.polls.delete(id); });
    this.polls.set(id, task); return task;
  }
  notify(id: string) { return this.poll(id, true); }
  private async pollOnce(id: string, force: boolean): Promise<void> {
    const source = this.sources.get(id), row = this.source(id); if (!source?.poll || !row) return;
    if (id === "outlook") {
      if (this.outlookAuth.status().reauth) { await this.outlookAuthorizationLost("outlook_reauthorize"); return; }
      if (this.sql.exec("SELECT 1 FROM outlook_auth_alert LIMIT 1").toArray().length) await this.syncOutlookAlerts();
    }
    if (!row.enabled || row.paused) return;
    if (!source.configured()) { this.sql.exec("UPDATE event_source SET last_error_code = 'unconfigured' WHERE id = ?", id); return; }
    if (!force && row.last_poll_at !== null && Date.now() - row.last_poll_at < this.settings(row).intervalS * 1000 - 5000) return;
    let cursor = row.cursor, fetched = 0;
    try {
      for (let page = 0; page < PAGES; page++) {
        const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 30_000);
        try {
          const result = await source.poll(cursor, POLL_LIMIT, controller.signal);
          fetched += result.events.length; await this.accept(id, result.events, result.cursor); cursor = result.cursor;
          if (!result.more) break;
        } finally { clearTimeout(timer); }
      }
      if (id === "outlook" && this.outlookAuth.status().reauth) return;
      this.sql.exec("UPDATE event_source SET failures = 0, degraded = 0, last_poll_at = ?, last_error_code = NULL WHERE id = ?", Date.now(), id);
      if (row.degraded) this.resolveAlerts(id);
      console.log({ event: "event_poll", source: id, status: "ok", fetched });
    } catch (error) {
      if (id === "outlook" && this.outlookAuth.status().reauth) return;
      const code = id === "outlook" && error instanceof Error && /^outlook_[a-z_]+$/.test(error.message) ? error.message : errorKind(error), failures = row.failures + 1;
      this.sql.exec("UPDATE event_source SET failures = ?, degraded = ?, last_poll_at = ?, last_error_code = ? WHERE id = ?", failures, failures >= 3 ? 1 : row.degraded, Date.now(), code, id);
      console.log({ event: "event_poll", source: id, status: "failed", code });
      if (failures === 3) await this.alert(`poll:${id}`, id, `外部事件来源 ${id} 连续 3 次拉取失败（${code}），已标记降级，仍会继续重试。`);
    }
  }
  private async accept(id: string, values: readonly unknown[], cursor: string): Promise<void> {
    const row = this.source(id); if (!row) return;
    const settings = this.settings(row), now = Date.now(), prepared: { key: string; event: ExternalEvent }[] = [];
    for (const value of values) { const event = normalizeEvent(value); if (event?.source === id) prepared.push({ key: await eventKey(id, event.externalId), event }); }
    let held = 0, deduped = 0, filtered = 0, dropped = 0;
    this.ctx.storage.transactionSync(() => {
      for (const { key, event } of prepared) {
        if (this.sql.exec("SELECT 1 FROM event_seen WHERE key = ? UNION ALL SELECT 1 FROM event_held WHERE key = ?", key, key).toArray().length) { deduped++; continue; }
        if (suppressed(settings, event)) { filtered++; continue; }
        this.sql.exec("INSERT INTO event_held (key, source, event_json, received_at, reason) VALUES (?, ?, ?, ?, 'merge')", key, id, JSON.stringify(event), now); held++;
      }
      dropped = this.sql.exec("DELETE FROM event_held WHERE key IN (SELECT key FROM event_held WHERE source = ? AND input_key IS NULL ORDER BY received_at, rowid LIMIT max(0, (SELECT COUNT(*) FROM event_held WHERE source = ?) - ?))", id, id, HELD_LIMIT).rowsWritten;
      this.sql.exec("UPDATE event_source SET cursor = ? WHERE id = ?", cursor, id);
    });
    if (prepared.length || values.length) console.log({ event: "event_received", source: id, held, deduped, suppressed: filtered, rejected: values.length - prepared.length, dropped });
    if (dropped) await this.alert(`held:${id}`, id, `外部事件来源 ${id} 积压超过 ${HELD_LIMIT} 件，已丢弃最旧的 ${dropped} 件。`);
  }
  private flush(): Promise<void> { const run = this.flushing.then(() => this.flushNow()); this.flushing = run.catch(() => {}); return run; }
  private async flushNow(): Promise<void> {
    const now = Date.now(); this.github.prune();
    this.sql.exec("DELETE FROM event_seen WHERE delivered_at < ?", now - SEEN_RETENTION); this.sql.exec("DELETE FROM event_run WHERE delivered_at < ? AND status != 'queued'", now - SEEN_RETENTION); this.sql.exec("DELETE FROM gmail_send_receipts WHERE sent_at < ?", now - RECEIPT_RETENTION); this.sql.exec("DELETE FROM outlook_sends WHERE accepted=1 AND accepted_at < ?", now - SEEN_RETENTION);
    for (const id of this.sources.keys()) await this.flushSource(id, now);
    await this.reconcile(now); await this.schedule();
  }
  private async flushSource(id: string, now: number): Promise<void> {
    if (id === "github") this.github.reauthorize();
    for (const { input_key } of this.sql.exec<{ input_key: string }>("SELECT DISTINCT input_key FROM event_held WHERE source = ? AND input_key IS NOT NULL", id).toArray()) await this.deliver(id, input_key);
    const row = this.source(id); if (!row || !row.enabled || row.paused) return;
    const settings = this.settings(row);
    if (id === "github") this.sql.exec("UPDATE event_held SET reason='merge' WHERE source='github' AND input_key IS NULL AND reason='budget'");
    const held = this.sql.exec<HeldRow>("SELECT * FROM event_held WHERE source = ? AND input_key IS NULL ORDER BY received_at, rowid", id).toArray().filter(item => id !== "github" || this.github.ready(item.key));
    const pending = held.filter(i => i.reason !== "budget"); let extras = held.filter(i => i.reason === "budget"); const first = pending[0];
    if (!first) return;
    if (quietRemaining(settings.quietHours, now) > 0) { this.sql.exec("UPDATE event_held SET reason = 'quiet' WHERE source = ? AND input_key IS NULL AND reason = 'merge'", id); return; }
    if (first.received_at + settings.mergeWindowS * 1000 > now) return;
    while (pending.length) {
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM event_run WHERE source = ? AND delivered_at > ?", id, now - HOUR).one().n >= settings.budgetPerHour) {
        for (const item of pending) this.sql.exec("UPDATE event_held SET reason = 'budget' WHERE key = ?", item.key);
        return;
      }
      const batch = pending.splice(0, BATCH), inputKey = batch[0]!.key, keys = [...batch, ...extras].map(i => i.key); extras = [];
      this.ctx.storage.transactionSync(() => {
        if (id === "github") this.github.enqueued(keys, inputKey);
        this.sql.exec("INSERT INTO event_run (input_key, source, keys_json, delivered_at, status) VALUES (?, ?, ?, ?, 'queued')", inputKey, id, JSON.stringify(keys), now);
        for (const key of keys) {
          this.sql.exec("INSERT OR IGNORE INTO event_seen (key, source, delivered_at) VALUES (?, ?, ?)", key, id, now); this.sql.exec("UPDATE event_held SET input_key = ? WHERE key = ?", inputKey, key);
        }
      });
      await this.deliver(id, inputKey);
      if (id === "github") return;
    }
  }
  private async deliver(id: string, inputKey: string): Promise<void> {
    const rows = this.sql.exec<HeldRow>("SELECT * FROM event_held WHERE input_key = ? ORDER BY received_at, rowid", inputKey).toArray();
    const run = this.sql.exec<RunRow>("SELECT * FROM event_run WHERE input_key = ?", inputKey).toArray()[0], owner = ownerQqId(this.env);
    if (!rows.length || !run || (id === "github" && rows.some(i => !this.github.ready(i.key)))) return;
    const events = rows.filter(i => i.reason !== "budget").map(i => JSON.parse(i.event_json) as ExternalEvent);
    const selfId = (await this.env.BRIDGE.getByName("napcat").status().catch(() => undefined))?.selfId ?? "";
    const input: InboundInput = { kind: "event", messageId: inputKey, selfId, userId: owner ?? "owner", nickname: "", target: ownerDeliveryTarget(this.env), text: renderEventInput(id, events, rows.length - events.length, run.delivered_at), routeText: "", time: Math.floor(run.delivered_at / 1000), mentionedSelf: false, replyToId: null, imageCount: 0, replyChannel: owner ? "qq" : "web" };
    if (id === "github" && rows.some(i => !this.github.ready(i.key))) return;
    try { await this.env.THREAD.getByName("owner").deliverEvent(input); }
    catch (error) { logDiag(this.env, this.ctx, { event: "event_delivery_failed", thread: "owner", error, detail: { source: id, key: inputKey } }); return; }
    this.sql.exec("DELETE FROM event_held WHERE input_key = ?", inputKey);
    console.log({ event: "event_delivered", source: id, key: inputKey, events: events.length, extra: rows.length - events.length });
  }
  async finishRun(key: string, status: EventRunStatus): Promise<void> {
    if (status === "queued") return;
    if (key.startsWith("evt_github_")) this.github.finish(key, status);
    const run = this.sql.exec<{ source: string }>("UPDATE event_run SET status = ?, ended_at = ? WHERE input_key = ? AND status = 'queued' RETURNING source", status, Date.now(), key).toArray()[0];
    console.log({ event: "event_turn", key, result: status });
    if (!run || status !== "failed") return;
    const since = await this.ctx.storage.get<number>(`resumed:${run.source}`) ?? 0;
    const recent = this.sql.exec<{ status: string }>("SELECT status FROM event_run WHERE source = ? AND status != 'queued' AND ended_at > ? ORDER BY ended_at DESC, rowid DESC LIMIT 3", run.source, since).toArray();
    if (recent.length < 3 || recent.some(i => i.status !== "failed")) return;
    if (this.sql.exec("UPDATE event_source SET paused = 1, pause_reason = 'turn_failures' WHERE id = ? AND paused = 0", run.source).rowsWritten) {
      if (run.source === "github") { const c = this.github.snapshot(); this.github.put({ ...c.value, paused: true }, c.revision, "turn_failures"); }
      await this.alert(`paused:${run.source}`, run.source, `外部事件来源 ${run.source} 连续 3 次事件回合失败，已暂停；修复后在管理端点恢复。`);
    }
  }
  private async reconcile(now: number): Promise<void> {
    for (const run of this.sql.exec<RunRow>(`SELECT * FROM event_run r WHERE status = 'queued' AND delivered_at < ? AND NOT EXISTS (SELECT 1 FROM event_held h WHERE h.input_key = r.input_key) ORDER BY delivered_at LIMIT 20`, now - RECONCILE_AFTER).toArray()) {
      let outcome: EventRunStatus | undefined; try { outcome = await this.env.THREAD.getByName("owner").eventOutcome(run.input_key); } catch { continue; }
      await this.finishRun(run.input_key, outcome ?? "failed");
    }
  }
  private async schedule(): Promise<void> {
    const now = Date.now(), times: number[] = [];
    for (const id of this.sources.keys()) {
      const row = this.source(id); if (!row || !row.enabled || row.paused) continue;
      const settings = this.settings(row), first = this.sql.exec<HeldRow>("SELECT * FROM event_held WHERE source = ? AND input_key IS NULL AND (reason != 'budget' OR source='github') ORDER BY received_at, rowid LIMIT 1", id).toArray()[0];
      if (first) {
        const quiet = quietRemaining(settings.quietHours, now);
        let due = quiet > 0 ? now + quiet : first.received_at + settings.mergeWindowS * 1000;
        if (id === "github" && this.budgetUsed(id) >= settings.budgetPerHour) due = Math.max(due, this.sql.exec<{ at: number }>("SELECT MIN(delivered_at) AS at FROM event_run WHERE source='github' AND delivered_at > ?", now - HOUR).one().at + HOUR + 1);
        if (id === "github" && !this.github.ready(first.key)) due = Math.max(due, now + MINUTE);
        times.push(due);
      }
    }
    if (this.sql.exec("SELECT 1 FROM event_held WHERE input_key IS NOT NULL LIMIT 1").toArray().length) times.push(now + MINUTE);
    const watch = this.watchTopic() ? this.sql.exec<{ expiration: number }>("SELECT expiration FROM gmail_watch WHERE id = 'owner'").toArray()[0] : undefined;
    if (watch) times.push(watch.expiration - WATCH_RENEW_BEFORE);
    if (times.length) await this.ctx.storage.setAlarm(Math.max(now + 1000, Math.min(...times))); else await this.ctx.storage.deleteAlarm();
  }
  override async alarm(): Promise<void> {
    const sync = this.githubConnections.needsSync() ? this.githubConnections.sync() : Promise.resolve();
    await this.renewWatch(); await this.flush(); await sync; await this.flush();
  }
  async tick(): Promise<void> {
    const sync = this.githubConnections.configured() ? this.githubConnections.sync() : Promise.resolve();
    for (const id of this.sources.keys()) { if (id === "mailbox") continue; if (id === "github") await sync; await this.poll(id); }
  }
  private watchTopic(): string | undefined {
    const t = this.env.GMAIL_PUBSUB_TOPIC?.trim();
    return t && /^projects\/[a-z][a-z0-9-]{4,61}[a-z0-9]\/topics\/[A-Za-z][\w.~+%-]{2,254}$/.test(t) && this.auth.configured() ? t : undefined;
  }
  private async renewWatch(): Promise<void> {
    const topic = this.watchTopic(); if (!topic) return;
    const row = this.sql.exec<{ expiration: number }>("SELECT expiration FROM gmail_watch WHERE id = 'owner'").toArray()[0];
    if (row && row.expiration - Date.now() > WATCH_RENEW_BEFORE) return;
    try {
      const result = await this.gmail.watch(topic);
      this.sql.exec("INSERT OR REPLACE INTO gmail_watch (id, history_id, expiration) VALUES ('owner', ?, ?)", result.historyId, Number(result.expiration));
      this.resolveAlerts("gmail_watch");
    } catch (error) {
      const code = errorKind(error); logDiag(this.env, this.ctx, { event: "gmail_watch_failed", thread: "owner", code, error });
      const registry = this.env.REGISTRY.getByName("main");
      this.ctx.waitUntil(registry.recordAlert({ kind: "event_source", scope: "gmail_watch", origin: ownerQqId(this.env) ? "qq" : "web", episode: `gmail_watch:${row?.expiration ?? 0}`, message: `Gmail Pub/Sub watch 续期失败（${code}），请检查 Gmail 授权与 Pub/Sub 配置。` }).then(() => registry.opsTick()).catch(() => {}));
    }
  }
  private async alert(reason: string, scope: string, text: string): Promise<void> {
    const now = Date.now(), key = `alert:${reason}`, last = await this.ctx.storage.get<number>(key);
    if (last !== undefined && now - last < HOUR) return;
    await this.ctx.storage.put(key, now);
    const registry = this.env.REGISTRY.getByName("main");
    try {
      await registry.recordAlert({ kind: "event_source", scope, origin: ownerQqId(this.env) ? "qq" : "web", episode: `${reason}:${Math.floor(now / HOUR)}`, message: text });
      this.ctx.waitUntil(registry.opsTick().catch(e => logDiag(this.env, this.ctx, { event: "event_alert_failed", thread: "owner", error: e, detail: { reason } })));
    } catch (e) { logDiag(this.env, this.ctx, { event: "event_alert_failed", thread: "owner", error: e, detail: { reason } }); }
  }
  private async gmailCall(work: () => Promise<string>): Promise<GmailResult> { try { return { ok: true, text: await work() }; } catch (e) { return { ok: false, error: errorKind(e) }; } }
  gmailSearch(query: string, maxResults: number) { return this.gmailCall(() => this.gmail.search(query, Math.max(1, Math.min(20, Math.floor(maxResults))))); }
  gmailRead(id: string) { return this.gmailCall(() => this.gmail.read(id)); }
  gmailSend(request: GmailSendRequest): Promise<GmailResult> {
    const existing = this.sends.get(request.idempotencyKey); if (existing) return existing;
    const run = this.gmailCall(async () => {
      const receipt = this.sql.exec<{ message_id: string }>("SELECT message_id FROM gmail_send_receipts WHERE key = ?", request.idempotencyKey).toArray()[0];
      if (receipt) return `已发送 messageId=${receipt.message_id}（同一 idempotencyKey 的重复调用，未再次发送）`;
      const { idempotencyKey, ...mail } = request, sent = await this.gmail.send(mail);
      this.sql.exec("INSERT INTO gmail_send_receipts (key, message_id, sent_at) VALUES (?, ?, ?)", idempotencyKey, sent.id, Date.now());
      return `已发送 messageId=${sent.id} threadId=${sent.threadId}`;
    }).finally(() => { this.sends.delete(request.idempotencyKey); });
    this.sends.set(request.idempotencyKey, run); return run;
  }
  private budgetUsed(id: string) { return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM event_run WHERE source = ? AND delivered_at > ?", id, Date.now() - HOUR).one().n; }
  private heldCount(id?: string) { return id === undefined ? this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM event_held").one().n : this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM event_held WHERE source = ?", id).one().n; }
  health() { return { sources: [...this.sources.values()].map(s => { const r = this.source(s.id); return { id: s.id, enabled: !!r?.enabled && s.configured(), paused: !!r?.paused, degraded: !!r?.degraded, cursor: !!r?.cursor, lastPollAt: r?.last_poll_at ?? null }; }), held: this.heldCount() }; }
  adminStatus() {
    const sources = [...this.sources.values()].map(s => {
      const r = this.source(s.id), settings = r ? this.settings(r) : DEFAULT_SETTINGS;
      return { id: s.id, configured: s.configured(), enabled: !!r?.enabled, paused: !!r?.paused, pauseReason: r?.pause_reason ?? null, degraded: !!r?.degraded, failures: r?.failures ?? 0, cursor: s.id === "outlook" ? !!r?.cursor : r?.cursor ?? null, lastPollAt: r?.last_poll_at ?? null, lastErrorCode: r?.last_error_code ?? null, held: this.heldCount(s.id), budget: { used: this.budgetUsed(s.id), perHour: settings.budgetPerHour }, settings };
    });
    const runs = this.sql.exec<RunRow>(
      "SELECT input_key, source, keys_json, delivered_at, status, ended_at FROM (SELECT input_key, source, keys_json, delivered_at, status, ended_at, rowid AS rid, ROW_NUMBER() OVER (PARTITION BY source ORDER BY delivered_at DESC, rowid DESC) AS rn FROM event_run) WHERE rn <= 20 ORDER BY delivered_at DESC, rid DESC",
    ).toArray().map(r => ({ key: r.input_key, source: r.source, events: (JSON.parse(r.keys_json) as unknown[]).length, deliveredAt: r.delivered_at, status: r.status, endedAt: r.ended_at }));
    const watch = this.sql.exec<{ expiration: number }>("SELECT expiration FROM gmail_watch WHERE id = 'owner'").toArray()[0];
    return { sources, runs, outlook: this.outlookAuth.status(), github: { ...this.github.status(), capabilities: this.githubCapabilities.snapshot(), connections: this.githubConnections.snapshot(), configured: this.githubConnections.configured() }, watch: { topic: !!this.watchTopic(), expiration: watch?.expiration ?? null } };
  }
  async setPaused(id: string, paused: boolean): Promise<boolean> {
    if (!this.sources.has(id) || id === "github") return false;
    this.sql.exec("UPDATE event_source SET paused = ?, pause_reason = ? WHERE id = ?", paused ? 1 : 0, paused ? "manual" : null, id);
    if (!paused) { await this.ctx.storage.put(`resumed:${id}`, Date.now()); this.resolveAlerts(id); await this.flush(); }
    return true;
  }
  async putSettings(id: string, value: unknown): Promise<"ok" | "unknown_source" | "invalid"> {
    if (!this.sources.has(id) || id === "github") return "unknown_source";
    const settings = parseSettings(value); if (!settings) return "invalid";
    this.sql.exec("UPDATE event_source SET settings_json = ? WHERE id = ?", JSON.stringify(settings), id); await this.flush(); return "ok";
  }
}
