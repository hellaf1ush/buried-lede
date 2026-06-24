# YouTube 字幕抓取 Worker — 需求与方案交接文档

> 用途：在 Cloudflare Workers 上部署一个 Worker，给定公开 YouTube 视频 ID，返回其字幕（caption / transcript）文本。本文档供新开的工程线程直接参考实现。

---

## 1. 需求

- **目标**：部署一个 Cloudflare Worker，输入公开（非私人）YouTube 视频，输出该视频的字幕信息（若有）。
- **约束**：
  - 免费（不付费）
  - 开源方案
  - 不需要额外部署节点（no extra node / 仅靠 Worker）
  - 业界相对稳定的方式
- **背景**：交作业用。之前尝试 Playwright 走 Google 登录，第一步即被拦（"Google 不让登录"）。

---

## 2. 关键结论（先读，避免走弯路）

1. **公开视频字幕不需要登录。** Playwright 卡在登录是因为数据中心 IP（datacenter IP）触发了机器人检测（bot detection），不是字幕需要账号。字幕对公开视频是**匿名可取**的。

2. **不要使用 Google 账号 token。** 没用，且有封号风险。唯一和 token 相关、且真正有用的是 YouTube 内部的 `visitorData` + **PO token（Proof-of-Origin token，来源证明令牌）**，这是**程序生成**的，不是从账号导出的。

3. **真正的拦路虎是出口 IP。** Cloudflare Workers 跑在数据中心 IP 上，YouTube 会按 ASN 段（AWS/GCP/Azure/Cloudflare）封锁。叠加 2025–2026 起 PO token 逐渐强制化 ——
   **「纯 Worker + 免费 + 无代理 + 稳定」四者在 2026 年无法同时满足。**

4. **现实预期**：免费 + 零额外节点的方案只能做到「大部分视频能取到、部分会失败」。这是机制限制，不是代码 bug。作业里应如实说明此限制。

---

## 3. 推荐方案

### 方案 A（首选交作业用）— 直接解析 watch 页

代码最少、能清楚展示原理，零依赖。

**流程**：
1. `fetch https://www.youtube.com/watch?v=<videoId>`（带浏览器 `User-Agent` 和 `Accept-Language` 头）
2. 正则抠出 `ytInitialPlayerResponse` JSON
3. 取 `captions.playerCaptionsTracklistRenderer.captionTracks[]`
4. 选语言轨道，拿其 `baseUrl`，再 `fetch baseUrl + "&fmt=json3"`
5. 拼接 `events[].segs[].utf8` 得到纯文本

**参考实现**：

```js
export default {
  async fetch(req) {
    const videoId = new URL(req.url).searchParams.get("v");
    if (!videoId) return new Response("missing ?v=", { status: 400 });

    const watch = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    const html = await watch.text();

    const m = html.match(/ytInitialPlayerResponse\s*=\s*({.+?})\s*;\s*(?:var|<\/script>)/s);
    if (!m) return new Response("no playerResponse（多半被 IP 拦了）", { status: 502 });

    const tracks = JSON.parse(m[1])
      ?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (!tracks?.length) return new Response("该视频无字幕", { status: 404 });

    const track = tracks.find(t => t.languageCode.startsWith("en")) || tracks[0];
    const cap = await (await fetch(`${track.baseUrl}&fmt=json3`)).json();
    const text = (cap.events || [])
      .flatMap(e => (e.segs || []).map(s => s.utf8)).join("").trim();

    return Response.json({ videoId, lang: track.languageCode, text });
  },
};
```

### 方案 B（更鲁棒）— 用 youtubei.js

开源 InnerTube 客户端 [`youtubei.js`（YouTube.js）](https://github.com/LuanRT/YouTube.js)，能跑在 Worker 上，自带 `getTranscript()`，对 `visitorData`/PO token 有处理逻辑。代码量略多但更稳。

现成模板：[youtube-transcript-plus 的 Cloudflare Worker + Hono 版](https://github.com/youtube-transcript-plus/youtube-transcript-api)。

> A 与 B 在 CF IP 上都会**时好时坏**，预期一致。

---

## 4. 若要求「必须稳定取到」（松动约束才行，按性价比排序）

1. **改出口 IP**：Worker 前挂住宅代理（residential proxy，如 Webshare rotating 套餐），约几美元/月 —— 唯一真正稳的低价路线（与「不付费」冲突）。
2. **换运行环境**：抓取放本地/家宽机器（住宅 IP 基本不被封），Worker 仅转发（与「无额外节点」冲突）。

---

## 5. 实现待办（新线程可直接据此开工）

- [ ] 选定方案 A 或 B
- [ ] 初始化工程：`wrangler.toml` + `src/index.js`，本地 `wrangler dev` 跑通
- [ ] 入参：`?v=<videoId>` 或完整 URL（需解析出 videoId）
- [ ] 语言选择：优先指定语言，回退第一条；区分人工字幕 vs 自动生成字幕（`kind: "asr"`）
- [ ] 错误兜底：无字幕(404) / IP 被拦(502) / 参数缺失(400) 分别返回清晰信息
- [ ] 可选：返回带时间轴的结构化数据（start/duration + text），不止纯文本
- [ ] 部署 `wrangler deploy`
- [ ] 作业文档中**写明 IP 限制与失败预期**

---

## 6. 参考链接

- [YouTube Transcript API Not Working (2026) — SkipTheWatch](https://skipthewatch.com/blog/youtube-transcript-api-not-working)
- [youtube-transcript-plus — Cloudflare Worker with Hono](https://github.com/youtube-transcript-plus/youtube-transcript-api)
- [youtubei.js（YouTube.js）](https://github.com/LuanRT/YouTube.js)
- [Extract YouTube Transcripts Using Innertube API (2025)](https://medium.com/@aqib-2/extract-youtube-transcripts-using-innertube-api-2025-javascript-guide-dc417b762f49)
- [jdepoix/youtube-transcript-api — IP blocking issues](https://github.com/jdepoix/youtube-transcript-api/issues/511)
