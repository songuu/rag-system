---
title: "企业渐进知识检索：紧凑导航、源文件取证与生命周期"
type: architecture-research
status: reviewed
revision: 2
date: "2026-11-25"
source_plan: docs/plans/2026-11-25-llm-wiki-eval.md
implementation_status: not-started
production_quality_measured: false
baseline_commit: 27d49490c70febc80543364d3e7b07b574561fed
baseline_scope: "HEAD + 本次研究时的现有 dirty working tree；不代表生产部署"
tags: [research, rag, llm-wiki, chunkless, provenance]
---

# 企业渐进知识检索：LLM Wiki 接入评估

## 结论

**可以在本项目做不依赖固定长度向量分块的知识问答。企业目标应是紧凑导航层、源文件取证和对话驱动的渐进挖掘。** 原始资料作为事实底座，导航层帮助选择去哪里读；只在实际问题需要时深入读取、关联与综合，少量有复用价值的结果才进入有预算的派生层。

用户补充的三个约束成为 revision 2 的主线：文件增长不能带来无限 Wiki 膨胀；企业资料必须有版本、有效期、变更和退出机制；昂贵挖掘由问题及对话缺口触发，不预先扫描所有可能的语义关系。原稿“每个新来源触发多页面综合”的默认做法调整为按需构建。

“提高信息熵”在本设计中具体化为提高单位 token 的有效定位和决策信息，并测量压缩造成的漏检。导航层优先保留文件地址、对象、适用时间、版本及来源锚点，避免为所有潜在问题预存答案。原文保真，不因导航压缩或低访问频率删除原件。

接入程度分三层：短文整篇入库已有 `one` 模式；Wiki 无向量检索需新建衍生知识层和受控读取入口；连持久化资产/引用协议中的 chunk 也移除，则是更大的协议迁移。当前不能用一个配置开关实现后两层。

收益、成本、时延和准确率均未进行业务实测。以下“适合/建议”属于工程推断，代码行为和已运行测试另有明确标注。

## 1. 原始资料说明了什么

Karpathy 的 [LLM Wiki gist](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) 创建于 2026-04-04，是一个模式说明，不是可安装组件。核心是保留不可变原始资料，让模型维护有链接的 Markdown Wiki，并通过入库、查询、健康检查持续更新。它以约百个来源、数百页面解释目录导航的可行性，也允许规模扩大后增加搜索。原文没有提供通用的长文上限、并发发布、权限撤回或质量基准。

因此可借鉴的核心价值是**让有价值的跨资料综合能够复用**。企业版本还需限制何时生成、保留多少、怎样失效；无需将 Obsidian 或某个 agent 作为新服务依赖。查询时仍要选择资料，长资料仍要调度读取。

[Anthropic 的上下文工程说明](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)也描述了保留轻量引用、运行时按需读取、逐步发现上下文的方式，并指出运行时探索可能更慢。这是相邻实践参考，不是本项目节省费用或提高正确率的实测证据。

相关路线的区别：

| 路线 | 检索/阅读单位 | 是否真正没有固定向量分块 | 对本项目的价值 |
| --- | --- | --- | --- |
| Wiki 编译 | 主题/概念/实体页面，链接到原资料 | 可以；前提是实现页面目录与读取器 | 跨文档综合、矛盾并列、长期研究 |
| [PageIndex](https://github.com/VectifyAI/PageIndex) | 目录树节点、自然章节、物理页 | 不靠固定向量块；仍有结构化范围与阅读预算 | 单篇长 PDF/手册定位；不等同跨文档 Wiki |
| [LongRAG](https://arxiv.org/abs/2406.15319) | 合并相关资料形成约 4K token 检索单元 | 否，扩大单位而非取消单位 | 比较更完整上下文是否有收益 |
| [GraphRAG](https://arxiv.org/abs/2404.16130) | 实体图与预生成社区综合 | 不能由此推断无分块 | 全库主题综合的相邻路线 |

PageIndex 当前公开仓库为 Python/MIT，提供 local/cloud 接口；本研究不引入其运行时。源码核对到 `pageindex/page_index_classic.py:519` 按 token 预算分组页面，`:1175` 对大节点递归处理，`:1211` 构建树；`page_index_md.py:245` 将 Markdown 转为树。其 `config.yaml` 包含节点页数与 token 预算。所以 README 的 No Chunking 不能解释成“任意长文一次全部读取”。这些结论来自当前公开源码，没有复跑其质量 benchmark。

## 2. 身份与迁移条件

| 维度 | Karpathy 模式 | 本项目现状 | 接入判断 |
| --- | --- | --- | --- |
| 产品身份 | 个人/团队持续知识整理 | 有控制面的知识问答系统 | 借鉴综合层，不替换发布 authority |
| Runtime | Agent 操作 Markdown，未固定 SDK | Next.js/TypeScript、模型 provider | 用现有模型抽象；不新增 agent daemon |
| Persistence | raw、Wiki、schema 文件 | PG 原件/元数据、Milvus、ES、Neo4j | Wiki 作为派生产物，原件继续独立保留 |
| Determinism | 模型编译结果非确定 | 发布身份、校验、scope 强约束 | 生成允许变化；版本、依赖和发布必须可校验 |
| Privacy | 取决于目录、agent 与模型配置 | tenant/corpus/trust + 每请求授权 | 编译和查询均不能跨授权边界 |
| Surface | Markdown、Obsidian、CLI | Web/Ask/search/API | 页面格式可导出，入口复用已有产品 |
| Scaling | 目录在中小规模可用 | 文档查询及受限 corpus canary | 完整文件登记 + 分页/分层检索；派生语义层有独立容量限制 |
| Business model | 思路，无组件商业合同 | 自有产品与模型/provider 成本 | 不存在“接 gist SDK”；编译成本需另计 |
| Dependency surface | gist 没有依赖清单或启动入口 | 已有多存储、worker、模型抽象 | 先复用，避免为 Markdown 搜索引入新服务 |
| Correctness | 自述维护和 lint 工作流 | 不可变证据、引用/版本/评测合同 | Wiki 不能自动获得原始证据的可信身份 |

MR/DET/LT/OBS 迁移观察：MR pass（模式不绑单 agent）；DET partial（模型编译非确定，发布校验可确定）；LT pass（模式本身无需新 daemon/DB，仍复用现有服务）；OBS pass（Markdown 可作为展示/导出格式）。这些不是强加给 RAG 的产品否决条件。

## 3. 当前架构已经具备什么

以下都是本次工作树代码事实；行号定位不代表部署已开启相应能力。

| 事实 | 代码证据 | 实际含义 |
| --- | --- | --- |
| 支持全文一个单元 | `src/lib/knowledge/config-schema.ts:21,58`；`src/lib/documents/chunking-profile.ts:89,131` | `mode='one'` 已存在，无需先研发新分块算法 |
| 单块有字节上限 | `chunking-profile.ts:92`；`publication-asset-store.ts:78` | 65,000 UTF-8 字节；超限拒绝，不静默截断；不是 token 上限 |
| one 仍向量化 | `src/lib/documents/ingestion-worker.ts:175-180`；`publication-embedding.ts:11,100-101` | embedding 请求 `num_ctx=8192, truncate:false`；字节合格不保证模型能处理 |
| 已有父子策略 | `chunking-profile.ts:103-112`；`parent-evidence.ts:4-13` | 小单元 embedding，父段作为证据；可作过渡对照，仍属分块 |
| 保留原始上传字节 | `publication-asset-store.ts:18-22,126-131` | 原文件不会因生成 Wiki 丢失 |
| 不能假定已有统一 canonical 全文库 | `publication-preparation.ts:58-60` | builtin 与 Docling 的 identityBytes 语义不同；新阅读器要保存/可重复取得解析全文与解析版本 |
| 证据核心不要求 chunk | `src/lib/rag/core/types.ts:107` | 页面可以成为有身份的 Evidence；核心不是必须固定分块 |
| 当前发布资产/检索仍要求 chunk | `publication-asset-store.ts:18-32,71`；`corpus-candidate-read.ts:15,122` | 去掉向量块不能直接绕过原候选/资产校验 |
| 活跃 Ask 有发布 authority | `src/app/api/ask/route.ts:107,139`；`publication-runtime.ts:24-25,55-58` | 只改旧 kernel/retrieval-router 不会自然进入已发布问答 |
| 默认回答预算为 4000 | `publication-runtime.ts:51,77`；`src/lib/rag/core/context-composer.ts:92-115` | 预算不足会截证据前缀并停止；整文入库不等于整文送入模型 |
| 引用验证内容属于原证据 | `src/lib/rag/citations/document-citations.ts:54-65` | Wiki 综合通常不是原 chunk 的精确子串，不能直接套原文 locator |
| 已有严格 scope 与撤回 | `src/lib/security/knowledge-access.ts:29-33`；`publication-lifecycle.ts:47-68` | 可复用边界，但派生页失效传播需增加 |
| 发布图谱只是关键词共现 | `src/lib/knowledge-graph/document-graph-publication.ts:23-47` | 不能宣称现有 Neo4j 已具备概念综合、事实冲突消解 |
| 已有有界补搜原语 | `src/lib/rag/agents/scoped-retrieval-agent.ts:200-234,468-472`；`append-scoped-evidence.ts:94-108` | 有次数、上下文与 no_gain 边界；不是已接入 publication Ask 的文件阅读器 |
| 已有版本化缓存身份 | `src/lib/rag/core/cache-identity.ts:18-37` | 绑定 tenant/corpus/actor、文档版本与证据；新导航缓存仍需适配 |
| 现有语义缓存不是目标派生层 | `src/lib/semantic-cache.ts:49,120-141,169-178` | 默认上限 256 条、向量匹配、写入顺序淘汰；不是源依赖失效/TTL 完整的 Wiki 回收器 |

另有配置边界：`config-schema.ts:33,98` 当前 retrieval 只允许 semantic/keyword/hybrid，`:104,127` 回答预算默认 4000、配置上限 32000；`:164-176` 激活校验比草稿更严格。不存在可直接填入的 `wiki` 策略，也不能仅因草稿接受某模型就认定运行时支持。

Corpus 查询实现目前由 `corpus-query-runtime.ts:34-39,114` 限于 private-canary + OIDC owner，并声明 `productionAuthorized:false`。本次没有检查生产开关或部署状态。

## 4. “不分块”分到哪一层

| 目标 | 可行性 | 还保留什么 |
| --- | --- | --- |
| 不按固定字数拆短文 | 已有 one，可立即作为受控对照 | 单条 canonical chunk、embedding、引用身份；容量仍受约束 |
| 不用向量块做检索 | 架构可行，尚未实施 | Wiki 页/目录/链接，原文版本和必要的证据范围 |
| 长文按自然章节/页阅读 | 可行方向，尚需阅读器与调度 | 结构边界，不是固定大小滑窗向量索引 |
| 所有持久化协议都没有 chunk | 需重构资产、候选、引用、eval | document/page/span 身份必须继续存在 |
| 任意大资料一次全塞模型 | 不作为方案 | 上下文、成本、遗漏和延迟仍然存在 |

**取证坐标不等于检索分块。** `documentVersion + page/range + hash` 可以只用于说明“这句话来自哪里”，并不要求预先把整库切成几百字、逐块 embedding。完整去分块方案应该保留前者，替换后者。

大上下文也不能替代效果验证。[Lost in the Middle](https://arxiv.org/abs/2307.03172) 在其当时测试的模型上发现证据位置影响利用率；这是需要加入长文末段/中段测试的理由，不是对当前部署模型的实测结论。

## 5. 企业接入结构：导航稀疏，取证按需

以下为拟议结构，不能当作已实现能力：

```mermaid
flowchart LR
  S[源文件及版本] --> M[完整登记和紧凑导航]
  Q[问题与授权后的对话意图] --> P[寻找待核验的信息]
  M --> P
  P --> R[有界定位并读取原文]
  S --> R
  R --> G{证据是否足够}
  G -->|有缺口且预算允许| P
  G -->|足够| A[原文引用与回答]
  G -->|到界仍不足| U[说明缺口或拒答]
  A --> V[选择性准入与合并]
  V --> C[容量受限的派生缓存]
  C --> P
  S --> I[变更或撤回后依赖失效]
  I --> M
  I --> C
```

### 5.1 三类数据及容量边界

| 层 | 保存内容 | 增长与处理原则 |
| --- | --- | --- |
| 原始资料与登记 | 文件 ID、版本、地址、格式、权限、可读状态、有效时间；原始字节或受控快照 | 完整登记随文件数 O(N) 增长；分页/分层检索，不把全目录送入 prompt |
| 紧凑导航 | 对象/主题、结构入口、已知别名、来源范围等少量信息 | 先复用原有元数据与自然目录；语义补充按需；单条限长且保留回源地址 |
| 按需派生产物 | 经取证的关联、阅读路径、有限综合及 sourceRefs | 按租户/知识库设字节、条目和 token 预算；准入、合并、过期、淘汰，不随每次对话无条件追加 |

完整登记不等于全库 LLM 摘要、实体/关系提取或矛盾扫描。可直接取得的正文可以按成本策略建立**文档级全文倒排索引**，不做固定滑窗向量化；昂贵 OCR/深解析可按需执行并缓存。是否全量抽取正文由格式和首答时延目标决定，不能假设零成本。当前 ES publication 行仍绑定 chunk，文档级索引是新增适配建议。

冷门资料没有派生页面也必须可发现。仅靠标题和热门对话会产生盲区，需要目录/过滤、全文词法搜索或有界回源搜索兜底。缺乏充分发现手段或搜索预算时，不声称已穷尽资料。

### 5.2 对话驱动的挖掘与复用

每轮从当前问题、必要历史意图和未决事项确定范围，先查导航与有效缓存，再定位少量原文件。先看结构，再按需读章节、页或表格；只有遇到明确缺口、冲突或待核验引用时才扩展。完整范围装不进预算时显式选取并记录阅读范围，不用前缀裁剪冒充整页读取。

停止条件为必要事实已有可追溯支持，或无新增、文件/调用/token/时间/费用预算到界。未访问不等于不存在，缓存未命中不等于没有答案。后续追问沿仍有效的来源路径深入，无需重挖全库。

会话工作状态可以保存已读位置和未决问题；跨会话派生产物需来源可核验、scope 允许且有预期复用价值，先去重/合并再新建。会话私有内容不自动进入团队共享层，用户说法与模型推断不能自动升级为来源事实。

### 5.3 进入、变更与退出

| 事件 | 查询行为 | 派生层与存储行为 |
| --- | --- | --- |
| 新文件进入 | 登记来源、权限、版本与可读状态 | 只建必要发现入口，深解析/综合按需 |
| 内容变更 | 当前与历史版本明确区分，查询核对所读版本 | 按源版本依赖使旧导航/派生项失效，下一次需要时再构建 |
| 权限撤销、源撤回或已确认删除 | 权威校验后阻止旧缓存及新读取，不等待后台清理 | 目录、派生项、会话旧路径重新授权/失效 |
| 来源状态暂时无法核验 | 不用旧缓存绕过校验，说明当前不可用 | 一次网络/同步失败不能当作删除证据 |
| 派生内容重复、冷却或过期 | 需要时重新回源 | 按预算合并/淘汰派生物，不以低访问量删除原件 |
| 源版本退出在线集合 | 普通查询不默认选择；历史查询按策略显式指定版本 | 按保留策略归档，满足审计及活跃引用/快照保护后才物理回收 |

“立即失效”指权威状态已观测并提交后的边界；外部连接器有检测滞后，需另行度量。缓存命中和结果交付前检查版本与权限；在途请求绑定来源快照并在交付前复核 authority，不能靠异步清理碰巧及时完成。

### 5.4 最小接入落点

1. **登记与 Source reader**：复用原件、scope、解析器和 publication catalog；新增可按版本读的 canonical text/结构快照及页/范围接口，Docling identityBytes 不能当全文。发现接口独立于固定块召回。
2. **Reader / routing**：在 `executePublishedAsk` / `searchPublishedDocumentsForAnswer` 的 authority 增加受控策略；参考 scoped agent 的预算/no_gain 原语，不能宣称旧 agent 已接入发布路径。首期围绕找文件、看结构、读范围。
3. **派生缓存与依赖**：新增源版本依赖、有效时间、scope、准入/容量/淘汰/失效状态。`cache-identity.ts` 可参考；现有向量语义缓存没有完整 TTL 和源依赖回收，不能直接充当零向量派生层。
4. **事件与发布**：参考真实 worker/sealed generation 的版本、CAS、校验；新文件不默认触发全库概念合并。`publication-control-cas.ts:74` 的 `publish()` 仍未实现，不能当现成入口。
5. **引用与回答**：导航决定去哪里读，优先从已授权原文 Evidence 作答；派生综合明确来源和推断身份。hash/编号有效不等于语义正确。

原向量/混合检索仅作对照或单独 fallback 实验；企业渐进实验关闭其召回，不用隐式回退证明去分块成功。首期无需新建图数据库、向量库或多 agent 平台，先验证有限导航、源阅读器、失效规则和硬预算。

## 6. 不分块后仍需解决的风险

- **摘要丢细节**：Wiki 容易保留主题而漏掉罕见数字、表格行或例外条件。页面负责导航与综合，细节回查原文；编译时不能删除未进入总结的原资料。
- **综合污染**：原文 A 与 B 冲突时保留双方和时间，区分来源陈述与模型推断。回答回写不能自动变成新的独立事实，否则错误会循环放大。
- **权限继承**：目录、检索、页内容、缓存都要在读取前按 tenant/corpus/trust 授权。首轮只在同权限边界内编译；混合来源页的可见对象必须是有权读取全部来源的用户集合。LLM 改写不能提高 trust。
- **撤回/更新**：源版本变更或撤回后，所有受影响派生页先失效或重编译，缓存与目录也需处理。当前物理 Milvus/ES 资源 pins（`publication-resource-references.ts:6,42-55`）不表示 Wiki 的语义依赖关系。
- **成本与冷启动**：按需挖掘可能降低入库费，但增加首次提问时延。缓存准入、合并、失效检查与重建也有成本；需计同一工作负载全周期费用，本次没有节省数字。
- **长文与规模**：长文可以按自然结构读，但超出模型容量时仍须多次调用；来源很多时目录也要分层。不能把“没有固定向量块”承诺为“没有任何拆批、范围和预算”。

## 7. 候选决定

评分简写 P=pass、p=partial；顺序为 MR/DET/LT/OBS，仅评迁移性质。

| ID | 候选及 surface/spine | 评分 | 决定 | 已验证落点 / 新增边界 |
| --- | --- | --- | --- | --- |
| C1 | 整篇短文：检索单位的 spine | P/P/P/P | P2 对照 | 复用 `chunking-profile.ts` 的 one；不改生产配置 |
| C2 | 紧凑导航 + 对话驱动源文件阅读：spine；完整个人 Wiki 是可选 surface | P/p/P/P | P1 实验 | 复用 asset/scope/模型；新增按需导航/reader/有预算派生缓存；接入 publication Ask authority |
| C3 | 可追溯派生关系：spine | P/P/P/P | P1 前置 | 复用 source map/citation/lifecycle；新增 source→Wiki revision 依赖与失效 |
| C4 | 有容量边界的维护：spine；“全交给模型 lint”是 surface | P/p/P/P | P1 前置 | 版本/链接/依赖/容量检查用代码；语义挖掘由实际缺口触发 |
| C5 | 源文件结构阅读：spine；直接照搬 PageIndex 服务是 surface | P/p/p/P | P1 | 复用 layout-parser，增加按需 tree/section reader；暂不新增 Python 服务 |
| C6 | 问答积累：spine；无审核自动回写是 surface | P/p/P/P | backlog | 审核后衍生页；禁止保留集题目污染基准 |
| C7 | 立即删除所有 chunk/向量协议：具体迁移 surface | P/p/p/p | 当前不采用 | 去分块价值由 C2/C5 承接，协议迁移等实验结果 |

合计 7 项：借鉴 6（P1 4、P2 1、backlog 1），当前不采用 1，cross-ref 0。第一次修正从“只能做 hybrid 前置”变为“保留独立 Wiki-only 实验”；revision 2 再按用户约束收敛为“紧凑导航 + 渐进源文件阅读”，不再默认每个新文件触发多页编译。前者由核心 Evidence 粒度得到支持，后者是企业规模、变化与成本约束下的设计选择。

## 8. 如何验证，避免只证明技术能跑

建议先选一个边界清晰的知识库，固定原资料快照、解析版本、模型、问题、预算与缓存状态。静态质量保留集的问题/答案不参与预编译或回写；渐进积累另用预先固定的对话/文件变更事件序列测试，记录每步阅读、增加/淘汰和成本，该序列不接触静态保留集 gold。

| 实验组 | 目的 | 必须诚实标明的边界 |
| --- | --- | --- |
| A 当前发布检索 | 固定同版基线 | 实际配置从快照取得，不假设等同默认配置 |
| B one | 测短文整篇是否减少语义切断 | 同一短文子集与 A 比较；仍有向量和单条 chunk；超容量不偷偷排除失败样本 |
| C 渐进源文件阅读（原 Wiki-only） | 测紧凑导航→有界探索→原文取证能否不做固定向量块 | 禁用 dense/旧 chunk 搜索；无全库预编译；冷门文件可发现；按版本/页/范围读原文；列出所有 fallback |
| D Wiki + 原检索 | 衡量混合收益 | 仅是单独实验组，不能替 C 证明去分块成功 |

建议每类至少 10 题：跨文综合、精确细节/表格、长文中后段、矛盾与时间更新、未知事实拒答、权限/撤回，共至少 60 题。这个规模只是探索性起点，不代表统计充分；按差异和置信区间决定是否扩大。

比较答案正确性、引用的语义支持与原文覆盖、漏答/拒答、权限泄露、源撤回后失效传播、p50/p95 延迟、实际 provider token、首次与增量编译成本、重复查询的摊销成本。安全与来源身份测试要求零违反；质量非劣、收益阈值和成本预算在实验前冻结，不预报提升百分比。

企业渐进路线额外检查：导航字节/文件、单次导航 prompt token、派生层容量上限、合并/淘汰数量、冷门文件发现率、压缩后漏检、首次/热缓存首答延迟、每轮读取文件数、无增益扩展率、变更观测滞后、已观测撤回后的旧答案暴露。动态事件序列累计全部处理和缓存维护成本，冷热分列，预热费用不能藏在测量之外。

现有 RagEval 可复用但有协议限制：

- `src/lib/rag/eval/types.ts:147-155` 允许自定义 target；`metrics.ts` 和 `quality-scoring.ts:47-72` 可评价多类指标，语义评分仍需人工校准。
- `runner.ts:189-237,301-328` 的 V2 corpus 要求 Evidence 身份/内容匹配 canonical，`servedSpan` 只允许前缀。新生成的 Wiki 页不能冒充其中的原 chunk。
- **过渡验证**可把 Wiki 作为路由层，回读现有 canonical 原证据适配 V2。这证明无向量召回，不证明存储/引用已经无 chunk。
- **完整无预分块验证**需显式的 document/page/span 数据集与引用适配，记录其协议变化。`experiment-schema.ts:28-43` 当前 embedding 身份必填，需为“不使用”设计合法表示，不能伪造 embedding 调用。
- 不同单位的 chunk recall 不可直接比较。统一比较原文来源/范围覆盖和答案质量；合成页面的质量单独计量。

主指标为同一时段/事件序列的 `入库发现 + 按需解析/阅读 + 回答 + 派生维护/重建` 总成本。来源固定且维护开销近似稳定时，才可用 `额外构建及维护成本 / 每次查询节省` 估计回本查询次数；分母须实测为正。尚无本项目数据可代入。

## 9. 验证、未知项与审查

上一轮研究实际运行：`node --test src/lib/documents/chunking-profile.test.mjs src/lib/documents/parent-evidence.test.mjs`，15/15 通过，未调用模型或数据库。有既有 MODULE_TYPELESS_PACKAGE_JSON 提示。revision 2 仅修订文档，未重跑实现测试，不把旧结果当新机制已验收。

未运行 Wiki 原型、真实模型/向量库、业务长文基准或生产检查。未知真实资料规模/长度分布、更新频率、目标模型可用上下文和读取工具能力。这里不以旧文档的历史测试数字代替本次验证。

检查范围覆盖当前配置/准备/入库、发布 Ask 与 corpus query、核心 Evidence/context、文档引用、权限/撤回、publication graph 和 RagEval。在这些相关非测试 TS 中未找到现成 Wiki 编译、概念页更新或源→派生页失效实现；结论限定搜索范围。

revision 1 / 2 均通过 product-lens、coherence、feasibility 三方审查；revision 2 实际补读有界补搜、缓存、生命周期及 ES schema 边界代码。审查状态见[评估记录](../plans/2026-11-25-llm-wiki-eval.md)。本次仅新增/修订这两份研究文档，未修改运行代码、配置、数据库或外部状态，未执行学习沉淀和索引同步。
