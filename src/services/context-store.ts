import type { Env } from "../env";
import { ARTICLE_MODEL, ARTICLE_PROMPT_VERSION } from "../prompts/article";
import { FIVE_W_ONE_H_PROMPT_VERSION } from "../prompts/five-w-one-h";
import type { FiveWOneH } from "../schemas/five-w-one-h";
import type { GenerationRequirements } from "../schemas/generation-requirements";
import type { StreamEvent, StreamEventType } from "../schemas/stream-event";
import type { ResumePlan } from "./llm/pipeline";
import type { SectionDraft } from "./section-parser";

type CreateJobInput = {
  id: string;
  youtubeUrl: string;
  generationRequest: string;
  normalizedRequirements?: GenerationRequirements;
  captionMode: string;
  transcriptSource: string;
  title?: string;
  model?: string;
};

type SnapshotSection = {
  id: string;
  idx: number;
  title: string;
  level: number;
};

type SectionRecord = SnapshotSection & {
  markdown: string;
};

// 视频信息 + 截断字幕原文：生成时存一份，供历史/控制台右侧复刻工作台的「字幕原文 / 来源审计 / 视频信息」面板。
export type JobVideoInfo = {
  title: string | null;
  channel: string | null;
  durationSeconds: number | null;
  description: string;
};
// 本次生成的原始请求参数（已过 Turnstile 校验），用于无计划时的整篇换 provider 重生成。
export type GenParams = {
  youtubeUrl: string;
  generationRequest: string;
  captionMode: string;
  tone: string;
  outputLang: string;
  mode?: string;
  lang?: string;
};

export type JobMeta = {
  transcriptPreview: string;
  sourceAudit: unknown;
  videoInfo: JobVideoInfo;
};

export type JobSnapshot = {
  jobId: string;
  status: string;
  title: string | null;
  model: string;
  transcriptSource: string;
  captionMode: string;
  createdAt: string;
  completedAt: string | null;
  chars: number;
  markdown: string;
  sections: SnapshotSection[];
  summaries: Record<string, FiveWOneH>;
  transcriptPreview: string | null;
  sourceAudit: unknown;
  videoInfo: JobVideoInfo | null;
  lastSeq: number;
  recoverable: boolean;
};

export type JobListItem = {
  id: string;
  status: string;
  title: string | null;
  transcriptSource: string;
  model: string;
  createdAt: string;
  completedAt: string | null;
  lastSeq: number;
};

export type AdminEventListItem = {
  jobId: string;
  jobTitle: string | null;
  jobStatus: string | null;
  seq: number;
  type: string;
  payload: unknown;
  createdAt: string;
};

export class ContextStore {
  constructor(private readonly env: Env) {}

  async createJob(input: CreateJobInput): Promise<void> {
    await this.env.DB.prepare(
      `INSERT INTO jobs (
        id, video_id, youtube_url, status, caption_mode, transcript_source,
        generation_request, normalized_requirements_json, title, prompt_version,
        model, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        input.id,
        parseVideoIdForStorage(input.youtubeUrl),
        input.youtubeUrl,
        "running",
        input.captionMode,
        input.transcriptSource,
        input.generationRequest,
        JSON.stringify(input.normalizedRequirements ?? {}),
        input.title ?? "YouTube 文章",
        ARTICLE_PROMPT_VERSION,
        input.model ?? ARTICLE_MODEL,
        new Date().toISOString()
      )
      .run();
  }

  async appendEvent(event: StreamEvent): Promise<void> {
    await this.env.DB.prepare(
      `INSERT INTO events (id, job_id, seq, type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(
        `${event.jobId}:${event.seq}`,
        event.jobId,
        event.seq,
        event.type,
        JSON.stringify(event.payload),
        new Date().toISOString()
      )
      .run();
  }

  async savePartial(jobId: string, markdown: string): Promise<void> {
    await this.env.ARTICLE_KV.put(partialKey(jobId), markdown, {
      expirationTtl: 60 * 60 * 24
    });

    await this.env.DB.prepare("UPDATE jobs SET status = ? WHERE id = ?")
      .bind("partial", jobId)
      .run();
  }

  // 断点续传计划：规划完成时写入、每章完成时更新；任一章失败/中断后 resume 据此只补未完成章节。
  // 存 job-meta（截断字幕 + 来源审计 + 视频信息），供历史/控制台右侧渲染（与正文同 72h 留存）。
  async saveJobMeta(jobId: string, meta: JobMeta): Promise<void> {
    const payload: JobMeta = {
      transcriptPreview: (meta.transcriptPreview ?? "").slice(0, 8000), // 截断，避免把整篇长字幕塞 KV
      sourceAudit: meta.sourceAudit ?? null,
      videoInfo: {
        title: meta.videoInfo.title,
        channel: meta.videoInfo.channel,
        durationSeconds: meta.videoInfo.durationSeconds,
        description: (meta.videoInfo.description ?? "").slice(0, 2500)
      }
    };
    await this.env.ARTICLE_KV.put(metaKey(jobId), JSON.stringify(payload), { expirationTtl: 60 * 60 * 72 });
  }

  async getJobMeta(jobId: string): Promise<JobMeta | null> {
    const raw = await this.env.ARTICLE_KV.get(metaKey(jobId));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as JobMeta;
    } catch {
      return null;
    }
  }

  // 存本次生成的「已通过 Turnstile 校验的原始参数」——供「Gemini 慢 → 切 DeepSeek」在**计划尚未就绪**时，
  // 用同一份合法参数 + 缓存字幕整篇重生成（免 Turnstile：参数是服务端存的，非前端注入，无绕过面）。
  async saveGenParams(jobId: string, params: GenParams): Promise<void> {
    await this.env.ARTICLE_KV.put(paramsKey(jobId), JSON.stringify(params), { expirationTtl: 60 * 60 * 24 });
  }

  async getGenParams(jobId: string): Promise<GenParams | null> {
    const raw = await this.env.ARTICLE_KV.get(paramsKey(jobId));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as GenParams;
    } catch {
      return null;
    }
  }

  async saveResumePlan(jobId: string, plan: ResumePlan): Promise<void> {
    await this.env.ARTICLE_KV.put(resumeKey(jobId), JSON.stringify(plan), { expirationTtl: 60 * 60 * 24 });
  }

  async getResumePlan(jobId: string): Promise<ResumePlan | null> {
    const raw = await this.env.ARTICLE_KV.get(resumeKey(jobId));
    return raw ? (JSON.parse(raw) as ResumePlan) : null;
  }

  // 续传时取该 job 已有的最大事件序号，续写从此接着排（events 主键是 (job_id, seq)）。
  async getLastSeq(jobId: string): Promise<number> {
    const row = await this.env.DB.prepare("SELECT MAX(seq) AS lastSeq FROM events WHERE job_id = ?")
      .bind(jobId)
      .first<{ lastSeq: number | null }>();
    return row?.lastSeq ?? 0;
  }

  // 保存本次生成的具名说话人（仅单嘉宾高置信时非空）；供 5W1H 的 Who 安全门控。
  async saveSpeaker(jobId: string, speaker: string): Promise<void> {
    if (!speaker) return;
    await this.env.ARTICLE_KV.put(speakerKey(jobId), speaker, { expirationTtl: 60 * 60 * 72 });
  }

  async saveFinal(jobId: string, markdown: string): Promise<void> {
    await this.env.ARTICLE_KV.put(finalKey(jobId), markdown, {
      expirationTtl: 60 * 60 * 72
    });

    await this.env.ARTICLE_KV.delete(partialKey(jobId));

    await this.env.DB.prepare("UPDATE jobs SET status = ?, completed_at = ? WHERE id = ?")
      .bind("completed", new Date().toISOString(), jobId)
      .run();
  }

  async updateJobTitle(jobId: string, title: string): Promise<void> {
    await this.env.DB.prepare("UPDATE jobs SET title = ? WHERE id = ?").bind(title, jobId).run();
  }

  async saveSections(jobId: string, sections: SectionDraft[]): Promise<void> {
    if (sections.length === 0) return;

    const now = new Date().toISOString();
    await this.env.DB.batch(
      sections.map((section) =>
        this.env.DB.prepare(
          `INSERT OR REPLACE INTO sections (
            id, job_id, idx, title, level, markdown, start_offset, end_offset,
            transcript_excerpt, section_source, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          section.id,
          jobId,
          section.idx,
          section.title,
          section.level,
          section.markdown,
          section.startOffset,
          section.endOffset,
          "",
          section.sectionSource,
          now
        )
      )
    );
  }

  async getSummary(jobId: string, sectionId: string): Promise<FiveWOneH | null> {
    const row = await this.env.DB.prepare(
      `SELECT who, what, when_text, where_text, why, how
       FROM summaries WHERE job_id = ? AND section_id = ?`
    )
      .bind(jobId, sectionId)
      .first<{
        who: string;
        what: string;
        when_text: string;
        where_text: string;
        why: string;
        how: string;
      }>();

    if (!row) return null;
    return {
      who: row.who,
      what: row.what,
      when: row.when_text,
      where: row.where_text,
      why: row.why,
      how: row.how
    };
  }

  // 取该 job 已存的全部章节 5W1H（供快照/历史/控制台一次性带出，无需逐章点击再拉）。
  async getSummaries(jobId: string): Promise<Record<string, FiveWOneH>> {
    const rows = await this.env.DB.prepare(
      "SELECT section_id AS sectionId, who, what, when_text, where_text, why, how FROM summaries WHERE job_id = ?"
    )
      .bind(jobId)
      .all<{ sectionId: string; who: string; what: string; when_text: string; where_text: string; why: string; how: string }>();
    const out: Record<string, FiveWOneH> = {};
    for (const r of rows.results ?? []) {
      out[r.sectionId] = { who: r.who, what: r.what, when: r.when_text, where: r.where_text, why: r.why, how: r.how };
    }
    return out;
  }

  async saveSummary(jobId: string, sectionId: string, summary: FiveWOneH): Promise<void> {
    await this.env.DB.prepare(
      `INSERT OR REPLACE INTO summaries (
        id, job_id, section_id, who, what, when_text, where_text, why, how,
        model, prompt_version, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        `${jobId}:${sectionId}`,
        jobId,
        sectionId,
        summary.who,
        summary.what,
        summary.when,
        summary.where,
        summary.why,
        summary.how,
        ARTICLE_MODEL,
        FIVE_W_ONE_H_PROMPT_VERSION,
        new Date().toISOString()
      )
      .run();
  }

  async getSummaryContext(
    jobId: string,
    sectionId: string
  ): Promise<{ articleMarkdown: string; sectionMarkdown: string; sectionTitle: string; speaker: string } | null> {
    const section = await this.env.DB.prepare(
      "SELECT id, idx, title, level, markdown FROM sections WHERE job_id = ? AND id = ?"
    )
      .bind(jobId, sectionId)
      .first<SectionRecord>();

    if (!section) return null;

    const articleMarkdown = (await this.env.ARTICLE_KV.get(finalKey(jobId))) ?? "";
    if (!articleMarkdown) return null;
    const speaker = (await this.env.ARTICLE_KV.get(speakerKey(jobId))) ?? "";

    return {
      articleMarkdown,
      sectionMarkdown: section.markdown,
      sectionTitle: section.title,
      speaker
    };
  }

  async markFailed(jobId: string, code: string, message: string, markdown: string): Promise<void> {
    if (markdown) {
      await this.env.ARTICLE_KV.put(partialKey(jobId), markdown, {
        expirationTtl: 60 * 60 * 24
      });
    }

    await this.env.DB.prepare(
      "UPDATE jobs SET status = ?, error_code = ?, error_message = ? WHERE id = ?"
    )
      .bind(markdown ? "partial" : "failed", code, message, jobId)
      .run();
  }

  async getSnapshot(jobId: string): Promise<JobSnapshot | null> {
    const job = await this.env.DB.prepare(
      `SELECT id, status, title, model, transcript_source AS transcriptSource,
              caption_mode AS captionMode, created_at AS createdAt, completed_at AS completedAt
       FROM jobs WHERE id = ?`
    )
      .bind(jobId)
      .first<{
        id: string;
        status: string;
        title: string | null;
        model: string;
        transcriptSource: string;
        captionMode: string;
        createdAt: string;
        completedAt: string | null;
      }>();

    if (!job) return null;

    const finalMarkdown = await this.env.ARTICLE_KV.get(finalKey(jobId));
    const partialMarkdown = finalMarkdown ? null : await this.env.ARTICLE_KV.get(partialKey(jobId));
    const markdown = finalMarkdown ?? partialMarkdown ?? "";

    const eventRow = await this.env.DB.prepare("SELECT MAX(seq) AS lastSeq FROM events WHERE job_id = ?")
      .bind(jobId)
      .first<{ lastSeq: number | null }>();

    const sectionRows = await this.env.DB.prepare(
      "SELECT id, idx, title, level FROM sections WHERE job_id = ? ORDER BY idx ASC"
    )
      .bind(jobId)
      .all<SnapshotSection>();

    const meta = await this.getJobMeta(jobId);

    return {
      jobId,
      status: job.status,
      title: job.title,
      model: job.model,
      transcriptSource: job.transcriptSource,
      captionMode: job.captionMode,
      createdAt: job.createdAt,
      completedAt: job.completedAt,
      chars: markdown.length,
      markdown,
      sections: sectionRows.results ?? [],
      summaries: await this.getSummaries(jobId),
      transcriptPreview: meta?.transcriptPreview ?? null,
      sourceAudit: meta?.sourceAudit ?? null,
      videoInfo: meta?.videoInfo ?? null,
      lastSeq: eventRow?.lastSeq ?? 0,
      recoverable: Boolean(markdown)
    };
  }

  async getEvents(jobId: string): Promise<Array<{ seq: number; type: string; payload: unknown; createdAt: string }>> {
    const rows = await this.env.DB.prepare(
      "SELECT seq, type, payload_json, created_at FROM events WHERE job_id = ? ORDER BY seq ASC"
    )
      .bind(jobId)
      .all<{ seq: number; type: string; payload_json: string; created_at: string }>();

    return (rows.results ?? []).map((row) => ({
      seq: row.seq,
      type: row.type,
      payload: JSON.parse(row.payload_json) as unknown,
      createdAt: row.created_at
    }));
  }

  async listEvents(options: { limit?: number; jobId?: string; type?: string } = {}): Promise<AdminEventListItem[]> {
    const limit = Math.max(1, Math.min(options.limit ?? 50, 100));
    const clauses: string[] = [];
    const binds: Array<string | number> = [];

    if (options.jobId) {
      clauses.push("events.job_id = ?");
      binds.push(options.jobId);
    }

    if (options.type) {
      clauses.push("events.type = ?");
      binds.push(options.type);
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.env.DB.prepare(
      `SELECT
        events.job_id AS jobId,
        jobs.title AS jobTitle,
        jobs.status AS jobStatus,
        events.seq,
        events.type,
        events.payload_json AS payloadJson,
        events.created_at AS createdAt
       FROM events
       LEFT JOIN jobs ON jobs.id = events.job_id
       ${where}
       ORDER BY events.created_at DESC, events.seq DESC
       LIMIT ?`
    )
      .bind(...binds, limit)
      .all<{
        jobId: string;
        jobTitle: string | null;
        jobStatus: string | null;
        seq: number;
        type: string;
        payloadJson: string;
        createdAt: string;
      }>();

    return (rows.results ?? []).map((row) => ({
      jobId: row.jobId,
      jobTitle: row.jobTitle,
      jobStatus: row.jobStatus,
      seq: row.seq,
      type: row.type,
      payload: JSON.parse(row.payloadJson) as unknown,
      createdAt: row.createdAt
    }));
  }

  async listJobs(limit = 20): Promise<JobListItem[]> {
    const rows = await this.env.DB.prepare(
      `SELECT
        jobs.id,
        jobs.status,
        jobs.title,
        jobs.transcript_source AS transcriptSource,
        jobs.model,
        jobs.created_at AS createdAt,
        jobs.completed_at AS completedAt,
        COALESCE(MAX(events.seq), 0) AS lastSeq
       FROM jobs
       LEFT JOIN events ON events.job_id = jobs.id
       GROUP BY jobs.id
       ORDER BY jobs.created_at DESC
       LIMIT ?`
    )
      .bind(Math.max(1, Math.min(limit, 100)))
      .all<JobListItem>();

    return rows.results ?? [];
  }
}

export function createContextStore(env: Env): ContextStore {
  return new ContextStore(env);
}

export function makeStoredEvent(
  jobId: string,
  seq: number,
  type: StreamEventType,
  payload: Record<string, unknown>
): StreamEvent {
  return { jobId, seq, type, payload };
}

const partialKey = (jobId: string) => `article:${jobId}:partial`;
const finalKey = (jobId: string) => `article:${jobId}:markdown`;
const speakerKey = (jobId: string) => `article:${jobId}:speaker`;
const resumeKey = (jobId: string) => `article:${jobId}:resume`;
const metaKey = (jobId: string) => `article:${jobId}:meta`;
const paramsKey = (jobId: string) => `article:${jobId}:params`;

function parseVideoIdForStorage(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "youtu.be") return parsed.pathname.slice(1) || null;
    return parsed.searchParams.get("v");
  } catch {
    return null;
  }
}
