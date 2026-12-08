import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { ADMIN_PAGE_SIZE } from "./page-size";
export { ADMIN_PAGE_SIZE };
const CursorSchema = Type.Object({ at: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }), id: Type.String({ minLength: 1, maxLength: 1024 }) }, { additionalProperties: false });
export type AdminCursor = Static<typeof CursorSchema>;
export function parseAdminCursor(raw: string | null): AdminCursor | undefined {
  if (raw === null) return;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("invalid_cursor"); }
  if (!Check(CursorSchema, value)) throw new Error("invalid_cursor");
  return value;
}
export const readAdminCursor = (url: URL): AdminCursor | undefined => parseAdminCursor(url.searchParams.get("cursor"));
export function nextAdminCursor<T>(rows: T[], cursor: (row: T) => AdminCursor): string | undefined {
  const last = rows[ADMIN_PAGE_SIZE - 1];
  return rows.length > ADMIN_PAGE_SIZE && last !== undefined ? JSON.stringify(cursor(last)) : undefined;
}
