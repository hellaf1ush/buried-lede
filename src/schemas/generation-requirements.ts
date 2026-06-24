import { z } from "zod";

export const GenerationRequirementsSchema = z.object({
  taskType: z.string().max(80).default("深度文章"),
  style: z.string().max(80).default("中文商业杂志"),
  audience: z.string().max(80).default("对 AI 产品和商业感兴趣的读者"),
  constraints: z.array(z.string().max(120)).max(8).default([]),
  // 清洗后的用户原始要求：作为不可信「数据」整段透传给模型（结构隔离 + spotlighting），
  // 不再做关键词→枚举映射，保证保真度。空字符串表示用户未填。
  userRequirement: z.string().max(800).default(""),
  rejectedRequests: z.array(z.string().max(160)).max(8).default([]),
  riskLevel: z.enum(["low", "medium", "high"]).default("low")
});

export type GenerationRequirements = z.infer<typeof GenerationRequirementsSchema>;

export function defaultRequirements(): GenerationRequirements {
  return {
    taskType: "深度文章",
    style: "中文商业杂志",
    audience: "对 AI 产品和商业感兴趣的读者",
    constraints: [],
    userRequirement: "",
    rejectedRequests: [],
    riskLevel: "low"
  };
}
