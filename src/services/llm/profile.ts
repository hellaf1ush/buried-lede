import type { Env } from "../../env";
import type { VideoChapter } from "../transcript/strategies/external-service";
import { generateJson } from "./index";
import type { ProviderName } from "./prompts";

// 内容画像：结合 title/description/字幕样本，判断输出排版与说话人归属。
// 原则：LLM 分类 + 客观门控 + 安全兜底——拿不准一律退回报告模式、不归属。

export type OutputFormat = "dialogue" | "report";

export type ContentProfile = {
  contentType: string; // interview / panel / monologue / lecture / other
  participants: Array<{ name: string; role: string }>;
  format: OutputFormat; // 决策结果（含安全兜底）
  guestName: string | null; // 单一已知嘉宾（高置信才有）→ 用于答案归属 / 5W1H Who
  chapters: VideoChapter[];
  reason: string; // 透明展示用
};

const PROFILE_SCHEMA = {
  type: "OBJECT",
  properties: {
    contentType: { type: "STRING" },
    participants: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { name: { type: "STRING" }, role: { type: "STRING" } },
        required: ["name", "role"]
      }
    },
    hasQA: { type: "BOOLEAN" },
    confident: { type: "BOOLEAN" }
  },
  required: ["contentType", "participants", "hasQA", "confident"]
};

const SYSTEM_PROFILE = [
  "你判断一个视频的对话结构，用于决定文章排版。只输出 JSON。",
  "依据 <title>、<description>、<sample>(字幕片段) 判断：",
  "- contentType：interview(单/双嘉宾访谈)、panel(多人讨论)、monologue(独白)、lecture(讲座)、other。",
  "- participants：从 title/description 能确认的具名参与者，role 填 host/guest/speaker；**不确定别编名字**。",
  "- hasQA：字幕样本是否呈现清晰的『提问→回答』轮次。",
  "- confident：你对以上判断是否有把握（信息不足/含糊就 false）。",
  "**宁可保守**：信息不足时 contentType=other、participants 留空、confident=false。"
].join("\n");

export async function profileContent(
  input: {
    title: string | null;
    description: string;
    chapters: VideoChapter[];
    transcriptSample: string;
    provider: ProviderName;
  },
  env: Env
): Promise<ContentProfile> {
  const { title, description, chapters, transcriptSample, provider } = input;
  // 默认安全：报告模式、不归属。
  const fallback: ContentProfile = {
    contentType: "other",
    participants: [],
    format: "report",
    guestName: null,
    chapters,
    reason: "信息不足或画像失败 → 安全报告模式、不归属。"
  };

  try {
    const user = `<title>${title ?? ""}</title>\n<description>${description.slice(0, 1500)}</description>\n<sample>${transcriptSample.slice(0, 2000)}</sample>`;
    const out = (await generateJson(provider, SYSTEM_PROFILE, user, PROFILE_SCHEMA, 0.1, env)) as {
      contentType?: string;
      participants?: Array<{ name?: string; role?: string }>;
      hasQA?: boolean;
      confident?: boolean;
    };

    const participants = Array.isArray(out.participants)
      ? out.participants
          .filter((p) => p && p.name)
          .map((p) => ({ name: String(p.name).trim(), role: String(p.role || "speaker").trim() }))
      : [];
    const contentType = String(out.contentType || "other");
    const confident = out.confident !== false;
    const hasQA = out.hasQA === true;

    // —— 客观门控（不全信模型自报置信，用 confident 作下限 + 结构信号）——
    const conversational = (contentType === "interview" || contentType === "panel") && hasQA && confident;
    const format: OutputFormat = conversational ? "dialogue" : "report";

    // 仅「清晰访谈 + 恰好 1 个具名嘉宾」→ 才安全具名；否则角色/不具名。
    const guests = participants.filter((p) => p.role.toLowerCase().includes("guest"));
    const guestName = format === "dialogue" && contentType === "interview" && guests.length === 1 ? guests[0].name : null;

    const reason =
      format === "dialogue"
        ? `判为 ${contentType}、有问答结构${guestName ? `、单嘉宾「${guestName}」可具名` : "、多/不确定嘉宾 → 只用角色"}。`
        : `判为 ${contentType}${confident ? "" : "（信息不足）"} → 安全报告模式。`;

    return { contentType, participants, format, guestName, chapters, reason };
  } catch {
    return fallback;
  }
}
