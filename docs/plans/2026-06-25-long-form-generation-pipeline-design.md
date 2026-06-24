# 长文理解与受控生成 — 终极架构设计（可复盘）

> 状态：设计稿，待选型确认后实现。
> 背景：当前「整段字幕一次性塞进 prompt 让模型写文章」在长字幕上会注意力稀释、末尾发散成词不达意。调温度+限篇幅只是止血，不解决根本。本文给出在 **Cloudflare Worker 环境可落地**的成熟方案、选型取舍与复盘清单。

## 1. 问题定义

输入：一段任意长度的 YouTube 字幕（自动字幕多为无标点长串，演示视频已 14k+ 字，长视频可达 10 万字）。
输出：一篇**忠实、连贯、可读**的中文文章，按 `##` 分章、支持章节级 5W1H，**主文章流式输出**，且能体现用户的自然语言要求（任务/风格/受众/约束）。

一次性生成的失败机理：
- **注意力稀释**：上下文越长，模型对每个局部的注意力越弱，长输出后段「失锚」开始采样噪声。
- **长输出漂移**：解码越长，误差累积，高 temperature 放大，末尾崩坏。
- **约束被淹没**：用户要求和海量字幕混在一个 prompt 里，约束信号被稀释。

结论（与用户一致）：**必须把「理解」和「生成」拆成多阶段编排（确定性控制流，非自主 agent），每阶段聚焦小窗口。**

## 2. 业界成熟算法调研

### 2.1 长文「理解/摘要」
| 算法 | 机理 | 优点 | 缺点 | 适用 |
|---|---|---|---|---|
| **Stuff（一次性）** | 全文塞进一个 prompt | 简单、保全局 | 受上下文+注意力限制，长文崩 | 短文 |
| **Map-Reduce** | 分块各自摘要(map，可并行) → 合并摘要(reduce) | **并行快**、可扩展任意长度 | 跨块上下文丢失、合并有损 | 长文、要速度 |
| **Refine（迭代精炼）** | 摘要块1 → 带块2精炼 → … 顺序 | 保留连续上下文、**实测准确率更高** | 串行慢、早段主导、会漂移 | 叙事/对话、要保真 |
| **Hierarchical / 递归合并** | 块摘要→组摘要→…递归 | 处理超长（书籍级） | 递归会**放大幻觉**；需上下文增强 | 超长文档 |

来源：[Google Cloud：用 Gemini 做长文摘要(map-reduce/refine)](https://cloud.google.com/blog/products/ai-machine-learning/long-document-summarization-with-workflows-and-gemini-models)、[Scaling Summarization: Stuffing/Map-Reduce/Refine](https://medium.com/@sonimegha1602/scaling-document-summarization-with-llms-stuffing-map-reduce-and-refine-a8a468d479c3)、[BooookScore (ICLR 2024)](https://openreview.net/pdf?id=7Ttk3RzDeu)、[Context-Aware Hierarchical Merging](https://arxiv.org/html/2502.00977)。

### 2.2 长文「生成」
| 方法 | 机理 | 备注 |
|---|---|---|
| **Plan-and-Write** | 先出大纲(plan)，再按大纲写正文 | 长文连贯性显著提升 |
| **AgentWrite / LongWriter** | 大纲里**给每节标字数预算**，再**逐节单独调用 LLM 生成**，最后拼接 | 几乎=用户设想的「分布式逐段生成」 |
| **合成中间数据** | 从成稿反推大纲/要点做训练 | 训练侧，本项目不涉及 |

来源：[Integrating Planning into Long-Form Generation (ICLR/arXiv 2024)](https://arxiv.org/html/2410.06203v1)、[LongWriter / AgentWrite 解读](https://medium.com/@hitesh.hinduja/unlocking-ultra-long-text-generation-a-deep-dive-into-longwriter-and-agentwrite-01632c2edfa7)、[Hierarchical Expansion for Coherent Long-Form](https://opencredo.com/blogs/how-to-use-llms-to-generate-coherent-long-form-content-using-hierarchical-expansion)。

### 2.3 约束（用户 prompt）处理
- 业界做法是**「意图蒸馏 / planner」**：先用一次便宜调用把用户自由文本 → 结构化 spec（受 schema 约束），再注入下游。等于把「理解用户要什么」和「执行任务」解耦，并用 schema 天然挡 prompt 注入。

## 3. 选定架构：Map → Plan → 逐段 Write（流式）

确定性 pipeline，全部在一次流式 Worker 请求内完成；每阶段都是一次/多次 LLM 子请求。

```
0. 字幕（已缓存：HK 服务 + KV）
      │
1. 意图蒸馏 Distill ── 1 次调用（低温/结构化/防注入）
      │   用户原始要求 → Spec{taskType,style,audience,lengthHint,focus[],avoid[]}
      │   （无要求则用默认 Spec，跳过此调用）
      │
2. 分片 Chunk ── 本地，无 LLM
      │   按 ~1800 字/片 + 120 字重叠切分；记录每片序号
      │   ▶ 短路：总长 ≤ 单片阈值 → 跳过 Map，直接 Plan+Write 全文
      │
3. Map 抓重点 ── N 次调用，并行（低温/结构化）
      │   每片 → 该片的关键论点 bullet[]（忠实该片，不跨片臆造）
      │   进度事件：分析片段 i/N
      │
4. Plan 规划 ── 1 次调用（结构化输出）
      │   汇总所有 bullet + Spec → 大纲 Outline{title, sections:[{heading, points[], wordBudget}]}
      │   章节数/篇幅由 Spec.lengthHint 决定；体现 style/audience/focus/avoid
      │   进度事件：规划结构
      │
5. Write 逐段写 ── M 次调用，顺序，流式
      │   for 每个 section：用 section.points + Spec + 运行上下文(title + 上一节末段)
      │     → 流式生成该节正文（## heading + 正文），token 实时推给前端
      │   进度事件：写作 j/M
      │
6.（可选）Critique 护栏 ── 1 次调用：自检连贯/扣题/合约束，不合格重写该节
      │
7. 解析章节 → 落库 → 5W1H 就绪（复用现有）
```

**为什么是这套（而非别的）**：
- 理解用 **Map（并行）** 而非 Refine：Worker 里并行子请求快得多；跨片连贯由 Plan 阶段统一重建，再加重叠减边界损失。（保真极致场景可切 Refine，见 §5 选型）
- 生成用 **Plan + 逐段 Write（AgentWrite 式）** 而非「单次写全文」：每节只面对自己的要点+小上下文，注意力不稀释、不漂移；天然契合「分布式生成、实时单独生成」，也天然产出进度。
- 约束用 **意图蒸馏**：Spec 注入 Plan（管结构）和 Write（管文风），原始文本永不直接驱动生成。

## 4. Worker 环境可行性

| 维度 | 评估 |
|---|---|
| 子请求数 | 1(distill)+N(map)+1(plan)+M(write)+可选1 ≈ **N+M+2**。长视频 N~8/M~6 → ~16。Workers 免费 50 / 付费 1000，**够用** |
| 并发 | Map 用 `Promise.all` 并行；受 Gemini key-pool 冷却 + 每日预算上限保护；DeepSeek 单 key 串行更稳（可限并发度） |
| 流式 | 仅 Write 阶段流式吐文章；distill/map/plan 阶段吐**进度事件**，前端显示「正在分析/规划/写作」——首个文章 token 前不空白 |
| 延迟 | 首字幕→首文章 token 约 10–20s（distill+map+plan）；之后 Write 流式很快。用进度事件遮盖等待 |
| 成本 | ~N+M+2 倍单次调用。控制：短路短视频、Map/Distill 用便宜模型、预算上限封顶 |
| CPU | 全 I/O 密集，不触 CPU 限制 |
| 缓存 | 字幕已缓存；可进一步缓存 Map 结果（按 videoId+片 hash）、甚至 Outline，二次生成只重跑 Write |

## 5. 选型取舍（决策已定 ✅）

1. **理解阶段：Map vs Refine —— 做成「用户开关」✅**
   - 业界 top-2 通用解法就是这两个（外加层次递归对付书籍级）。Map 并行 = Google map-reduce 的 map 阶段。
   - **产品化：人话开关 + 小字讲原理**，两种模式是**两条不同管线**，输入/输出各自约束好：
     | 开关（人话） | 底层 | 小字说明 | 适合 |
     |---|---|---|---|
     | **快速概览** | Map-Reduce 并行 | 把字幕分片**并行抓重点再合成**，快、覆盖广 | 多数视频、要快 |
     | **深度精读** | Refine 串行 | **顺序逐片精炼**，更保留对话连续脉络，但慢一些 | 强叙事/对话、要保真 |
   - 默认「快速概览」。两条管线共用 Distill/Plan/Write，仅「理解」实现不同。
2. **生成阶段：逐段 Write（你的设想）✅**：聚焦、防漂移、天然进度；节间用「上一节末段做运行上下文」平滑。
3. **分片粒度**：~1800 字/片、120 字重叠（可调）。
4. **各阶段模型：统一用所选 provider ✅**（不再加配置打扰用户；页面已有 Gemini/DeepSeek 切换）。
   - 📌 **商业级做法（记录备选）**：成熟产品常按阶段分配模型——Map/Distill 这种「多次、简单」的步骤用**便宜快模型**（haiku/flash/mini 级），Plan/Write/Judge 这种「少次、要质量」的用**强模型**，按 token 成本和质量做梯度。本项目为简化统一，但架构上 dispatcher 已支持按阶段传不同 provider，未来可无痛切到分级。
5. **三档分流（按估算 token，非字符）✅**：
   - 短(<1200 token)：单次生成，不进管线。
   - 中(1200–12000 token)：**整篇读直接 Plan→逐段 Write，跳过 Map 扇出**。128K/1M 装得下、中等单次读注意力够好——省调用、更快、避并发。
   - 长(>12000 token)：才 Map 分片精读，缓解超长输入 "lost in the middle"。
   - 📌 **必须按 token 不是字符**：同字数不同语言 token 差 2–3 倍（英~4 字符/token，中~1.3），用字符会把中文长文误判成「中等」。业界（LangChain stuff/map_reduce）即按 token vs 上下文窗口决策。`estimateTokens`：CJK 0.7/字、其余 1/4 字符，可用线上 usage 校准。
   - 评估标准不止字数：① token vs 窗口（硬约束）② 单次读注意力质量（软约束）③ 输出长度需求 ④ 成本/延迟 ⑤ 主题数/信息密度。
   - 📝 **输出语言**：默认中文，支持英/日/韩/西/法/德。优先级 **要求里显式指定 > 选择器**；管线由 Distill 抽 `outputLanguage` 再 `resolvedLang = spec.outputLanguage || 选择器`。
   - 📌 纠正：Map 不是为了「装下」（装得下），而是为超长输入的**注意力质量**；词salad 真因是温度+输出漂移，已由降温+Plan-then-Write 解决。
6. **流式协议**：NDJSON 增加 `stage` 进度事件（distill/map:i/N/plan/write:j/M/judge）+ 现有 delta。前端加 pipeline 进度条。

## 5b. 自检打分 + 重新生成（商业级质量闭环）✅

生成后加一阶段 **LLM-as-Judge 自检打分**：
- **输入**：成稿 + Spec（约束）+ 字幕要点。**输出**（结构化）：`{score: 0–100, dimensions:{忠实性, 连贯性, 扣题(合约束), 可读性}, reasons:[每维简短理由], suggestions:[]}`。
- **前端**：显示总分 + 各维度 + **打分原因**，并给「**重新生成**」按钮（可附「按建议改进」）。
- **流式协议**：判分在文章流完后作为 `score` 事件下发。
- 📌 **商业级评分系统（记录）**：成熟产品的质量闭环通常是 **LLM-judge（rubric 多维打分）+ 人工抽检 + 用户反馈信号（重写率/点赞）** 三者结合，judge 用独立强模型、固定 rubric、可校准。低分自动重试或提示用户。本项目落地「judge 打分 + 原因 + 用户重生成」这一层，并把完整体系记录于此供复盘。
- 取舍：多一次调用（成本/延迟）。可设为「默认开、可关」，或仅对长文开。

## 6. 忠实性与质量护栏
- Map 输出是**贴源要点**（摘录/转述+片号），Write 只基于要点展开，不自由发挥 → 降幻觉。
- 递归/合并放大幻觉是已知风险（BooookScore）→ 用「上下文增强」：Plan/Write 可回带原片证据。
- 评估：Spec 走 **schema 校验**（字段白名单）；5W1H 已用 responseSchema；可选 **LLM-as-judge** 自检连贯/扣题/合约束并重写。

## 7. 取舍总账（一句话版）
**用更多但更聚焦的小调用，换长文的连贯、准确、可控**——代价是延迟/成本/复杂度上升，用「短路 + 缓存 + 便宜模型 + 进度事件 + 预算上限」逐一对冲。这正是题目「长文 LLM 理解、控制、准确」要考的工程深度。

## 8. 复盘清单（实现后逐项回看）
- [ ] 长字幕（>3万字）末尾是否仍连贯？对比一次性版。
- [ ] 用户约束（风格/受众/侧重/避免）是否在成稿可见地体现？
- [ ] 首文章 token 延迟是否被进度事件良好遮盖？
- [ ] 子请求/并发是否触限？预算上限是否生效？
- [ ] 节间过渡是否自然？运行上下文是否够。
- [ ] 成本：单篇平均调用数/ token 数是否在预期。
- [ ] 缓存命中（Map/Outline）二次生成是否提速。
- [ ] 失败回退：某片 Map 失败/某节 Write 失败的降级策略。

## 9. 当前状态 & 下一步（范围已定）
- 已止血（上线）：temperature 全档下调 + prompt 篇幅/结构/收束约束，演示视频末尾已连贯。
- **待实现（已确认选型）**：
  1. Distill 意图蒸馏（用户要求→结构化 Spec）。
  2. Chunk 分片（+短路：短字幕跳过 Map）。
  3. 理解阶段**双模式开关**「快速概览(Map 并行) / 深度精读(Refine 串行)」，人话+小字。
  4. Plan（汇总要点+Spec→大纲/每节字数预算）。
  5. 逐段流式 Write（统一用所选 provider，运行上下文平滑过渡）。
  6. NDJSON `stage` 进度事件 + 前端 pipeline 进度条。
  7. LLM-judge 自检打分（分数+各维度+原因）+ 前端「重新生成」按钮。
- 实现顺序建议：先 Distill+Chunk+Map(快速概览)+Plan+Write 跑通主链路 → 加进度条 → 加 judge/重生成 → 再补 Refine 模式。
