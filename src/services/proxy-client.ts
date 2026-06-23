import type { Env } from "../env";
import { AppError } from "../utils/errors";

type WebshareProxyCandidate = {
  label: string;
  host: string;
  port: string;
  username: string;
  password: string;
};

const proxyOperationTimeoutMs = 5000;

export function proxyAvailable(env: Env): boolean {
  return proxyCandidates(env).length > 0;
}

export function proxyCandidates(env: Env): WebshareProxyCandidate[] {
  const candidates: WebshareProxyCandidate[] = [];

  if (env.WEBSHARE_PROXY_HOST && env.WEBSHARE_PROXY_PORT && env.WEBSHARE_USERNAME && env.WEBSHARE_PASSWORD) {
    candidates.push({
      label: "default",
      host: env.WEBSHARE_PROXY_HOST,
      port: env.WEBSHARE_PROXY_PORT,
      username: env.WEBSHARE_USERNAME,
      password: env.WEBSHARE_PASSWORD
    });
  }

  for (const candidate of parseProxyPool(env.WEBSHARE_PROXY_POOL)) {
    if (!candidates.some((existing) => existing.host === candidate.host && existing.port === candidate.port)) {
      candidates.push(candidate);
    }
  }

  return candidates;
}

export async function fetchViaWebshareProxy(url: string, env: Env): Promise<Response> {
  const candidates = proxyCandidates(env);
  if (candidates.length === 0) {
    throw new AppError("proxy_unavailable", "代理未配置，请先设置 Webshare Worker secrets。");
  }

  const target = new URL(url);
  if (!isAllowedProxyTarget(target)) {
    throw new AppError("invalid_request", "代理只允许请求 YouTube watch 和 timedtext 字幕地址。");
  }

  if (env.APP_ENV === "test") {
    return fetch(url);
  }

  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      return await fetchViaConnect(target, candidate);
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown";
      failures.push(`${candidate.label}:${message}`);
    }
  }

  throw new AppError("proxy_failed", `所有 Webshare 代理均抓取失败：${failures.join("；")}`);
}

function parseProxyPool(value?: string): WebshareProxyCandidate[] {
  if (!value) return [];
  return value
    .split("|")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [label, host, port, username, password] = entry.split(",").map((part) => part.trim());
      if (!label || !host || !port || !username || !password) return null;
      return { label, host, port, username, password };
    })
    .filter((candidate): candidate is WebshareProxyCandidate => Boolean(candidate));
}

function isAllowedProxyTarget(url: URL): boolean {
  return (
    (url.protocol === "https:" && (url.hostname === "www.youtube.com" || url.hostname === "youtube.com") && url.pathname === "/watch") ||
    (url.protocol === "https:" && url.hostname === "www.youtube.com" && url.pathname === "/api/timedtext") ||
    (url.protocol === "https:" && url.hostname === "video.google.com" && url.pathname === "/timedtext")
  );
}

async function fetchViaConnect(target: URL, proxy: WebshareProxyCandidate): Promise<Response> {
  const { connect } = await import("cloudflare:sockets");
  const socket = connect(
    {
      hostname: proxy.host,
      port: Number(proxy.port)
    },
    {
      secureTransport: "starttls",
      allowHalfOpen: false
    }
  );

  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  const auth = btoa(`${proxy.username}:${proxy.password}`);
  const connectRequest = [
    `CONNECT ${target.hostname}:443 HTTP/1.1`,
    `Host: ${target.hostname}:443`,
    `Proxy-Authorization: Basic ${auth}`,
    "User-Agent: transcript-worker/0.1",
    "",
    ""
  ].join("\r\n");

  await withTimeout(writer.write(new TextEncoder().encode(connectRequest)), "代理 CONNECT 写入超时。");
  const connectHead = await readHttpHead(reader);
  if (!connectHead.startsWith("HTTP/1.1 200") && !connectHead.startsWith("HTTP/1.0 200")) {
    throw new AppError("proxy_failed", "Webshare CONNECT 代理连接失败。");
  }

  writer.releaseLock();
  reader.releaseLock();

  const secureSocket = socket.startTls();
  const secureWriter = secureSocket.writable.getWriter();
  const secureReader = secureSocket.readable.getReader();
  const request = [
    `GET ${target.pathname}${target.search} HTTP/1.1`,
    `Host: ${target.hostname}`,
    "User-Agent: Mozilla/5.0 compatible; transcript-worker/0.1",
    "Accept: */*",
    "Connection: close",
    "",
    ""
  ].join("\r\n");

  await withTimeout(secureWriter.write(new TextEncoder().encode(request)), "代理 HTTPS 请求写入超时。");
  const raw = await readHttpResponse(secureReader, 1_500_000);
  await secureSocket.close();

  return responseFromRawHttp(raw);
}

async function readHttpHead(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let raw = "";

  while (!raw.includes("\r\n\r\n")) {
    const { done, value } = await withTimeout(reader.read(), "代理 CONNECT 响应超时。");
    if (done || !value) break;
    raw += decoder.decode(value);
    if (raw.length > 16_384) throw new AppError("proxy_failed", "代理响应头过大。");
  }

  return raw;
}

async function readHttpResponse(reader: ReadableStreamDefaultReader<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;

  while (true) {
    const { done, value } = await withTimeout(reader.read(), "代理 HTTPS 响应超时。");
    if (done) break;
    if (!value) continue;
    size += value.byteLength;
    if (size > maxBytes) throw new AppError("proxy_failed", "代理响应超过大小限制。");
    chunks.push(value);
  }

  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

async function withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => reject(new AppError("proxy_failed", message)), proxyOperationTimeoutMs);
      })
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function responseFromRawHttp(raw: Uint8Array): Response {
  const marker = new TextEncoder().encode("\r\n\r\n");
  const headerEnd = indexOfBytes(raw, marker);
  if (headerEnd === -1) throw new AppError("proxy_failed", "代理响应格式无效。");

  const headerText = new TextDecoder().decode(raw.slice(0, headerEnd));
  const [statusLine, ...headerLines] = headerText.split("\r\n");
  const status = Number(statusLine.split(" ")[1] ?? 502);
  const headers = new Headers();
  for (const line of headerLines) {
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    headers.set(line.slice(0, separator), line.slice(separator + 1).trim());
  }

  const encodedBody = raw.slice(headerEnd + marker.length);
  const body = headers.get("transfer-encoding")?.toLowerCase().includes("chunked")
    ? decodeChunkedBody(encodedBody)
    : encodedBody;
  headers.delete("transfer-encoding");
  headers.delete("content-length");

  return new Response(toArrayBuffer(body), { status, headers });
}

function toArrayBuffer(value: Uint8Array): ArrayBuffer {
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
}

function decodeChunkedBody(body: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  let total = 0;

  while (offset < body.length) {
    const lineEnd = indexOfBytes(body.slice(offset), new TextEncoder().encode("\r\n"));
    if (lineEnd === -1) break;

    const sizeLine = new TextDecoder().decode(body.slice(offset, offset + lineEnd)).split(";")[0].trim();
    const size = Number.parseInt(sizeLine, 16);
    if (!Number.isFinite(size) || size < 0) throw new AppError("proxy_failed", "代理 chunked 响应格式无效。");
    offset += lineEnd + 2;

    if (size === 0) break;
    if (offset + size > body.length) throw new AppError("proxy_failed", "代理 chunked 响应不完整。");

    const chunk = body.slice(offset, offset + size);
    chunks.push(chunk);
    total += chunk.byteLength;
    offset += size + 2;
  }

  const decoded = new Uint8Array(total);
  let outputOffset = 0;
  for (const chunk of chunks) {
    decoded.set(chunk, outputOffset);
    outputOffset += chunk.byteLength;
  }
  return decoded;
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let index = 0; index <= haystack.length - needle.length; index += 1) {
    for (let needleIndex = 0; needleIndex < needle.length; needleIndex += 1) {
      if (haystack[index + needleIndex] !== needle[needleIndex]) continue outer;
    }
    return index;
  }
  return -1;
}
