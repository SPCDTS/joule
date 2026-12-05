// Cloudflare DO SQLite 单条语句绑定参数上限约为 100，IN 子句统一按 80 分片。
export const SQL_VAR_CHUNK = 80;

export function runInChunks<T extends string | number>(
  items: readonly T[],
  fn: (chunk: readonly T[], placeholders: string) => void,
  chunkSize = SQL_VAR_CHUNK,
): void {
  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize);
    fn(chunk, Array.from({ length: chunk.length }, () => "?").join(","));
  }
}
