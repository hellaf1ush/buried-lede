import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { loadConfig } from "./config.mjs";
import { cacheGet, cacheSet } from "./cache.mjs";
import {
  TranscriptError,
  downloadFromTrack,
  downloadViaYtdlp,
  fetchMetadata,
  languageSummary,
  listLanguages,
  parseVideoId,
  resolveTrack
} from "./ytdlp.mjs";

const config = loadConfig();

if (!config.authToken) {
  console.error("[fatal] 必须设置 AUTH_TOKEN，否则接口会对所有人开放。");
  process.exit(1);
}

const SAFETY_MARGIN_MS = 5 * 60 * 1000; // URL 过期前 5 分钟就视为失效
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000; // 无 expire 信息时的兜底缓存时长
const META_TTL_MS = 24 * 60 * 60 * 1000; // metadata（description/章节）稳定，缓存 24h

function safeEqual(a, b) {
  const ba = Buffer.from(a || "");
  const bb = Buffer.from(b || "");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function authorized(req) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  return safeEqual(token, config.authToken);
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) reject(new Error("body_too_large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

// 缓存 TTL 按 YouTube 签名 url 的 expire 适配：取最早过期时间，减安全余量。
function ttlFromTracks(tracks) {
  const now = Date.now();
  const expires = Object.values(tracks)
    .map((t) => t.expire)
    .filter((e) => typeof e === "number" && e > 0)
    .map((e) => e * 1000 - now - SAFETY_MARGIN_MS);
  if (!expires.length) return DEFAULT_TTL_MS;
  return Math.max(60_000, Math.min(...expires));
}

function ttlFromTrack(track) {
  if (!track?.expire) return DEFAULT_TTL_MS;
  return Math.max(60_000, track.expire * 1000 - Date.now() - SAFETY_MARGIN_MS);
}

// 取（或刷新）某视频的语言信息（含 url），香港侧缓存。
async function getLanguageInfo(videoId) {
  const key = `langs:${videoId}`;
  const cached = cacheGet(key);
  if (cached) return { info: cached, cached: true };

  const info = await listLanguages(videoId, { config });
  cacheSet(key, info, ttlFromTracks(info.tracks));
  return { info, cached: false };
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, "http://localhost");
  } catch {
    return sendJson(res, 400, { error: "bad_request" });
  }

  if (req.method === "GET" && url.pathname === "/healthz") {
    return sendJson(res, 200, { ok: true, proxy: Boolean(config.proxyUrl), defaultLang: config.defaultLang });
  }

  // ——— 视频 metadata（description + chapters + uploader）———
  if (req.method === "GET" && url.pathname === "/metadata") {
    if (!authorized(req)) return sendJson(res, 401, { error: "unauthorized" });
    const input = url.searchParams.get("v") || url.searchParams.get("url") || "";
    if (!input) return sendJson(res, 400, { error: "missing_video" });

    const videoId = parseVideoId(input) || input;
    const startedAt = Date.now();
    try {
      const key = `meta:${videoId}`;
      const cached = cacheGet(key);
      if (cached) return sendJson(res, 200, { ok: true, cached: true, elapsedMs: Date.now() - startedAt, ...cached });
      const meta = await fetchMetadata(videoId, { config });
      cacheSet(key, meta, META_TTL_MS);
      return sendJson(res, 200, { ok: true, cached: false, elapsedMs: Date.now() - startedAt, ...meta });
    } catch (error) {
      const te = error instanceof TranscriptError ? error : new TranscriptError("unknown", error.message);
      return sendJson(res, te.status || 502, { ok: false, error: { code: te.code, message: te.message } });
    }
  }

  // ——— 阶段一：查询可用字幕语言 ———
  if (req.method === "GET" && url.pathname === "/languages") {
    if (!authorized(req)) return sendJson(res, 401, { error: "unauthorized" });
    const input = url.searchParams.get("v") || url.searchParams.get("url") || "";
    if (!input) return sendJson(res, 400, { error: "missing_video" });

    const startedAt = Date.now();
    try {
      const { info, cached } = await getLanguageInfo(parseVideoId(input) || input);
      return sendJson(res, 200, {
        ok: true,
        cached,
        elapsedMs: Date.now() - startedAt,
        videoId: info.videoId,
        title: info.title,
        channel: info.channel,
        durationSeconds: info.durationSeconds,
        languages: languageSummary(info)
      });
    } catch (error) {
      const te = error instanceof TranscriptError ? error : new TranscriptError("unknown", error.message);
      return sendJson(res, te.status || 502, { ok: false, error: { code: te.code, message: te.message } });
    }
  }

  // ——— 阶段二：下载指定语言字幕（优先缓存 url 直连，过期/缺失回退 yt-dlp）———
  if (url.pathname === "/transcript" && (req.method === "GET" || req.method === "POST")) {
    if (!authorized(req)) return sendJson(res, 401, { error: "unauthorized" });

    let input = url.searchParams.get("v") || url.searchParams.get("url") || "";
    let lang = url.searchParams.get("lang") || "";

    if (req.method === "POST") {
      try {
        const json = JSON.parse((await readBody(req)) || "{}");
        input = json.v || json.url || json.videoId || input;
        lang = json.lang || lang;
      } catch {
        return sendJson(res, 400, { error: "invalid_json" });
      }
    }
    if (!input) return sendJson(res, 400, { error: "missing_video" });

    const videoId = parseVideoId(input) || input;
    const startedAt = Date.now();

    try {
      // 先看已缓存的字幕（按 videoId+lang）
      const txKey = `tx:${videoId}:${lang || "auto"}`;
      const cachedTx = cacheGet(txKey);
      if (cachedTx) {
        return sendJson(res, 200, { ok: true, source: "cache", elapsedMs: Date.now() - startedAt, ...cachedTx });
      }

      const { info } = await getLanguageInfo(videoId);
      const track = resolveTrack(info, lang || config.defaultLang);
      if (!track) throw new TranscriptError("no_caption", "该视频没有可用字幕。", { status: 404 });

      let payload;
      let source;
      const fresh = track.expire && track.expire * 1000 - Date.now() > SAFETY_MARGIN_MS;
      if (track.json3Url && fresh) {
        try {
          payload = await downloadFromTrack(track, { config });
          source = "cached_url";
        } catch {
          payload = await downloadViaYtdlp(videoId, track.code, { config });
          source = "ytdlp_fallback";
        }
      } else {
        payload = await downloadViaYtdlp(videoId, track.code, { config });
        source = "ytdlp";
      }

      const result = {
        videoId,
        title: info.title,
        channel: info.channel,
        durationSeconds: info.durationSeconds,
        availableLanguages: languageSummary(info),
        ...payload
      };
      cacheSet(`tx:${videoId}:${result.language}`, result, ttlFromTrack(track));
      cacheSet(txKey, result, ttlFromTrack(track));

      return sendJson(res, 200, { ok: true, source, elapsedMs: Date.now() - startedAt, ...result });
    } catch (error) {
      const te = error instanceof TranscriptError ? error : new TranscriptError("unknown", error.message);
      return sendJson(res, te.status || 502, { ok: false, elapsedMs: Date.now() - startedAt, error: { code: te.code, message: te.message } });
    }
  }

  return sendJson(res, 404, { error: "not_found" });
});

server.listen(config.port, config.host, () => {
  console.log(`[ready] youtube-transcript-fetch-service 监听 ${config.host}:${config.port} proxy=${Boolean(config.proxyUrl)}`);
});
