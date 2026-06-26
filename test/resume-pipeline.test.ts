import { describe, expect, it, vi } from "vitest";

// 把 LLM 原语替换成确定性假实现：streamText 产出可预测正文，便于断言「哪些章节真的调了 LLM」。
vi.mock("../src/services/llm/index", () => ({
  streamText: async function* (_provider: unknown, _system: string, user: string) {
    yield `GEN(${user.length})`;
  },
  generateJson: async () => ({})
}));

import type { Env } from "../src/env";
import { writeFromPlan, type ResumeItem, type ResumePlan } from "../src/services/llm/pipeline";
import { defaultRequirements } from "../src/schemas/generation-requirements";

const env = {} as Env;

function genericPlan(items: ResumeItem[]): ResumePlan {
  return {
    kind: "generic",
    title: "标题",
    spec: { taskType: "", style: "", audience: "", lengthHint: "适中", focusPoints: [], avoid: [], constraints: [], outputLanguage: "", format: "auto" },
    resolvedLang: "中文",
    provider: "gemini",
    tone: "balanced",
    requirements: defaultRequirements(),
    items
  };
}

const item = (over: Partial<ResumeItem> & Pick<ResumeItem, "heading" | "status">): ResumeItem => ({
  headingMd: `## ${over.heading}\n\n`,
  body: "",
  bodyTail: "",
  points: ["x"],
  wordBudget: 200,
  ...over
});

async function collect(gen: AsyncGenerator<string>): Promise<string> {
  let out = "";
  for await (const token of gen) out += token;
  return out;
}

const countGen = (md: string) => (md.match(/GEN\(/g) ?? []).length;

describe("writeFromPlan 断点续传", () => {
  it("done 章节原样回放、不调用 LLM；只有 pending 章节才生成", async () => {
    const plan = genericPlan([
      item({ heading: "一", status: "done", body: "已生成正文一", bodyTail: "已生成正文一" }),
      item({ heading: "二", status: "pending" })
    ]);
    const md = await collect(writeFromPlan(plan, env, () => {}));

    expect(md).toContain("## 一\n\n已生成正文一"); // done → 原样回放
    expect(md).toContain("## 二\n\n"); // pending → 生成
    expect(countGen(md)).toBe(1); // 只有 1 个章节真的调了 LLM（done 的没重跑）
    expect(plan.items[1].status).toBe("done"); // 进度被回写
    expect(plan.items[1].body).toContain("GEN(");
  });

  it("failed 章节在 resume 时会被重新生成、补回", async () => {
    const plan = genericPlan([
      item({ heading: "一", status: "done", body: "正文一", bodyTail: "正文一" }),
      item({ heading: "二", status: "failed", body: "> ⚠️ 失败标记" })
    ]);
    await collect(writeFromPlan(plan, env, () => {}));

    expect(plan.items[1].status).toBe("done");
    expect(plan.items[1].body).toContain("GEN(");
  });

  it("全部 done → 零 LLM 调用，纯回放且结构精确", async () => {
    const plan = genericPlan([
      item({ heading: "一", status: "done", body: "A", bodyTail: "A" }),
      item({ heading: "二", status: "done", body: "B", bodyTail: "B" })
    ]);
    const md = await collect(writeFromPlan(plan, env, () => {}));

    expect(md).toBe("# 标题\n\n## 一\n\nA\n\n## 二\n\nB\n\n");
    expect(countGen(md)).toBe(0);
  });

  it("onItem 钩子按节流落库（每 SAVE_EVERY=4 章 / 失败章 / 末章触发）", async () => {
    // 节流是 c1b1a8e 引入的：每章序列化整盘 ResumePlan 会 O(N²) GC churn，
    // 节流后续传粒度≤4 章（可接受）→ done 章节直接跳过；pending/failed 章节攒到末章必触发。
    const persisted: number[] = [];
    const plan = genericPlan([
      item({ heading: "一", status: "done", body: "A", bodyTail: "A" }), // done 不计入 sinceSave
      item({ heading: "二", status: "pending" }), // sinceSave=1，未到 4
      item({ heading: "三", status: "pending" }) // sinceSave=2，但 i === total-1 → 末章触发
    ]);
    await collect(writeFromPlan(plan, env, () => {}, { onItem: async (i) => void persisted.push(i) }));

    expect(persisted).toEqual([2]); // done 章节不触发；中间 pending 攒着；末章必触发
  });
});
