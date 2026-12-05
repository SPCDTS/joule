const VALID_VIEWS = new Set(["usage", "executions", "chat", "models", "memory", "operations", "access", "workspace"]);

export function isSpecialHash(hash: string): boolean {
  if (!hash || hash.startsWith("#v=")) return false;
  if (hash.startsWith("#cloudflare?") || /^#mcp-server=[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(hash)) return true;
  const query = new URLSearchParams(hash.slice(1));
  return query.has("state") && (query.has("code") || query.has("error"));
}

export function parseNavHash(hash: string): { view: string; subtab?: string } | null {
  if (!hash || isSpecialHash(hash)) return null;
  const match = /^#v=([a-z]+)(?:\/([a-z0-9-]+))?$/.exec(hash);
  if (!match) return null;
  const view = match[1]!;
  if (!VALID_VIEWS.has(view)) return null;
  return match[2] ? { view, subtab: match[2] } : { view };
}

export function syncNavHash(view: string, subtab?: string, push = false): void {
  if (typeof location === "undefined" || typeof history === "undefined") return;
  if (isSpecialHash(location.hash)) return;
  const targetHash = view === "usage" && !subtab ? "" : `#v=${view}${subtab ? "/" + subtab : ""}`;
  if (location.hash === targetHash) return;
  const nextUrl = `${location.pathname}${location.search || ""}${targetHash}`;
  if (push && typeof history.pushState === "function") history.pushState(null, "", nextUrl);
  else if (typeof history.replaceState === "function") history.replaceState(null, "", nextUrl);
}
