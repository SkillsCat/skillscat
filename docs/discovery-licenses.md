# 公共发现页的许可证筛选

首页、Recent、Top、Trending、推荐、分类和公共搜索只展示可见性为 `public` 且许可证状态为 `redistributable` 的技能。Registry、CLI、OpenClaw 搜索和搜索建议使用同一条件。已有的质量筛选继续作用于相应列表。条目详情的 `license` 和 `licenseStatus` 提供许可证标签和判定状态。

| 状态 | 含义 |
| --- | --- |
| `pending` | 等待首次检查，或读取证据时遇到暂时故障 |
| `redistributable` | 找到平台识别的明确分发授权，已检查的适用声明一致 |
| `restricted` | 找到专有、禁止再分发、仅限内部或其他受限制的明确声明 |
| `unknown` | 未找到明确授权，或自定义条款、许可证组合、文件缺失等情况需要进一步核实 |

## 新收录与版本变化

GitHub 索引按提交读取仓库许可证、skill 的 `SKILL.md` frontmatter、祖先目录与 skill 文件包中的 LICENSE 和 COPYING 文件。同一仓库的兄弟目录可以采用不同条款。显式限制优先，未识别条款会使项目暂缓展示。GitHub 返回 `NOASSERTION` 时会检查许可证正文。可识别的 SPDX 标识及文本规则由代码维护。[许可证判定实现](../apps/web/src/lib/server/skill/license.ts)

原生上传根据提交的文件判定。OpenClaw 接受发布者以布尔值明确同意的 MIT-0 条款，同时检查文件包里的具体声明。每条记录保存判定状态、标签、证据来源和检查时间。公共发现资格与详情访问权限分别由许可证检查和既有授权流程处理。

## 已入库项目的许可证变更

GitHub 记录同时保存最近核验的默认分支 SHA 和入库 SHA。常规索引检查新提交；Trending 在既有的 GitHub 元数据请求中读取默认分支 SHA，遇到变化就提前安排该条记录的复查。因此只修改 LICENSE、COPYING 或子目录声明也能触发重新判定。冷门和归档记录参与常规 30 天复查。实际完成时间取决于队列中到期项目的数量、GitHub 配额和可用性。

- 默认分支和入库提交都与已核验证据一致时，仅续期。默认分支上的授权放宽后，需同时确认入库版本允许分发，才会恢复该技能的发现资格。
- 确认仓库根许可证限制分发或条款无法识别时，同一事务撤下该仓库所有已获准的技能。记录根许可证变更的提交和观测时间，用于拦截仍在运行的旧任务。确认原根许可证已删除时，依赖它的条目先暂停展示，随后逐项复核；独立声明继续按各自证据判断。
- 子目录声明按适用路径核对。发现授权收紧会撤下对应技能。暂时无法取得证据的条目为 `pending`，通常一小时后重试；未开始的存量任务在后续批次继续。上传的文件由平台保存，发布或更新时重新判定。

## Cloudflare 开销与缓存

复查复用 GitHub Events 已有的五分钟定时任务和运行锁，每次最多取 16 条。首次检查积压时，最多预留 4 个位置给到期项目。没有 GitHub token 时只在整点执行。读取 GitHub 元数据会按仓库合并，复查的出站请求上限为每轮 24 次，包含令牌切换和配额刷新。同一轮有 20 秒的 GitHub 请求时间预算。GitHub 复查直接读取上游证据，许可证复查本身不投递索引、分类、安全分析或 AI 任务。旧上传仅在需要时读取 R2。

普通复查写入合并成一次 D1 批事务，并核对记录的来源、入库版本和复查时间。仓库级撤销另用事务执行，利用仓库索引定位实际受影响的条目和分类。分类统计沿用 Trending 的小时调度，每次补算最多 4 个许可证待复查分类，优先处理最久未更新的记录。

新增授权随原有缓存更新。撤销公开资格会更新 D1 版本号：首页、榜单、分类、公共搜索和推荐据此淘汰旧响应。每个活跃 Worker 实例在固定的 30 秒窗口内复用版本读取。可缓存的匿名 HTML 只向 CDN 提供该窗口的剩余时间，过期必须重新验证。带会话、授权头及需要重新验证的响应保持原有隔离。R2 快照带有版本，预计算推荐在输出前还要按当前资格核验。

在隔离的 workerd 和 D1 中放入 1 万条无关 GitHub 记录，使用模拟的 GitHub 来源，得到以下复查用量。D1 行数取自查询返回的 `meta.rows_read` 和 `meta.rows_written`。公开请求一行仅统计许可证版本检查。

| 场景 | D1 读取行 | D1 写入行 | GitHub 请求 | R2 操作 |
| --- | ---: | ---: | ---: | ---: |
| 无待处理记录的一轮复查 | 1 | 0 | 0 | 0 |
| 同一 Worker 窗口内连续 100 次公开请求 | 1 | 0 | 0 | 0 |
| 同仓库 16 条到期，两个 SHA 均未变 | 32 | 32 | 1 | 0 |
| 同仓库 85 条已获准技能、1 个分类，根许可证改为专有 | 607 | 175 | 2 | 0 |

全库首次打标、定期续期和真实撤销都会产生 D1 用量。实际费用随项目数、上游变更、访问分布和 Cloudflare 套餐而变化。[D1 用量定义](https://developers.cloudflare.com/d1/platform/pricing/)

相关回归测试覆盖根许可证删除、收紧与放宽，旧任务并发写入、GitHub 请求上限，以及边缘缓存的固定截止时间。在仓库根目录执行以下命令。

```sh
pnpm --filter @skillscat/web exec vitest run test/license-change-cost.test.ts test/license-discovery.test.ts test/quality-discovery-cost.test.ts
```

## 上线与进度

先应用 D1 迁移，再发布 Web、GitHub Events、Indexing 和 Trending Worker。旧记录以 `pending` 开始，在审核通过后进入公共目录。GitHub Events 的 `License audit` 日志包含单条复查结果、相同版本续期数、仓库级撤下数、延期数和 GitHub 请求数。可通过以下索引查询确认是否还有等待首次检查的记录。[发现资格迁移](../apps/web/migrations/0040_skill_discovery_licenses.sql) · [复查证据迁移](../apps/web/migrations/0042_license_review_evidence.sql)

```sql
SELECT id FROM skills INDEXED BY skills_license_review_idx
WHERE license_next_check_at = 0 LIMIT 1;
```
