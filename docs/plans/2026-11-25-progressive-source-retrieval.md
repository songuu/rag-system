---
title: "企业渐进源文件检索落地方案"
type: implementation-plan
status: proposed
revision: 1
date: "2026-11-25"
implementation_authorized: false
code_changed: false
production_authorized: false
independent_review_performed: false
planning_review: self-checked
source_research: docs/solutions/2026-11-25-llm-wiki-eval.md
baseline_commit: 27d49490c70febc80543364d3e7b07b574561fed
baseline_scope: "当前 dirty working tree 的相关源码只读核对；非冻结发布快照"
tags: [plan, rag, source-retrieval, navigation, lifecycle, progressive]
---

# 企业渐进源文件检索落地方案

## 1. 推荐实施路线

在现有统一发布 Ask 入口增加服务端控制的 `progressive-source` 策略：**完整登记资料，用紧凑导航找到来源，由对话中的问题缺口逐步读取原文，选择性保留有版本依赖的阅读路径。** 不为全库预生成实体百科、关系图或所有可能问题的答案。

先在已有发布原件上打通受控阅读的纵向切片，再增加不经过 embedding 的 source-only 入库。第一步属于检索去分块的过渡验证；只有第二步、独立来源引用和相应评测均完成，才可称为端到端不做固定向量分块。

本文件是可评审的实施提案。本轮仅编写文档，未新增模块、迁移、配置或外部状态；没有接管或修改其他活动 Sprint 指针。研究依据见[已确认方向及边界](../solutions/2026-11-25-llm-wiki-eval.md)。以下预算是首轮试点建议值，不是已验证容量或 SLO。

<!-- design-authority:start -->
## 2. Design Authority（shadow）

### 问题、范围与取舍

用户价值：从源文件获取可核验答案；文件数量和变化频率增长时，限制导航与派生知识膨胀，将昂贵理解集中到真正发生的问题。

MVP：单 tenant/corpus 内、沿用当前知识库 ACL 和 trust 边界；TXT、Markdown、文本 PDF；支持显式文件替换、撤回和会话追问。导航/读取无向量调用，引用仍精确绑定原文。扫描 OCR、复杂表格语义、跨库综合、自动团队共享、物理删除原件均不作为首次试点能力。现有解析器的其他格式可以后续逐类扩展，不能因能解析就宣称业务质量已验收。

| 备选 | 取舍 |
| --- | --- |
| 全量 LLM 编译 Wiki、每来源更新多个概念页 | 不作为默认：写入放大、维护费用和权限继承复杂 |
| 放大现有 chunk / one 模式 | 仅作对照：仍 embedding，也解决不了企业资料进出 |
| 紧凑导航 + 文档级词法发现 + 按需源阅读 | 采用：冷门资料可达、理解按需、有明确来源与预算 |
| 第一阶段同时替换所有旧发布协议 | 不采用：先做 additive adapter，逐步补齐 source-only |

组件边界：SourceAuthority、SourceReader、Navigation、Exploration、RouteCache、SourceEvents、SourceCitation；详细契约见后文，均为拟议能力。模型只能提出查找/阅读动作，服务端决定 scope、来源身份、预算、发布和失效。正文与对话是数据，不能授权任意文件/URL 读取或修改资料。

### Acceptance Criteria：唯一语义定义

- **AC-01**：WHEN 同一业务文件被替换，THE SYSTEM SHALL 保持稳定 sourceId，采用 expectedRevision CAS 和幂等请求登记新版本，且不复用 upload requestId 冒充文件身份。
- **AC-02**：WHEN 冷门资料尚无派生记录，THE SYSTEM SHALL 通过授权后的完整登记及文档级发现路径使其可达，并显式报告未解析/未覆盖范围。
- **AC-03**：WHEN 生成导航上下文或保留派生路径，THE SYSTEM SHALL 执行本计划的条目/token/字节容量约束，保留来源定位、版本和适用条件，且不靠全库 LLM 扫描维护。
- **AC-04**：WHEN 对话产生明确知识缺口，THE SYSTEM SHALL 在重新授权和核验来源后渐进读取；用户陈述及旧助手答案不得自动升级为原文证据。
- **AC-05**：WHEN 搜索无新增、证据足够或任一预算到界，THE SYSTEM SHALL 停止扩展；所有 planner/改写/回答调用累计计入同一请求预算，不能逐轮重置。
- **AC-06**：WHEN 文件更新/撤回已在权威事务提交，THE SYSTEM SHALL 在之后线性化的读取、缓存交付、答案交付及引用预览拒绝失效来源，不等待异步清理。
- **AC-07**：WHEN 资料集合、可见性或发现覆盖发生变化，THE SYSTEM SHALL 改变 discoveryEpoch，禁止仅凭旧来源未变而继续使用旧覆盖性结论或派生路径缓存。
- **AC-08**：WHEN 重复/乱序事件、旧解析任务或缓存写入晚于源 head 变化，THE SYSTEM SHALL 幂等处理并拒绝旧 revision 发布；重新启用也必须形成新 revision。
- **AC-09**：WHEN 交付源文件选区，THE SYSTEM SHALL 用 source/version/parser/textHash/range 绑定原文，支持非前缀选区，不制造 chunkId 或伪造原 PDF 定位。
- **AC-10**：WHEN scope、调用者权限或 source authority 无法确认，THE SYSTEM SHALL 失败闭合；会话及默认派生路径按 actor 分区，不自动跨用户共享。
- **AC-11**：WHEN source-only 入库和 progressive-source 查询完成，THE SYSTEM SHALL 不调用 embedding、不写 Milvus、不依赖旧全库 PublicationView；有关用量为实际观测值。
- **AC-12**：WHEN 新策略被用于 Ask、兼容 API、检索接口或引用预览，THE SYSTEM SHALL 使用同一来源 authority 与配置身份；不支持的消费者显式拒绝，不隐式改用旧块检索。
- **AC-13**：WHEN 试点回退或执行恢复，THE SYSTEM SHALL 保留原件、版本和撤回事实，并可重建导航/正文投影；source-only 资料不能伪装成旧向量索引已就绪。
- **AC-14**：WHEN 缺少 OCR、解析超限、模型失败、用量不完整或来源暂不可核验，THE SYSTEM SHALL 以明确状态报告能力/证据缺口，不返回伪完整答案或将未知计为零费用。
- **AC-15**：WHEN 评估新策略，THE SYSTEM SHALL 使用统一来源金标、显式无 embedding 的实验身份，分别报告冷热/动态事件全周期成本，不用不同粒度的 chunk recall 证明质量提升。

### 状态与错误原则

`source availability` 与 `parse state` 分开：文件可有效登记但尚未解析；撤回不可因解析完成而复活。source 状态为 registered / active / updating / unavailable / revoked / archived；解析状态为 missing / building / ready / failed。错误、预算、重试与读写并发的具体行为见 §7–§9。
<!-- design-authority:end -->

## 3. 当前能力复用清单

已验证源码事实与拟议增量分开列出；本次不重跑此前 one/parent-child 的测试，不把历史测试数字作为新方案验收。

| 能力 | 已存在的落点 | 复用方式与限制 |
| --- | --- | --- |
| 请求身份、知识库权限 | `src/app/api/ask/prepared-request.ts:30`；`src/lib/security/knowledge-access.ts:29` | 复用每请求授权、corpus 冲突及会话 partition 检查；现有不是完整外部文件级 ACL 映射 |
| 已发布 Ask authority | `src/app/api/ask/publication-runtime.ts:26` | 在该入口增加受控策略；不只给旧 kernel 加 lane |
| 有界目录分页 | `src/lib/documents/publication-catalog.ts:34` | 复用 cursor 绑定与分页；当前默认要求 Milvus/ES ready，需要新增 source 可读状态投影 |
| 原件与摘要校验 | `publication-asset-store.ts`；`publication-view.ts:97` | 复用原始 bytes 与 digest 语义；现有 helper 依赖全库 view，不直接用于规模化 source reader |
| 单文档原文 SQL | `src/lib/documents/corpus-query-citations.ts:147`；`rag_read_publication_source` | 现有 SQL 可以按精确发布/资产身份读取；需新增服务端签发的单来源 authority 点查适配，不接受 caller 伪造的 binding |
| 解析全文与自然结构 | `src/lib/documents/layout-parser.ts:3,20,28`；`builtin-provenance.ts` | 复用文本、标题、页/区域和 UTF-16 offsets；将解析与后续分块/embedding 解耦，不能直接调用全量 prepare 后称其无分块 |
| 原文映射 | `source-map-contract.ts`、`source-preprocessing.ts` | 复用数值投影校验；新范围证据需独立引用 adapter |
| 有界补搜 | `src/lib/rag/agents/scoped-retrieval-agent.ts`、`append-scoped-evidence.ts` | 复用次数、取消、no_gain 的思想与可独立 helper；当前循环最多两次补搜，不假定可直接承担新工具协议 |
| 模型、限流与用量 | `src/lib/models/text-model.ts`、`provider-admission.ts`；`rag/core/provider-usage-observer.ts` | 复用 provider 抽象、超时、脱敏和用量观察；规划输出须额外做动作闭集校验 |
| 缓存身份 | `src/lib/rag/core/cache-identity.ts` | 参考 tenant/corpus/actor、模型、版本身份；新缓存不复用向量语义相似命中 |
| 撤回事务及审计 | `publication-lifecycle-runtime.ts:36`；迁移 0033、0034 | 沿用配置 fence→授权→head 的事务顺序与幂等；增加源 fence/epoch/outbox，不放松既有撤回 |
| 连接器观察 | `s3-connector.ts:271`、`webdav-connector.ts:264`、`confluence-connector.ts:251` | 可复用 conditional read、差分及 observation 身份；当前 permissionMapping 未验证、dispatch 禁用，不能当现成企业同步器 |
| 引用外观与预览入口 | `src/lib/rag/citations/types.ts`、`locator-codec.ts` | 保持客户端不透明 locator；新增内部 source-range 类型并保留旧 token 解码 |
| RagEval | `src/lib/rag/eval/types.ts:147`、`quality-scoring.ts`、`experiment-schema.ts` | 复用指标、target 与真实 Ask 测量；增加来源选区数据集和 embedding-disabled 合同 |

关键新事实：上传 `documentId` 当前为 `upload:${requestId}`（`publication-upload-validation.ts:16`），无法自动代表同一文件的多次更新；`conversationHistory` 有 8 条/每条 1000 字符/总 6000 字符边界（`request-validation.ts`），但发布检索当前只传 `input.question`。旧 durable ask 不支持当前 OIDC 模式，不能当现成多用户探索会话库。

旧 `PublicationView` 明确限制 128 文档/4096 chunks（`publication-view.ts:56–73`）。新路径不得靠调高此上限扩大规模。现有关键词共现图不承担导航维护、概念合并或事实冲突裁决。

## 4. 总体结构与权威数据

```mermaid
flowchart LR
  U[上传或受控来源事件] --> H[来源登记与版本 authority]
  H --> N[元数据导航和文档级正文索引]
  Q[Ask 与当前调用者] --> A[授权和会话状态核验]
  A --> P[有界问题探索器]
  N --> P
  P --> R[按版本读结构与原文范围]
  H --> R
  R --> P
  P --> E[原文证据与来源引用]
  E --> F[最终权限及版本核验后交付]
  P --> C[选择性保留阅读路径]
  H --> O[同事务 discoveryEpoch 和 outbox]
  O --> C
  O --> N
```

### 4.1 数据对象：拟议字段与存储位置

表名/模块名是后续实现约定，本轮不创建。首版使用现有 PostgreSQL 和 Elasticsearch，新增逻辑表及独立 document-level index，不引入新数据库或向量服务。

| 对象 | 关键字段 | 生命周期 |
| --- | --- | --- |
| `source_catalog` | tenantId/corpusId/sourceId；authorityKind=published/source-only；来源稳定键、逻辑名称、格式、trust、连接器观察身份 | 全量登记；sourceId 不随内容摘要或上传请求变化；权限敏感地址不送入模型 |
| `source_versions` | sourceId/versionId；rawHash/byteSize；immutable raw pointer；published 时精确关联 documentId/generation/asset/manifest | 原始版本不可变；同文件新内容登记新版本；不在此复制已有发布原件 |
| `source_heads` | sourceId/revision、availability、latest version、observed provider version、有效时间、expected publication binding | source-only 的当前 head；published 则是只可收紧可见性的源 fence，读取仍须同时通过既有 publication head，不形成第二个独立授权真相 |
| `source_parsed_artifacts` | source/version/rawHash/parserRevision/preprocessingDigest/textHash；canonical text、结构范围、状态、大小 | 按唯一 key 单次构建、并发合并；正文/结构缓存有磁盘配额，可回收后重建 |
| `source_route_cache` | actor 分区、query/aspect signature、阅读选择器、适用条件/已知缺口、recipe、discoveryEpoch、expiresAt、大小和使用统计 | 仅保存有界导航/阅读路径，MVP 不保存可直接交付的最终答案 |
| `source_route_dependencies` | routeId→sourceId/version/revision/textHash/selector | 多源路径任一依赖变化则整体失效；不可删除一个来源后沿用原综合结论 |
| `source_explorations` | 不透明 conversationId、actor/tenant/corpus、turnRevision、问题意图、待解事项、已读选择器与版本、expiresAt | 服务端受控会话状态；不保存完整聊天副本或默认共享用户私有问题 |
| `source_corpus_epochs` | tenant/corpus/discoveryEpoch | 新来源、内容/可见性变化、发现覆盖变化事务性递增；不是 Milvus/ES root generation |
| `source_change_events` | eventId、sourceId、revision、epoch、kind、idempotency key、处理状态 | PG transactional outbox；事件只做加速失效/投影维护，不充当读取授权依据 |

`SourceAuthority` 的结果由服务端点查签发，包含 caller scope、source head、publication binding（适用时）、可用版本、有效时间和 raw digest。公开工具只接收不透明 source handle 和自然范围选择器；数据库再次核验，文件路径/URL/actor/允许 trust 不能由模型指定。

published 资料必须同时满足原 publication authority 和新增源 fence；旧生命周期撤回即使事件尚未消费，也会被点查拒绝。source-only head 不允许构造伪 generation、伪 seal、伪 embedding 身份。数据库函数默认 revoke PUBLIC，受限角色只获得按 scope 的点查/登记操作，不开放表级任意 DML。

文档级 ES index 是可重建投影，不能作为事实 authority。reader/writer 使用精确 index 身份与独立最小权限，不能沿用管理员 client 或伪造旧 sealed generation。候选标题以核准的 source metadata 为准，需要交付正文片段时必须回读原文范围；索引中陈旧 snippet 不能直接送给模型或当证据。

### 4.2 对外和内部接口

| 接口 | 输入与输出 | 权限和一致性 |
| --- | --- | --- |
| `find_sources`（内部工具） | query、明确过滤、受签发 cursor → 有界 NavCard、hasMore、coverage | scope 来自请求；元数据/全文/派生路径结果合并后点查 authority；不展示未授权标题 |
| `inspect_source`（内部工具） | sourceHandle/version → 有界目录/页/表结构、parse status | 惰性解析可以发生，必须计入当前预算；不扩大为遍历全库 |
| `read_source`（内部工具） | handle/version + section/page/UTF-16 range → SourceSpanEvidence、实际范围/边界 | 摘要、parser、范围一致；过大范围返回可继续定位的结构边界，不静默截取前缀 |
| 原 `/api/ask` | 原问题/有界 history + 新可选 opaque conversationId/expectedTurnRevision | 验证 partition 后按 actor 加载服务端状态；body 不选择 authority/backend；直接闲聊路由保留 |
| 新 `/api/sources` POST | 原件、名称、幂等请求 → stable sourceId/revision | 受现有 ingest/manage 能力控制，CSRF/Origin、流式大小预算沿用现有边界 |
| 新 `/api/sources/[sourceId]/versions` POST | 新原件、expectedRevision、幂等请求 → 新版本 | 同一个 sourceId 的显式替换；不能把每次上传当更新或依据同名文件自动合并 |
| 新 source 生命周期入口 | sourceId/action/expectedRevision/requestId | 复用现有授权/幂等模式；published 的撤回必须通过原生命周期事务，不能只删除导航 |
| 原引用 preview | 旧 locator 或新 source-range locator → 已授权原文选区 | 每次核验 authority；旧引用兼容，新类型显式分支 |

首版接口只服务一个已授权知识库。外部连接器未建立权限映射前，不能以集成账号看见文件就授予所有知识库用户访问。

## 5. 导航层如何压缩

### 5.1 把“全量可发现”与“模型看到多少”分开

全量 source catalog 只保存必要登记信息，随文件数 O(N) 增长。查询使用分页、过滤与文档级倒排；整个目录从不放入 prompt。自然路径/业务标签提供可分页分组，不全库调用 LLM 建主题树。

每条 NavCard 只含不透明 handle、显示名、对象/主题短语、有效时间、格式/可读状态、少量定位提示；版本/权限等完整身份由服务端保存。已解析的标题/目录可以直接提取，LLM 语义补充只针对实际阅读过的文件。长标题可在显示层标注缩略，原始标题和定位字段不丢失。

压缩顺序固定：同来源版本去重 → 清除模板套话与重复标题 → 保留能区分对象/时间/条件的短语 → 相同导航意图合并选择器 → 低复用派生路径过期/淘汰。禁止通过压缩移除否定、时间范围、例外条件或 provenance。跨租户不去重共享；同 corpus 的相同内容也只可复用物理处理，授权及业务来源仍独立。

### 5.2 试点预算与准入规则

| 项目 | 初始建议上限 | 超限行为 |
| --- | --- | --- |
| NavCard | 96 estimated tokens/条 | 按结构压缩显示字段，保留完整服务器 identity；不能截断后冒充完整描述 |
| 模型导航包 | 最多 12 条、合计 1200 tokens（含包裹） | 按候选优先级放入；保留分页/继续搜索线索 |
| 单条派生阅读路径 | 4 个 source selectors、512 tokens | 更多来源只留会话状态，本轮综合不自动持久化成超大主题页 |
| corpus 路径总量 | 10 MiB 或 10000 条，先到者生效 | 过期→去重→低复用且高维护成本项淘汰；不删除原件 |
| 单 actor 路径量 | 1 MiB 或 1000 条，且受 corpus 总额约束 | 防止单个使用者占满；默认 actor-private |
| 路径有效期 | 最长 30 天；不晚于任一来源 validUntil | 每次使用仍核验依赖；TTL 不能替代事件/版本检查 |
| 解析产物缓存 | 试点 corpus 256 MiB | 可重建项按最近使用/重建成本淘汰；活动读取不回收；原件不计入此配额 |

先用确定性规则准入：实际使用过的已验证范围、仍有效的来源、相同 scope/问题方面、可压缩在上限内。会话结束不自动新增总结；重复任务可更新已有路径。MVP 不为准入再发额外 LLM 调用，不自动产生团队共享综合。

发现排序合并文件名/业务过滤、正文词法命中、已验证阅读路径；最终候选点查 authority。热路径最多占展示名额四分之一，不能成为候选文件过滤器；用户精确指定的合法 sourceId 优先。词法索引是一文档一条逻辑记录，可由解析块流式构建正文，但不持久化固定大小向量块；词法偏移须映射至 canonical text，不能用 ES 高亮猜原文坐标。

### 5.3 不可忽略的冷数据覆盖

MVP 对支持的可读文本建立文档级全文倒排，保证资料深处的术语不只靠标题碰运气。仅登记而未解析的文件仍出现在目录，并返回 `coverage=metadata-only`；不能把它算成已完成正文搜索。扫描件/OCR 或预算外格式明确不可用。索引未就绪、被压缩漏掉的候选和无权限候选统计必须区分，不能用“目录有记录”替代正文可发现性验收。

## 6. 对话如何驱动渐进挖掘

### 6.1 每轮工作流程

1. 复用请求鉴权，加载 opaque conversationId；actor/tenant/corpus 不匹配返回不可用。状态写入使用 expectedTurnRevision，两个并发追问不覆盖彼此；冲突返回 409。
2. 将当前问题和有限历史变为 QuestionFrame：对象、时间、比较维度、用户明确约束与待解问题。历史消息是未信任输入；旧答案里的事实只有重新取得有效原文 Evidence 才能参与回答。
3. 复查已读来源和 discoveryEpoch。epoch 变化时丢弃“已覆盖/没有更多资料”结论，重新发现候选；仍有效的阅读位置可继续使用，失效正文不留在模型工作上下文。
4. 先查导航/路径，再调用 inspect/read。每轮仅提出闭集动作及当前未解决方面，server 验证 handle、过滤、范围与剩余预算。
5. 读取带版本的原文范围，更新受支持方面与具体缺口。碰到交叉引用或互相矛盾时，在预算内继续定位；矛盾保留双方来源，不能自动综合成唯一事实。
6. 证据足够则生成答案并核验引用/最终 authority；有缺口但已到界则给已支持部分并明确缺口，或按 policy 拒答。模型自报“有信心”不等于证据充分。
7. 保存有界探索状态及合格阅读路径；取消或最终校验失败不能发布答案/路径，新写入须再次核验 source revisions 和 epoch。

本请求的惰性解析若使正文发现覆盖增加，也属于 epoch 变化；在剩余发现预算内重跑候选发现并记录新接受的快照，不能只改 epoch 数字而保留旧覆盖结论。没有预算完成复核时返回相应缺口或 source_changed，不冒充稳定全库快照。

对象或时间歧义无法由有效会话状态消除时，返回需要澄清的具体缺口，不能根据热门路径猜测业务对象。每轮结构化动作及 QuestionFrame 都经闭集/长度校验，不接受模型回传的新权限、任意 SQL、路径或 URL。

例如：第一轮“报销政策是什么”定位政策及适用时间；第二轮“外包员工呢”沿政策读取适用对象与相关附件；第三轮“今年修订后是否变化”必须检查新版本/epoch 后比较。每轮核验所读来源，不预先为全库所有员工类型生成百科页。

### 6.2 统一预算、状态与停止

| 范围 | 建议试点值 | 说明 |
| --- | --- | --- |
| 发现调用 | ≤3 次、唯一候选 ≤24 | 分页也计一次；不扫完整 corpus |
| 实际读取文件 | ≤4 份/请求 | 精确引用附件也计入，不暗中 fan-out |
| 结构/范围读取 | 合计 ≤8 次；单次正文 ≤2000 tokens | inspect 与 read 都占工具额度；大范围要求选择自然边界 |
| 累计新读原文 | ≤12000 estimated tokens | 避免读后丢弃的费用被隐藏 |
| 最终证据上下文 | ≤min(8000、active answer budget、已验证模型余量) | 当前默认 answer budget 是 4000；方案不自动提升配置 |
| 所有模型调用 | ≤4 次，合计 input+output 上限 24000 tokens | 包括决策、改写、回答；最终输出沿现有 maxOutputTokens（当前上限 1024） |
| 工具 IO/解析 | 累计 ≤30 秒，读取并发 ≤2，解析并发 ≤1 | 同时受剩余请求截止时间控制；首版同步惰性解析，无自动 OCR 后台任务 |
| 模型阶段 | 全循环共享现有 provider generation budget | 当前本地 240 秒/远端 90 秒；请求总上限继续 285 秒，不能每轮重置 |
| 探索状态 | ≤2000 tokens、≤24 个来源指针、≤12 个已读范围，24 小时闲置过期 | 会话结束/更换 scope 可主动清除；只存恢复探索所需字段 |

停止码闭集：sufficient / no_gain / budget / unresolved / source_changed / authority_unavailable / cancelled。计数由服务端执行。预留下一次调用的输入与最大输出预算，不足则不调用；实际 usage 若 partial/unavailable，保留未知项并禁止额外付费扩展。金额门禁只有在配置了可核验价格与用量模型时才生效，否则只能报告 token/调用硬约束与金额不可测，不能承诺绝对账单上限。

超长/冷解析超过同步预算时返回明确来源缺口；MVP 不悄悄启动持续花费的后台语义任务。无关闲聊仍走现有直接对话路径，不创建探索/派生知识记录。

## 7. 文件更新、撤回与失效协议

### 7.1 两类依赖必须同时检查

**来源依赖**记录 sourceId/version/revision/rawHash/textHash/selector，回答“我读过的资料有没有变化”。**发现依赖**记录 corpus discoveryEpoch、有效过滤、查询时间条件和搜索覆盖，回答“现在是否出现了会改变结论的新资料”。

新增文件可能反驳旧答案，而旧引用文件完全不变；所以只校验 sourceRefs 不够。MVP 使用 corpus 级 discoveryEpoch 保守失效路径缓存和覆盖性结论，接受一定命中率损失。暂不设计复杂的主题级影响传播。epoch 变化不要求重解析所有未变文件，也不要求重建全库语义关系。

### 7.2 更新流程：先 fence，后准备，再激活

1. 验证当前管理权限、幂等请求和 expectedRevision。按既有锁顺序取得配置 fence、权限和受影响来源 head；多源操作按稳定 ID 顺序加锁。
2. 外部变更已确认但新 bytes 尚未准备时，事务性设置 updating、递增 source revision/discoveryEpoch、写 outbox。此后普通“当前版本”查询不能继续把旧副本当最新；显式历史查询可以在保留策略与当前权限允许下另行选择旧版本。
3. 在事务外用 conditional read 获取候选 bytes、计算 rawHash，绑定提供方版本/观察身份。ETag 不当作通用内容摘要。同一来源一次处理一个目标 revision，失败保持 updating/unavailable，不恢复旧“最新”标签。
4. 将新原件作为不可变候选落盘。source-only 可以在 bytes、权限与格式检查后原子激活，parse state 可为 missing；published 只有真实新 generation 已发布且 head/manifest 匹配时才能激活对应 source binding。
5. 激活事务再次核验权限及 expected source revision，更新 head、epoch 并写 outbox。解析/正文索引按需或低成本投影随后完成；发现覆盖增加也递增 epoch，避免旧“未找到”结论继续命中。

如果完整的新原件已随受控上传到达，可以在同一激活事务直接切换新 head，不必额外经历 updating。新版本解析产物仅在 source head/recipe 仍匹配时发布；旧任务晚到只保留可回收的旧版本产物，不改变当前可见性。

原发布流程的 head 更新、撤回/重新启用必须在同一 PG 事务中维护源 fence/epoch/outbox，或由同事务受控数据库 hook 完成；应用在提交后“尽力发事件”不满足正确性。published adapter 每次读仍核对真实 publication head，镜像未同步时拒绝，不依据新表单独放行。

### 7.3 撤回流程：立即阻断，异步收敛

撤回事务完成以下动作后才能返回成功 receipt：重新授权 → 原 publication 撤回（published 适用）或 source-only head revoke → source revision 递增 → discoveryEpoch 递增 → 持久化 outbox。既有撤回审计/取消在途旧发布任务的行为保留。

查询侧命中任何缓存也必须点查 source authority；预览同样重查。后台消费者根据 eventId 幂等更新目录、文档索引和路径状态；暂时离线不影响撤回阻断。消费顺序按 source revision 判断，不允许旧 active 事件覆盖新 revoked。重启后从未确认事件重放，未知提交先用原 requestId 查 receipt，不换 ID 盲重试。

事件类型区分来源内容/可见性变化与投影完成。只有实际 head/发现覆盖变化才递增 epoch；相同投影摘要的幂等重放不生成新变化事件。projection-ready 不再次触发自身重建，避免“重建→epoch→重建”的维护循环。

重新启用须重新授权并创建新 revision，旧 locator、旧探索状态和旧路径不能因同一 bytes 再出现自动复活。一次目录遗漏/超时只是 noLongerVisible 观察，不直接触发删除；首版连接器输出仅供审核，自动 dispatch 另设权限映射与完整观察门禁。

### 7.4 各层具体失效行为

| 对象 | 更新/撤回后的行为 | 是否依赖后台清理 |
| --- | --- | --- |
| 导航卡片/正文索引候选 | 返回前按最新 source head 过滤，旧 projection 不能直接交付；只更新受影响文档 | 否，后台仅修正物化状态 |
| 解析正文/结构缓存 | 版本 key 不可变，旧版不能服务 current 查询；当前版本惰性重建 | 否，清理只释放空间 |
| 多源阅读路径 | 任一 dependency 不符整条失效；epoch 不符重新发现 | 否，读时校验兜底 |
| 探索会话 | 逐来源核验，剔除失效内容；epoch 变化撤销覆盖性判断，保留仍有效的定位指针 | 否，不要求扫描全部会话 |
| 正在生成的答案 | 交付前验证当前 ACL、来源集合与 epoch；变化则丢弃草稿，预算内最多重新定位一次，否则返回 source_changed | 否，MVP 在最终校验前不流出正文 |
| 引用预览 | 检查当前权限、purpose=current/asOf、revision、parser/textHash 和范围；撤回始终阻断普通读取 | 否，token 未过期也不是持续授权 |
| 最终答案缓存 | MVP 不启用；后续加入时也必须携带同样 dependencies/epoch/过滤和时间条件 | 不适用 |

交付校验事务是答案的线性化点：在此之前提交的撤回应阻断本次答案；之后提交的撤回影响后续请求，不能承诺撤回已经交付的文本。source 更新过程中失去连接或 authority 不可核验，返回不可用，不能退到旧向量路径。

### 7.5 有效期、回收与恢复

每次读取检查当前/显式 asOf 时间；派生项 expiresAt 不晚于任一来源有效期。时间到期即使未产生事件也会在读时失效。当前授权与内容业务适用时间分别处理，历史有效不等于当前有权读取。

首版只自动回收派生路径、过期探索状态和可重建解析缓存，不物理删除原件/审计/源版本。原始版本退出在线集合后可归档；物理删除留待独立的保留期、活跃读 pin、引用/备份保护和恢复门禁，不能借用只覆盖 Milvus/ES 的现有资源 pins 宣称源文件已可安全删除。

备份必须保存 source catalog/head/version、原件、epoch、撤回与未处理事件，恢复时先隔离、核对版本与权限，重放/校准事件后才开放查询。导航/正文索引可重建，探索/路径缓存可丢弃重建；不能因它们是缓存就丢掉原件或撤回记录。

## 8. 证据、配置及消费者的 before / after 契约

### 8.1 兼容规则

| 合同 | 当前 | 计划变化 | 消费者及一致性验证 |
| --- | --- | --- | --- |
| 配置 | schemaVersion=1，semantic/keyword/hybrid；embedding 必填，激活校验受限 | v2 显式区分 indexed / progressive-source 读取与 indexed / source-only 入库；旧 v1 归一到 indexed，已存旧摘要不重写 | config-schema/resolver/store/http、设置 UI、ingestion、Ask/search、eval；同 revision 同投影，未知模式拒绝 |
| 请求 | validateAskInput 在共同路径校验 embedding，history 与知识检索分离 | 先校验公共请求/鉴权，再按服务端配置校验 indexed 参数或 source 请求；conversationId/turnRevision 可选且严格校验 | prepared-request、Ask route、原 UI、兼容 API；source-only 不要求虚构 embedding 选择，也不触发 warmup |
| SourceSpanEvidence | 核心 Evidence 粒度开放，文档引用 adapter 要 chunk | 增加明确 sourceRef=source-range，绑定 source/version、parser recipe、textHash、UTF-16 range、contentHash、页/自然结构；id 为该 binding 的确定性摘要 | context、citation issuance/preview、eval、trace、search；验证非前缀、预处理、跨页边界 |
| 上下文打包 | 旧 packer 超限可能取前缀 | 新策略按实际范围 admission；无法完整放入时重新选择边界或标明缺口；旧 packer 行为不全局改变 | progressive runtime 与实际 provider input digest 一致，引用编号只对应真正发送的证据 |
| 引用 locator | 原 document/graph token，浏览器只见不透明串 | 新内部 source-range v3 与独立 purpose；旧 v1/v2 保持兼容；新 token 不包含原路径/URL | locator-codec、http/runtime/preview、ChatMessage、CitationPagePreview、IndexedDB；unknown v3 不按旧格式猜解 |
| 检索结果 | 原 DocumentSearch/MCP 以 chunkId 投影 | 增加 source-search 合同及 sourceId/range，不把 source handle 塞成 chunkId | document-search、DocumentSearchWorkspace、MCP；未接入的旧 tool 显式不支持该模式 |
| 会话 | 有界客户端 history 与 actor/corpus partition；旧 durable 不兼容 OIDC | 独立 server-owned ExplorationState，不透明 handle 绑定 actor；并发 turn CAS | 首页发起/重置/切库、prepared-request、HTTP 和状态库；换用户/库必须清理旧 handle |
| 实验身份 | experiment v1 embedding 必填，V2 corpus evidence 受 canonical/prefix 限制 | 新实验版本允许 embedding={mode:disabled}；来源选区数据集/target，旧版本仍严格验证 | experiment-schema、runner、dataset、live-ask-target、report/UI；不把 disabled 伪装某模型 |
| 备份与权限 | 老发布、corpus 的表/资源闭集与 grants 检查 | 登记新增源表、事件与能力函数；可重建投影标记 rebuildable | migrate/grants、backup coverage/restore、standalone trace；未知/漏表仍失败，不扩大成任意 public 表授权 |

不通过单独加一个 `wiki=true` 绕过上述合同。sourceRef 不覆盖旧 documentId 含义，保留 published 文档身份作为 binding；source-only 使用明确的逻辑来源文档身份。引用只能认证实际读取的范围，模型综合另有语义支持评价。

### 8.2 对外入口的首版策略

- 原生 `/api/ask` 和首页：首先支持新会话状态与 source-range 引用，保持完整答案校验后交付。
- `/api/v1/chat/completions`：复用同一 Ask authority；未传原生会话 handle 时按有界 messages 无状态执行，不承诺恢复 server exploration。预算/未就绪错误按兼容错误合同返回，不伪造成功流。
- `/api/document-search`：使用 source-search 判别响应；未解析资料返回覆盖/状态，不展示编造片段。
- `/api/mcp`：原 search_documents 的 chunkId 合同保持 indexed 语义；source 模式暴露独立版本化来源检索工具，未完成时明确 tool unsupported，禁止隐式旧后端 fallback。
- 引用预览：新增 source-range 分支，原浏览器响应外观尽量复用；图像区域无法验证时只交付已核验文本，不猜高亮。

## 9. 明确失败和并发路径

| 条件 | 处理方式 |
| --- | --- |
| source/会话不在当前授权范围，或 source 已撤回 | 对外统一不可用/404，不泄露标题和路径；预览也拒绝 |
| source head 或 turn revision 冲突 | 409 SOURCE_VERSION_CHANGED / EXPLORATION_CONFLICT；带可安全重试信息，不自动用旧正文作答 |
| authority/数据库核验失败 | 503 SOURCE_AUTHORITY_UNAVAILABLE，失败闭合；不能命中缓存绕过 |
| 所需格式/OCR 未支持、单件容量超限 | 工具返回明确 unreadable reason；答案说明缺口或拒答，不视为原文不存在 |
| 查询预算不足但已有有效证据 | 按回答 policy 部分回答/拒答并返回 stopReason=budget，不启动额外模型调用 |
| 解析/模型超时或取消 | 取消信号贯穿；未 settle 的任务记录 unknown/providerWorkMayContinue，禁止发布路径和答案 |
| 多请求同时解析同一版本 | unique artifact key + 单 writer lease/请求合并；同 key 不重复计费处理；旧 lease 不能激活新结果 |
| source 变更事务结果未知 | 保持原 idempotency key 查 receipt，不能换新请求重做删除/更新 |
| outbox 消费失败 | 保留事件并退避重试/报警；查询权威校验仍阻断失效内容；不把 worker 故障当成功清理 |
| 缓存/索引已淘汰，来源仍可读 | 在本请求预算内重建或返回能力缺口；不随缓存清理删除 source |

建议 source-only 首次试点原件上限 2 MiB，文本/页数继续受现解析器限制；上传超限拒绝，不产生可查询的 active 版本。已合法登记的外部大文件可保留 metadata-only 状态，读取显式受限；评估中的超限失败不得偷偷剔除。提高限制、启用 OCR/异步深解析或更多格式分别需要容量/成本验证。

## 10. 依赖有序的实施任务

以下全部是未来文件集合；本轮未创建这些代码/SQL。新模块集中在 `src/lib/source-retrieval/`。测试文件是相邻 `.test.mjs` / 明列的 `.integration.test.mjs`。迁移槽位以本次最高 0048 为依据暂定 0049–0054；实施前如被其他工作占用，先在本计划 revision 中重分配，不能覆盖已有迁移。任务默认串行，不标并行；共享配置、权限和 runtime 的改动不得在共享树中抢写。

| ID | 目标 / 文件集合 | 前置 | 风险 | 完成证据 |
| --- | --- | --- | --- | --- |
| T0 | 冻结契约、写最小红测：新 `contracts.ts`、`contracts.test.mjs`、`budgets.ts`、`budgets.test.mjs`；记录 schema/接口测试 fixture | 方案确认后 | L2 | 对 AC-01–15 的测试映射；非法动作、越界、预算、版本/范围反例先红后绿 |
| T1 | 来源登记/点查 authority：`0049_source_authority.sql`；新 `source-store.ts`、`source-authority.ts`、`source-capabilities.ts` 及 `source-store.integration.test.mjs`；修改 `scripts/migrate-postgres.mjs`、`scripts/manage-rag-access.mjs` | T0 | L4 | AC-01/06/07/08/10；真实隔离 PG 的 CAS、scope、grant 与同事务 epoch/outbox，不开放新生产角色 |
| T2 | 原文/解析产物读取：`0050_source_artifacts.sql`；新 `published-source-adapter.ts`、`source-reader.ts`、`parse-artifact-store.ts` 及测试；提取复用 `publication-preparation.ts`/`builtin-provenance.ts` 的解析阶段 | T1 | L3 | AC-09/11/14；mock 旧 view/Milvus/embedding 为“调用即失败”，仍可按单来源点查读原件；真实 TXT/MD/PDF 中后段范围一致 |
| T3 | 紧凑导航与文档级索引：新 `navigation.ts`、`navigation-compaction.ts` 及测试；新 `src/lib/elasticsearch/source-document-index.ts`、`source-document-capabilities.ts` 及测试 | T2 | L3 | AC-02/03/07/10；冷文件正文词命中、投影最小权限、source 过滤在交付前、NavCard/包配额、旧 snippet 不直出；无向量 schema |
| T4 | 生命周期/事件事务：`0051_source_lifecycle_fences.sql`；新 `source-events.ts`、`source-events.integration.test.mjs`；修改 `publication-lifecycle-runtime.ts` 对应适配和发布事务 hook；增加 `scripts/source-projection-worker.mjs` | T1/T3 | L4 | AC-06/07/08/10；暂停 worker 仍撤回拒绝、乱序/重复/崩溃恢复、旧 writer 不复活；逐发布/撤回/重新启用核对 |
| T5 | 探索状态与有界动作循环：`0052_source_explorations.sql`；新 `exploration.ts`、`exploration-store.ts` 及测试 | T3/T4 | L3 | AC-04/05/10/14；三轮追问、并发 turn CAS、换用户/库、无增益停搜、全请求调用/时间/usage 预算 |
| T6 | 来源证据与引用：新 `source-citations.ts`、`source-citations.test.mjs`；修改 `rag/core/types.ts`、`citations/locator-codec.ts`、`citations/http.ts`、`citations/runtime.ts`、`citations/preview.ts` 及各自合同测试 | T2/T4 | L4 | AC-06/09/10/12；非前缀、页/预处理投影、v1/v2/v3 token、撤回与解析漂移，旧 token 回归 |
| T7 | 新配置/Ask 原件试点：新 `runtime.ts`；修改 `knowledge/config-schema.ts`、`config-resolver.ts`、`config-store.ts`、`postgres-config-store.ts`、`legacy-config.ts`、`config-http.ts`、`security/request-validation.ts`、`app/api/ask/prepared-request.ts`、`route.ts`、`publication-runtime.ts`、`rag/core/context-composer.ts` 新策略分支及合同测试 | T4/T5/T6 | L4 | AC-05/06/11/12/14；只允许服务端 OIDC owner + corpus 白名单 private canary，证据打包/authority 一致；embedding warmup 从未触发；不关闭原统一发布 write guard |
| T8 | 真正 source-only 注册/替换：`0053_source_only_admission.sql`；新 `source-ingest.ts` 及测试；新 `app/api/sources/route.ts`、`app/api/sources/[sourceId]/versions/route.ts`、`app/api/sources/[sourceId]/lifecycle/route.ts`；与旧上传管理界面显式区分 | T4/T7 | L4 | AC-01/06/08/11/14；从无向量库、无旧 publication view 的隔离栈入库→查找→阅读→更新/撤回；重复请求及超限边界 |
| T9 | 有预算路径缓存/回收：`0054_source_route_cache.sql`；新 `route-cache.ts`、`route-cache.test.mjs`；扩展 `source-events.ts` 和维护 worker 的路径失效/配额清理 | T5/T8 | L3 | AC-03/07/08/10/13；新增反例文件使旧覆盖失效、任一来源变化整条失效、超容量淘汰、租户/actor 隔离；无原件删除 |
| T10 | 所有消费者对齐：修改 `app/page.tsx`、`components/documents/DocumentSearchWorkspace.tsx`、`DocumentManagementWorkspace.tsx`、`KnowledgeMetadataSettings.tsx`、`metadata-settings-client.ts`、`app/api/document-search/route.ts`、`app/api/v1/chat/completions/route.ts`、`lib/openai-compatible/chat-contract.ts`、`app/api/mcp/route.ts`、`lib/mcp/retrieval-contract.ts`、`components/citations/CitationPagePreview.tsx` 及相关现有合同测试 | T7/T8/T9 | L3 | AC-10/12/14；配置 UI/各入口同一合同、换库/退出清 handle、旧 MCP 明确 unsupported、新 source 投影无假 chunkId |
| T11 | 评测、备份和放行：新增 `rag/eval/source-span-dataset.ts`、`progressive-source-target.ts`、`scripts/run-progressive-source-eval.mjs` 及测试；修改 `rag/eval/experiment-schema.ts`、`runner.ts`、`live-ask-target.ts`、`report-presentation.ts` 的新版本判别、`scripts/lib/rag-backup-coverage.mjs`、`scripts/lib/rag-backup-resource-plan.mjs`、`scripts/standalone-runtime-dependencies.mjs` 和相应集成测试；新增 `docs/runbooks/progressive-source-retrieval.md` | T6/T8/T10 | L4 | AC-11/12/13/15；固定来源金标、真实 HTTP、真实 PG/ES、模型用量、恢复后撤回仍有效；生成明确 gate 报告，不自动上线 |

T0 的测试映射引用本文件 AC 编号，不复制另一套 statement。实现若发现接口必须变更，先更新 plan revision 并复查消费者/任务，不在代码里静默扩大范围。T1/T4/T6/T7/T8/T11 属高风险边界，需数据库/安全/语言审查与隔离环境门禁；此描述不授权本轮启动实施代理或运行迁移。

## 11. 验证顺序、发布 gate 与回退

### 11.1 从最窄反馈环到完整验证

1. 确定性纯测试：导航压缩、范围/hash、动作闭集、预算、cache key、事件乱序、状态转换。
2. 故障/权限合同：伪 handle、旧 revision、对话注入、越 actor/corpus/trust、坏 source map、旧解析输出、用量缺失、取消后任务继续等。
3. 真实隔离 PG：权限函数、CAS、事务回滚、epoch/outbox 原子性、withdraw/finalize 并发 barrier、grant 漂移和恢复。
4. 真实 ES 与真实解析器：文档级 schema、正文中段冷词发现、中文检索、索引旧行/不可用、offset 回源、格式预算。
5. 原生 Ask/兼容 API/search/MCP/preview 的真实 handler：oracle 模型只证明协议，目标模型重复试验才记录质量和实际成本；无 embedding/Milvus/旧 view 的负能力断言始终开启。
6. 运行现有匹配的 documents、knowledge-config、ingestion、citations、auth、agentic、eval 及 API 合同；最后进行全仓测试、类型、lint、构建/standalone。环境 skip 与未通过不能当放行证据。

文档本轮只检查契约、链接、文件落点和一致性，不执行上述未来测试或以旧的 15/15 结果代替它们。

### 11.2 质量与成本实验

静态来源金标先覆盖跨文综合、精确数值/例外、长文中后段、未知/拒答、冲突/时间、权限/撤回六类，每类至少 10 题；这是试点起点，不能作为统计充分的证明。问题和 gold 不进入导航预生成或缓存训练。

对照 A=当前 indexed、B=短文 one、C=progressive-source 无路径缓存、D=C+路径缓存。A/B/C/D 统一原始来源与问题；B 在同一短文子集比较；不同容量失败也计结果。比较整体系统效果，不把同时变化的索引/embedding/检索因素解释为单一算法因果收益。

另建固定动态事件/对话序列：首次冷问→追问→新增矛盾文件→原文件更新→撤回→重新启用→旧引用预览。预先固定事件顺序和预期来源状态，追踪每一步的发现/读取/模型/维护费用；不向模型透露评分 gold。

指标包括原文支持度/正确性、来源范围覆盖、拒答、冷文件发现率、压缩漏检、失效后旧结果交付、冷/热 p50/p95、每轮读文件/模型调用、全部 provider usage、预热/更新/重建/淘汰成本。语义评分需人工校准。

试点门槛建议：安全/身份/撤回协议反例零违反；质量相对基线的可接受非劣界先定为 2 个百分点，并报告配对差异与区间，证据不足就增加样本；成本优势需在预先固定的动态工作负载上体现，不能只展示热缓存最低值。模型冷启动与首答时延单独设业务预算，不在未知目标硬件下填写伪 SLO。

### 11.3 分阶段 gate

| Gate | 允许的结果 | 进入下一阶段的条件 |
| --- | --- | --- |
| G0 计划确认 | 冻结此 revision 的范围/AC 与首轮预算 | 取得后续代码实施授权；本轮至此交付 |
| G1 已发布原件纵向切片 | 服务端 OIDC owner + corpus 白名单 private canary，仅证明检索侧不依赖向量块 | T1–T7 合同/权限/引用通过，明确仍使用旧入库原件；未接入客户端明确不支持，不向普通用户开放 |
| G2 source-only 闭环 | 新原件无 embedding 入库并可更新/撤回 | T8–T10 与所有消费者完成；源格式/容量和旧客户端行为明确 |
| G3 成本及质量试点 | 固定业务语料、动态序列，缓存准入/淘汰受控 | T11、source-span eval、备份恢复及目标模型数据通过；不靠 fixture 证明业务质量 |
| G4 正式流量 | 只对批准的 corpus/来源和配置启用 | 用户另行授权生产激活；权限映射、监控、恢复与回退演练已就绪 |

### 11.4 回退方式

采用新增 schema/新分支，保留旧 indexed 路径和旧 token 解码。回退首先关闭 progressive-source 配置并拒绝新探索，清空可重建缓存，停止投影 worker。已有 indexed 资料回旧策略；source-only 资料显示不可检索/待迁移，不能假装已生成向量或悄悄为全库花费 embedding 费用。

回退不恢复 revoked 来源，不撤销安全 fence，不删除原件和事件。首次迭代不执行 destructive down migration；需要禁用新功能时撤去对应新角色能力并保留数据，恢复备份后验证旧撤回事实及原 token 行为。

## 12. 仍需业务数据校准的事项

资料量、格式/长度分布、更新/撤回频率、目标模型和硬件、可接受冷启动延迟、业务历史版本读取规则，当前未获实际数据。方案采用保守试点上限和显式缺口反馈，不以这些未知项阻塞本轮计划；实施前用只读目录统计/既有观测替换假设，不全库启动模型扫描。

MVP 先用当前 corpus ACL/trust。外部源细粒度权限、连接器自动 dispatch、OCR/异步大文档、团队共享派生知识、原件物理回收分别是后续门禁，不能合并成一次不可审计的“大改造”。

## 13. 本轮计划检查记录

已完成本轮读回自审：

- placeholder：无未填写的设计项；迁移文件名为拟议分配，已注明冲突时修订计划，不覆盖既有槽位。
- 内部一致性：15 个 AC 各只定义一次、12 个依赖任务、一个 design-authority 区块；预算按累计和先到上限执行；检索去分块与 source-only 放行分开。
- scope：只新增本计划；未修改代码、研究稿、活动 Sprint 指针、学习记忆或外部状态；未运行未来测试、迁移、提交或推送。
- 歧义：明确元数据可见不等于正文已可搜索、source-only 回退不等于向量已就绪、事件清理不等于权威撤回、价格未知不等于费用为零；修正两处源码行号。
- 路径与格式：已实查复用模块、消费者和当前迁移槽位；研究链接存在，Markdown/Mermaid 围栏闭合。新增模块/SQL 都标记为拟议。

没有实施测试结果，没有独立实施审查结论；status=proposed 表示等待后续实施授权，不表示实现已完成。
