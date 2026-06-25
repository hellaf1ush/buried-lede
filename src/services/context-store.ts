import type { Env } from "../env";
import { ARTICLE_MODEL, ARTICLE_PROMPT_VERSION } from "../prompts/article";
import { FIVE_W_ONE_H_PROMPT_VERSION } from "../prompts/five-w-one-h";
import type { FiveWOneH } from "../schemas/five-w-one-h";
import type { GenerationRequirements } from "../schemas/generation-requirements";
import type { StreamEvent, StreamEventType } from "../schemas/stream-event";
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

export type JobSnapshot = {
  jobId: string;
  status: string;
  markdown: string;
  sections: SnapshotSection[];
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
    const job = await this.env.DB.prepare("SELECT id, status FROM jobs WHERE id = ?")
      .bind(jobId)
      .first<{ id: string; status: string }>();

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

    return {
      jobId,
      status: job.status,
      markdown,
      sections: sectionRows.results ?? [],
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

function parseVideoIdForStorage(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "youtu.be") return parsed.pathname.slice(1) || null;
    return parsed.searchParams.get("v");
  } catch {
    return null;
  }
}
