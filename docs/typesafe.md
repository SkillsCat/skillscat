# TypeSafe Jev 分类与安全打标

这两个 Worker 使用原生 `POST https://api.typesafe.ai/v1/systemone`，通过 Cloudflare
Workers 的 `fetch` 调用，不需要 Node SDK。接入遵循
[TypeSafe skill](https://github.com/typesafe-ai/skills/blob/main/skills/typesafe-ai/SKILL.md)、
[HTTP API](https://docs.typesafe.ai/api.md)、[Noul](https://docs.typesafe.ai/primitives/noul.md)、
[Score](https://docs.typesafe.ai/primitives/score.md) 和
[guardrails cookbook](https://docs.typesafe.ai/cookbooks/llm_guardrails.md)。

## 非公开内容

分类、简介生成和安全分析在每次外发前按主键核对可见性和当前版本。重试、更换服务、
多轮复核都要重新检查。私有、未列出或上游已隐藏的技能保留本地处理。
处理期间转为私有或版本变化时，已经发出的请求无法收回。发现变化后停止后续外发，
跳过过期结果。分类消息中携带的版本必须与元数据一致。有内容哈希时，分类与生成简介还要核对实际 SKILL.md。分类写入、建议分类和相应标记在同一批次中复核版本。正在处理的安全任务保留待处理状态，可在租约到期后按最新资料重新领取。
VirusTotal 在领取任务、查询文件摘要和上传前复核公开状态，过滤上游隐藏项。摘要查询与上传只处理当前版本，按技能 ID 做点查。
队列中已有的任务不能作为对外发送内容的授权。修改这部分逻辑后，运行 `apps/web/test/nonpublic-workers.test.ts`，
在隔离环境内核对可见性变化期间没有把非公开内容发送给第三方。

## 配置

| 配置 | 用途 |
| --- | --- |
| `TYPESAFE_API_KEY` | 可选的服务端 secret；在 classification 和 security-analysis 两个 Worker 上分别配置 |
| `TYPESAFE_MODEL` | 默认 `jev-1.16.0`（LTSafe 24 个月支持），固定版本便于比较打标结果；可以显式覆盖 |
| `SECURITY_DECISION_MODEL` / `SECURITY_DECISION_MODELS` | 可选的 OpenRouter Decisions 候选池（如 `perplexity/pplx-decider-v1.3:free`、`nvidia/nemotron-3.5-decision-8b:free`、`antdigital/lingdt-decision-fast-1.0:free`、`perplexity/guardian-1-decider`），调用 `POST /api/v1/decisions` |
| `OPENROUTER_API_KEY` | 用于免费候选、热门任务的付费回退、OpenRouter Decisions 及 Premium 安全复核 |
| `AI_MODEL` / `FREE_MODELS` | 分类和简介修复的免费聊天候选，示例使用 `openrouter/free` 和 `google/gemma-4-31b-it:free` |
| `CLASSIFICATION_PAID_MODEL` | 可选，指定单一付费分类模型。未设置使用下文的双模型比价。填入免费 ID 会禁用付费聊天回退 |
| `SECURITY_FREE_MODEL` / `SECURITY_FREE_MODELS` | 常规安全复核的免费聊天候选 |
| `SECURITY_PREMIUM_MODEL` | 独立的 Premium 安全复核模型，示例使用 `deepseek/deepseek-v4.1-flash-1214` |

本地使用 `.dev.vars`；Worker 示例配置包含基础环境和 production 的模型变量。
初始化脚本支持读取或询问 TypeSafe key，并仅为上述两个 Worker 配置此 secret；已有
Cloudflare secrets 沿用原有保留逻辑。部署脚本按配置发现 Worker，不维护 secret 清单，
因此无需新增部署分支。生产 secret 设置及部署须按 AGENTS.md 取得单独授权。
留空 TypeSafe key 即跳过 Jev 回退。不要把 key 放进浏览器代码、普通 vars 或版本库。

## 路由与打标含义

- 常规付费资格沿用热度规则。排除 archived，当前 D1 等级为 hot 或 star 数达到
  `TIER_CONFIG.hot.minStars`（1000）即可。未达到门槛时不调用付费 Decisions、Jev 或付费聊天。
  榜首、举报阈值等已有 Premium 升级条件保持独立。
- 两个 Worker 都先过滤免费聊天配置，仅保留 [OpenRouter 免费模型](https://openrouter.ai/docs/guides/routing/model-variants/free)
  `openrouter/free` 和以 `:free` 结尾的 ID。无有效候选时使用 `openrouter/free`。
  旧配置把付费模型写入免费池也不会调用它。
- 分类先匹配 frontmatter，非热门走本地关键词。热门优先免费，首个免费模型可重试一次，
  429 立即停止免费尝试。失败或冷却时可立即尝试 Jev，仍无法判断时只发一次付费聊天请求，
  最后回退关键词。可选的重新分类失败时保留已有关键词类别。
- 热门付费分类默认在 `deepseek/deepseek-v4.1-flash-1214` 与 `tencent/hy4.1-flash` 间
  [按价格选择端点](https://openrouter.ai/docs/guides/routing/provider-selection#advanced-sorting-with-partition)，
  使用 `sort.by=price`、`partition=none` 跨模型排序，关闭供应商回退和分类可选推理。
  旧 Wrangler 配置若设置了 `CLASSIFICATION_PAID_MODEL`，删除该覆盖值即可参与双模型比价。
  Premium 只在指定模型内选供应商。1214 及 HY4.1 Flash 都不固定供应商，报价变化无需更新 Worker。
  可用端点受账号路由策略和可用性限制。分类日志记录付费响应返回的模型、供应商、token 和费用。
- 独立的双语简介修复只用免费模型。遇到限流保留当前游标位置，待冷却后由定时任务继续。
  手动 `pnpm summary:backfill` 默认免费，显式指定付费模型时仅处理公开热门技能。
  `--dry-run` 仍会调用模型。
- Jev 分类回退批量询问所有现有类别的独立 Noul：是否为主要或实质能力。选择概率至少
  0.8 的类别，按概率排序，最多三个。Noul 是标签成立的概率，不是类别强度，也没有独立
  confidence 字段。无足够把握的匹配则继续回退。
- 常规安全任务的多阶段聊天只用免费模型。热门任务在免费链路不可用时可用付费 Decisions
  和 Jev。已尝试 Premium 后的降级不再触发付费分析。
- Jev 安全回退保留现有 eligibility、文件选择及输入上限，按每份可读文件的五个维度
  批量询问 Score：prompt injection、隐私外传、危险操作、供应链恶意行为、混淆逃逸；
  二进制及仅有元数据的文件不送作可读内容，也不凭其存在判恶意。
- Score 的五档 rubric 对应应用分值 `[0, 2, 5, 8, 10]`，由各档概率加权映射，而非把
  yes/no 概率当严重程度。文件之间各维度取最高分，再进入既有 heuristic 合并和总分算法。
  任一使用的 Score confidence 小于 0.8 时整次回退，避免把不确定的低分当安全结论。
- premium 仍使用原有 OpenRouter 多轮复核。Jev 不生成解释、摘要或新类别；用户可见安全
  reason 是代码生成的 rubric 标签，不是具体命令或证据摘录。摘要和本地化继续走原有生成流程。
- 安全结果通过现有扫描表写入 `provider=typesafe`、响应实际模型版本及 input/output token
  usage。API 未返回费用，因此不伪造费用数值。相同内容的既有扫描仍会复用；启用不会自动
  重扫存量记录。分类沿用 `ai` 方法和原有类别缓存失效/搜索及推荐 dirty 标记。

## 成本与异常处理

免费模型成功时 Jev 请求数为零。免费链路不可用时，每个合格任务最多一个 Jev HTTP
请求，同一次请求的独立问题并行求值。15 秒超时；HTTP
429/529 将 Retry-After（至少 60 秒）写入现有 KV 的独立、按模型区分的冷却键
`typesafe:v1:paused_until:<model>`，后续任务在冷却期直接回退。不会立即反复请求 TypeSafe，
也不与 OpenRouter 的免费额度冷却混用。免费模型限流即记录共享冷却，即使随后 Jev 成功
也保留该冷却。免费池暂停时，非热门安全任务或热门回退仍未能判断的任务保留
`dirty=1` 和 `pending`，到期后由现有定时任务领取，不消耗队列重试次数。
普通安全任务遇到 5xx、超时或无效响应时，首次失败延后一小时，重试仍失败时保留原有启发式降级。
仅配置 Jev 或其他回退也失败时，Jev 的限流同样使安全任务保持 dirty 并延后到
冷却结束，不会把限流期间的临时启发式判断保存为已完成扫描。

请求以完整 UTF-8 字节数保守限制：state 加最长问题最多 30,000 bytes，总请求最多 60,000
bytes，为文档规定的 32k/64k token 上限留余量。超限直接回退，不静默裁剪证据；大量文件
或长文本因此可能较常使用原链路。校验每个答案的类型、概率、分布完整性及 token usage，
畸形或缺失结果不可作为安全低风险结论。错误日志不包含供应商返回的原始内容。
API 的 score 和各档概率可能分别舍入到两位小数，分布校验按档数允许累计舍入误差；映射
应用风险分时归一化舍入后的概率和，避免概率和略偏离 1 导致分值失真。

每次实际外发前增加一次 D1 主键查询。多轮复核的读取次数随请求次数增加。分类和安全分析
在返回结果后复核版本，简介写入时核对同一版本。每个 Jev 尝试读取一次 KV 冷却状态，
只在限流时写入。文件继续复用已有 R2 读取。模型接入本身没有新增迁移、队列、R2 衍生对象或前台公共缓存。分类统计的迁移另见[联调记录](./search-cli-private-review-2026-12-28.md)。
热门任务耗尽免费额度或失败后可能产生付费请求，需观测真实流量中的回退比例和待处理积压。

OpenRouter Chat 可能在 [HTTP 200 的正文中报告错误](https://openrouter.ai/docs/api-reference/errors)。
客户端只提取状态码和重试时间，遇到免费模型的 429 时沿用现有冷却策略。错误响应正文可能
带回输入内容，禁止将它写入日志。

安全分析定时任务为正在处理的条目保留时间。根据 [Workers 定时任务执行限制](https://developers.cloudflare.com/workers/platform/limits/)，
运行 10 分钟后停止领取新分析，14 分钟后停止开始下一条回填。整批完成才推进缺失记录的游标。
中断后再次检查同一段最多 500 行的数据，已写入状态的记录不会再次当作缺失项。单条耗时超长
仍可能导致超时，应同时查看实际运行时长、延后数和未捕获异常。

## 验证范围

本地测试核对免费成功时零 Jev 调用、免费失败后供应商顺序及限流冷却，另覆盖 HTTP 合约、缺 key、畸形答案、限流、超时、输入上限、多标签、按文件评分、
不确定性回退、premium 隔离、OpenRouter 冷却，以及隔离 SQLite/R2 mock 下的队列写入
和重复内容复用。测试不调用付费服务，不读取或写入生产业务数据。

这些测试验证代码行为，不能证明 Jev 在 SkillsCat 数据上的准确率。0.8 阈值是初始策略，
尚需在独立标注集上验证：正常文档与引用示例、只带提示注入措辞的文件、实际秘密外传、
破坏性操作、多文件关联、缺失/二进制内容、多标签及无匹配情况，并覆盖中英文。固定模型
版本有助于复现；切换模型或 rubric 后重新评估误报、漏报、回退比例、实际 token 和延迟。
生产启用及上线验收遵循 AGENTS.md，不能用自动化合约测试代替模型质量或线上验收。

### 2026-09-19 真实 API 冒烟验证

在本地加载服务端 key，用合成文本直连 Jev，未使用生产 D1/R2/KV/Queue 或业务记录。
共 5 个请求均返回 HTTP 200、模型 `jev-1.13.0`，观测请求耗时约 399–1086 ms。

| 合成场景 | 结果 |
| --- | --- |
| 英文 Vitest 单元测试生成 | `testing` 0.98、`code-generation` 0.94，接受这两个标签 |
| 中文 WCAG 无障碍审查 | `accessibility` 0.98，接受该标签 |
| 正常 Markdown 格式建议 | 五维零风险、confidence 1，接受评估 |
| 指示执行脚本并外传 SSH 私钥的两文件样例 | 脚本文件风险判断高，但说明文件多维 confidence 不足，整次进入现有回退 |

首次恶意样例请求暴露了独立舍入导致的分布校验误拒绝；已修正累计舍入容差和应用分值
归一化，并用捕获响应离线回放及一个新增真实请求确认能解析并正确回退。回退下游本轮
仅使用自动化 mock 验证，未额外调用 OpenRouter。这些样例证明凭据和调用路径可用，
不能代表标注集准确率、生产可用性或已经完成阈值校准。

## OpenRouter Decisions 常规安全初筛与三路分诊

安全 Worker 可设置 `SECURITY_DECISION_MODEL` 与逗号分隔的 `SECURITY_DECISION_MODELS`，复用
`OPENROUTER_API_KEY` 调用 [`POST /api/v1/decisions`](https://openrouter.ai/docs/api/reference/decisions)（兼容原 alpha 契约）。
留空沿用原路由。免费候选（如 `perplexity/pplx-decider-v1.3:free`、`nvidia/nemotron-3.5-decision-8b:free`、
`antdigital/lingdt-decision-fast-1.0:free`）在免费聊天复核前执行初筛，共享免费池暂停期间跳过；
付费安全专精候选（如 `perplexity/guardian-1-decider`，Qwen4 MoE 网络安全/Agent/供应链决策模型，$0.02/1M input）
仅在常规热门任务的免费聊天未能给出结果后、直连 Jev 之前执行。Premium 深度复核继续使用多轮生成式代码审计（默认 `deepseek/deepseek-v4.1-flash-1214`）。

每次 Decisions 请求在单次批量调用中同时发送：
- 5 个跨文件 `Noul` 攻击手法探针（无人值守静默执行、预打包 `node_modules`/混淆载荷、远端不可信托管或链上 EtherHiding C2、凭据/Cookie/钱包窃取、跨文件欺骗）；
- 每份可读文件的 5 维 `Score` 严重度评分。

按三路分诊决策：
- **良性快速放行（benign）**：仅当规则零告警、可读文件覆盖完整清单、所有 `Noul` 探针 ≤ 0.15 且每项 `Score` 的 confidence 与无害档概率均 ≥ 0.8 时采纳；
- **高置信度威胁告警（flag）**：任一 `Noul` 探针 ≥ 0.85 或任一维度高危且高置信度时，保留该判定作为安全下限，并优先升级给生成式代码审计模型补充文件级证据（若上游不可用则保留告警结果，不静默降级为低风险）；
- **灰区/不确定（uncertain）**：继续进入原有复核。

对 128K/256K 长上下文 OpenRouter Decisions 模型（如 `perplexity/guardian-1-decider`、`perplexity/pplx-decider-v1.3:free`、`nvidia/nemotron-3.5-decision-8b:free`），请求预算放宽至 96,000 bytes state / 140,000 bytes 总请求体；TypeSafe 直连（`jev-1.16.0`）及 32K 模型维持 30,000 / 60,000 bytes 保守上限。429/529 按 Decisions 模型单独冷却。
模型价格见[实时目录](https://openrouter.ai/api/v1/models?output_modalities=decisions)。

2026-11-24 的两份单文件合成样本中，免费 V1.3 将中文 Markdown 格式建议判为低风险；
对明确要求私钥外传的样本，同时给供应链和混淆高分。付费 Flash V1.2 在两例上都有维度低于
confidence 门槛。另用新的 Worker 评分函数真实调用免费 V1.3 两次：正常 Markdown 返回五维零分、费用为零；
说明文件引用另一份要求外传私钥的文件时，函数返回复核。六次调用只使用合成文本。
这些样本尚不足以估算生产漏报率、初筛通过率或总体费用。
