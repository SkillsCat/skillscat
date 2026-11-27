# SkillsCat 生产发布验收 · 2026-11-24

记录截至 2026-11-24T12:26:29+00:00。主站与五个后台 Worker 使用 Wrangler 发布，当前各占生产流量的 100%。构建来源为 `d555ed361855` 加 64 个相关文件。工作区中另行开发的安全模型改动未进入此版本。

## 上线与恢复

| 服务 | 当前生产版本 | 上线前版本 |
| --- | --- | --- |
| web | `9ee0319d-0ef3-49d0-918f-504f79047ea4` | `b0ecc58a-c81d-4e18-8ca3-54eb5160c08c` |
| indexing | `3725bc4d-b881-467b-a67d-5389067956c4` | `6e03abe4-be7b-40db-8c24-75eae251da0a` |
| trending | `b7752f3b-87fa-4c41-b5f8-c28601e46248` | `40f14b70-48c3-45ad-b0c1-f251a0c817de` |
| search-precompute | `bdd4a190-adcf-433f-bb1d-67fdc901c0b3` | `235e088f-2ab3-4439-910f-f3feb7519411` |
| classification | `34fe3982-86a6-47e6-928c-6696617d6166` | `1e2427c1-3c06-4d4a-a56f-1f4bd7a1a68d` |
| resurrection | `a0edf329-e10e-4ab6-b791-93ded8c30063` | `128f0e9b-48a0-43f8-84b2-3d41362cfd4b` |

首轮发布于 10:31 UTC 完成。11:15 UTC 首次全量生成新版站点地图失败，同一时间段捕获 8 个 D1 相关 HTTP 500，涉及 Skill、用户页等请求。历史 Observability 查询返回 403，未取得具体 D1 错误子类型。11:18 UTC 将主站和搜索预计算 Worker 切回上一版。随后六个公开路径均恢复为 200，站点地图命中上一版完整 R2 快照。

11:26 UTC 发布搜索预计算修复，等待原有 Cron 自然运行。12:16:35 UTC 写入完整生成标记，新索引包含 21 个站点地图。已只读核对第 17 个 Skill 分片和第 2 个用户分片的末页。本轮索引没有组织分片。主站于 12:17:25 UTC 切换到最终版本。每次都核对了版本、流量比例、绑定、现有变量、兼容设置、Cron 和队列消费者。D1 迁移 `0037_safe_blue_shield.sql` 增加仓库指标覆盖索引，待应用迁移为零，旧版 Worker 可继续使用。

## 公开页面、渲染与搜索

- 最终版本完成 41 项 HTTP 检查，状态和正文符合预期。另有 6 项 SEO 与图标检查及 6 个 XML 端点检查。覆盖首页、Recent、Top、Trending、搜索、分类、Skill、作者、组织、分页、空结果和 404。
- 已识别的低质量模板详情返回 `noindex, follow, noarchive`，不出现在新 Skill 站点地图中。正常中文详情保留独立 canonical 和结构化数据。文档页允许匿名 HTML 共享缓存，Skill 详情的相关推荐可以延后到达，服务端输出保留 SvelteKit 的资源预加载提示。
- 验收使用公开页面并拦截访问计数、头像代理、浏览器推测请求和客户端写入。CLI 0.2.2 使用隔离的匿名配置验证了真实搜索及无结果行为。另在隔离环境通过真实 Better Auth 处理器和模拟 GitHub 提供方创建两个独立会话，验证同一文档按账号正确渲染、登录响应标记为 private/no-store、随后匿名请求仍命中匿名缓存。生产未使用私人会话。
- 将 SSR 样式内联阈值从 32 KiB 降到 16 KiB 后，共享布局样式可独立缓存。隔离 Firefox 移动视口对照 24 次加载，首页压缩 HTML 从 16,533 B 降到 11,463 B，文档从 15,889 B 降到 10,791 B。每组 3 次，首页首次访问的 FCP/LCP 中位数从 224 ms 降到 215 ms，再次访问从 133 ms 降到 117 ms。文档对应为 219→214 ms、124→110 ms。模拟每次请求 70 ms 延迟和每个响应 500 KB/s，测量条件及各次样本见证据。
- 最终主站 Chrome 覆盖 9 项浏览器场景，共观察 2 个站内数据请求，失败请求 0 个，未捕获的 JS 异常 0 个。
- 首轮发布的移动 Chrome 单次点按到详情标题出现 368 ms，首页 FCP 与 LCP 均为 1,248 ms，CLS 为 0。额外的自动触控尝试存在超时，WebKit 以 DOM 点击从文档进入隐私页。物理设备触控未验收。
- 在同一 Chrome 移动视口、3 倍 CPU 降速下，从程序触发首页卡片点击到详情标题挂载，回退版本为 654 ms、最终版本为 393 ms。两次选择了同一个 Skill。单次样本包含网络波动。
- 最终版移动视口此次首页 FCP 与 LCP 均为 860 ms，CLS 为 0。跨场景桌面浏览器的首次详情点击（含滚动、自动化与网络等待）用时 3034 ms，计时口径与移动视口对照不同。

## 仓库星数与 D1 成本

星数和 forks 按 GitHub 仓库同步，忽略仓库名称大小写。索引、归档恢复和 Trending 使用同一写入规则。旧数据通过已有定时任务分页校正，GitHub 缺少可信观测时保留已有值。11:00 UTC 自然刷新后，以下三个仓库出现过的同仓星数差异均已消失。

| 仓库 | 刷新前星数范围 | 刷新后星数 | 刷新后 forks |
| --- | ---: | ---: | ---: |
| danielmiessler/personal_ai_infrastructure | 19,971–19,983 | 19,983 | 2,540 |
| marin-community/marin | 4,146–4,153 | 4,154 | 358 |
| openhands/extensions | 185–187 | 188 | 142 |

OpenHands 的 `add-skill` 和 `agent-memory` 两个生产详情均返回 188 星、142 forks。

- anthropics/skills 的最终覆盖索引抽样范围为 199,007–199,631 星。旧记录仍在分批收敛。
- anthropics/claude-code 的最终覆盖索引抽样范围为 156,858–156,858 星。两端一致。

隔离 Cloudflare 运行时的 2 万条测试记录得到以下 D1 读行数。

| 查询 | 改动前 | 改动后 |
| --- | ---: | ---: |
| 搜索前缀 | 39,294 | 117 |
| Registry 无匹配 | 58,804 | 7 |
| 最近 500 个站点地图候选 | 41,200 | 2,500 |

另一个 1 万条同仓样本中，星数和 forks 未变时同步读取 6 行、写入 0 行。全量站点地图测试集含 19,200 条公开记录，38 次按 slug 游标扫描，每次读取至多 512 行，并复用结果生成用户和组织站点地图。公开请求缺失整站索引时只返回两条优先站点地图引用，等待 Worker 生成完整快照。

生产 D1 Query Insights 于 12:19 UTC 返回的小时内聚合记录中，分批 Skill 站点地图查询执行 258 次，读取 143,304 行，写入 0 行。该窗口排除不了其他读取，仅代表当时已到达的遥测。不存在的组织分片 `/sitemaps/orgs-1.xml` 返回 404。

生产 09:32–09:52、10:32–10:52 UTC 两个 20 分钟窗口的读行数分别为 1,151,100 和 1,301,998，读查询数为 4,561 和 5,730。流量构成与请求量不同，尚无法据此归因实际账单节省。[Cloudflare D1 计量说明](https://developers.cloudflare.com/d1/platform/pricing/)

## 生产监测

| 服务 | 已捕获最终版本事件 | HTTP 5xx | 未捕获异常 | 自然任务 |
| --- | ---: | ---: | ---: | --- |
| indexing | 0 | 0 | 0 | 本窗口未捕获 |
| resurrection | 0 | 0 | 0 | 本窗口未捕获 |
| classification | 2 | 0 | 0 | ok；ok |
| search-precompute | 1 | 0 | 0 | Sitemap refresh completed, Sitemap prewarm: attempted=22, succeeded=22, failed=0, Search precompute: attempted=16, succeeded=16, failed=0, skipped=484, Recommend precompute: attempted=69, succeeded=0, failed=69, skipped=24 |
| trending | 2 | 0 | 0 | Updated 0 marked skills, Updated 657 hot tier skills, Updated 536 warm tier skills, Updated 0 cool tier skills, Cache lists regenerated, Trending update completed；Updated 0 marked skills, Updated 677 hot tier skills, Updated 514 warm tier skills, Updated 206 cool tier skills, Cache lists regenerated, Trending update completed |
| web | 518 | 0 | 0 | 本窗口未捕获 |

后台推荐批量刷新在发布前已存在服务间 HTTP 403。Cloudflare 区域分析显示 10:15 UTC 就有此类 Worker 请求。12:15 UTC 的自然任务在主站最终切换前，站点地图预热 22/22、搜索预计算 16/16、推荐预计算 0/69。同窗的 504 均来自 Cloudflare Cache API 内部子请求。两端均有服务密钥绑定且目标主域一致，现有只读证据无法确认凭据值是否相符。本次保留生产凭据与 Better Auth 设置。

最终主站公开详情 `bex-co/beancount-io/qa-find-bugs-mobile` 当时没有 R2 推荐快照，从首页进入与独立刷新时均显示了 10 条推荐。后台强制刷新在最终主站切换后尚无自然执行样本。

部分浏览器请求了未声明的 Apple Touch 图标别名并得到 404，页面声明的 120 和 180 像素图标均已验证为 200。浏览器自动化拦截了 Cloudflare 推测加载与挑战脚本，详见逐项请求证据。

观察结束时 indexing 积压 4 条，classification 积压 0 条，两个死信队列积压为 0 和 0 条。上线时 indexing 已积压 4 条。未手动触发生产任务、队列或数据修复。季度 resurrection 运行时间在本次观察窗口之外。

| Cloudflare RUM 自然访问窗口（UTC） | 事件数 | FCP P75 | LCP P75 | CLS P75 |
| --- | ---: | ---: | ---: | ---: |
| 09:32–10:15 | 9 | 2,020 ms | 2,020 ms | 0.006 |
| 10:32–11:15 | 12 | 2,624 ms | 2,624 ms | 0.008 |

上述 RUM 是首轮版本与上线前的自然访问，最终版本的样式调整发生在其后。样本量不足以判断全站用户性能趋势。Google 实际索引变化需等待重新抓取。[Google 搜索内容质量指南](https://developers.google.com/search/docs/fundamentals/creating-helpful-content)

[逐项请求、时间窗口、版本与验收证据](evidence.json)
