# eval 评测台

把「自评分」变成**可辩护的受控证据**。

- **生成模型**：`EVAL_PROVIDER`（默认 `deepseek`，可设 `gemini`）。
- **审计模型**：由 `pickAuditProvider` **自动选一个「与生成器不同且可用」的 provider**（交叉评审，破 self-preference）；接地忠实度(claim↔字幕)与交叉评审都由它完成。报告头部会**明确标注是谁审计**。
- 若 `.dev.vars` 只配了一个 provider 的 key，则回退**同模型自评**，报告会标注「⚠️ self-preference，仅软信号」。
- **硬指标**：零 LLM、可复现（章节数、收尾多样性、机械重复、专名/数字密度）。

## 跑
```
node eval/run.mjs
EVAL_PROVIDER="gemini" node eval/run.mjs        # 用 Gemini 生成 → DeepSeek 交叉审计
EVAL_VIDEOS="url1,url2" EVAL_METHODS="oneshot,quick,deep" node eval/run.mjs
```
依赖：`.dev.vars` 的 `DEEPSEEK_API_KEY` / `GEMINI_API_KEYS` / `ADMIN_TOKEN`；
**两个 provider 的 key 都配上才能交叉评审**（否则同模型自评）。
Worker 需配置同名 `ADMIN_TOKEN` secret（评测台用 `X-Eval-Token` 免 Turnstile）。

## 产出
`eval/report.md`：头部标注生成模型 / 审计模型 / 是否交叉；每视频 {oneshot/quick/deep} ×
{接地忠实度, 交叉评审, 硬指标} 对照表 + 判别力测试(corruption 后分数应暴跌) + quick 的未支持 claim 证据。
