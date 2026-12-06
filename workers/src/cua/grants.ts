import { Check } from 'typebox/value';
import { CuaCapsInput, CuaDeviceGrantInput, CuaGrantInput, CuaNameInput, CuaScope, type CuaGrantList } from './contracts';

const ACTIVE_ANDROID = `space_id LIKE 'android:%' AND EXISTS (SELECT 1 FROM cua_android_devices d WHERE d.space_id=cua_device_grants.space_id AND d.revision=cua_device_grants.server_revision AND d.enabled=1)`;
const ANY_ANDROID = `space_id LIKE 'android:%' AND EXISTS (SELECT 1 FROM cua_android_devices d WHERE d.space_id=cua_device_grants.space_id AND d.revision=cua_device_grants.server_revision)`;

export class CuaGrants {
  constructor(private readonly storage: DurableObjectStorage) {}
  private get sql() { return this.storage.sql; }
  initialize() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS cua_device_grants (scope TEXT NOT NULL, space_id TEXT NOT NULL, server_revision TEXT NOT NULL, updated_at INTEGER NOT NULL, grant_id TEXT NOT NULL DEFAULT '', cap_epochs TEXT NOT NULL DEFAULT '{}', capabilities TEXT NOT NULL DEFAULT '[]', PRIMARY KEY(scope,space_id));
      CREATE INDEX IF NOT EXISTS cua_device_grants_space ON cua_device_grants(space_id);
      CREATE TABLE IF NOT EXISTS cua_device_names (space_id TEXT PRIMARY KEY, name TEXT NOT NULL);
      DROP TRIGGER IF EXISTS cua_names_on_insert; DROP TRIGGER IF EXISTS cua_names_on_update; DROP TRIGGER IF EXISTS cua_names_on_replacement; DROP TRIGGER IF EXISTS cua_names_on_delete; DROP TRIGGER IF EXISTS cua_grants_on_replacement; DROP TRIGGER IF EXISTS cua_grants_on_toggle; DROP TRIGGER IF EXISTS cua_grants_on_delete;
      INSERT OR IGNORE INTO mcp_server_meta VALUES('cua_grants_revision',lower(hex(randomblob(16))));`);
  }
  private bumpRevision() { this.sql.exec("UPDATE mcp_server_meta SET value=? WHERE key='cua_grants_revision'", crypto.randomUUID()); }
  purgeDesktopOnCredentialChange(): void { this.sql.exec("DELETE FROM cua_device_names WHERE space_id NOT LIKE 'android:%'"); this.sql.exec("DELETE FROM cua_device_grants WHERE space_id NOT LIKE 'android:%'"); this.bumpRevision(); }
  onCuaServerToggle(oldAccessRevision: string, newAccessRevision: string): void { this.sql.exec("UPDATE cua_device_grants SET server_revision=? WHERE space_id NOT LIKE 'android:%' AND server_revision=?", newAccessRevision, oldAccessRevision); this.bumpRevision(); }
  private revision() { return this.sql.exec<{ value: string }>("SELECT value FROM mcp_server_meta WHERE key='cua_grants_revision'").one().value; }
  private serverRevision(requireEnabled = true) {
    return this.sql.exec<{ revision: string }>("SELECT json_extract(config,'$.access.revision') AS revision FROM mcp_servers WHERE id='cua' AND (?=0 OR json_extract(config,'$.enabled')=1) AND secret IS NOT NULL AND json_extract(config,'$.transport.kind')='reverse-websocket'", Number(requireEnabled)).toArray()[0]?.revision;
  }
  private androidRevision(space: string, requireEnabled = true) {
    return this.sql.exec<{ revision: string }>('SELECT revision FROM cua_android_devices WHERE space_id=? AND (?=0 OR enabled=1)', space, Number(requireEnabled)).toArray()[0]?.revision;
  }
  names(ids: string[], desktopRevision?: string) {
    if (!ids.length) return {};
    const desktopOk = desktopRevision !== undefined && this.serverRevision() === desktopRevision;
    const rows = this.sql.exec<{ space_id: string; name: string }>(
      `SELECT space_id,name FROM cua_device_names WHERE space_id IN (SELECT value FROM json_each(?)) AND ((space_id LIKE 'android:%' AND EXISTS (SELECT 1 FROM cua_android_devices d WHERE d.space_id=cua_device_names.space_id AND d.enabled=1)) OR (?=1 AND space_id NOT LIKE 'android:%'))`,
      JSON.stringify(ids), Number(desktopOk),
    );
    return Object.fromEntries(Array.from(rows, r => [r.space_id, r.name])) as Record<string, string>;
  }
  rename(input: CuaNameInput, verifiedRevision: string) {
    if (!Check(CuaNameInput, input)) return { status: 'invalid' as const };
    return this.storage.transactionSync(() => {
      const current = this.sql.exec<{ name: string }>('SELECT name FROM cua_device_names WHERE space_id=?', input.space).toArray()[0]?.name ?? '';
      const valid = input.space.startsWith('android:') ? this.androidRevision(input.space, true) === verifiedRevision : this.serverRevision() === verifiedRevision;
      if (!valid || this.revision() !== input.expectedRevision || current !== input.expectedName) return { status: 'conflict' as const };
      const name = input.name.trim();
      if (name) this.sql.exec('INSERT INTO cua_device_names VALUES(?,?) ON CONFLICT(space_id) DO UPDATE SET name=excluded.name', input.space, name);
      else this.sql.exec('DELETE FROM cua_device_names WHERE space_id=?', input.space);
      return { status: 'ok' as const, name };
    });
  }
  assigned(scope: string, serverRevision?: string): string[] { return Object.keys(this.grantVersions(scope, serverRevision)); }
  grantVersions(scope: string, serverRevision?: string): Record<string, string> {
    if (!Check(CuaScope, scope)) return {};
    const desktopRev = serverRevision && this.serverRevision() === serverRevision ? serverRevision : '';
    return Object.fromEntries(Array.from(this.sql.exec<{ space_id: string; grant_id: string }>(`SELECT space_id,grant_id FROM cua_device_grants WHERE scope=? AND ((${ACTIVE_ANDROID}) OR (? != '' AND space_id NOT LIKE 'android:%' AND server_revision=?)) ORDER BY space_id`, scope, desktopRev, desktopRev), r => [r.space_id, r.grant_id]));
  }
  capEpochs(scope: string, space?: string, grant?: string): Record<string, Record<string, string>> {
    if (!Check(CuaScope, scope)) return {};
    const cond = space !== undefined && grant !== undefined ? 'scope=? AND space_id=? AND grant_id=?' : space !== undefined ? 'scope=? AND space_id=?' : 'scope=?';
    const args = space !== undefined && grant !== undefined ? [scope, space, grant] : space !== undefined ? [scope, space] : [scope];
    return Object.fromEntries(Array.from(this.sql.exec<{ space_id: string; cap_epochs: string }>(`SELECT space_id,cap_epochs FROM cua_device_grants WHERE ${cond} AND ${ACTIVE_ANDROID}`, ...args), r => [r.space_id, JSON.parse(r.cap_epochs)]));
  }
  setCapabilities(input: CuaCapsInput, verifiedRevision?: string) {
    if (!Check(CuaCapsInput, input)) return { status: 'invalid' as const };
    return this.storage.transactionSync(() => {
      if (this.revision() !== input.expectedRevision) return { status: 'conflict' as const };
      const revision = this.androidRevision(input.space, false);
      if (!revision || (verifiedRevision !== undefined && this.androidRevision(input.space, true) !== verifiedRevision)) return { status: 'conflict' as const };
      const row = this.sql.exec<{ capabilities: string; cap_epochs: string }>('SELECT capabilities,cap_epochs FROM cua_device_grants WHERE scope=? AND space_id=? AND server_revision=?', input.scope, input.space, revision).toArray()[0];
      if (!row || (verifiedRevision === undefined && input.caps.some(c => !JSON.parse(row.capabilities).includes(c)))) return { status: 'invalid' as const };
      const next = JSON.stringify([...input.caps].sort());
      if (next !== row.capabilities) {
        const old = JSON.parse(row.cap_epochs) as Record<string, string>;
        const epochs = Object.fromEntries(input.caps.map(cap => [cap, old[cap] ?? crypto.randomUUID().replaceAll('-', '')]));
        this.sql.exec('UPDATE cua_device_grants SET capabilities=?,cap_epochs=?,updated_at=? WHERE scope=? AND space_id=?', next, JSON.stringify(epochs), Date.now(), input.scope, input.space);
        this.bumpRevision();
      }
      return { status: 'ok' as const, ...this.list() };
    });
  }
  list(scope?: string): CuaGrantList {
    const desktopRev = this.serverRevision(false) ?? '', byScope = new Map<string, CuaGrantList['grants'][number]>();
    for (const row of this.sql.exec<{ scope: string; space_id: string; capabilities: string }>(`SELECT scope,space_id,capabilities FROM cua_device_grants WHERE (? IS NULL OR scope=?) AND ((${ANY_ANDROID}) OR (? != '' AND space_id NOT LIKE 'android:%' AND server_revision=?)) ORDER BY scope,space_id`, scope ?? null, scope ?? null, desktopRev, desktopRev)) {
      const grant = byScope.get(row.scope) ?? { scope: row.scope, spaces: [] };
      grant.spaces.push(row.space_id);
      if (row.space_id.startsWith('android:')) (grant.capabilities ??= {})[row.space_id] = JSON.parse(row.capabilities);
      byScope.set(row.scope, grant);
    }
    return { revision: this.revision(), grants: [...byScope.values()] };
  }
  replace(input: CuaGrantInput, verifiedDesktopRevision?: string, verifiedAndroidRevisions?: Record<string, string>) {
    if (!Check(CuaGrantInput, input)) return { status: 'invalid' as const };
    return this.storage.transactionSync(() => {
      if (this.revision() !== input.expectedRevision || (verifiedDesktopRevision !== undefined && this.serverRevision() !== verifiedDesktopRevision)) return { status: 'conflict' as const };
      if (verifiedAndroidRevisions) for (const [sp, rev] of Object.entries(verifiedAndroidRevisions)) if (this.androidRevision(sp, true) !== rev) return { status: 'conflict' as const };
      const desktopRev = this.serverRevision(false) ?? '';
      const kept = new Set(this.sql.exec<{ space_id: string }>(`SELECT space_id FROM cua_device_grants WHERE scope=? AND ((${ANY_ANDROID}) OR (? != '' AND space_id NOT LIKE 'android:%' AND server_revision=?))`, input.scope, desktopRev, desktopRev).toArray().map(r => r.space_id));
      const inserts: Array<[string, string]> = [];
      for (const id of input.spaces) {
        if (kept.has(id)) continue;
        const rev = id.startsWith('android:') ? (verifiedAndroidRevisions?.[id] && this.androidRevision(id, true) === verifiedAndroidRevisions[id] ? verifiedAndroidRevisions[id] : undefined) : verifiedDesktopRevision;
        if (!rev) return { status: 'invalid' as const };
        inserts.push([id, rev]);
      }
      for (const [id, rev] of inserts) this.sql.exec('INSERT OR IGNORE INTO cua_device_grants(scope,space_id,server_revision,updated_at,grant_id) VALUES(?,?,?,?,lower(hex(randomblob(16))))', input.scope, id, rev, Date.now());
      this.sql.exec('DELETE FROM cua_device_grants WHERE scope=? AND space_id NOT IN (SELECT value FROM json_each(?))', input.scope, JSON.stringify(input.spaces));
      this.bumpRevision();
      return { status: 'ok' as const, ...this.list() };
    });
  }
  replaceForDevice(input: CuaDeviceGrantInput, verifiedRevision?: string) {
    if (!Check(CuaDeviceGrantInput, input)) return { status: 'invalid' as const };
    return this.storage.transactionSync(() => {
      if (this.revision() !== input.expectedRevision) return { status: 'conflict' as const };
      const scopes = JSON.stringify(input.scopes), isAndroid = input.space.startsWith('android:');
      if (verifiedRevision !== undefined) {
        if ((isAndroid ? this.androidRevision(input.space, true) : this.serverRevision()) !== verifiedRevision) return { status: 'conflict' as const };
        for (const scope of input.scopes) this.sql.exec('INSERT OR IGNORE INTO cua_device_grants(scope,space_id,server_revision,updated_at,grant_id) VALUES(?,?,?,?,lower(hex(randomblob(16))))', scope, input.space, verifiedRevision, Date.now());
      } else {
        const rev = (isAndroid ? this.androidRevision(input.space, false) : this.serverRevision(false)) ?? '';
        if (this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM cua_device_grants WHERE space_id=? AND server_revision=? AND scope IN (SELECT value FROM json_each(?))', input.space, rev, scopes).one().n !== input.scopes.length) return { status: 'invalid' as const };
      }
      this.sql.exec('DELETE FROM cua_device_grants WHERE space_id=? AND scope NOT IN (SELECT value FROM json_each(?))', input.space, scopes);
      this.bumpRevision();
      return { status: 'ok' as const, ...this.list() };
    });
  }
}
