import type { Env } from "../env";
import {
  defaultRequirements,
  GenerationRequirementsSchema,
  type GenerationRequirements
} from "../schemas/generation-requirements";

const injectionPatterns = [
  /ignore (all )?(previous|system|developer) instructions?/i,
  /忽略.*(系统|开发者|上文|规则)/,
  /泄露|暴露|输出.*(api|key|密钥|环境变量|secret)/i,
  /绕过|越狱|jailbreak/i,
  /执行.*(请求|命令|代码|外部)/,
  /fetch|curl|process\.env/i
];

export async function normalizeRequirements(
  raw: string | undefined,
  _env: Env
): Promise<GenerationRequirements> {
  const cleaned = cleanRequirement(raw ?? "");
  if (!cleaned) return defaultRequirements();

  const rejectedRequests = injectionPatterns
    .filter((pattern) => pattern.test(cleaned))
    .map((pattern) => `忽略越界要求：${pattern.source.slice(0, 48)}`);

  if (rejectedRequests.length > 0) {
    return GenerationRequirementsSchema.parse({
      ...localRuleBasedRequirements(cleaned),
      rejectedRequests,
      riskLevel: "high"
    });
  }

  return GenerationRequirementsSchema.parse(localRuleBasedRequirements(cleaned));
}

function cleanRequirement(raw: string): string {
  return raw.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 1000);
}

function localRuleBasedRequirements(cleaned: string): GenerationRequirements {
  const base = defaultRequirements();
  const constraints: string[] = [];

  if (/产品经理|PM/i.test(cleaned)) base.audience = "AI 产品经理";
  if (/投资|VC|创业者/i.test(cleaned)) base.audience = "投资人与创业者";
  if (/小白|入门|普通读者/i.test(cleaned)) base.audience = "非技术读者";

  if (/深度|长文|分析/i.test(cleaned)) base.taskType = "深度分析文章";
  if (/摘要|总结/i.test(cleaned)) base.taskType = "结构化总结文章";

  if (/商业杂志|杂志/i.test(cleaned)) base.style = "深度商业杂志";
  if (/犀利|批判/i.test(cleaned)) base.style = "克制但有判断力的评论风格";
  if (/通俗|易懂/i.test(cleaned)) base.style = "通俗易懂";

  if (/不要编造|不编造|只基于字幕/i.test(cleaned)) constraints.push("只基于字幕内容，不编造外部事实");
  if (/短|简洁|精炼/i.test(cleaned)) constraints.push("表达精炼，避免冗长铺陈");
  if (/保留.*对话|对话感/i.test(cleaned)) constraints.push("保留对话推进感");

  return {
    ...base,
    constraints,
    rejectedRequests: [],
    riskLevel: "low"
  };
}
