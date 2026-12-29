# 公共发现页的许可证筛选

首页、Recent、Top、Trending、推荐、分类和公共搜索展示可见性为 `public` 且许可证状态不在 `restricted`、`unavailable` 中的技能（即放行 `redistributable`、`unknown`、`pending`，仅隐去明确禁止再分发、需要商业授权或私下授权、以及上游已缺失/不可用的条目）。Registry、CLI、OpenClaw 搜索和搜索建议使用同一条件。已有的质量筛选继续作用于相应列表。条目详情的 `license` 和 `licenseStatus` 提供许可证标签和判定状态。

| 状态 | 含义 | 是否在公共发现页展示 |
| --- | --- | --- |
| `redistributable` | 找到平台识别的明确开源分发授权，已检查的适用声明一致 | 是 |
| `unknown` | 未声明明确许可证、包含允许免费复制分发的源码可用协议（如 `Elastic-2.0`、`BUSL-1.1`、`FSL`、`PolyForm-Shield` 或基于开源协议仅限制竞品托管 SaaS 的条款）、Open-Core 根目录多协议并存但非企业版子目录、或大仓树截断等 | 是 |
| `pending` | 等待首次检查，或读取证据时遇到暂时故障 | 是 |
| `restricted` | 找到明确禁止再分发、无开源/分发授权底座的纯商业/专有要求、需要事先书面授权、或仅限个人/内部/非商用（如 `CC-BY-NC`、`PolyForm-Noncommercial`、`Commons-Clause`）等受限声明 | **否（隐去）** |
| `unavailable` | 上游仓库不可达/非公开或已被改名后的新 canonical 仓库替代（`source_unavailable`），或默认分支中已删除/迁移该旧路径的 `SKILL.md`（`missing_skill`） | **否（隐去）** |

## 新收录与版本变化

GitHub 索引按提交读取仓库许可证、skill 的 `SKILL.md` frontmatter、祖先目录与 skill 文件包中的 LICENSE 和 COPYING 文件。同一仓库的兄弟目录可以采用不同条款；根级 `SKILL.md` 不会把其他嵌套子技能目录或 `ee/`、`enterprise/` 目录下的许可证混入自身作用域。当 Open-Core 仓库根目录同时存在明确开源许可证（如 `LICENSE`、`LICENSE-MIT`）与辅助企业版条款文件（如 `LICENSE-ENTERPRISE`、`LICENSE-COMMERCIAL`）时，不会触发整库连坐封禁：非企业目录且自带独立开源声明的子技能保持 `redistributable`，其余未单独声明的子技能记为 `unknown`。在其适用作用域内，显式限制（`restricted`）仍优先。GitHub 返回 `NOASSERTION` 时会检查许可证正文与限制性条款。可识别的 SPDX 标识、文本规则及限制模式由代码维护。[许可证判定实现](../apps/web/src/lib/server/skill/license.ts)

原生上传根据提交的文件判定。OpenClaw 接受发布者以布尔值明确同意的 MIT-0 条款，同时检查文件包里的具体声明。每条记录保存判定状态、标签、证据来源和检查时间。公共发现资格与详情访问权限分别由许可证检查和既有授权流程处理。

## 已入库项目的许可证变更

GitHub 记录同时保存最近核验的默认分支 SHA 和入库 SHA。常规索引检查新提交；Trending 在既有的 GitHub 元数据请求中读取默认分支 SHA，遇到变化就提前安排该条记录的复查。因此只修改 LICENSE、COPYING 或子目录声明也能触发重新判定。冷门和归档记录参与常规 30 天复查。实际完成时间取决于队列中到期项目的数量、GitHub 配额和可用性。

- 默认分支和入库提交都与已核验证据一致时，仅续期。默认分支上的限制解除后，需同时确认入库版本也不受限，才会恢复该技能的发现资格。
- 确认仓库根许可证限制分发、要求商业/私下授权或为专有条款（`restricted`）时，同一事务撤下该仓库所有当前可发现的技能。记录根许可证变更的提交和观测时间，用于拦截仍在运行的旧任务。确认原根许可证已删除时，依赖它的 `redistributable` 条目重置为 `pending` 随后逐项复核以保持标签准确，不影响独立声明；此类标签复核不触发全站缓存失效。
- 子目录声明按适用路径核对。发现授权收紧为 `restricted` 或上游缺失为 `unavailable` 会撤下对应旧路径技能；若仓库默认分支树中仍存在其他迁移后的 `SKILL.md` 路径，或公开仓库发生改名/组织迁移（`nameWithOwner` 变化 / `301` 跳转），复查与 Trending 会按去重键把最新 canonical 仓库投递至 `INDEXING_QUEUE` 自动收录新路径，并在新仓库尚未完成首次入库前暂缓撤下原公开条目以避免空窗。暂时无法取得证据的条目保持原有可见性并在一小时后重试（不会因暂时故障将已受限或已不可用条目重新放出）。上传的文件由平台保存，发布或更新时重新判定。

## Cloudflare 开销与缓存

复查复用 GitHub Events 已有的五分钟定时任务和运行锁，每次最多取 32 条。首次检查积压时，预留位置给到期复查项目。没有 GitHub token 时只在整点执行。读取 GitHub 元数据会按仓库合并，复查的出站请求上限为每轮 60 次，包含令牌切换和配额刷新。同一轮有 20 秒的 GitHub 请求时间预算。仅在检测到公开仓库改名/迁移或 `SKILL.md` 目录重构且尚未在当前提交扫描过时，按 KV 去重键投递 `check_skill` 重索引任务；常规许可证核验本身不投递分类、安全分析或 AI 任务。旧上传仅在需要时读取 R2。

普通复查写入合并成一次 D1 批事务，并核对记录的来源、入库版本和复查时间。仓库级撤销另用事务执行，利用仓库索引定位实际受影响的条目和分类。分类统计沿用 Trending 的小时调度，每次补算最多 4 个待复查分类，优先处理最久未更新的记录。

只在公共发现资格在“可发现”与“隐去（`restricted` / `unavailable`）”之间发生变化时才更新 D1 版本号或刷新分类统计；普通 `pending` → `redistributable` / `unknown` 转化不触发全站缓存淘汰。每个活跃 Worker 实例在固定的 30 秒窗口内复用版本读取。可缓存的匿名 HTML 只向 CDN 提供该窗口的剩余时间，过期必须重新验证。带会话、授权头及需要重新验证的响应保持原有隔离。R2 快照带有版本，预计算推荐在输出前还要按当前资格核验。

相关回归测试覆盖根许可证删除、收紧与放宽，旧任务并发写入、GitHub 请求上限，以及边缘缓存的固定截止时间。在仓库根目录执行以下命令。

```sh
pnpm --filter @skillscat/web exec vitest run test/license-change-cost.test.ts test/license-discovery.test.ts test/quality-discovery-cost.test.ts test/skill-license.test.ts test/license-audit.test.ts
```

## 上线与进度

先应用 D1 迁移（含 `skills_catalog_*` 部分索引），再发布 Web、GitHub Events、Indexing 和 Trending Worker。GitHub Events 的 `License audit` 日志包含单条复查结果、相同版本续期数、仓库级撤下数、延期数和 GitHub 请求数。可通过以下索引查询确认是否还有等待首次检查的记录。[发现资格迁移](../apps/web/migrations/0040_skill_discovery_licenses.sql) · [复查证据迁移](../apps/web/migrations/0042_license_review_evidence.sql) · [目录黑名单索引迁移](../apps/web/migrations/0044_catalog_blocklist_license_indexes.sql)

```sql
SELECT id FROM skills INDEXED BY skills_license_review_idx
WHERE license_next_check_at = 0 LIMIT 1;
```
