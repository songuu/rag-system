---
type: implementation-plan
status: in-progress
revision: 3
created: 2026-11-09
updated: 2026-11-09
baseline_commit: 1f799dfb711cb778dc73d16eb3377325eeee8176
scope: commercial-rag
---

# RAG 商用化实施计划

本计划由“检查商用问题，配置参考 Dify，侧重 RAG”及“先给出具体实现计划”的请求形成。2026-11-09 用户授权按计划实施，revision 3 开始执行 T00/T01/T02 的本地代码与验证工作；生产迁移、发布和物理删除继续按第 7 节 gate 执行。本轮未调整 AC 语义，未修改其他 Sprint 的活动指针。

本地 HEAD 已核对为上述提交，规划前工作树干净。此前远程审查与本地抽查的认证、上传实现一致。Windows 沙箱初始化仍间歇失败；通过独立只读执行完成工作树核对。以下问题来自代码与已有 CI/报告，不把历史实测当成本轮新测试。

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

风险：L1 文档/小改动，L2 局部可逆逻辑，L3 权限/异步并发/共享契约，L4 数据迁移、索引切换、删除及生产发布。除 T12a 评测集建设（不修改共享代码契约）作为并行轨外，共享目录和契约的变更按下表依赖串行推进，表格行序即执行顺序。T00 为核对后新增的止血任务；带 a 后缀的任务（T08a、T12a、T14a）是从同号任务前移出来的部分，先于原任务执行。下列“新增”均为拟新增文件，数据库迁移从当前 0026 之后追加；若工作树新增迁移，先顺延编号，不修改已发布迁移。

| 任务 | 目标与主要改动 | 文件集合 | 依赖 / 风险 | 完成证据 |
| --- | --- | --- | --- | --- |
| **T00 公开网关止血** | 先确认生产网关 `/rag-api/` 块是否仍有 `$dm_authed` 登录守卫；为 model-config、embedding-config 全部动作补 `manage-runtime` 能力校验；公开模式下将网关 Token 角色降为 viewer 或恢复登录守卫（产品取舍，由用户决定）；nginx 对管理路径 deny 作纵深防御 | src/app/api/model-config/route.ts；src/app/api/embedding-config/route.ts；deploy/songuu/patch-nginx.py、patch-nginx.test.py、apply-nginx.sh、refresh-rag-nginx-token.sh；对应 route/gateway tests | 无（不等待 T01）/ L3 | 匿名与 viewer 调用管理动作在任何模型调用前返回 401/403；生产网关状态记录；生产 nginx/env 变更单独授权；AC-01 |
| **T01 基线及失败测试** | 复现 CI 失败并附日志摘录或本地复现命令；固定 CI runner（不用 `ubuntu-latest`）、Node 版本和 test reporter，修补测试依赖边界；记录模型、硬件、数据量和基线，不放宽业务断言 | package.json；.github/workflows/deploy.yml；docs/reports/.diagnostics/run-normal-rag-regression.test.mjs；src/app/api/ask/durable-bounded-response-diagnostic.test.mjs；src/lib/rag/non-ui-type-boundaries.test.mjs | 无 / L2 | 失败用例由红转绿；类型检查、完整 test 和 build 日志；AC-13 |
| **T12a 评测集建设（并行轨）** | M0 起按 AC-10 的类型配比和期望处置建立人工审核数据集；复用 `goldEvidence.spans` 与 `expectedDisposition`；冻结语料快照，先产出 baseline 供 T09、T11 调参对照 | src/lib/rag/eval/experiment-contract.ts、feedback-regression.ts（复用，不改契约）；docs/reports/ 审核数据集与标注记录 | 经授权语料（第 9 节）/ L2；可与 T00–T11 并行 | 分类型计数、审核记录、baseline 原始结果；AC-10 |
| **T02 管理入口能力清单** | 建立全部 API 能力清单，补齐 T00 之外命中的管理/写入入口；公开问答与管理代理在网关层分离；按角色及 scope 检查服务端调用；本任务结束前冻结身份方案（第 9 节） | src/lib/security/request-context.ts；清单命中的管理 routes；deploy/songuu/patch-nginx.py；对应 route/security/gateway tests | T00、T01 / L3 | 能力清单全覆盖；无凭据/低权限请求不发生模型或写入调用，网关转发回归；身份方案决策记录；AC-01 |
| **T03 用户及知识库授权** | 按冻结的身份方案接入主体和服务端会话（优先 OIDC，无 OIDC 时以网关签名可信头过渡）；应急管理员路径仅内网可用并强制审计；浏览器写入防 CSRF；新增可撤销 API 凭据和知识库 ACL；共享服务凭据仅供受控后台使用 | 新增 src/lib/security/principal.ts、session.ts、knowledge-access.ts、src/app/api/auth/；扩展 request-context.ts、retrieval-scope.ts；新增 db/postgres/migrations/0027_workspace_knowledge_access.sql；对应 tests | T02 / L3 | 双工作区/双知识库权限矩阵、撤权、伪造 scope 与可信头、缓存/引用/回放隔离、未授权资源返回 404 测试；AC-02 |
| **T04 知识库配置与版本** | 定义配置 schema（含预处理规则、元数据字段、融合权重、输出模式）、draft/active 修订和 CAS 激活；区分立即生效与需重建项；旧全局配置导入默认知识库但不自动激活生产写入 | 新增 src/lib/knowledge/config-schema.ts、config-store.ts、config-resolver.ts；新增 src/app/api/knowledge-bases/；新增 db/postgres/migrations/0028_knowledge_config_revisions.sql；对应 tests | T03 / L3 | 配置组合、版本冲突、凭据脱敏与 active 解析测试；AC-03 |
| **T05 异步入库任务** | 原文件流式接收、分块持久化后再创建任务；任务采用 PostgreSQL 租约、重试、幂等和 fencing；解析/切分/Embedding 移到入队之后；按 AC-14 上调单文件上限；复用后半段发布队列 | src/app/api/documents/publications/route.ts；src/lib/documents/publication-upload.ts、publication-request-queue.ts、publication-queue-ingest.ts、publication-ingest.ts、publication-embedding.ts；src/lib/persistence/ports.ts、postgres-blob-store.ts；新增 src/lib/documents/ingestion-job-store.ts、ingestion-worker.ts、scripts/ingestion-worker.mjs；新增 db/postgres/migrations/0029_ingestion_jobs.sql（含原文件分块表）；对应 tests | T04 / L3 | 进程杀停/租约失效/重复上传/不同内容冲突/未知提交/取消的故障注入；大文件上传内存上限测试；AC-05、AC-14 |
| **T06 解析切分与预览** | 配置驱动切分与文本预处理；预览与正式入库复用同一引擎；保存页码、标题、字符偏移、元数据和原文摘要；覆盖表格、扫描 PDF 失败与 OCR 状态；父子分块作为显式模式 | src/lib/document-pipeline.ts；src/lib/document-parser.ts；src/lib/pdf-parser.ts；src/lib/source-aligned-chunking.ts；新增 src/lib/documents/chunking-profile.ts、src/app/api/knowledge-bases/[id]/preview/route.ts；对应 tests/fixtures | T05 / L3 | TXT/DOCX/PDF/表格代表样本，预览与最终分块同 hash，引用位置可回读；AC-03、AC-05、AC-09 |
| **T08a 索引布局原型与基准** | 在新命名空间实现共享不可变代际原型；测量全量构建、单篇增量入库、撤回墓碑过滤（已撤回 0%/10%）对查询 P95 和 time-to-searchable 的影响；对照 AC-08、AC-14 冻结布局，必要时修订为有界分片代际 | 新增 src/lib/documents/index-generation.ts（原型）、scripts/index-layout-bench.mjs；复用 src/lib/documents/milvus-publication-generation.ts、src/lib/elasticsearch/generation-index.ts；docs/reports/ 布局基准报告 | T06 / L3（仅新命名空间，不触碰现有索引） | 布局决策记录与基准原始数据；AC-08、AC-14 的预测值 |
| **T14a 最小备份与恢复** | 为 PostgreSQL（含原文件分块、权限与发布状态）、Milvus、Elasticsearch 建立一致性备份脚本；在隔离环境完成一次恢复，核验发布 head、ACL 与引用，作为 G2/G3 前置证据 | 新增 scripts/backup-rag-state.mjs、scripts/restore-rag-state.mjs；docs/deployment/ 备份恢复 runbook 初版 | T08a / L3 | 隔离恢复演练记录（耗时、数据核对、失败项）；AC-12 预演 |
| **T07 发布生命周期** | 按 T08a 冻结的布局接通统一发布下的停用、撤回、删除和重试；撤回墓碑提交优先，查询时墓碑过滤立即生效；持久清理任务处理索引、原件、PDF 资产及可选图谱；未知结果可核对 | src/app/api/documents/route.ts；src/lib/security/unified-publication-write-guard.ts；src/lib/documents/document-lifecycle.ts、document-lifecycle-runtime.ts、postgres-document-lifecycle-store.ts、document-visibility.ts、publication-control-cas.ts、publication-view.ts、publication-milvus-retirement.ts；新增 publication-lifecycle.ts、publication-cleanup-worker.ts；新增 db/postgres/migrations/0030_publication_lifecycle.sql；引用/缓存/生命周期 tests | T14a / L4 | 撤回期间查询、引用、迟到发布、Worker 崩溃、旧版本回放及回滚测试；AC-06、AC-07 |
| **T08 索引容量与迁移** | 按 T08a 冻结的布局实施：分页读取管理目录，查询不加载全库 chunk 白名单；实现新代际构建、完整性核对、CAS 切换和旧代际保留；复用现有重建模块 | src/lib/documents/publication-view.ts、publication-retrieval.ts、milvus-publication-generation.ts、publication-runtime-publisher*.ts、index-generation.ts；src/lib/elasticsearch/generation-index.ts、generation-seal.ts；src/lib/rag/embedding-index-rebuild.ts；新增 db/postgres/migrations/0031_corpus_index_generations.sql；扩展 reconcile/migration 脚本及 tests | T07 / L4 | 新旧快照配对、模型维度/版本不匹配、权限与 seal 不变式、墓碑过滤、失败切换和规模基准；AC-07、AC-08 |
| **T09 统一检索执行** | Ask/调试/eval 共用授权配置解析；实现 dense/lexical 召回预算、融合、可选重排、按阶段阈值及过滤；上下文预算配置化；统一路径流式输出与终止校验事件；未接入能力（Agentic、图谱增强、PDF 视觉）返回 422，消除静默无效参数 | src/app/api/ask/route.ts、publication-runtime.ts、prepared-request.ts；src/app/api/document-search/route.ts；src/lib/documents/publication-search-runtime.ts、publication-retrieval.ts、document-search-contract.ts；src/lib/rag/retrieval/rerank-providers.ts、post-process.ts；src/lib/rag/core/context-composer.ts；src/lib/rag/eval/publication-eval-runtime.ts；对应 tests | T08 / L3 | 参数差分、排序与过滤、重排失败策略、三个入口相同配置执行一致性、流式终止事件测试；对照 T12a baseline；AC-03、AC-04、AC-15 |
| **T10 知识库控制台** | 在现有文档工作区增加知识库选择、权限、配置、切分预览、元数据编辑、任务进度、失败重试、撤回/删除状态、检索调试和检索记录；变更需重建时明确展示状态 | src/app/documents/page.tsx；src/app/document-search/page.tsx；src/components/documents/DocumentManagementWorkspace.tsx、DocumentSearchWorkspace.tsx、publication-client.ts；src/components/ParameterControls.tsx；src/app/page.tsx；新增 KnowledgeBaseSettings.tsx；对应 UI tests | T09 / L2 | 完整用户旅程和角色可见性测试；界面不显示未生效/不支持参数；AC-02 至 AC-07 |
| **T11 证据及拒答策略** | 使用结构化 claim/source 映射及严格模式；校验来源实际进入上下文、编号/片段有效；最多一次有预算的格式修复，失败输出部分答案或拒答；严格模式校验通过后再输出，校验失败时客户端撤回已显示内容；语义支持由人工金标评测验证 | src/lib/rag/retrieval/ask-route-contract.ts、abstention-policy.ts；src/lib/rag/citations/document-citations.ts、publication-runtime.ts；src/app/api/ask/publication-runtime.ts；src/lib/rag/answer-processing.ts；src/components/ChatMessage.tsx 及对应 tests | T10 / L3 | 无依据、资料冲突、缺少比较一侧、短答案、恶意文档指令、撤回竞态和客户端撤回测试；对照 T12a baseline 的误拒率；AC-09、AC-10、AC-15 |
| **T13 用量与配额** | 为在线与后台调用加入统一预算预占/核销；费用事实持久化且幂等；工作区 RPM/TPM、存储、任务并发与费用上限跨实例一致；租约失效不提前释放仍在运行的计算额度；按错误契约区分 429 与 503 | src/lib/models/provider-admission.ts；src/lib/rag/core/provider-usage-observer.ts；新增 src/lib/usage/usage-ledger.ts、quota-store.ts、budget-reservation.ts；新增 db/postgres/migrations/0032_usage_quotas.sql；模型及 Worker 调用适配器 tests | T11 / L3 | 双实例并发、取消、未知供应商用量、账本重放、预算超限和断连故障注入；AC-11 |
| **T12 真实质量及负载门禁** | 在含配额的候选上执行正式门禁：冻结模型/索引/配置；复用 live eval 对 T12a 数据集执行 baseline/candidate；新增查询、入库与流式首字负载 profile，记录质量、延迟、调用及成本 | src/lib/rag/eval/dataset.ts、gate.ts、metrics.ts、live-ask-target.ts；scripts/run-live-rag-eval.mjs；新增 scripts/run-rag-load.mjs；docs/reports/ 新报告 | T13 / L2 | 可复现的原始结果、失败样本、人工评分和负载曲线；AC-08、AC-10、AC-14、AC-15 |
| **T14 运行与恢复** | 在 T14a 基础上完善：Web/入库/索引 Worker 分开健康检查；配置队列积压、错误率、依赖和成本告警；完善一致性备份集与恢复步骤，恢复后重新核验权限、发布 head 和引用 | Dockerfile；docker-compose*.yml；src/app/api/health/route.ts；src/lib/observability.ts；scripts/verify-postgres-runtime.mjs；T14a 备份/恢复脚本；docs/deployment/ runbook；部署环境的告警/备份配置 | T12 / L4 | 隔离恢复演练、故障注入、RPO/RTO 测量和依赖中断恢复记录；AC-12 |
| **T15 发布候选与迁移演练** | 在 staging 完成配置回填、原文件/索引迁移与代际切换；新旧数据校验；准备灰度和回滚；生产执行作为独立授权步骤 | .github/workflows/deploy.yml；deploy/songuu/release-host.sh、post-release-gate.sh；scripts/publication-reconcile.mjs；docs/deployment/ 发布/回滚 runbook；本计划完成证据链接 | T14 / L4 | 发布清单、备份、迁移 dry-run、候选版本测试与恢复报告；AC-13 |

T12 排在 T13 之后，质量与负载 profile 只需在含配额的候选上正式运行一次；T09、T11 期间对照 T12a baseline 做调参验证，不作为正式门禁。T15 对最终候选运行完整门禁，前面的测试结果不能自动视为最终版本已通过。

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
- 身份提供方：是否复用现有门户 OIDC、回调域名和管理员恢复方式；T02 结束前确认，无 OIDC 时按第 3 节以网关签名可信头过渡，不自建密码系统。
- 部署 profile：CPU/GPU、模型提供商、存储容量、预期并发与成本预算；T01 固定，AC-08、AC-14、AC-15 的目标如需变化必须显式修订本计划。
- 文档范围：典型 PDF/扫描件/表格、敏感资料与允许的模型出口；T06、T12a、T12 使用经授权样本。
- 生产配置：当前网关的额外鉴权、备份、费用限额及告警是否已由外围服务提供，不能仅按代码缺少就假定线上没有。
- 历史迁移：普通路径资料、停用记录、图谱与发布模式的使用情况；先用现有 scripts/publication-migration-inventory.mjs 盘点，再确定迁移批次。
- revision 2 只修改本计划文档；没有执行产品实现、生产测试、数据库写入、提交或推送；未修改既有 Sprint 的活动指针。

**下一可执行任务为 T00（先确认生产网关状态），随后 T01；T12a 评测集同时在 M0 启动。** 首个实施批次交付封闭的管理入口、可复现的绿色基线和评测 baseline，再进入身份与知识库配置。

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
