import { Check } from 'typebox/value';
import { CuaNameInput } from './contracts';

export class CuaGrants {
  constructor(private readonly storage: DurableObjectStorage) {}
  private get sql() { return this.storage.sql; }
  initialize() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS cua_device_names (space_id TEXT PRIMARY KEY, name TEXT NOT NULL);
      DROP TRIGGER IF EXISTS cua_names_on_insert; DROP TRIGGER IF EXISTS cua_names_on_update; DROP TRIGGER IF EXISTS cua_names_on_replacement; DROP TRIGGER IF EXISTS cua_names_on_delete; DROP TRIGGER IF EXISTS cua_grants_on_replacement; DROP TRIGGER IF EXISTS cua_grants_on_toggle; DROP TRIGGER IF EXISTS cua_grants_on_delete;
      INSERT OR IGNORE INTO mcp_server_meta VALUES('cua_grants_revision',lower(hex(randomblob(16))));`);
  }
  private bumpRevision() { this.sql.exec("UPDATE mcp_server_meta SET value=? WHERE key='cua_grants_revision'", crypto.randomUUID()); }
  purgeDesktopOnCredentialChange(): void {
    this.sql.exec("DELETE FROM cua_device_names WHERE space_id NOT LIKE 'android:%'");
    if (this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cua_device_grants'").toArray().length) {
      this.sql.exec("DELETE FROM cua_device_grants WHERE space_id NOT LIKE 'android:%'");
    }
    this.bumpRevision();
  }
  revision() { return this.sql.exec<{ value: string }>("SELECT value FROM mcp_server_meta WHERE key='cua_grants_revision'").one().value; }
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
}
