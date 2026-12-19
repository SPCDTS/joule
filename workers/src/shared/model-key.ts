export function requestModelKey(provider: string, model: string): string {
  const prefix = provider?.trim();
  const id = model?.trim();
  if (!id) return "";
  if (!prefix || id.startsWith(`${prefix}/`)) return id;
  return `${prefix}/${id}`;
}
