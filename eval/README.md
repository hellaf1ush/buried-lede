# eval 评测台

把「自评分」变成**可辩护的受控证据**。生成用 DeepSeek；接地忠实度(claim↔字幕)用 DeepSeek；
交叉评审用 Gemini(与生成器不同模型，破自评循环)；硬指标零 LLM、可复现。

## 跑
```
node eval/run.mjs
EVAL_VIDEOS="url1,url2" EVAL_METHODS="oneshot,quick,deep" node eval/run.mjs
```
依赖：`.dev.vars` 的 DEEPSEEK_API_KEY / GEMINI_API_KEYS / ADMIN_TOKEN；
Worker 需配置同名 ADMIN_TOKEN secret（评测台用 `X-Eval-Token` 免 Turnstile）。

## 产出
`eval/report.md`：每视频 {oneshot/quick/deep} × {接地忠实度, 交叉评审, 硬指标} 对照表 +
判别力测试(corruption 后分数应暴跌) + quick 的未支持 claim 证据。
