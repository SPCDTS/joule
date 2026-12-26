import { AsyncLocalStorage } from "node:async_hooks";

const ALARM_WAIT_OBSERVER = new AsyncLocalStorage<(waitMs: number) => void>();
export const withAlarmWaitObserver = <T>(observer: (waitMs: number) => void, run: () => T): T => ALARM_WAIT_OBSERVER.run(observer, run);
export const MAX_MODEL_REQUEST_BYTES = 18 * 1024 * 1024;

type ModelAlarmOptions = { maxBodyBytes?: number };

async function readBounded(stream: ReadableStream<Uint8Array>, limit: number, signal?: AbortSignal): Promise<ArrayBuffer> {
  const reader = stream.getReader(), chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      if (signal?.aborted) {
        await reader.cancel(signal.reason).catch(() => {});
        signal.throwIfAborted();
      }
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel().catch(() => {});
        throw new Error(`request_too_large: model request body (${bytes} bytes) exceeds limit (${limit} bytes)`);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  if (chunks.length === 1) {
    const only = chunks[0]!;
    if (only.byteOffset === 0 && only.byteLength === only.buffer.byteLength && only.buffer instanceof ArrayBuffer) return only.buffer;
    return only.slice().buffer;
  }
  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body.buffer;
}

/** 在原执行 DO 的新 alarm 事件中发出模型请求，不增加 DO 或转发服务。 */
export class ModelAlarm {
  private readonly requests = new Set<() => Promise<void>>();
  private readonly maxBodyBytes: number;
  constructor(private readonly ctx: DurableObjectState, options: ModelAlarmOptions = {}) { this.maxBodyBytes = options.maxBodyBytes ?? MAX_MODEL_REQUEST_BYTES; }
  get pending() { return this.requests.size > 0; }
  readonly fetch: typeof fetch = async (input, init) => {
    const sourceRequest = input instanceof Request ? input : undefined;
    const bodyInput = init?.body === undefined ? sourceRequest?.body : init.body;
    const method = init?.method ?? sourceRequest?.method ?? "GET";
    const headers = new Headers(init?.headers ?? sourceRequest?.headers);
    const signal = (init?.signal === undefined ? sourceRequest?.signal : init.signal ?? undefined) ?? new AbortController().signal;
    signal.throwIfAborted();
    let body: BodyInit | undefined = bodyInput ?? undefined;
    let bytes = 0;
    if (typeof bodyInput === "string") bytes = Buffer.byteLength(bodyInput, "utf8");
    else if (bodyInput instanceof ArrayBuffer || ArrayBuffer.isView(bodyInput)) bytes = bodyInput.byteLength;
    else if (bodyInput instanceof Blob) { bytes = bodyInput.size; }
    else if (bodyInput instanceof ReadableStream) { body = await readBounded(bodyInput as ReadableStream<Uint8Array>, this.maxBodyBytes, signal); bytes = (body as ArrayBuffer).byteLength; }
    else if (bodyInput) {
      const normalized = new Request(sourceRequest ?? input, init);
      normalized.headers.forEach((value, key) => headers.set(key, value));
      body = normalized.body ? await readBounded(normalized.body, this.maxBodyBytes, signal) : undefined;
      bytes = body ? (body as ArrayBuffer).byteLength : 0;
    }
    if (bytes > this.maxBodyBytes) throw new Error(`request_too_large: model request body (${bytes} bytes) exceeds limit (${this.maxBodyBytes} bytes)`);
    const url = sourceRequest?.url ?? String(input), onWait = ALARM_WAIT_OBSERVER.getStore(), enqueuedAt = Date.now(), result = Promise.withResolvers<Response>();
    const run = async () => {
      try {
        signal.throwIfAborted();
        onWait?.(Math.max(0, Date.now() - enqueuedAt));
        const requestBody = body; body = undefined;
        result.resolve(await fetch(url, { method, headers, body: requestBody, signal, redirect: "manual" }));
      } catch (error) { result.reject(error); }
    };
    const abort = () => { this.requests.delete(run); result.reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else { this.requests.add(run); void this.ctx.storage.setAlarm(Date.now()).catch(result.reject); }
    try { return await result.promise; }
    finally { this.requests.delete(run); signal.removeEventListener("abort", abort); }
  };
  /** 必须在 alarm() 的第一行调用，不能先 await 配置、存储或其他 RPC。 */
  dispatch(): void {
    const requests = [...this.requests];
    this.requests.clear();
    for (const run of requests) this.ctx.waitUntil(run());
  }
}
