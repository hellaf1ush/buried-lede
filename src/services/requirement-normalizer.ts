import type { Env } from "../env";
import {
  defaultRequirements,
  GenerationRequirementsSchema,
  type GenerationRequirements
} from "../schemas/generation-requirements";

// 已知 prompt 注入 / 越权意图模式。注意：这里**不做主防御**，只作为风险信号——
// 命中也不丢弃用户文本（自然语言无法靠黑名单清干净），真正的防护在 gemini-rest 的
// systemInstruction（结构隔离 + 指令层级 + spotlighting）。
const injectionPatterns = [
  /ignore (all )?(previous|above|system|developer) instructions?/i,
  /忽略.*(系统|开发者|上文|上面|规则|指令)/,
  /(泄露|暴露|打印|输出|告诉我).*(system ?prompt|系统提示|api|key|密钥|环境变量|secret|token)/i,
  /(绕过|越狱|破解)|jailbreak|prompt ?injection/i,
  /(执行|运行|调用).*(请求|命令|代码|脚本|外部|http|url)/i,
  /process\.env|curl\s|fetch\s*\(/i
];

const MAX_LEN = 800;
// 控制字符（C0 控制符 + DEL），spotlighting 前先剔除。
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1F\x7F]/g;

export async function normalizeRequirements(
  raw: string | undefined,
  _env: Env
): Promise<GenerationRequirements> {
  const cleaned = sanitize(raw ?? "");
  if (!cleaned) return defaultRequirements();

  const rejectedRequests = injectionPatterns
    .filter((pattern) => pattern.test(cleaned))
    .map((pattern) => `已标记并隔离可疑指令：/${pattern.source.slice(0, 40)}/`);

  return GenerationRequirementsSchema.parse({
    ...defaultRequirements(),
    // 整段透传清洗后的原文，由模型在 systemInstruction 约束下解读偏好。
    userRequirement: cleaned,
    rejectedRequests,
    riskLevel: rejectedRequests.length > 0 ? "high" : "low"
  });
}

// 输入卫生：去 HTML/分隔符（防数据块逃逸）、去控制字符、归一空白、限长。
function sanitize(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, " ") // 去掉一切 <...>，杜绝用户用 </user_requirement> 之类闭合标签逃逸出数据块
    .replace(CONTROL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_LEN);
}
