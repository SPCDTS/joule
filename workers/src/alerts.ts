import type { AdminCursor } from "./admin/pagination";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import type { OpsSettings } from "./settings";

export const AlertKindSchema = Type.Union([
  Type.Literal("model_auth"),
  Type.Literal("credential_login"),
  Type.Literal("model_failures"),
  Type.Literal("qq_disconnect"),
  Type.Literal("schedule_paused"),
  Type.Literal("event_source"),
  Type.Literal("sandbox_error"),
]);
export const AlertInputSchema = Type.Object({ kind: AlertKindSchema, scope: Type.String({ minLength: 1, maxLength: 100 }),
  episode: Type.String({ minLength: 1, maxLength: 200 }), origin: Type.Union([Type.Literal("qq"),Type.Literal("web")]),
  message: Type.String({ minLength: 1, maxLength: 1000 }) }, { additionalProperties: false });
export type AlertInput = Static<typeof AlertInputSchema>;
export type AlertView = AlertInput & {
  id: string;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
  ackedAt: number | null;
  notifiedAt: number | null;
  deliveryId: string | null;
  status: string;
  occurrences: number;
  lastSeenAt: number;
};
type AlertRow = {
  id: string;
  kind: AlertInput["kind"];
  scope: string;
  episode: string;
  origin: AlertInput["origin"];
  message: string;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
  acked_at?: number | null;
  notified_at: number | null;
  delivery_id: string | null;
  status: string;
  occurrences?: number;
  last_seen_at?: number | null;
};
export type TurnReport = { scope:string; origin:"qq"|"web"; outcome:"ok"|"failed"|"auth_failed" };

/** 告警 episode 和发送 ID 均持久化；网页来源只进入面板。 */
export class AlertStore {
  constructor(private readonly storage:DurableObjectStorage){
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS ops_alerts(id TEXT PRIMARY KEY,kind TEXT NOT NULL,scope TEXT NOT NULL,episode TEXT NOT NULL,origin TEXT NOT NULL,message TEXT NOT NULL,
      created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,closed_at INTEGER,acked_at INTEGER,notified_at INTEGER,delivery_id TEXT,status TEXT NOT NULL,
      occurrences INTEGER NOT NULL DEFAULT 1,last_seen_at INTEGER);
      CREATE INDEX IF NOT EXISTS ops_alert_recent ON ops_alerts(updated_at DESC,id);
      CREATE INDEX IF NOT EXISTS ops_alert_active ON ops_alerts(origin,closed_at,created_at);
      CREATE INDEX IF NOT EXISTS ops_alert_open ON ops_alerts(closed_at,updated_at DESC,id);
      CREATE INDEX IF NOT EXISTS ops_alert_close ON ops_alerts(kind,scope,origin,closed_at);
      CREATE TABLE IF NOT EXISTS ops_turn_failures(scope TEXT NOT NULL,origin TEXT NOT NULL,failures INTEGER NOT NULL,episode TEXT NOT NULL,PRIMARY KEY(scope,origin));
      CREATE TABLE IF NOT EXISTS ops_alert_throttle(key TEXT PRIMARY KEY,at INTEGER NOT NULL);`);
    const columns = storage.sql.exec<{ name: string }>("PRAGMA table_info(ops_alerts)").toArray();
    if (!columns.some(c => c.name === "acked_at")) storage.sql.exec("ALTER TABLE ops_alerts ADD COLUMN acked_at INTEGER");
    if (!columns.some(c => c.name === "occurrences")) storage.sql.exec("ALTER TABLE ops_alerts ADD COLUMN occurrences INTEGER NOT NULL DEFAULT 1");
    if (!columns.some(c => c.name === "last_seen_at")) storage.sql.exec("ALTER TABLE ops_alerts ADD COLUMN last_seen_at INTEGER");
  }
  private view(row:AlertRow):AlertView{
    return {
      id: row.id,
      kind: row.kind,
      scope: row.scope,
      episode: row.episode,
      origin: row.origin,
      message: row.message,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      closedAt: row.closed_at,
      ackedAt: row.acked_at ?? null,
      notifiedAt: row.notified_at,
      deliveryId: row.delivery_id,
      status: row.status,
      occurrences: row.occurrences ?? 1,
      lastSeenAt: row.last_seen_at ?? row.updated_at,
    };
  }
  private get(id:string):AlertView|undefined{const row=this.storage.sql.exec<AlertRow>("SELECT * FROM ops_alerts WHERE id=?",id).toArray()[0];return row?this.view(row):undefined;}
  private prune(keepId: string): void {
    this.storage.sql.exec("DELETE FROM ops_alerts WHERE id IN (SELECT id FROM ops_alerts WHERE id<>? ORDER BY closed_at IS NULL DESC,updated_at DESC,id LIMIT -1 OFFSET 499)", keepId);
  }
  list(limit=100,before?:AdminCursor):AlertView[]{
    const args=before?[before.at,before.at,before.id]:[];
    return this.storage.sql.exec<AlertRow>("SELECT * FROM ops_alerts"+(before?" WHERE updated_at<? OR (updated_at=? AND id>?)":"")+" ORDER BY updated_at DESC,id LIMIT ?",...args,Math.min(200,Math.max(1,limit))).toArray().map(row=>this.view(row));
  }
  active(limit=50):AlertView[]{
    return this.storage.sql.exec<AlertRow>("SELECT * FROM ops_alerts WHERE closed_at IS NULL ORDER BY updated_at DESC,id LIMIT ?",Math.min(200,Math.max(1,limit))).toArray().map(row=>this.view(row));
  }
  activeCount():number{
    return this.storage.sql.exec<{n:number}>("SELECT COUNT(*) AS n FROM ops_alerts WHERE closed_at IS NULL").one().n;
  }
  unackedCount():number{
    return this.storage.sql.exec<{n:number}>("SELECT COUNT(*) AS n FROM ops_alerts WHERE closed_at IS NULL AND acked_at IS NULL").one().n;
  }
  record(input:AlertInput,now=Date.now()):AlertView{
    if(!Check(AlertInputSchema,input))throw new Error("invalid_alert");
    const id=JSON.stringify([input.kind,input.scope,input.origin,input.episode]);
    const existed = Boolean(this.get(id));
    this.storage.sql.exec(`INSERT INTO ops_alerts(id,kind,scope,episode,origin,message,created_at,updated_at,status,occurrences,last_seen_at) VALUES (?,?,?,?,?,?,?,?,?,1,?)
      ON CONFLICT(id) DO UPDATE SET message=excluded.message,updated_at=excluded.updated_at,last_seen_at=excluded.last_seen_at,occurrences=ops_alerts.occurrences+1
      WHERE ops_alerts.closed_at IS NULL`,
      id, input.kind, input.scope, input.episode, input.origin, input.message, now, now, input.origin==="web"?"panel":"pending", now);
    if(!existed) this.prune(id);
    const row=this.get(id);if(!row)throw new Error("alert_not_found");return row;
  }
  /** 记录恢复通知：默认预关闭（closed_at=now），绝不产生长期滞留的伪活跃告警。 */
  recordRecoveryNotice(input:AlertInput,now=Date.now()):AlertView{
    if(!Check(AlertInputSchema,input))throw new Error("invalid_alert");
    const id=JSON.stringify([input.kind,input.scope,input.origin,input.episode]);
    const existed = Boolean(this.get(id));
    const status = input.origin === "qq" ? "notice_pending" : "resolved";
    this.storage.sql.exec(`INSERT OR IGNORE INTO ops_alerts(id,kind,scope,episode,origin,message,created_at,updated_at,closed_at,status,occurrences,last_seen_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,?)`,
      id, input.kind, input.scope, input.episode, input.origin, input.message, now, now, now, status, now);
    if(!existed) this.prune(id);
    const row=this.get(id);if(!row)throw new Error("alert_not_found");return row;
  }
  ack(id:string,now=Date.now()):AlertView|undefined{
    const existing = this.get(id);
    if (!existing) return undefined;
    if (existing.closedAt !== null) return existing;
    this.storage.sql.exec(
      "UPDATE ops_alerts SET acked_at=COALESCE(acked_at,?),updated_at=?,status=CASE WHEN status IN ('pending','panel') THEN 'acked' ELSE status END WHERE id=? AND closed_at IS NULL",
      now, now, id,
    );
    return this.get(id);
  }
  resolveById(id:string,now=Date.now()):AlertView|undefined{
    const existing = this.get(id);
    if (!existing) return undefined;
    this.storage.sql.exec(
      "UPDATE ops_alerts SET closed_at=COALESCE(closed_at,?),updated_at=?,status='resolved' WHERE id=?",
      now, now, id,
    );
    return this.get(id);
  }
  close(kind:AlertInput["kind"],scope:string,origin:AlertInput["origin"],now=Date.now()):void{
    this.storage.sql.exec("UPDATE ops_alerts SET closed_at=?,updated_at=?,status=CASE WHEN status IN ('pending','panel','acked') THEN 'resolved' ELSE status END WHERE kind=? AND scope=? AND origin=? AND closed_at IS NULL",now,now,kind,scope,origin);
  }
  recordTurn(input:TurnReport,now=Date.now()):void{
    if(input.outcome==="ok"){
      this.storage.sql.exec("DELETE FROM ops_turn_failures WHERE scope=? AND origin=?",input.scope,input.origin);
      this.close("model_auth",input.scope,input.origin,now);this.close("model_failures",input.scope,input.origin,now);return;
    }
    const previous=this.storage.sql.exec<{failures:number;episode:string}>("SELECT failures,episode FROM ops_turn_failures WHERE scope=? AND origin=?",input.scope,input.origin).toArray()[0];
    const failures=(previous?.failures??0)+1,episode=previous?.episode??crypto.randomUUID();
    this.storage.sql.exec("INSERT INTO ops_turn_failures(scope,origin,failures,episode) VALUES (?,?,?,?) ON CONFLICT(scope,origin) DO UPDATE SET failures=excluded.failures",input.scope,input.origin,failures,episode);
    if(input.outcome==="auth_failed")this.record({kind:"model_auth",scope:input.scope,origin:input.origin,episode,message:"模型鉴权失败，请在管理面板检查模型登录与凭据。"},now);
    if(failures>=3)this.record({kind:"model_failures",scope:input.scope,origin:input.origin,episode,message:`${input.scope} 连续三次回合失败，请在管理面板检查。`},now);
  }
  pending(settings:OpsSettings,now=Date.now()):AlertView[]{
    if(!settings.alertOwner)return [];
    return this.storage.sql.exec<AlertRow>(
      "SELECT * FROM ops_alerts WHERE origin='qq' AND ((closed_at IS NULL AND acked_at IS NULL AND status IN ('pending','queued','sending')) OR status IN ('notice_pending','notice_queued','notice_sending')) ORDER BY created_at,id LIMIT 10",
    ).toArray().map(row=>this.view(row)).filter(row=>
      row.status.startsWith("notice_")
      || row.deliveryId!==null
      || this.allowed(`${row.kind}:${row.scope}`,settings.alertThrottleMinutes*60000,now) && this.allowed("owner",settings.ownerAlertThrottleMinutes*60000,now),
    );
  }
  claim(id:string,now=Date.now()):string{
    const row=this.get(id);if(!row)throw new Error("alert_not_found");
    if(row.deliveryId)return row.deliveryId;
    const deliveryId=`alert:${crypto.randomUUID()}`;
    const isNotice = row.status.startsWith("notice_");
    this.storage.sql.exec("UPDATE ops_alerts SET delivery_id=?,updated_at=?,status=? WHERE id=?",deliveryId,now,isNotice?"notice_queued":"queued",id);
    if (!isNotice) {
      for(const key of ["owner",`${row.kind}:${row.scope}`])this.storage.sql.exec("INSERT INTO ops_alert_throttle(key,at) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET at=excluded.at",key,now);
    }
    return deliveryId;
  }
  settle(id:string,state:string,now=Date.now()):void{
    const row = this.get(id);
    const isNotice = row?.status.startsWith("notice_") ?? false;
    const nextStatus = isNotice ? (state === "sent" ? "resolved" : state === "queued" ? "notice_queued" : `notice_${state}`) : state;
    this.storage.sql.exec("UPDATE ops_alerts SET status=?,updated_at=?,notified_at=CASE WHEN ?='sent' THEN ? ELSE notified_at END WHERE id=?",nextStatus,now,state,now,id);
  }
  private allowed(key:string,delay:number,now:number):boolean{const at=this.storage.sql.exec<{at:number}>("SELECT at FROM ops_alert_throttle WHERE key=?",key).toArray()[0]?.at;return at===undefined||now-at>=delay;}
}
