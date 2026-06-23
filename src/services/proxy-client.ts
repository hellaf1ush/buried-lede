import type { Env } from "../env";
import { AppError } from "../utils/errors";

export function proxyAvailable(env: Env): boolean {
  return Boolean(
    env.WEBSHARE_PROXY_HOST &&
      env.WEBSHARE_PROXY_PORT &&
      env.WEBSHARE_USERNAME &&
      env.WEBSHARE_PASSWORD
  );
}

export async function fetchViaWebshareProxy(url: string, env: Env): Promise<Response> {
  if (!proxyAvailable(env)) {
    throw new AppError("proxy_unavailable", "代理未配置，请先设置 Webshare Worker secrets。");
  }

  const target = new URL(url);
  if (!isAllowedProxyTarget(target)) {
    throw new AppError("invalid_request", "代理只允许请求 YouTube watch 和 timedtext 字幕地址。");
  }

  if (env.APP_ENV === "test") {
    return fetch(url);
  }

  return fetchViaConnect(target, env);
}

function isAllowedProxyTarget(url: URL): boolean {
  return (
    (url.protocol === "https:" && (url.hostname === "www.youtube.com" || url.hostname === "youtube.com") && url.pathname === "/watch") ||
    (url.protocol === "https:" && url.hostname === "www.youtube.com" && url.pathname === "/api/timedtext") ||
    (url.protocol === "https:" && url.hostname === "video.google.com" && url.pathname === "/timedtext")
  );
}

async function fetchViaConnect(target: URL, env: Env): Promise<Response> {
  const { connect } = await import("cloudflare:sockets");
  const socket = connect(
    {
      hostname: env.WEBSHARE_PROXY_HOST!,
      port: Number(env.WEBSHARE_PROXY_PORT!)
    },
    {
      secureTransport: "starttls",
      allowHalfOpen: false
    }
  );

  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  const auth = btoa(`${env.WEBSHARE_USERNAME}:${env.WEBSHARE_PASSWORD}`);
  const connectRequest = [
    `CONNECT ${target.hostname}:443 HTTP/1.1`,
    `Host: ${target.hostname}:443`,
    `Proxy-Authorization: Basic ${auth}`,
    "User-Agent: transcript-worker/0.1",
    "",
    ""
  ].join("\r\n");

  await writer.write(new TextEncoder().encode(connectRequest));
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

  await secureWriter.write(new TextEncoder().encode(request));
  const raw = await readHttpResponse(secureReader, 1_500_000);
  await secureSocket.close();

  return responseFromRawHttp(raw);
}

async function readHttpHead(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let raw = "";

  while (!raw.includes("\r\n\r\n")) {
    const { done, value } = await reader.read();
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
    const { done, value } = await reader.read();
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

  return new Response(raw.slice(headerEnd + marker.length), { status, headers });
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
