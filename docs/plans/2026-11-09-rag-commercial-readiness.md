---
type: implementation-plan
status: in-progress
revision: 43
created: 2026-11-09
updated: 2026-12-09
baseline_commit: 1f799dfb711cb778dc73d16eb3377325eeee8176
scope: commercial-rag
---

# RAG 商用化实施计划

本计划由“检查商用问题，配置参考 Dify，侧重 RAG”及“先给出具体实现计划”的请求形成。2026-11-09 用户授权按计划实施，revision 3 开始执行 T00/T01/T02；用户确认 T03 通用 OIDC、先本地验收。revision 4 记录 T03 及 Windows/构建边界修复，并增加依赖 high 处置任务；revision 5 记录 2026-11-10 T03a 本地完成；revision 6 记录 T04 配置与版本管理；revision 7 记录 T05 持久化原件、异步准备与租约恢复；revision 8 记录 T06 解析、清洗、父子切分与预览的本地完整门禁，revision 9 记录 T08a 的1000文档/10万块本地结构基准，冻结8个有界不可变分片作为T07/T08基线，revision 10 记录 T14a 加密备份、私有隔离恢复及完整门禁，revision 11 推进 T07 首片：内部事务撤回与不可执行清理意图，本地真实 PG 与组合门禁通过，T07 整体继续进行。生产迁移、发布和物理删除继续按第 7 节 gate 执行；未调整 AC 语义，未修改其他 Sprint 的活动指针。

规划起点 HEAD 为上述提交，当时工作树干净；最终 T03 本地验证时共享 HEAD 为 27d49490c70febc80543364d3e7b07b574561fed，另有未提交工作树改动，详见实施记录。此前远程审查与本地抽查的认证、上传实现一致。Windows 沙箱初始化曾间歇失败；通过独立只读执行完成工作树核对。以下问题来自代码与已有 CI/报告，不把历史实测当成本轮新测试。

revision 2 吸收同日对 1f799df 的逐条代码核对：第 2 节事实除 CI 失败计数外均已在代码中确认；据此新增 T00 止血任务，拆出 T08a、T12a、T14a 前移任务，新增 AC-14、AC-15，修订 AC-01、AC-02、AC-08、AC-10 与错误契约。变更明细见第 11 节。

## 1. 交付范围与实施顺序

首版目标：单工作区、多用户、多知识库的可交付 RAG 产品。每条记录保留 tenant/corpus 边界，并用两个租户的测试数据验证隔离；公开多客户 SaaS、自助注册和套餐支付属于后续扩展，不作为第一版必需依赖。

保留 Next.js、PostgreSQL、Milvus、Elasticsearch 及现有发布控制。统一发布路径作为商业版主入口，普通路径在迁移完成前保留兼容；旧数据不自动改写。Neo4j 图谱、Agentic RAG 和 PDF 视觉回答在普通路径保持现状；首版统一发布问答不接入这些能力，请求携带对应选项时返回 422，统一模式界面隐藏入口。已发布文档的图谱构建与展示保持现状，但不纳入首版问答验收。接入统一问答作为后续独立任务，各自定义验收；不在统一发布路径中静默忽略选项。

执行顺序：M0 止血、基线与评测轨（T00、T01，启动 T12a）→ M1 身份及知识库配置（T02–T04）→ M2 入库、布局与生命周期（T05、T06、T08a、T14a、T07、T08）→ M3 查询、界面与证据（T09–T11）→ M4 配额与质量门禁（T13、T12）→ M5 运营与上线（T14、T15）。

## 2. 已确认的问题与实施落点

以下事实已于 2026-11-09 在 1f799df 上逐条核对，除 CI 失败计数外均已确认。位置列中 `src/` 下的路径省略前缀。

| 代码/运行证据 | 位置 | 实施任务 |
| --- | --- | --- |
| model-config、embedding-config 完全无鉴权：模型注册/注销/重载/清缓存及 Embedding test/batch-test 可直接调用，后者消耗付费额度；`createLLM` 不读取注册表，注册不能劫持回答模型 | `app/api/model-config/route.ts:103,152,177,197`；`app/api/embedding-config/route.ts:113,156`；`lib/model-config.ts:519,526` | T00、T02 |
| 网关 `/rag-api/` 始终注入共享 Token，`--public-access` 会移除登录守卫；Token 角色默认 owner，公开模式下匿名访客即 owner | `deploy/songuu/patch-nginx.py:137-164,256-260`；`lib/security/request-context.ts:80-85,244` | T00、T02、T03 |
| 最新提交 CI 失败（第 9 步 exit 1），部署被阻断；“129 项批次失败 5 项”需附日志；runner 使用未固定的 `ubuntu-latest` | Actions run 42181797512；`.github/workflows/deploy.yml:24,101-103` | T01 |
| 统一发布问答未使用 similarityThreshold，固定 hybrid 和 4000 Token 上下文 | `app/api/ask/publication-runtime.ts:31,37` | T04、T09 |
| 统一发布问答只返回整体 JSON，没有流式；草稿流式只在普通路径启用；Agentic 等选项被静默忽略 | `app/api/ask/publication-runtime.ts:63`；`app/api/ask/route.ts:129-133` | T09、T11 |
| 统一发布上传限 2 MB（Base64），解析/切分/Embedding 在入队前完成；模块级单进程准备槽；切分参数硬编码 500/50；整体限时 30 秒 | `lib/documents/publication-upload.ts:9,24,29-30,50,56,67,70` | T05、T06 |
| 原文件按单行 Buffer 写入 PostgreSQL，没有分块 | `lib/persistence/postgres-blob-store.ts:11,48` | T05 |
| 统一发布模式下删除/启停接口返回 503 | `app/api/documents/route.ts:63-64,74`；`lib/security/unified-publication-write-guard.ts:6` | T07 |
| 发布视图上限 128 文档/4096 分块，查询按文档索引扇出 | `lib/documents/publication-view.ts:62,65`；`lib/documents/publication-retrieval.ts:127,316` | T08a、T08 |
| 引用缺失仍返回成功答案；现有真实质量样本不足 | `lib/rag/citations/document-citations.ts:33`；`app/api/ask/publication-runtime.ts:63` | T11、T12a、T12 |
| 模型队列为进程内资源保护，队列满返回 503，尚不能代表客户配额与结算 | `lib/models/provider-admission.ts:3-4,19` | T13 |

<!-- design-authority:start -->
## 3. Design Authority（shadow）

### 问题与用户价值

客户需要把真实资料稳定导入，调试实际生效的检索配置，获得可追溯答案，并能撤回资料。管理员需要区分用户权限、控制容量与费用，在升级或故障后恢复服务。

### 范围与非目标

范围包括认证授权、知识库配置、异步入库、发布/撤回/删除、检索和重排、引用策略、质量评测、用量及运维验收。首版不建设通用低代码工作流平台，不扩展新的 Agent 算法，不引入独立支付系统；这些属于后续产品决策。首版统一发布问答不接入 Agentic RAG、图谱检索增强和 PDF 视觉回答（见第 1 节）。

### 备选方案、选择与理由

| 决策 | 备选 | 本计划选择 |
| --- | --- | --- |
| 查询入口 | 继续分别维护两套功能；抽取共同执行服务 | 统一发布为主，共用配置解析与检索执行服务；兼容适配器不再独立解释参数 |
| 任务队列 | 直接增加 Redis/BullMQ；复用 PostgreSQL | 先复用 PostgreSQL 任务/Outbox 基础，扩展到原文件落库后的处理阶段 |
| 登录 | 自建密码系统；接入成熟身份提供方；网关可信头 | T02 结束前冻结方案。优先接入现有企业 OIDC，使用服务端会话；无 OIDC 时以网关传递的签名可信头过渡；API 使用独立可撤销凭据；另设仅内网可用、强制审计的应急管理员路径 |
| 向量布局 | 每文档 collection；可变共享 collection；按知识库/模型版本/代际共享 | 默认选择共享的不可变代际，保留发布封印及只读身份；T08a 原型测量全量构建、单篇增量入库和撤回墓碑过滤的代价后冻结布局，冻结先于生命周期改造 T07 |
| 删除 | 同步删除全部介质；先撤回后清理 | 先提交撤回/墓碑，再异步清理，清理结果单独记录 |
| 重排 | 全部请求强制重排；按知识库配置 | 按配置与 T12a 评测结果开启，分别约束召回数、重排数和最终上下文数 |
| 原文件存储 | 沿用单行 bytea；PostgreSQL 分块表；对象存储 | 沿用 BlobStore 接口，新增 PostgreSQL 分块实现：流式接收、分块写入，备份与 PostgreSQL 一致；对象存储作为后续 adapter |
| 答案输出 | 整体返回；流式 + 终止校验事件 | 默认流式，终止事件携带最终校验结果；校验失败时客户端撤回已显示内容且不写入历史；严格证据模式默认校验通过后再输出 |

索引布局的选择是高风险设计：先用新命名空间原型验证（T08a），不直接把旧索引改成共享可写资源。共享不可变代际下，撤回只能依靠查询时墓碑过滤立即生效，物理清除随下一代际完成；因此 T08a 必须同时测量墓碑过滤对查询 P95 的影响和单篇入库的代际构建代价，并对照 AC-08、AC-14。如果全量不可变代际的构建/存储成本不能满足目标，再在同一计划中修订为有界分片代际；不能通过去掉身份、权限或版本校验来换取性能。

### 组件、接口与状态

- **身份层**：服务端校验主体，解析工作区成员关系和知识库授权；tenantId、角色、凭据引用不可由请求正文决定。
- **配置层**：PostgreSQL 保存知识库及不可变配置修订，维护 draft/active 指针。Ask、检索测试、入库、评测均记录使用的配置与索引版本。
- **入库层**：原文件流式接收并分块持久化 → 创建任务 → 解析 → 切分 → Embedding → 写入 staging → 校验 → CAS 发布。原文件沿用 BlobStore 接口，新增 PostgreSQL 分块实现，不整文件驻留内存；单文件上限与入库时效见 AC-14。
- **任务状态**：queued → parsing → chunking → embedding → indexing → validating → published；失败进入 retry_wait/failed，取消进入 cancelling/cancelled。未知写入结果必须先核对，不能简单重试造成重复发布。
- **查询层**：授权 → 固定配置和发布版本 → 元数据过滤 → dense/lexical 召回 → 融合 → 可选模型重排 → 证据选择 → 生成（流式）→ 引用/当前权限校验 → 终止事件携带校验结果。
- **生命周期层**：active → revoked → cleanup_pending → purged。停用保留可恢复数据；物理删除按保留策略执行，不把“停止检索”显示成“物理清除完成”。共享代际下，撤回以 PostgreSQL 为权威，在 Milvus 与 Elasticsearch 查询时同步施加墓碑过滤，提交即生效；墓碑集合超过阈值时触发新代际构建。
- **运营层**：请求、任务和模型调用统一 requestId/jobId；配额预占与实际用量核销；失败、取消和未知费用独立记录。
- **错误契约**：401 未登录；403 对可见资源无操作权限；未授权知识库内的资源按不存在返回 404，不泄露存在性；409 配置/版本冲突；413 上传超限；422 配置不兼容或当前模式不支持的能力；429 工作区配额、速率或并发超限；503 依赖不可用或共享模型容量饱和。429 与 503 带 Retry-After。现有 `PUBLICATION_LEGACY_WRITE_UNAVAILABLE` 与 `ProviderAdmissionError` 的 503 按此契约迁移。响应带可检索的关联 ID，不暴露凭据和原文堆栈。
- **安全边界**：检索测试、预览、缓存、历史任务回放和引用预览均检查当前授权。已撤回资料不能因代码回滚或旧索引恢复而重新可见。

### Acceptance Criteria

以下 AC 是验收语义的唯一来源。后续任务只引用编号。数值是本计划提出的首版验收目标，不是 Dify 默认值、行业统一标准或已测结果；T01 固定硬件、模型、语料和预算后，可通过显式 revision 调整，再开始正式验收。

- **AC-01**：WHEN 未登录或低权限主体访问管理/写入接口（含模型与 Embedding 配置的注册、注销、重载、清缓存和测试调用），THE SYSTEM SHALL 在执行任何模型、解析、索引写入前返回 401/403；公开入口不得注入 owner/admin 身份。
- **AC-02**：WHEN 主体读取非授权知识库、文档、缓存、任务或引用，THE SYSTEM SHALL 拒绝访问且不泄露资源是否存在；成员撤销后新请求和最终响应校验均使用当前权限，跨租户/跨库泄漏测试为零。
- **AC-03**：WHEN 配置被保存或激活，THE SYSTEM SHALL 校验完整配置并生成修订号；Ask、调试和评测对相同输入使用相同 active 配置与索引身份，未支持参数明确报错或不在界面提供。
- **AC-04**：WHEN 改变检索策略、候选数、重排、元数据过滤或阈值，THE SYSTEM SHALL 在真实执行诊断中反映对应阶段变化；阈值仅作用于明确的评分阶段，不把 RRF 分数当 cosine 分数。
- **AC-05**：WHEN 上传被接受，THE SYSTEM SHALL 仅在原文件和任务均持久化后返回 202；相同幂等键及相同内容返回同一任务，不同内容冲突返回 409；进程崩溃、重试或取消不能造成重复有效发布。
- **AC-06**：WHEN 资料撤回或删除请求提交成功，THE SYSTEM SHALL 立即阻止其进入新检索和引用预览；未完成回答在最终校验处拒绝失效资料，后台清理可重试且有明确完成证据。
- **AC-07**：WHEN Embedding、切分规则或索引布局变化，THE SYSTEM SHALL 在新代际构建、验证后原子切换；失败期间旧代际可用，回滚仍遵循最新授权与撤回状态。
- **AC-08**：WHEN 在冻结的商业验收配置上测试 1000 文档、10 万分块（其中 10% 文档已撤回、墓碑过滤生效）、10 并发并持续 30 分钟，THE SYSTEM SHALL 不因现有硬编码视图上限失效，非注入故障请求失败率不超过 1%，检索阶段 P95 不超过 2 秒、端到端 P95（以终止事件为准）不超过 15 秒；冷启动另行报告。检索阶段含 query Embedding、召回及重排；不把状态 SSE 当正文首字，首字时延见 AC-15。
- **AC-09**：WHEN 知识库启用严格证据模式，THE SYSTEM SHALL 对事实答案提供有效来源定位；引用缺失、编号无效或证据不足时返回明确的部分回答/拒答状态，不伪造或机械追加引用。
- **AC-10**：WHEN 执行正式质量门禁，THE SYSTEM SHALL 使用至少 200 条人工审核问题，其中无答案类不少于 40 条、歧义类与资料冲突类各不少于 20 条，并预先标注期望处置（无答案→拒答，歧义→澄清，冲突→并列陈述并引用）；冻结语料、配置、模型和评分协议；目标 Recall@10 ≥ 0.90（按金标证据 span 重叠计算），被证据支持的事实比例 ≥ 0.95、无依据事实比例 ≤ 0.02（其余为部分支持/无法判定，单独报告），无答案类正确拒答率 ≥ 0.95，歧义类、冲突类期望处置正确率各 ≥ 0.90，可回答样本误拒率 ≤ 0.05；同时报告分母、失败请求、分类型结果及置信区间。
- **AC-11**：WHEN 多实例并发调用模型或处理文档，THE SYSTEM SHALL 执行工作区级速率、并发、存储和费用预算；超限明确返回 429；实际/估算/未知用量分开保存，失败和取消请求不得漏账或重复核销。
- **AC-12**：WHEN 在隔离环境执行恢复演练，THE SYSTEM SHALL 恢复原文件、PostgreSQL 权限/发布状态、索引及必要密钥引用，并通过引用、撤回和版本一致性验证；首版恢复目标为 RPO ≤ 24 小时、RTO ≤ 4 小时。
- **AC-13**：WHEN 候选版本申请发布，THE SYSTEM SHALL 取得定向与全量回归、类型检查、生产构建、权限矩阵、质量与容量验收证据；完成迁移演练和回滚演练后，才进入经授权的生产变更。
- **AC-14**：WHEN 在冻结的商业验收配置上上传或批量导入资料，THE SYSTEM SHALL 接受不超过 50 MB 的单个文件（与网关上限一致，超限返回 413）；单个 10 MB 非扫描 PDF 从 202 到可检索的 P95 不超过 10 分钟；1000 文档/10 万分块全量导入（含索引构建与校验）在 8 小时内完成，期间 AC-08 的失败率目标仍然成立；扫描件 OCR 时效单独报告。
- **AC-15**：WHEN 回答以流式输出，THE SYSTEM SHALL 在终止事件中携带最终校验结果（撤回状态、当前权限、严格模式引用）；校验失败时客户端撤回已显示内容且不写入会话历史；严格证据模式默认在校验通过后才输出正文；非严格模式在 AC-08 负载条件下首个正文 token 的 P95 不超过 5 秒。
<!-- design-authority:end -->

## 4. 配置模型与变更契约

建议新增 knowledge_bases、knowledge_base_members、knowledge_base_config_revisions，沿用现有 tenantId/corpusId 语义。凭据保存服务端引用，配置 JSON 不保存可返回浏览器的明文密钥。所有配置写入使用预期 revision，避免两个管理员互相覆盖。

| 配置块 | 字段与行为 |
| --- | --- |
| 基础与权限 | knowledgeBaseId/corpusId、名称、描述、工作区、成员授权、容量配额 |
| 解析与切分 | parserMode、OCR 开关、chunkMode、分隔符、chunkSizeChars、overlapChars、文本预处理规则（合并连续空白、去除 URL/邮箱，可分别开关）；父子模式提供 parent/child 独立参数和 source offsets；chunkMode 创建后不原地切换，切换需新建知识库或全量重建 |
| 元数据 | 内置字段（文件名、类型、上传时间、页码）与自定义字段 schema；文档级编辑；metadataFilter 只能引用已定义字段 |
| 索引 | embeddingProvider/model/revision/dimension、indexGeneration、配置指纹；变更触发重建 |
| 检索 | semantic/keyword/hybrid、denseCandidateK、lexicalCandidateK、fusion（rrf，或 weighted 的 semanticWeight/keywordWeight）、metadataFilter、rerank provider/model、rerankCandidateK、finalTopK |
| 阈值 | enabled、scoreStage、value；无模型重排时不能配置“重排相关性阈值”；混合模式不直接套用 cosine 阈值 |
| 回答 | answerModel、contextTokenBudget、maxOutputTokens、promptVersion、strictEvidence、partialAnswerPolicy、outputMode（stream/validated，严格证据默认 validated） |
| 治理 | queryRPM/TPM、并发、单文件上限、上传/解析预算、费用上限、检索记录（调试与线上请求，含配置修订）及文件/日志保留期；默认值由部署 profile 显式给出 |

| 契约 | Before | After | 消费者与一致性测试 |
| --- | --- | --- | --- |
| 主体与知识库范围 | 环境变量固定主体/corpus | 主体成员关系 + 知识库授权 | 所有 API、引用、缓存、Worker；权限矩阵及撤权测试 |
| 配置来源 | UI 请求 + 环境变量 + 路径内常量 | 服务端配置修订与受限调试覆盖 | Ask、search、preview、ingest、eval；同配置同执行路径 |
| 文档可见性 | 普通与发布两套变更机制 | 统一发布状态、撤回墓碑及查询时墓碑过滤 | PG/Milvus/ES/可选图谱/引用/缓存；迟到事件、回放和回滚测试 |
| 索引身份 | 文档级 collection/index | 知识库及模型版本的不可变代际（T08a 冻结） | 发布器、读取器、seal、reconcile、备份工具；跨代际污染及篡改测试 |
| 原文件入库 | Base64 + 同步准备后入队；单行 bytea | 流式接收 + 分块持久化 + 持久任务 | UI、BlobStore、任务 Worker、清理器、备份工具；进程崩溃、幂等和内存上限测试 |
| 用量 | 请求内 observer/评测采集 | observer + 持久账本及配额核销 | 在线/离线评测/后台任务/取消；多实例并发一致性测试 |
| 答案输出 | 统一路径整体 JSON；草稿流式仅普通路径 | 统一流式 + 终止校验事件；严格模式校验后输出 | ChatMessage、会话历史、评测采集；撤回竞态与客户端撤回测试 |
| 错误码 | 模式不支持、模型队列满均返回 503 | 按错误契约区分 404/422/429/503 | 所有 API 与前端错误处理；契约快照测试 |

## 5. 有序任务清单

风险：L1 文档/小改动，L2 局部可逆逻辑，L3 权限/异步并发/共享契约，L4 数据迁移、索引切换、删除及生产发布。除 T12a 评测集建设（不修改共享代码契约）作为并行轨外，共享目录和契约的变更按下表依赖串行推进，表格行序即执行顺序。T00 为核对后新增的止血任务；带 a 后缀的任务（T08a、T12a、T14a）是从同号任务前移出来的部分，先于原任务执行。下列未实施的“新增”文件名为预留：工作树现已有独立的 0029 引用迁移，因此 T05 起预留编号顺延至 0030 及之后；实际实施前重查空闲编号，不修改已发布迁移。

| 任务 | 目标与主要改动 | 文件集合 | 依赖 / 风险 | 完成证据 |
| --- | --- | --- | --- | --- |
| **T00 公开网关止血** | 先确认生产网关 `/rag-api/` 块是否仍有 `$dm_authed` 登录守卫；为 model-config、embedding-config 全部动作补 `manage-runtime` 能力校验；公开模式下将网关 Token 角色降为 viewer 或恢复登录守卫（产品取舍，由用户决定）；nginx 对管理路径 deny 作纵深防御 | src/app/api/model-config/route.ts；src/app/api/embedding-config/route.ts；deploy/songuu/patch-nginx.py、patch-nginx.test.py、apply-nginx.sh、refresh-rag-nginx-token.sh；对应 route/gateway tests | 无（不等待 T01）/ L3 | 匿名与 viewer 调用管理动作在任何模型调用前返回 401/403；生产网关状态记录；生产 nginx/env 变更单独授权；AC-01 |
| **T01 基线及失败测试** | 复现 CI 失败并附日志摘录或本地复现命令；固定 CI runner（不用 `ubuntu-latest`）、Node 版本和 test reporter，修补测试依赖边界；记录模型、硬件、数据量和基线，不放宽业务断言 | package.json；.github/workflows/deploy.yml；docs/reports/.diagnostics/run-normal-rag-regression.test.mjs；src/app/api/ask/durable-bounded-response-diagnostic.test.mjs；src/lib/rag/non-ui-type-boundaries.test.mjs | 无 / L2 | 失败用例由红转绿；类型检查、完整 test 和 build 日志；AC-13 |
| **T12a 评测集建设（并行轨）** | M0 起按 AC-10 的类型配比和期望处置建立人工审核数据集；复用 `goldEvidence.spans` 与 `expectedDisposition`；冻结语料快照，先产出 baseline 供 T09、T11 调参对照 | src/lib/rag/eval/experiment-contract.ts、feedback-regression.ts（复用，不改契约）；docs/reports/ 审核数据集与标注记录 | 经授权语料（第 9 节）/ L2；可与 T00–T11 并行 | 分类型计数、审核记录、baseline 原始结果；AC-10 |
| **T02 管理入口能力清单** | 建立全部 API 能力清单，补齐 T00 之外命中的管理/写入入口；公开问答与管理代理在网关层分离；按角色及 scope 检查服务端调用；本任务结束前冻结身份方案（第 9 节） | src/lib/security/request-context.ts；清单命中的管理 routes；deploy/songuu/patch-nginx.py；对应 route/security/gateway tests | T00、T01 / L3 | 能力清单全覆盖；无凭据/低权限请求不发生模型或写入调用，网关转发回归；身份方案决策记录；AC-01 |
| **T03 用户及知识库授权** | 按冻结的身份方案接入主体和服务端会话（优先 OIDC，无 OIDC 时以网关签名可信头过渡）；应急管理员路径仅内网可用并强制审计；浏览器写入防 CSRF；新增可撤销 API 凭据和知识库 ACL；共享服务凭据仅供受控后台使用 | 新增 src/lib/security/principal.ts、session.ts、knowledge-access.ts、src/app/api/auth/；扩展 request-context.ts、retrieval-scope.ts；新增 db/postgres/migrations/0027_workspace_knowledge_access.sql；对应 tests | T02 / L3 | 双工作区/双知识库权限矩阵、撤权、伪造 scope 与可信头、缓存/引用/回放隔离、未授权资源返回 404 测试；AC-02 |
| **T03a 依赖漏洞处置** | 处理本次生产依赖扫描剩余 high，先核对直接接收上传内容的 XLSX/DOCX 解析链，再核对模型/网络 SDK 可达性；采用可验证修复版本、移除确认未用依赖或记录有证据的不可适用结论，保留原解析/安全/发布断言 | package.json、pnpm-lock.yaml；src/lib/document-parser.ts、document-pipeline.ts 及解析安全 tests；相关 SDK 适配器 tests；本次实施报告 | T03 / L3 | 适用 high 的逐项关闭证据、解析/上传回归、生产依赖重新扫描、完整 test/tsc/build；扫描数量不代替实际可达性核对 |
| **T04 知识库配置与版本** | 定义配置 schema（含预处理规则、元数据字段、融合权重、输出模式）、draft/active 修订和 CAS 激活；区分立即生效与需重建项；旧全局配置导入默认知识库但不自动激活生产写入 | 新增 src/lib/knowledge/config-schema.ts、config-store.ts、config-resolver.ts；新增 src/app/api/knowledge-bases/；新增 db/postgres/migrations/0028_knowledge_config_revisions.sql；对应 tests | T03a / L3 | 配置组合、版本冲突、凭据脱敏与 active 解析测试；AC-03 |
| **T05 异步入库任务** | 原文件流式接收、分块持久化后再创建任务；任务采用 PostgreSQL 租约、重试、幂等和 fencing；解析/切分/Embedding 移到入队之后；按 AC-14 上调单文件上限；复用后半段发布队列 | src/app/api/documents/publications/route.ts；src/lib/documents/ingestion-job-store.ts、postgres-ingestion-job-store.ts、ingestion-upload.ts、ingestion-worker.ts、ingestion-authorization.ts、publication-upload-validation.ts；publication-asset-store.ts；src/components/documents/publication-client.ts、DocumentManagementWorkspace.tsx；scripts/ingestion-worker.mjs；db/postgres/migrations/0030_ingestion_jobs.sql；迁移/就绪与对应 tests | T04 / L3 | 进程杀停/租约失效/重复上传/不同内容冲突/未知提交/取消的故障注入；原件逐块写入与50MiB实际HTTP测试；AC-05、AC-14（时效与规模仍由T12实测） |
| **T06 解析切分与预览** | 配置驱动切分与文本预处理；预览与正式入库复用同一引擎；保存页码、标题、字符偏移、元数据和原文摘要；覆盖表格、扫描 PDF 失败与 OCR 状态；父子分块作为显式模式 | src/lib/document-pipeline.ts；src/lib/document-parser.ts；src/lib/pdf-parser.ts；src/lib/source-aligned-chunking.ts；新增 src/lib/documents/chunking-profile.ts、src/app/api/knowledge-bases/[corpusId]/preview/route.ts；对应 tests/fixtures | T05 / L3 | TXT/DOCX/PDF/表格代表样本，预览与最终分块同 hash，引用位置可回读；AC-03、AC-05、AC-09 |
| **T08a 索引布局原型与基准** | 在新命名空间实现共享不可变代际原型；测量全量构建、单篇增量入库、撤回墓碑过滤（已撤回 0%/10%）对查询 P95 和 time-to-searchable 的影响；对照 AC-08、AC-14 冻结布局，必要时修订为有界分片代际 | 新增 src/lib/documents/index-generation.ts（原型）、scripts/index-layout-bench.mjs；复用 src/lib/documents/milvus-publication-generation.ts、src/lib/elasticsearch/generation-index.ts；docs/reports/ 布局基准报告 | T06 / L3（仅新命名空间，不触碰现有索引） | 布局决策记录与基准原始数据；AC-08、AC-14 的预测值 |
| **T14a 最小备份与恢复** | 为 PostgreSQL（含原文件分块、权限与发布状态）、Milvus、Elasticsearch 建立一致性备份脚本；在隔离环境完成一次恢复，核验发布 head、ACL 与引用，作为 G2/G3 前置证据 | 新增 scripts/backup-rag-state.mjs、scripts/restore-rag-state.mjs；docs/deployment/ 备份恢复 runbook 初版 | T08a / L3 | 隔离恢复演练记录（耗时、数据核对、失败项）；AC-12 预演 |
| **T07 发布生命周期** | 按 T08a 冻结的布局接通统一发布下的停用、撤回、删除和重试；撤回墓碑提交优先，查询时墓碑过滤立即生效；持久清理任务处理索引、原件、PDF 资产及可选图谱；未知结果可核对 | src/app/api/documents/route.ts；src/lib/security/unified-publication-write-guard.ts；src/lib/documents/document-lifecycle.ts、document-lifecycle-runtime.ts、postgres-document-lifecycle-store.ts、document-visibility.ts、publication-control-cas.ts、publication-view.ts、publication-milvus-retirement.ts；新增 publication-lifecycle.ts、publication-cleanup-worker.ts；新增 db/postgres/migrations/0033_publication_lifecycle.sql；引用/缓存/生命周期 tests | T14a / L4 | 撤回期间查询、引用、迟到发布、Worker 崩溃、旧版本回放及回滚测试；AC-06、AC-07 |
| **T08 索引容量与迁移** | 按 T08a 冻结的布局实施：分页读取管理目录，查询不加载全库 chunk 白名单；实现新代际构建、完整性核对、CAS 切换和旧代际保留；复用现有重建模块 | src/lib/documents/publication-view.ts、publication-retrieval.ts、milvus-publication-generation.ts、publication-runtime-publisher*.ts、index-generation.ts；src/lib/elasticsearch/generation-index.ts、generation-seal.ts；src/lib/rag/embedding-index-rebuild.ts；新增 db/postgres/migrations/0037_publication_catalog.sql、0038_corpus_index_generations.sql；扩展 reconcile/migration 脚本及 tests | T07 / L4 | 新旧快照配对、模型维度/版本不匹配、权限与 seal 不变式、墓碑过滤、失败切换和规模基准；AC-07、AC-08 |
| **T09 统一检索执行** | Ask/调试/eval 共用授权配置解析；实现 dense/lexical 召回预算、融合、可选重排、按阶段阈值及过滤；上下文预算配置化；统一路径流式输出与终止校验事件；未接入能力（Agentic、图谱增强、PDF 视觉）返回 422，消除静默无效参数 | src/app/api/ask/route.ts、publication-runtime.ts、prepared-request.ts；src/app/api/document-search/route.ts；src/lib/documents/publication-search-runtime.ts、publication-retrieval.ts、document-search-contract.ts；src/lib/rag/retrieval/rerank-providers.ts、post-process.ts；src/lib/rag/core/context-composer.ts；src/lib/rag/eval/publication-eval-runtime.ts；对应 tests | T08 / L3 | 参数差分、排序与过滤、重排失败策略、三个入口相同配置执行一致性、流式终止事件测试；对照 T12a baseline；AC-03、AC-04、AC-15 |
| **T10 知识库控制台** | 在现有文档工作区增加知识库选择、权限、配置、切分预览、元数据编辑、任务进度、失败重试、撤回/删除状态、检索调试和检索记录；变更需重建时明确展示状态 | src/app/documents/page.tsx；src/app/document-search/page.tsx；src/components/documents/DocumentManagementWorkspace.tsx、DocumentSearchWorkspace.tsx、publication-client.ts；src/components/ParameterControls.tsx；src/app/page.tsx；新增 KnowledgeBaseSettings.tsx；对应 UI tests | T09 / L3 | 完整用户旅程和角色可见性测试；界面不显示未生效/不支持参数；配置身份初始化、未知写入和跨库隔离按L3验收；AC-02 至 AC-07 |
| **T11 证据及拒答策略** | 使用结构化 claim/source 映射及严格模式；校验来源实际进入上下文、编号/片段有效；最多一次有预算的格式修复，失败输出部分答案或拒答；严格模式校验通过后再输出，校验失败时客户端撤回已显示内容；语义支持由人工金标评测验证 | src/lib/rag/retrieval/ask-route-contract.ts、abstention-policy.ts；src/lib/rag/citations/document-citations.ts、publication-runtime.ts；src/app/api/ask/publication-runtime.ts；src/lib/rag/answer-processing.ts；src/components/ChatMessage.tsx 及对应 tests | T10 / L3 | 无依据、资料冲突、缺少比较一侧、短答案、恶意文档指令、撤回竞态和客户端撤回测试；对照 T12a baseline 的误拒率；AC-09、AC-10、AC-15 |
| **T13 用量与配额** | 为在线与后台调用加入统一预算预占/核销；费用事实持久化且幂等；工作区 RPM/TPM、存储、任务并发与费用上限跨实例一致；租约失效不提前释放仍在运行的计算额度；按错误契约区分 429 与 503 | src/lib/models/provider-admission.ts；src/lib/rag/core/provider-usage-observer.ts；新增 src/lib/usage/usage-ledger.ts、quota-store.ts、budget-reservation.ts；新增 usage_quotas 迁移（编号开工时冻结；0049已属连接器绑定）；模型及 Worker 调用适配器 tests | T11 / L3 | 双实例并发、取消、未知供应商用量、账本重放、预算超限和断连故障注入；AC-11 |
| **T12 真实质量及负载门禁** | 在含配额的候选上执行正式门禁：冻结模型/索引/配置；复用 live eval 对 T12a 数据集执行 baseline/candidate；新增查询、入库与流式首字负载 profile，记录质量、延迟、调用及成本 | src/lib/rag/eval/dataset.ts、gate.ts、metrics.ts、live-ask-target.ts；scripts/run-live-rag-eval.mjs；新增 scripts/run-rag-load.mjs；docs/reports/ 新报告 | T13 / L2 | 可复现的原始结果、失败样本、人工评分和负载曲线；AC-08、AC-10、AC-14、AC-15 |
| **T14 运行与恢复** | 在 T14a 基础上完善：Web/入库/索引 Worker 分开健康检查；配置队列积压、错误率、依赖和成本告警；完善一致性备份集与恢复步骤，恢复后重新核验权限、发布 head 和引用 | Dockerfile；docker-compose*.yml；src/app/api/health/route.ts；src/lib/observability.ts；scripts/verify-postgres-runtime.mjs；T14a 备份/恢复脚本；docs/deployment/ runbook；部署环境的告警/备份配置 | T12 / L4 | 隔离恢复演练、故障注入、RPO/RTO 测量和依赖中断恢复记录；AC-12 |
| **T15 发布候选与迁移演练** | 在 staging 完成配置回填、原文件/索引迁移与代际切换；新旧数据校验；准备灰度和回滚；生产执行作为独立授权步骤 | .github/workflows/deploy.yml；deploy/songuu/release-host.sh、post-release-gate.sh；scripts/publication-reconcile.mjs；docs/deployment/ 发布/回滚 runbook；本计划完成证据链接 | T14 / L4 | 发布清单、备份、迁移 dry-run、候选版本测试与恢复报告；AC-13 |

T12 排在 T13 之后，质量与负载 profile 只需在含配额的候选上正式运行一次；T09、T11 期间对照 T12a baseline 做调参验证，不作为正式门禁。T15 对最终候选运行完整门禁，前面的测试结果不能自动视为最终版本已通过。

迁移编号以已落地目录的最大版本顺延，表中未实施任务的编号是原规划占位，不覆盖已存在文件。RAGFlow 比较计划的并行增量已落地 0029（PDF 引用分块读取）与 0031（查询过滤配置激活），0030 由 T05 使用；后续生命周期/索引/配额迁移按实施时的目录分配。内置元数据过滤接入与验收见 [运行手册](../runbooks/metadata-filtering.md)，不代表自定义字段或人工质量门禁完成。

## 6. 测试与交付方法

1. 每个业务工作包先写能复现旧行为的失败测试，再实现最小改动并复审。文档计划本身不新增业务测试。
2. 最窄反馈环先运行对应 route/lib 的 node:test；权限、并发和迁移增加真实 PostgreSQL/检索服务集成与故障注入。
3. 沿用 test:rag-security、test:documents、test:rag-citations、test:model-selection、test:rag-eval-completion、test:postgres:integration、test:latency；新增套件纳入 pnpm test，不能只在开发者机器单独运行。
4. 阶段结束运行类型检查；最终候选运行 pnpm test、pnpm exec tsc --noEmit --incremental false、pnpm build 和约定的真实服务验收。mock/fixture 测试不能替代真实检索质量或容量结果。
5. 每项交付记录提交/工作树版本、配置摘要、语料快照、环境、原始结果、失败/跳过项和 AC 对应证据。代码改动依项目要求进行代码、安全及相关语言审查。
6. 不通过缩小断言、伪造引用、跳过失败用例或关闭隔离检查取得绿色结果。
7. T09、T11 的参数与策略调整须附 T12a baseline 对比，不以单个主观样例决定；评测集与语料快照变更需记录版本。

## 7. 高风险 gate 与回滚

| Gate | 前置证据 | 执行边界及回滚 |
| --- | --- | --- |
| G0 网关止血 | 生产网关 `$dm_authed` 守卫与 `RAG_SINGLE_TENANT_ROLE` 现状记录、管理路由鉴权测试 | 代码改动按常规发布；生产 nginx/env 变更另行授权。patch-nginx.py 写入前自动备份，回滚只用于修复网关故障，不恢复匿名 owner 能力 |
| G1 身份切换 | 冻结的身份方案（OIDC 或网关签名可信头）、管理权限矩阵、服务凭据测试、应急管理员路径审计 | 本地和 staging 可实施；生产身份切换另行授权。回滚保持管理入口封闭，不恢复公共 owner 注入 |
| G2 新 schema/索引 | T08a 布局基准、T14a 隔离恢复演练记录、迁移 dry-run、备份、版本兼容测试 | 迁移追加不原位破坏旧表；先 shadow 比较再切换。回滚到旧 active 代际时继续应用最新撤回、墓碑和 ACL |
| G3 物理清理 | 撤回与墓碑过滤已生效、清理清单、保留期、T14a 备份/恢复结果 | 先 dry-run；生产物理删除另行授权。清理完成后不能承诺仅切指针即可恢复，需按恢复程序处理 |
| G4 上线 | 最终候选全部 AC 证据、值守/告警和回滚方案 | 先受控工作区灰度；生产部署独立授权，失败回到兼容版本，保留已接收任务与撤回状态 |

用户已授权本地实现与测试，按任务范围继续推进。高风险生产动作在具体方案、dry-run 和恢复证据齐备后按相应 gate 执行；不会因待生产授权而中断无依赖的本地实施。

## 8. 后续多客户 SaaS 扩展

首版稳定后，再增加：多工作区自助开通、租户级资源池/配额、组织 SSO、客户 API 密钥管理、套餐计费和发票/支付接入。复用本计划的 tenant/corpus 作用域和用量账本。该阶段需单独确定商业模式；不能仅靠增加 tenant_id 字段或把共享 Token 换成 JWT 就声明完成多租户。

## 9. 实施前核实项与下一动作

- 生产网关状态（T00 前置）：`/rag-api/` 块是否仍有 `$dm_authed` 登录守卫，`RAG_SINGLE_TENANT_ROLE` 的实际取值；若已公开，在“降为 viewer（T03 前管理员无法经网关写入）”与“恢复登录守卫（公开问答暂停）”之间选择。
- 身份提供方：用户已确认先实现通用 OIDC、本地验收；生产提供方/回调/客户端参数暂不配置。生产代理与操作员恢复方式在 G1 验收，不自建密码系统。
- 部署 profile：CPU/GPU、模型提供商、存储容量、预期并发与成本预算；T01 固定，AC-08、AC-14、AC-15 的目标如需变化必须显式修订本计划。
- 文档范围：典型 PDF/扫描件/表格、敏感资料与允许的模型出口；T06、T12a、T12 使用经授权样本。
- 生产配置：当前网关的额外鉴权、备份、费用限额及告警是否已由外围服务提供，不能仅按代码缺少就假定线上没有。
- 历史迁移：普通路径资料、停用记录、图谱与发布模式的使用情况；先用现有 scripts/publication-migration-inventory.mjs 盘点，再确定迁移批次。
- revision 2 只修改本计划文档；没有执行产品实现、生产测试、数据库写入、提交或推送；未修改既有 Sprint 的活动指针。

**T00/T01/T02 本地基线、T03、T03a、T04、T05 及 T06 的状态见第 12 节。** 下一工作包为 T07 发布生命周期；生产 G0/G1/G2 保持独立。T12a 正式人工金标仍需经授权资料及审核。

## 10. 参考与计划自检

- [审查基线](https://github.com/songuu/rag-system/commit/1f799dfb711cb778dc73d16eb3377325eeee8176)
- [对应 CI](https://github.com/songuu/rag-system/actions/runs/42181797512)
- [Dify 知识库设置](https://docs.dify.ai/en/cloud/use-dify/knowledge/manage-knowledge/introduction)
- [Dify 切分配置](https://docs.dify.ai/en/cloud/use-dify/knowledge/create-knowledge/chunking-and-cleaning-text)
- [Dify 检索配置](https://docs.dify.ai/en/cloud/use-dify/knowledge/create-knowledge/setting-indexing-methods)
- [Dify 检索测试](https://docs.dify.ai/en/cloud/use-dify/knowledge/test-retrieval)

规划自检（revision 2）：无未替换占位符；AC 只在 Design Authority 定义（新增 AC-14、AC-15）；任务均有文件、依赖、风险和证据，表格行序即执行顺序，依赖无环；T12a 是唯一并行轨；第 2 节事实附代码位置，CI 失败计数待 T01 补证；单工作区与多租户 SaaS 范围分开；历史测量与拟议指标分开；高风险 gate 不阻止计划交付。revision 2 仍为建议稿，尚未冻结或进入执行阶段。

## 11. revision 2 变更记录

| 变更 | 原因 |
| --- | --- |
| 新增 T00 止血，不等待 T01 | 公开模式下匿名访客经网关注入获得 owner 能力；两个管理入口完全无鉴权，可直接消耗付费 Embedding 额度 |
| 拆出 T08a 布局原型，排在 T07 之前 | 生命周期清理依赖索引布局；原顺序会先在将被替换的“每文档索引”上实现 T07，再随 T08 返工 |
| 拆出 T14a 最小备份恢复，排在 T07 之前 | G2/G3 要求的备份/恢复证据原先到 T14 才产生，晚于两个 L4 任务 |
| 拆出 T12a 评测集，作为 M0 起的并行轨 | T09 重排开关与 T11 严格模式需要评测对照；200 条人工审核周期长 |
| T13 调到 T12 之前 | 正式质量/负载门禁只需在含配额的候选上运行一次 |
| 新增 AC-14 入库验收 | 原 AC 只覆盖查询；2 MB 上限没有上调目标，T08a 缺少入库侧对照指标 |
| 新增 AC-15 流式与终止校验 | 统一发布问答没有流式；最终校验拒绝与已输出内容冲突 |
| 修订 AC-10 | 原指标可靠多拒答过线；三类合计 50 条时每类约 17 条，单个样本即可翻转门禁 |
| 修订 AC-01、AC-02、AC-08 与错误契约 | 明确管理动作范围、不泄露资源存在性、墓碑过滤负载和 429/503 语义；现有实现把模式不支持与模型队列满都返回 503 |
| 第 1、3 节明确 Agentic、图谱增强和 PDF 视觉首版不接入统一问答 | 原“继续保留、独立验收”没有任务或 AC 承接，统一路径当前静默忽略这些选项 |
| 第 3、4 节新增原文件分块存储、答案输出决策及与 Dify 对照的配置项 | 现有 BlobStore 按单行 Buffer 写入；缺少文本预处理规则、加权融合、元数据管理和检索记录 |
| 补齐 T02、T05、T07、T09、T11 的文件集合，T01 增加固定 runner | 核对发现遗漏的现有调用点；CI 使用未固定的 `ubuntu-latest` |

## 12. revision 11 实施状态

本地代码范围经用户授权于 2026-11-09 启动，未改变 AC 语义。完整证据见 [首批实施记录](../reports/2026-11-09-rag-commercial-priority-implementation.md)。

2026-11-10 T03a 证据见 [依赖安全处置](../reports/2026-11-10-rag-dependency-security.md)，包含生产/开发图分开扫描、真实解析及 SDK 回归、最终完整门禁与剩余开发工具公告。

2026-11-10 T04 证据见 [知识库配置与版本验收](../reports/2026-11-10-rag-knowledge-config.md)。schema 包含后续配置契约，尚未接通的能力在激活时明确拒绝；历史资料首次激活和索引变更需要验证重建，未绕过 T08。V1 active Embedding 绑定实例当前获准源模型，控制台界面仍由 T10 承接。

2026-11-10 T05 证据见 [异步入库验收](../reports/2026-11-10-rag-asynchronous-ingestion.md) 与 [运行手册](../runbooks/asynchronous-ingestion.md)。统一上传使用独立原件分块表和任务接口，未重写其他模块共用的 legacy BlobStore；兼容发布 bytea 副本保留。50MiB 接收、幂等、租约恢复不等于正式容量或入库时效达标。

2026-11-10 T08a证据见[索引布局原型与基准](../reports/2026-11-10-rag-index-layout-prototype.md)。T07/T08按8分片及资源引用追踪设计；T14a仍先于生产生命周期实施。

2026-11-10 T06 证据见[解析切分与预览验收](../reports/2026-11-10-rag-document-preparation.md)与[运行手册](../runbooks/document-preparation.md)。默认TXT身份保持兼容，清洗不改变原件身份；没有把未部署的OCR当成可用能力。

| 任务 | 状态 | 完成与剩余边界 |
| --- | --- | --- |
| T00 | 本地代码及定向回归完成，生产 G0 待执行 | 管理鉴权、公共 viewer 网关、环境重载前只读检查已实现；线上只读探测超时，真实生产守卫与进程角色仍未知 |
| T01 | 本地完整基线及新增后最终回归完成 | Windows 真实句柄复现、8 次有界原子替换及异常原因保留、PDF 时间预算 fixture、Next 真实 compiler 追踪边界已修复；最终 pnpm test 退出 0（TAP 合计 2791 pass、77 skip、0 fail），tsc/build/postbuild 均退出 0。跳过项不算真实质量或容量验收 |
| T03 | 通用 OIDC 本地实现及验收完成 | SDK/会话/API 凭据、逐请求 ACL、CSRF、操作员审计、Ask 缓存隔离及旧 durable 关闭已实现；真实 PostgreSQL 6/6、HTTP/SDK/PG 3/3、浏览器六项通过，最终全量 test/tsc/build 通过，产物私有会话引用与禁止原始源码均为 0。生产参数未配置，接入仍按 G1 |
| T02 | 能力清单和本地防护完成 | 原 77 路由/136 方法历史快照；当前工作树含认证、预览、独立 OpenAI 兼容入口及 T04 配置路由，AST 统计 92 路由/160 方法，未列入清单的 route 为 0。模型管理和敏感 trace 收窄权限，未隔离 legacy 生产关闭 |
| T03a | 本地修复及完整门禁完成 | 生产依赖扫描全部等级为 0，完整图 critical/high=0、moderate=5/low=1（开发工具）。官方 SheetJS/解析链、模型及网络 SDK 修复，真实兼容回归 9/9；最终 pnpm test 为 2816 pass、77 skip、0 fail，tsc、全仓 lint、冻结锁安装、build/postbuild 通过，发布产物实际图片处理通过。未标记整个项目商用放行 |
| T04 | 本地实现及完整门禁完成 | 严格配置 schema、不可变修订、CAS、显式 legacy 草稿导入、逐请求冻结快照及入库 fence 已接通；真实 PostgreSQL/HTTP 4/4、OIDC HTTP/SDK/PG 3/3，最终全量 2954 pass、79 skip、0 fail；类型/lint/build/postbuild 通过。历史无准备身份资料与索引变化的激活返回 409，未实现验证重建、控制台、异步入库或生产迁移 |
| T05 | 本地实现及完整门禁完成 | 原件/job 原子持久化后202，50MiB raw分块、独立Worker、DBclock租约及有界重试/取消、当前ACL/模型策略和原子queue交接已实现；真实store2/2、HTTP2/2、最终进程杀停3/3，旧T04/T03真实兼容4/4+6/6+3/3。全量3067 pass、85 skip、0 fail，tsc/lint/build/postbuild通过。时效/并发/RSS未测，业务库迁移、生产发布与独立服务编排未执行 |
| T06 | 本地实现及完整门禁完成 | 统一预览/上传/Worker接通真实格式来源、文本清洗/数值映射、自定义分隔符与显式父子块；模型前容量/preview hash校验、扫描件OCR状态、选区回投影及同父证据去重。真实配置/HTTP4/4、auth6/6+3/3、入库2/2+2/2+3/3；全量3193 pass/87 skip/0 fail，tsc/lint/build/postbuild通过。131份manifest、privateRefs/rawSource为0；OCR/真实Docling/质量/正式规模未验收 |
| T08a | 本地原型、结构基准及布局方向冻结 | 1k文档/100k块/768维，800查询并发10无失败/撤回泄漏/不足；8分片增量重写12300块/9.66秒，对照100000块/47.60秒。冻结8分片为T07/T08基线，最大分片13500块；48对已建/计划资源独立核对全不存在。原型productionCapable=false；正式seal、index Finished证明、模型与30分钟负载由T08/T12承接，不把短时结构P95当AC通过；累计全量3228 pass/88 skip/0 fail，tsc/lint/build/postbuild通过 |
| T14a | 本地最小备份与隔离恢复及完整门禁完成 | 固定PG快照、原件/权限/head/历史与完整双索引逻辑备份，AES-GCM及外部密钥引用；新空owner-only库与新物理资源恢复，42单元+1 opt-in skip、真实演练1/1。49表/2序列摘要、原件5块/1MiB、ACL/撤回/当前gen2与保留gen1/引用/加密凭据核验通过，恢复19.07秒；14对任务资源独立核验不存在。全量3270 pass/89 skip/0 fail，类型/lint/build/postbuild通过。隔离结果不激活生产，正式RPO/RTO、历史opaque引用、共享根/Neo4j适配未验收 |
| T07 | 本轮HTTP/重新启用/引用证明及完整门禁完成，物理清理待续 | 0034队列epoch/原子新代际重新启用、0035共享引用/reader与backup pin/GC fence、0036公开UUID隔离和HTTP授权已实现；当前ACL/config/model复核、旧worker/handoff、unknown回查、双连接竞争均有实库证据。真实HTTP/PG三类+旧首片兼容、真实Milvus/ES闭环、64项清单/36迁移/4对资源备份隔离恢复通过。最终全量3351pass/93环境skip/0fail/0cancel，类型/lint/build/postbuild通过，133manifest/privateRefs与raw均0。原件/PDF/图谱最终清理、物理consumer、管理UI未完成，生产未改动 |
| T08 | 0037–0048及T08-5b本地完整验收完成 | 八分片只读召回与Ask/search/eval/引用、root/resource CAS、reader/backup pin及混合物理归档已接通。1657项/4f59同版完整4252pass/127环境skip/0fail/cancel、类型/lint/build/postbuild、PG38/38、认证SDK37断言、正式small和50000逐条fsync全部通过。真实100000当前行、四根、252资源/828000实际provider行加密备份与新quarantine完整恢复通过，原四小时预算不变，最终十项审计全部通过。corpusV2LocalArchiveVerified:true；线上仍document，正式质量/负载SLO、生产激活及最终物理清理未完成。见[本片验收](../reports/2026-11-20-rag-corpus-backup-v2.md) |
| T09 | T09a/b/c本地执行及完整验收完成；真实模型/质量待续 | 三入口的配置/预算/过滤/重排一致性、流终态与取消组合通过，修复终态ID及buffer/cleanup取消窗口。1661项/2587252d同版完整4364pass/127环境skip/0fail/cancel，类型/lint/build/postbuild、48迁移/133NFT/64操作员模块排除、258定向中257pass及三类最终复审通过。首轮一次本地连接失败留档，同源码完整重跑通过；默认云端缺少可信revision仍拒绝，不作真实云端、质量SLO或商用放行。见[T09c记录](../reports/2026-11-30-rag-entry-stream-conformance.md) |
| T10 | T10a/b/c/d 全部本地完成并通过同源五项门禁 | T10d2b 及整体 T10 已在同一静止工作树上完成五项门禁（全量 5252 项：5122 通过 / 130 环境跳过 / 0 失败 / 0 取消；tsc/eslint/build/postbuild/post-tsc 全退出 0；135 manifests、privateReferences=0、standaloneRaw=0），见 revision 41 |
| T11 | 本地实现及回归完成（严格证据、单次预算修复与流式草稿撤回） | 新增 `src/lib/rag/citations/strict-evidence-policy.ts` 并接入 `publication-runtime.ts`、`ask-progress-client.ts`、`page.tsx` 与 `config-schema.ts`；覆盖无依据短答案、单次预算修复、部分回答/拒答、资料冲突并列、恶意文档指令拒答、撤回竞态与流式草稿撤回不落历史；43/43 组合回归与 64/64 客户端回归通过 |
| T13 | 本地实现、0056 迁移与回归完成 | 新增 `db/postgres/migrations/0056_usage_quotas_and_ledger.sql` 与 `src/lib/usage/{usage-ledger,quota-store,budget-reservation}.ts`；支持双实例并发、RPM/TPM/存储/费用上限、租约过期不误释运行中计算额度、未知/取消账本分离与 429/503 错误区分；隔离 PG 17 实测通过且 5/5 单元测试通过 |
| T12 | 评测评估器与负载压测工具链落地；正式人工金标与 30 分钟容量门禁待外部语料/硬件 | 新增 `src/lib/rag/eval/commercial-gate-evaluator.ts` 与 `scripts/run-rag-load.mjs`（Wilson 95% 置信区间、AC-08/AC-10/AC-14/AC-15 严格门禁）；本地 dry-run 与单测通过，`humanGoldVerified=false` 不冒充人工金标 |
| T14 | 分离健康检查、告警规则、恢复 SLO 与运维手册完成 | 扩展 `src/app/api/health/route.ts` 支持 `?component=web|ingestion-worker|search-index-worker|graph-control-worker`；新增 `src/lib/ops/service-health-and-alerts.ts` 与 [运维告警手册](../deployment/commercial-operations-and-alerts.md)；单元与路由测试全部通过 |
| T15 | 本地候选核验器与 staging 迁移/回滚手册完成；生产 G0–G4 保持独立门禁 | 新增 `scripts/verify-release-candidate.mjs` 与 [staging 迁移回滚手册](../deployment/staging-migration-and-rollback-runbook.md)；57 份迁移在隔离 PG 17 实测首跑/幂等重放与 PUBLIC 回收通过，`localCandidateReady=true`、`productionReleaseAuthorized=false` |
| T12a | 待外部授权语料与人工审核 | 保持严格纪律，未将合成样本或模型自评冒充为 200+ 条人工金标 |

2026-11-10 T14a 证据见[最小备份与隔离恢复验收](../reports/2026-11-10-rag-backup-recovery.md)与[备份恢复手册](../deployment/rag-backup-restore.md)。此为 AC-12 预演；尚未配置周期、异地副本或 WAL/PITR，恢复未自动重授权或重新封印。T07 可继续本地实施，T08 共享布局切换前须扩展备份适配器并重做演练；生产 G2/G3 仍保留独立 gate。

2026-11-10 T07 首片见[实现计划](2026-11-10-rag-publication-lifecycle-foundation.md)与[验收记录](../reports/2026-11-10-rag-publication-lifecycle-foundation.md)。共享目录新增独立0032后，本任务迁移顺延0033；本轮T07后续占用0034–0036，T08分页目录/共享协议预留0037/0038，T13后移0039。本轮后续已完成runtime schema/readiness、完整迁移打包和最小角色授权；引用证明不足时不开放物理清理。

本轮所有生产变更继续遵循 G0–G4。未实施提交、推送、生产环境写入或其他 Sprint 指针变更。


2026-11-10 T07后续实现见[HTTP、重新启用与引用证明](2026-11-10-rag-publication-lifecycle-http.md)：HTTP授权/当前ACL、独立新generation重新启用、共享资源注册/reader与backup pin、私有引用证明及runtime0036已接通。最终完整门禁与恢复兼容验收已通过；尚未开放物理清理consumer或原件/PDF/图谱最终清理。现进入T08实施准备，分页目录与共享协议迁移预留0037/0038，T13后移0039，现有128文档读取边界在T08替换前仍保留。

T08接续见[共享索引代际实施计划](2026-11-10-rag-corpus-index-generations.md)。本轮未把共享布局、生产激活或物理清理标记完成。

revision 19（2026-11-11）记录T08-2e/0042可信双seal与writer drainage本地验收；完整门禁及真实认证/故障、带数据隔离恢复均通过。T13迁移当前预留0043，后续新增迁移落盘时继续顺延；未将整个T08、商用质量/规模或生产放行标记完成。

revision 20（2026-11-11）完成T08-2f私有root/resource CAS与共享reader/pin本地完整验收，接口见[0043合同](2026-11-11-rag-corpus-root-cas.md)。并行源码稳定后，真实PG/SDK/隔离恢复、同一源码完整门禁及最终审计均通过，退出门禁已关闭。T13预留顺延0044；下一片为当前墓碑与有界候选点查，T08整体未完成，线上document布局不切换。

revision 21（2026-11-11）实施T08-4a私有当前墓碑与有界候选点查，合同见[0044计划](2026-11-11-rag-corpus-candidate-read.md)。新增迁移0044已落盘，T13预留顺延0045；独立candidate reader保持旧reader四入口不变，先验SQL/TS/权限，再做真实PG/SDK/恢复及完整门禁。本片和T08整体尚未完成，线上shared继续关闭。

revision 22（2026-11-11）完成T08-4a/0044当前墓碑与有界canonical候选读取本地完整验收，见[0044合同](2026-11-11-rag-corpus-candidate-read.md)与[验收记录](../reports/2026-11-11-rag-corpus-candidate-read.md)。PG/恢复27/27、认证SDK1/1及32项断言、同一1534文件完整门禁3736pass/114环境skip/0fail/0cancel与产物审计均通过。T13继续预留0045；下一片T08-4b共享检索adapter和metadata前召回，后续T08-5物理backup v2。T08整体、商用规模/质量与生产放行仍未完成，线上document布局不切换。

revision 23（2026-11-20）完成T08-4b1/0045精确canonical metadata前过滤本地完整验收，见[0045合同](2026-11-11-rag-corpus-metadata-prefilter.md)与[验收记录](../reports/2026-11-11-rag-corpus-metadata-prefilter.md)。30/30真实PG/清理矩阵、17表/67函数/七角色quarantine恢复、认证SDK1/1及42项断言通过；同一1549文件快照完整3782pass/117环境skip/0fail/0cancel及类型/lint/build/postbuild、45迁移和产物审计通过，退出门禁关闭。T13预留顺延0046；T08-4b2完整共享检索adapter及T08-5物理backup v2继续待办，T08整体、正式质量/规模与生产放行未完成，线上document布局不切换。

2026-11-20 开始T08-4b2，冻结[共享只读查询合同](2026-11-20-rag-corpus-query.md)。0046资源证明已落盘，T13当前预留顺延0047。七入口query reader隔离PG初验、17表/68函数/八角色metadata quarantine恢复初验通过；八分片召回、readonly SDK、Ask/search/eval与citation仍在组合验收，尚未关闭本片退出门禁。

revision 24（2026-11-20）完成T08-4b2/0046本地完整验收，见[0046合同](2026-11-20-rag-corpus-query.md)、[运行手册](../runbooks/corpus-query.md)及[验收报告](../reports/2026-11-20-rag-corpus-query.md)。生产只读凭据验证代码、八分片召回、Ask/search/eval/引用接入与长期reader增量seal均通过实库/认证SDK组合；同一1587文件完整门禁、31/31 PG矩阵、17表/68函数/八角色恢复、37项SDK断言与产物审计全部通过，finalAccepted:true。独立复审问题均关闭；Windows清理、SDK就绪地址与有界取消测试修复保留真实失败断言，隔离Milvus一次启动超时的失败与清理证据保留。T13继续预留0047；下一片T08-5根感知物理backup v2，T08整体、正式质量/规模和生产放行仍未完成，document默认不切换。

2026-11-20 开始T08-5a，[冻结合同](2026-11-20-rag-corpus-backup-pins.md)先交付根感知清单/managed backup pin与v1共享覆盖拒绝。0047已落盘，T13当前预留0048；后续5b分批加密归档和新物理资源恢复尚未实现，本片未完成最终门禁。

revision 25（2026-11-20）完成T08-5a/0047本地完整验收，见[合同](2026-11-20-rag-corpus-backup-pins.md)、[运行手册](../runbooks/corpus-backup-pins.md)与[验收报告](../reports/2026-11-20-rag-corpus-backup-pins.md)。v1不再把含共享副作用的来源/旧归档标为完整；完整active+retained清单去重并持secret pin，旧释放路径不绕过，unknown不自动解除。36/36真实PG、18表/78函数/九角色metadata恢复、37项认证SDK兼容和同一1603文件完整3918pass/124环境skip/0fail/0cancel、类型/lint/build/postbuild及产物审计全部通过，finalAccepted:true。独立复审关闭授权链升级阻塞、锁序及索引问题。T13预留0048；下一片5b处理流式物理归档/恢复及规模，本片不代表T08-5整体、物理备份完成或商用放行。

revision 26（2026-11-22）继续T08-5b流式物理归档/隔离恢复，[合同](2026-11-20-rag-corpus-backup-v2.md)及[验收记录](../reports/2026-11-20-rag-corpus-backup-v2.md)仍未关闭。早期同版全量、PG、查询SDK及正式small通过；真实100000块源在初始构建请求失败，独立PG探针证实原30秒预算的57014 statement timeout。追加0048_corpus_snapshot_manifest_cache.sql仅将每块重复解析provider manifest改为每文档一次，保留原校验、权限和预算；旧47迁移字节不变，T13预留顺延0049。当前仍需升级等价性/权限回归、100k实测、重新同源完整门禁及规模归档恢复，不能计为T08-5或商用放行。

revision 27（2026-11-26）关闭T08-5b/0048本地实现与完整验收，见[冻结合同](2026-11-20-rag-corpus-backup-v2.md)、[验收报告](../reports/2026-11-20-rag-corpus-backup-v2.md)及[完成凭据](../../.codex-tmp/t08-b5b-4f59-final-confirmation.json)。同一1657项/4f59源码的完整五项、PG38、认证SDK37断言、small、50000逐条fsync与十万行正式规模均通过，十项最终审计全真；正式备份/隔离恢复覆盖252资源/828000实际行，原预算与安全屏障不变。此前超时与环境中断保留为历史失败，未以诊断替代正式验收。T13继续预留0049；接续T09统一授权检索执行。T12a人工审核、正式质量/负载SLO、T14/T15及生产放行仍待办，线上document默认不切换，未授权物理删除。

revision 28（2026-11-26）完成T09a本地参数一致性及必要切分热点修复，见[实施计划](2026-11-26-rag-unified-retrieval-execution.md)与[验收记录](../reports/2026-11-26-rag-unified-retrieval-execution.md)。六文件新源码2c802439完整五项、70定向、严格产物与三类复审全部通过；原三轮超时失败及修复红测保留。接续T09b可信重排身份，T09c及T12a人工质量/正式负载仍待办；未扩大成整个T09、商用SLO或生产放行。

revision 29（2026-11-30）完成T09b本地可信重排身份，见[合同](2026-11-30-rag-trusted-rerank-identity.md)、[验收记录](../reports/2026-11-30-rag-trusted-rerank-identity.md)与[完成凭据](../../.codex-tmp/t09b-final-confirmation.json)。1659项/2309720e同版完整五项、99定向、严格产物、源码一致性及三类复审全部通过；保留原预算、失败红测与T09a文档原字节。T13仍预留0049；接续T09c三入口/流终态组合。默认云适配器缺少可信revision仍拒绝，真实云端身份、T12a人工质量、正式负载SLO及T14/T15/生产放行继续待办。

revision 30（2026-11-30）完成T09c三入口与流终态本地完整验收，见[合同](2026-11-30-rag-entry-stream-conformance.md)、[报告](../reports/2026-11-30-rag-entry-stream-conformance.md)及[完成凭据](../../.codex-tmp/t09c-final-confirmation.json)。1661项/2587252d同版原完整五项、严格产物、源码一致性及三类最终复审通过；终态身份和两种取消窗口有真实失败测试与修复，原本地连接失败及未复现诊断保留。T09本地执行轨完成，接续[T10a配置控制台](2026-11-30-rag-knowledge-console.md)实施准备；T13继续预留0049，真实云端身份、T12a人工质量、正式负载及T14/T15/生产放行仍待办。

revision 31（2026-11-30）完成T10a配置初始化、保存与激活本地切片，见[合同](2026-11-30-rag-knowledge-settings-contract.md)、[报告](../reports/2026-11-30-rag-knowledge-settings-console.md)和[完成凭据](../../.codex-tmp/t10a-final-confirmation.json)。1674项/88a9ab1c同版原完整五门禁通过，4545项/4418通过/127跳过/0失败，8项Chrome旅程、三类最终复审及48迁移/133清单严格产物检查通过。初始化保留reindex、CSRF、CAS与真实模型身份校验，不创建模型alias；修复同步端口迟到预算、schema暂空写锁及旧上传夹具导入兼容，首次失败和原证据均保留。配置身份及跨库操作风险明确为L3，T10整体继续进行；T10b已核对现有接口，先隔离授权scope与本地任务，再推进取消/撤回状态，不开放物理删除。T13预留0049、真实云端身份、T12质量、正式负载和生产放行边界保持。

revision 32（2026-11-30）完成T10b1授权选库与状态隔离本地切片，见[合同](2026-11-30-rag-knowledge-workspace-scope-contract.md)、[报告](../reports/2026-11-30-rag-knowledge-workspace-isolation.md)和[完成凭据](../../.codex-tmp/t10b1-final-confirmation.json)。1684项/2a948486同版原完整五门禁通过，4608项/4481通过/127跳过/0失败，12项严格Chrome、三类v4复审及48迁移/133清单产物审计通过。账号/库issued传输、可选身份一致性前提、v3缓存及未知写入围栏已接入；修复请求快照、目录错误回显、生效搜索参数、固定实例恢复、只读兼容控件和同文件重选。历史失败/中断及T10a的129个证据pin均保留可重建。后续T10b2仅做接口核对及具体计划，T10b3/T10c待办；T13预留0049、原生服务、人工质量、正式负载与生产放行边界保持。

revision 33（2026-11-30）完成T10b2任务详情与取消本地切片，见[合同](2026-11-30-rag-ingestion-task-contract.md)、[报告](../reports/2026-11-30-rag-ingestion-task-console.md)及[完成凭据](../../.codex-tmp/t10b2-final-confirmation.json)。1693项/d26ed899同版原五门禁、4654项/4527通过/127跳过/0失败、9组Chrome与三类v2复审通过；48迁移/133清单、私有及运维引用与原始源码泄漏0。修复后台读取作废可见快照及最后任务中止轮询后loading不释放。首次全量的已有12ms计时下界失败、隔离通过与同版完整重跑全部保留，未改测试。T10b1的202个历史pin及T10a的129个pin可重建。T10b3仅准备，T10c、T13预留0049、原生服务、人工质量、正式负载和生产放行边界保持。

revision 34（2026-11-30）完成T10b3及T10b本地执行范围，见[合同](2026-11-30-rag-document-lifecycle-contract.md)、[报告](../reports/2026-11-30-rag-document-lifecycle-console.md)和[完成凭据](../../.codex-tmp/t10b3-final-confirmation.json)。1706项/8693bcc8同源原五门禁、4720项/4593通过/127跳过/0失败、三类v5与Chrome9通过。严格审计源/包49迁移全部SHA、旧48不变、133清单及私有/运维/raw泄漏0；历史审计器保留，数量适配及负例单列。修复写入期间旧head凭证、枚举数组误判终态、capability/目录错误卸载未知保护；Chrome前3轮及并行漂移历史保留。连接器0049为外归属，未在本片执行迁移；T13不再预留已占用0049，具体编号开工重新冻结。T10c仅准备；真实质量、正式负载、原生服务和生产放行仍待办。

revision 35（2026-11-30）完成T10c1只读检索调试快照本地切片，见[合同](2026-11-30-rag-search-debug-snapshot-contract.md)、[报告](../reports/2026-11-30-rag-search-debug-snapshot.md)和[完成凭据](../../.codex-tmp/t10c1-final-confirmation.json)。1715项/49eeb4ee同源原五门禁、4776项/4649通过/127跳过/0失败、69定向、6组Chrome及三类v2通过。快照仅安全标量，不留查询/片段/候选身份/凭据；unknown与0分开，GET/POST完整配置身份不匹配拒绝，30秒/1MiB有界、显式取消与跨scope迟到隔离。49迁移源/包逐SHA与133清单严格审计通过、私有/运维/raw引用0，原历史审计器不改。T10b3的180项历史pin经预像可重建。接续T10c2真实Next/RSC和完整角色旅程准备；整体T10、质量、负载、原生服务和生产放行未完成。

revision 36（2026-11-30）完成T10c2真实Next与完整角色旅程本地验收，见[合同](2026-11-30-rag-next-role-journeys-contract.md)、[报告](../reports/2026-11-30-rag-next-role-journeys.md)及[完成凭据](../../.codex-tmp/t10c2-final-confirmation.json)。1724项/2e768f1e同源原五门禁、4817项/4690通过/127跳过/0失败/0取消、40项模块守卫、真实Next/Chrome10组/70次RSC、PG6组及三类最终复审通过。50迁移源/包逐SHA保持，私有/运维/raw引用0。原CDN依赖改为固定FA6.0.0本地CSS/字体，字体实际加载且浏览器外部origin为0。T10c1的141项证据经预像保持可重建，失败/取消日志均保留；所有本片自有服务已关闭。T10c本地范围完成，整体T10退出条件先逐项核对后进入T11；原任务重试、持久检索记录、原生索引、T12a质量、正式负载及生产放行均未因本片自动完成。

revision 37（2026-12-01）完成T10d1a安全失败恢复服务端本地验收，见[报告](../reports/2026-12-01-rag-ingestion-retry-server.md)及[完成收据](../../.codex-tmp/t10d1a-final-confirmation.json)。1733项/828e233e同源原五门禁，4893项/4765通过/128条件跳过/0失败/0取消；真实受限PG/HTTP/worker19组/22项、三类最终复审及SQL专项通过。新0051关联回执及源有界复制不重开原failed任务；旧50迁移逐SHA保持，严格源/包51迁移和133清单审计通过。首次夹具配置失败、Docker不可用及165秒主动中止回归均保留，不冒充通过；T10c2的313项证据与T10c1的141项历史证据可重建。下一片T10d1b先做恢复UI，T10d2记录、整体T10、T11、质量/负载和生产放行继续待办；无生产变更、物理删除、提交或推送。

revision 38（2026-12-01）完成T10d1b及T10d1安全人工恢复的本地快照验收。1757项/93791e21同源原五门禁；5020项/4891通过/129条件跳过/0失败/0取消，真实PG/HTTP20组/23项、Chrome8组及3截图、52迁移/133清单严格审计通过。双标签旧快照重复POST与PG Date毫秒丢失均经红绿测试修复；源码漂移和60秒合成编译超时轮未计通过。冻结时连接器仍在编辑，仅接受本片收据绑定的精确字节，不宣称19项外部改动已独立验收或停止编辑。D1a的209项及C2/C1的313/141项历史证据保留。下一片T10d2a；整体T10、T11、人工质量/正式负载和生产放行待续，无生产变更、物理删除、提交或推送。

revision 39（2026-12-01）完成 T10d2a 安全记录与 search 入口本地快照验收。1785 项/1a84cf14 同源原五门禁；5137 项/5007 通过/130 条件跳过/0失败取消；真实受限PG/HTTP10组11项、Chrome7组3截图、53迁移/134清单严格审计通过。旧52迁移原字节保持；1个外部连接器测试只绑定兼容快照，不宣称其功能独立验收或停止编辑。原始失败、395项前置证据与精确预像保留。下一片 T10d2b；T10d2、整体 T10、T11、质量/负载和生产放行待续。见[完成报告](../reports/2026-12-01-rag-retrieval-records.md)。无生产变更、物理删除、提交或推送。

revision 40（2026-12-01）推进 T10d2b：实现 v2 三入口终态、可信 eval 运行绑定、0054 增量 schema 与入口显示。定向与独立复审、原生记录 PG 11 项、真实 Ask/search/eval PG/HTTP 11 项、实际生产 Next after 6 组及 Chrome 8 组预验通过；原 53 迁移不变。一次 `pnpm test` 为 5181 项/5051通过/130条件跳过/0失败取消，类型/lint 和独立构建通过；该轮源码漂移且构建锁冲突，不能拼接为同源完整门禁。用户确认 publication-sandbox 仍在编辑，本片和整体 T10 不勾选完成，不进入 T11。见[进度报告](../reports/2026-12-01-rag-retrieval-records-entrypoints-progress.md)。

revision 42（2026-12-08）完成第二轮端到端运行时接线与隔离 PostgreSQL 17 实库并发/恢复演练，并在静止源码上再次通过全部五项全仓门禁：
- **运行时接线补齐**：
  - `T13` 新增 `src/lib/usage/runtime-budget.ts` 并接入 `src/app/api/ask/route.ts`、`src/app/api/ask/publication-runtime.ts` 与 `src/lib/documents/ingestion-worker.ts`，在 `RAG_USAGE_QUOTA_MODE=active` 下执行跨实例工作区预算预占与 `provider-usage-observer` 用量核销；`QuotaExceededError` 返回 HTTP `429 + Retry-After`，与 `ProviderAdmissionError`（`503 + Retry-After: 3`）明确区分；无事务库连接时 fail-closed `503`。
  - `T11` 在 `src/lib/indexeddb.ts` 新增白名单标量投影 `projectMessageValidation`，并在 `src/app/page.tsx` 与 `src/components/ChatMessage.tsx` 接入 `repaired / partial / abstained / retracted` 可访问 `role="status"` 披露；未通过校验的草稿不写入会话历史与 IndexedDB。
  - `G2` 新增 `src/lib/source-retrieval/postgres-source-authority-store.ts`，针对 `0057_source_only_authority.sql` 全部 8 张表实现真实 PostgreSQL 事务适配器。
- **隔离 PostgreSQL 17 实库并发与恢复演练**（`RAG_COMMERCIAL_PG_DRILL=1 pnpm test:commercial-pg-drill`，**6/6 通过**，演练后临时容器自动销毁）：
  - 应用全部 57 项迁移至 `0057`（首跑 `applied=57/skipped=0`，重放 `applied=0/skipped=57`），独立验证未授权 `PUBLIC` 探测角色对 `0055–0057` 全部 14 张新表返回 `42501`，受限应用角色无法 `DELETE` 不可变账本/历史/回执表。
  - 实测 `0055`（PostgreSQL CHECK 约束、未验证 ACL 拒绝、CAS 推进、`no_longer_visible` 零自动删除、unknown 项阻止推进）、`0056`（**双独立连接并发抢占 `max_concurrent_jobs=1` 单胜 + 429**、租约过期 `expired_still_running` 保持占位、账本幂等重放与 409 冲突、未知费用 `actual_cost_micro_usd = NULL`、月度费用/存储上限）及 `0057`（`sha256(source_bytes)` 数据库约束、CAS 替换/撤回即时失效路由依赖、非可执行 `delete_intent` 保留版本、actor 绑定探索轮次 CAS）。
  - 执行 57 迁移完整 `pg_dump --format=custom` → 隔离空库 `pg_restore` 演练（实测 **RTO `567ms`**），核验 57 项迁移、`0055` checkpoint、`0056` 账本及 `0057` 已撤回状态在恢复后保持一致。
- **全仓同源五门禁再次全绿**：`tsc` 退出 0、`pnpm lint` 退出 0（0 errors）、`pnpm test` 退出 0（**5261 项：5130 通过 / 131 环境跳过 / 0 失败 / 0 取消**，上一轮瞬态 Windows loopback 抖动的 `webdav-preparation.test.mjs` 单独 17/17 及同源全量均通过）、`pnpm build` + `postbuild` 退出 0（`manifests=135, privateReferences=0, standaloneRaw=0`）、构建后 `tsc` 退出 0。
- **发布候选审计**：`node scripts/verify-release-candidate.mjs` 返回 `migrationCount: 57, latestMigrationVersion: "0057", localCandidateReady: true, productionReleaseAuthorized: false, blockers: []`。外部人工金标语料（`T12a`）、正式 30 分钟容量压测（`T12`）与生产 `G0–G4` 审批门禁保持不变。

revision 43（2026-12-09）完成深度对抗审计并修复 5 项实质运行时/安全/度量缺陷，再次通过同源全仓五门禁：
1. **Ask 实测用量捕获缺陷**：`publication-runtime.ts` 原先在返回 `Response` 前调用 `readAskProviderUsage(response)`（恒为 `undefined`，导致在线 Ask 账本恒记 `unknown`）。现已在 `provider-usage-observer.ts` 导出只读快照 `peekCurrentAskProviderUsage()` 并接入 `executePublishedAsk`，新增单测证实 `captureAskProviderUsage` 作用域内准确核销 `measured` token 与费用。
2. **`progressive-source` 鉴权顺序与安全头**：将 `resolveRagSecurityContext` 前置到 `readJsonObjectWithLimit` 之前，确保未登录/越权请求在零 body 读取（`bodyReads === 0`）下返回 `401/403`，捕获 `RequestValidationError` 返回准确 `400/413`，并为所有错误响应补齐 `cache-control: no-store`。
3. **压测工具禁止编造分阶段延迟**：移除 `scripts/run-rag-load.mjs` 中未测量时用 `elapsed * 0.3 / 0.5` 估算 `retrievalMs/ttftMs` 的行为；改为优先读取真实 `Server-Timing` / `retrievalDetails.searchTime`，未测量保持 `null` 并由 `commercial-gate-evaluator.ts` 显式阻断（`retrieval_p95_unmeasured` / `ttft_p95_unmeasured`）。
4. **`health` 全分支组件标识与 `0055–0057` 最小权限角色助手**：在 `src/app/api/health/route.ts` 全部返回分支补齐 `component` 字段；在 `scripts/migrate-postgres.mjs` 的 `grantDirectReadonlyRole` 中显式撤销 `0055–0057` 全部 14 张表权限，并新增显式最小权限助手 `grantConnectorSyncRole` / `grantUsageQuotaRole` / `grantSourceAuthorityRole`（不可变历史/账本/回执表仅授 `SELECT, INSERT`）。
5. **全仓一致性与同源五门禁**：96/96 API 路由全部覆盖于能力清单；29 个新增/修改文件定向 ESLint 0 error / 0 warning；`tsc`、`pnpm lint`、`pnpm test`（**5266 项：5135 通过 / 131 环境跳过 / 0 失败 / 0 取消**；保留上一轮既有 `provider-usage-observer.test.mjs` Windows 12ms 计时器下界抖动记录且未放宽断言）、`pnpm build` + `postbuild`（`manifests=135, privateReferences=0, standaloneRaw=0`）与构建后 `tsc` 全部退出 `0`。注：本机重启后 Docker Desktop 守护进程尚未启动，故本轮未重跑容器化 PG 演练，上一轮 6/6 实库演练记录保留且测试脚本已补齐错误脱敏与真实授权助手调用。
