import { z } from "zod";

export const GenerationRequirementsSchema = z.object({
  taskType: z.string().max(80).default("深度文章"),
  style: z.string().max(80).default("中文商业杂志"),
  audience: z.string().max(80).default("对 AI 产品和商业感兴趣的读者"),
  constraints: z.array(z.string().max(120)).max(8).default([]),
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
    rejectedRequests: [],
    riskLevel: "low"
  };
}
