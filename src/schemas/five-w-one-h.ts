import { z } from "zod";

export const FiveWOneHSchema = z.object({
  who: z.string().min(1).max(300),
  what: z.string().min(1).max(500),
  when: z.string().min(1).max(300),
  where: z.string().min(1).max(300),
  why: z.string().min(1).max(600),
  how: z.string().min(1).max(600)
});

export type FiveWOneH = z.infer<typeof FiveWOneHSchema>;
