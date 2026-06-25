import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export class TranscriptError extends Error {
  constructor(code, message, { status = 502 } = {}) {
    super(message || code);
    this.code = code;
    this.status = status;
  }
}

export function parseVideoId(input) {
  if (!input) return null;
  const value = String(input).trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(value)) return value;
  try {
    const url = new URL(value);
    if (url.hostname === "youtu.be") return pick(url.pathname.slice(1));
    if (url.searchParams.get("v")) return pick(url.searchParams.get("v"));
    const m = url.pathname.match(/\/(?:shorts|embed|v|live)\/([a-zA-Z0-9_-]{11})/);
    if (m) return m[1];
  } catch {
    /* not a URL */
  }
  return null;
}

function pick(id) {
  const m = String(id).match(/[a-zA-Z0-9_-]{11}/);
  return m ? m[0] : null;
}

function classifyError(stderr) {
  const s = stderr.toLowerCase();
  if (s.includes("sign in to confirm") || s.includes("not a bot")) {
    return new TranscriptError("captcha_or_blocked", "出口 IP 触发了 YouTube bot 校验（需更换代理 IP）。", { status: 502 });
  }
  if (s.includes("video unavailable") || s.includes("private video")) {
    return new TranscriptError("unavailable", "视频不可用或为私有。", { status: 404 });
  }
  if (s.includes("is not a valid url") || s.includes("unsupported url")) {
    return new TranscriptError("invalid_video_id", "无效的 YouTube 链接。", { status: 400 });
  }
  return null;
}

function runYtdlp(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(args[0], args.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new TranscriptError("timeout", "yt-dlp 执行超时。", { status: 504 }));
    }, timeoutMs);

    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new TranscriptError("ytdlp_spawn_failed", `无法启动 yt-dlp：${err.message}`, { status: 500 }));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function parseJson3(text) {
  const data = JSON.parse(text);
  const segments = [];
  for (const event of data.events || []) {
    if (!event.segs) continue;
    const piece = event.segs.map((s) => s.utf8 || "").join("");
    const textPiece = piece.replace(/\s+/g, " ").trim();
    if (!textPiece) continue;
    segments.push({
      start: typeof event.tStartMs === "number" ? event.tStartMs / 1000 : 0,
      duration: typeof event.dDurationMs === "number" ? event.dDurationMs / 1000 : 0,
      text: textPiece
    });
  }
  return segments;
}

// 在临时目录里挑最合适的字幕文件：优先精确语言的人工字幕，其次自动生成。
function chooseSubFile(files, videoId, lang) {
  const json3 = files.filter((f) => f.endsWith(".json3"));
  if (!json3.length) return null;
  const langOf = (f) => f.replace(`${videoId}.`, "").replace(/\.json3$/, "");
  const score = (f) => {
    const code = langOf(f).toLowerCase();
    let s = 0;
    if (code === lang.toLowerCase()) s += 100;
    else if (code.startsWith(lang.toLowerCase())) s += 60;
    if (!code.includes("orig")) s += 10; // 非 -orig（多为人工/翻译轨）优先
    return s;
  };
  return json3.sort((a, b) => score(b) - score(a))[0];
}

function parseLangDict(json) {
  try {
    const obj = JSON.parse(json);
    return obj && typeof obj === "object" ? obj : {};
  } catch {
    return {};
  }
}

function json3UrlOf(tracks) {
  if (!Array.isArray(tracks)) return null;
  const fmt = tracks.find((t) => t && t.ext === "json3") || tracks.find((t) => t && t.url);
  return fmt?.url || null;
}

function expireOf(url) {
  const match = /[?&]expire=(\d+)/.exec(url || "");
  return match ? Number(match[1]) : null;
}

// ——— 阶段一：查询可用字幕语言合集（不下载）。返回含每语言真实 json3 下载 url + expire，供缓存。———
export async function listLanguages(input, { config }) {
  const videoId = parseVideoId(input);
  if (!videoId) throw new TranscriptError("invalid_video_id", "无效的 YouTube 视频 ID / 链接。", { status: 400 });

  const args = [config.ytdlpBin, "--js-runtimes", `deno:${config.denoBin}`];
  if (config.proxyUrl) args.push("--proxy", config.proxyUrl);
  args.push(
    "--no-warnings",
    "--no-playlist",
    "--skip-download",
    "--print",
    "%(subtitles)j",
    "--print",
    "%(automatic_captions)j",
    "--print",
    "%(title)s",
    "--print",
    "%(duration)s",
    "--print",
    "%(channel)s",
    `https://www.youtube.com/watch?v=${videoId}`
  );

  const { stdout, stderr } = await runYtdlp(args, config.timeoutMs);
  const classified = classifyError(stderr);
  if (classified) throw classified;

  const [subsJson = "{}", autoJson = "{}", title = "", duration = "", channel = ""] = stdout.split("\n");
  const manual = parseLangDict(subsJson);
  const auto = parseLangDict(autoJson);

  // tracks: code -> { code, name, kind, json3Url, expire }
  const tracks = {};
  for (const [code, fmts] of Object.entries(manual)) {
    const url = json3UrlOf(fmts);
    tracks[code] = { code, name: fmts?.[0]?.name || code, kind: "manual", json3Url: url, expire: expireOf(url) };
  }
  for (const [code, fmts] of Object.entries(auto)) {
    if (tracks[code]) continue;
    const url = json3UrlOf(fmts);
    // url 带 tlang= 的是机器翻译轨，原始自动轨不带。
    const kind = /[?&]tlang=/.test(url || "") ? "auto-translated" : "auto";
    tracks[code] = { code, name: fmts?.[0]?.name || code, kind, json3Url: url, expire: expireOf(url) };
  }

  return { videoId, title: title || null, channel: channel || null, durationSeconds: duration ? Number(duration) : null, tracks };
}

// ——— 视频 metadata：description + chapters + uploader（供说话人/章节/内容画像）———
export async function fetchMetadata(input, { config }) {
  const videoId = parseVideoId(input);
  if (!videoId) throw new TranscriptError("invalid_video_id", "无效的 YouTube 视频 ID / 链接。", { status: 400 });

  const args = [config.ytdlpBin, "--js-runtimes", `deno:${config.denoBin}`];
  if (config.proxyUrl) args.push("--proxy", config.proxyUrl);
  args.push(
    "--no-warnings",
    "--no-playlist",
    "--skip-download",
    "--print",
    "%(title)s",
    "--print",
    "%(channel)s",
    "--print",
    "%(uploader)s",
    "--print",
    "%(duration)s",
    "--print",
    "%(chapters)j",
    "--print",
    "%(description)j",
    `https://www.youtube.com/watch?v=${videoId}`
  );

  const { stdout, stderr } = await runYtdlp(args, config.timeoutMs);
  const classified = classifyError(stderr);
  if (classified) throw classified;

  const lines = stdout.split("\n");
  const [title = "", channel = "", uploader = "", duration = "", chaptersJson = "null", descJson = '""'] = lines;
  return {
    videoId,
    title: title && title !== "NA" ? title : null,
    channel: channel && channel !== "NA" ? channel : null,
    uploader: uploader && uploader !== "NA" ? uploader : null,
    durationSeconds: duration && duration !== "NA" ? Number(duration) : null,
    chapters: parseChapters(chaptersJson),
    description: parseJsonString(descJson)
  };
}

function parseChapters(json) {
  try {
    const arr = JSON.parse(json);
    if (!Array.isArray(arr)) return [];
    return arr
      .map((c) => ({ start: Number(c.start_time) || 0, end: Number(c.end_time) || 0, title: String(c.title || "").trim() }))
      .filter((c) => c.title);
  } catch {
    return [];
  }
}

function parseJsonString(json) {
  try {
    const v = JSON.parse(json);
    return typeof v === "string" ? v : "";
  } catch {
    return "";
  }
}

// 对外暴露的语言摘要（去掉内部 url）。
export function languageSummary(info) {
  return Object.values(info.tracks).map(({ code, name, kind }) => ({ code, name, kind }));
}

// 解析用户请求的语言到一个实际 track：精确 > 前缀。
export function resolveTrack(info, lang) {
  const tracks = info.tracks;
  if (lang && tracks[lang]) return tracks[lang];
  if (lang) {
    const prefix = Object.values(tracks).find((t) => t.code.startsWith(lang) && t.kind !== "auto-translated");
    if (prefix) return prefix;
  }
  // 默认最佳：人工 > 原始自动
  const manual = Object.values(tracks).find((t) => t.kind === "manual");
  const auto = Object.values(tracks).find((t) => t.kind === "auto");
  return manual || auto || Object.values(tracks)[0] || null;
}

// ——— 阶段二 A：优先用缓存里的签名 url 直接拉 json3（直连，不耗代理；url 已授权不锁 IP）———
export async function downloadFromTrack(track, { config }) {
  if (!track?.json3Url) throw new TranscriptError("no_caption", "该语言无 json3 下载地址。", { status: 404 });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  let raw;
  try {
    const res = await fetch(track.json3Url, { signal: controller.signal });
    if (!res.ok) throw new TranscriptError("url_fetch_failed", `字幕 URL 拉取失败 HTTP ${res.status}`);
    raw = await res.text();
  } catch (error) {
    if (error instanceof TranscriptError) throw error;
    throw new TranscriptError("url_fetch_failed", `字幕 URL 拉取失败：${error.message || "网络错误"}`);
  } finally {
    clearTimeout(timer);
  }

  if (raw.length > config.maxBytes) throw new TranscriptError("transcript_too_large", "字幕文件过大。", { status: 413 });
  const segments = parseJson3(raw);
  if (!segments.length) throw new TranscriptError("no_caption", "字幕轨道为空。", { status: 404 });
  return {
    language: track.code,
    isAutoGenerated: track.kind !== "manual",
    segments,
    text: segments.map((s) => s.text).join("\n")
  };
}

// ——— 阶段二 B：回退——让 yt-dlp 重新抓指定语言（缓存 url 过期/缺失时）———
export async function downloadViaYtdlp(videoId, lang, { config }) {
  const dir = await mkdtemp(join(tmpdir(), "ytsub-"));
  try {
    const args = [config.ytdlpBin, "--js-runtimes", `deno:${config.denoBin}`];
    if (config.proxyUrl) args.push("--proxy", config.proxyUrl);
    args.push(
      "--no-warnings",
      "--no-playlist",
      "--skip-download",
      "--no-simulate",
      "--write-subs",
      "--write-auto-subs",
      "--sub-langs",
      `${lang},${lang}-orig,${lang}.*`,
      "--sub-format",
      "json3",
      "--print",
      "%(automatic_captions)j",
      "-o",
      join(dir, "%(id)s.%(ext)s"),
      `https://www.youtube.com/watch?v=${videoId}`
    );

    const { code, stdout, stderr } = await runYtdlp(args, config.timeoutMs);
    const classified = classifyError(stderr);
    if (classified) throw classified;

    const files = await readdir(dir);
    const subFile = chooseSubFile(files, videoId, lang);
    if (!subFile) {
      if (code !== 0) throw new TranscriptError("ytdlp_failed", `yt-dlp 失败：${stderr.trim().split("\n").pop() || code}`);
      throw new TranscriptError("no_caption", `该视频没有 ${lang} 字幕。`, { status: 404 });
    }
    const raw = await readFile(join(dir, subFile), "utf8");
    if (raw.length > config.maxBytes) throw new TranscriptError("transcript_too_large", "字幕文件过大。", { status: 413 });

    const language = subFile.replace(`${videoId}.`, "").replace(/\.json3$/, "");
    const segments = parseJson3(raw);
    if (!segments.length) throw new TranscriptError("no_caption", "字幕轨道为空。", { status: 404 });
    const autoLangs = Object.keys(parseLangDict(stdout.split("\n")[0] || "{}"));
    return {
      language,
      isAutoGenerated: language.includes("orig") || autoLangs.includes(language),
      segments,
      text: segments.map((s) => s.text).join("\n")
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
