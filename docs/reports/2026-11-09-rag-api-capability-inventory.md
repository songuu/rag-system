---
type: api-capability-inventory
date: 2026-11-09
baseline_commit: 1f799dfb711cb778dc73d16eb3377325eeee8176
status: implementation-working-tree
---

# RAG API 能力清单

当前工作树计有 94 个 route.ts、163 个 HTTP 方法导出（2026-11-10 TypeScript AST 实际导出计数，包含函数与变量形式）。其中包括 T06 新旧预览 POST、T09/T10 检索能力发现 GET、T03 新增的 6 个认证路由、7 个方法，P1 OpenAI 兼容 POST，T04 新增的 5 个配置路由、6 个方法，只读 MCP 的 1 个路由、7 个方法（POST 执行，其余显式鉴权后 405），以及本轮元数据字段投影 GET。计数还包含并行 T07 新增的 lifecycle 路由及2个方法，其验收不属于本轮元数据界面。原 T00/T02 清单为 77 路由、136 方法，是历史快照。管理配置与 Ollama 的 GET 已要求 query 并按角色脱敏，POST 在请求体解析之前要求 manage-runtime；网关与环境重载的证据见同日首批实施报告。通过源码追踪直接守卫、MiroFish/知识图谱 wrapper、legacy fail-closed 和持久化范围；未对生产接口执行写操作。

## 本轮已落实的边界

- T08-1原 `/api/documents` GET接入schema0037真正keyset分页，不新增route/method；scope游标、每页认证、includeInactive的ingest门禁、page summary及private/no-store已验收，查询不读full view/chunks/provider。前端指标/筛选仅当前页，旧检索128/4096上限保留。见[分页目录](2026-11-11-rag-publication-catalog-pagination.md)。

- T07 `/api/documents/lifecycle` GET/POST 在构造store与读取body前要求当前知识库ingest，写入再按action检查delete-document/ingest并复核当前ACL；Cookie继承Origin/CSRF，API凭据固定corpus。状态、回执和清理证明仅按服务端scope查询；request UUID经0036命名空间化。202仅为意图提交，proof固定physicalDeletionAuthorized=false。真实HTTP/OIDC和六项不存在/跨scope404回归已验收，见[后续验收](2026-11-10-rag-publication-lifecycle-http.md)。

- T06 新旧预览接口均要求 ingest 和当前知识库权限，共用配置、解析、清洗、父子切分与来源映射；正文与解析有取消及时间预算，预览不调用嵌入模型或写入索引。扫描 PDF 明确返回 OCR_REQUIRED，不把未配置 OCR 宣称为已执行。

- `/mcp` 只接受 OIDC scoped API 凭据和统一发布 active；Origin 对照配置校验，鉴权先于正文读取。只暴露 search_documents(query,limit)，在原生 document-search 再次鉴权，不能覆盖租户/知识库/策略；输出仅有界公开证据投影。无会话 HTTP JSON、正文截止、单实例限流及官方 SDK HTTP 合同已验证；生产网关未开放，见 [只读 MCP](../runbooks/readonly-retrieval-mcp.md)。
- T05 publications POST 在原件分块和任务同事务确认后返回 202，raw 文件上限 50MiB；解析/Embedding 在独立 Worker。POST 的 `action=cancel` 仍要求 ingest/CSRF，交接后 409；GET 先查 scoped ingestion job，再以内部 ID 查询发布队列。准备完成不等于发布，未知提交只查询原外部请求 ID。方法数不变，详见 [异步入库](2026-11-10-rag-asynchronous-ingestion.md)。
- Ask 与 document-search 的 metadataFilter 在统一发布 active 模式接通内置字段与 active schema 声明的自定义字段，query 用户只能追加 AND 条件；默认条件不能由请求清空，身份与权限字段不属于过滤命名空间。自定义上传值限4KiB，绑定任务幂等、准备hash与不可变manifest；仅服务端 schema 可以声明字段，provider前验证。两个后端在召回前裁剪已授权 chunk-ID 白名单；旧路径明确422。新增 metadata-schema GET 按query授权投影字段与默认条件数量，不泄漏条件值或模型；UI冻结scope/revision和值，预览及首次入队检查修订。配置写入仍要求知识库管理 reindex 能力、CAS 与 CSRF，schema变化需重建；见 [自定义元数据手册](../runbooks/custom-document-metadata.md)。
- PDF 引用预览沿用既有 `/ask/citations/preview` POST，不增加原文件下载入口。正文改为经 seal/摘要校验的有界不可变分块读取；可选页图只在当前授权、签名 token 与发布版本均有效时返回，渲染后再查撤回。PUBLIC 不可执行新增分块读取函数，应用角色只加 EXECUTE。页图为受限 raster data URL，规则见 [PDF 引用运行手册](../runbooks/pdf-citation-preview.md)。
- T04 配置 active GET 要求 query；draft GET/PUT、activate、import-legacy 与 revisions 要求知识库 reindex（admin/owner）。均以服务端已授权 tenant/corpus 为范围，Cookie 写入额外校验 Origin/CSRF；保存与激活使用共同 head version 做 CAS，模型配置不能绕过实例白名单。配置读取失败关闭，只有明确无 active 才返回 legacy 投影。
- P1 [v1/chat/completions](../../src/app/api/v1/chat/completions/route.ts)：POST必须提供OIDC模式下有效scoped API凭据与query能力，统一发布须active；鉴权先于正文读取。支持model=rag、单条user文本、JSON或最终答案SSE，进入原生Ask再次授权；SSE发送前再检查凭据及tenant/corpus/actor一致，取消/截止不伪造完成，错误与完成响应脱敏。原生仍同步执行，usage选项未开放。现有生产nginx白名单不开放本路径，未修改网关。见 [运行手册](../runbooks/openai-compatible-chat.md)。
- 新增关闭 16 个无可信 scope 的 legacy routes，共 24 个 handler：analysis 三入口、entity-extraction、domain-vectors、intent-distillation、conversation-expansion、trace-trie、MAIC 六入口、MiroFish ontology/profile。生产或任意显式认证模式使用既有 legacy 策略返回 410，且先于读取请求、文件、模型或仓储调用；非生产 local-dev 演示仍可用。
- traces 列表/详情/feedback 原先 query 能力可访问工作区共享内容，现在收窄为 manage-runtime。DELETE 原本已有管理权限，保持原状。
- reinitialize、旧 upload/files、reasoning-rag、agentic/self/adaptive 与 Milvus sync/visualize 原本已 fail-closed，不把它们误报为生产匿名入口。
- MiroFish 项目/报告/模拟/交互经 resolveMiroFishRequestScope 调用 resolveRagSecurityContext；ontology/profile 是原先未保护的例外，本轮按 legacy 关闭。知识图谱经 resolveKnowledgeGraphHttpContext 与 source authority 继续检查；Prompt Optimizer 由服务端 context 传入 scoped store。
- model-selection 的 LLM 选择是请求级选择，不改全局；Embedding重建另行要求 reindex，并对任务 actor/tenant/corpus 验证，不能将普通模型选择误判为全局管理写入。

## 能力与角色

角色矩阵：viewer=query；member=query/ingest/delete-document；admin、owner 另含 reindex。兼容共享 Token 的 actor/tenant/corpus 仍来自环境变量。显式 oidc 模式以服务端会话或可撤销 API 凭据识别主体，逐请求检查工作区与知识库成员关系，实际角色取工作区、知识库与凭据角色的最小值；manage-runtime 额外要求主体为系统管理员，知识库管理员不能修改全局运行时。未知或无权 scope 返回 404，未把代理头当作身份。旧模块未接通可信 scope 时继续关闭；用户 trace 历史仍不开放。

T10b1文档/搜索工作区使用issued账号与库绑定传输；共享会话认证支持可选x-rag-expected-principal-id一致性前提，不匹配返回409 RAG_PRINCIPAL_CHANGED而不清除新账号Cookie。该头不授予权限，仍逐请求检查成员关系。目录错误采用安全消息，写后身份无法确认仍属原scope未知结果，不自动重发；本地缓存按principal/tenant/corpus隔离，旧无归属记录不自动采用。见[本片验收](2026-11-30-rag-knowledge-workspace-isolation.md)。

## 逐路由清单

路径均相对仓库根目录；证据列是当前守卫行号，多个 handler 分别列出。GET/POST 等仅统计实际导出，不把注释里的 endpoint 当实现。

| API 路径（省略 /api/） | 方法 | 当前保护 | 应有/现有能力与范围 | 证据 |
| --- | --- | --- | --- | --- |
| [adaptive-entity-rag](../../src/app/api/adaptive-entity-rag/route.ts) | GET/POST/DELETE | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/adaptive-entity-rag/route.ts:65,225,587 |
| [agentic-rag](../../src/app/api/agentic-rag/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/agentic-rag/route.ts:92,285 |
| [analysis/compare](../../src/app/api/analysis/compare/route.ts) | POST | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/analysis/compare/route.ts:12 |
| [analysis/quick](../../src/app/api/analysis/quick/route.ts) | POST | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/analysis/quick/route.ts:12 |
| [analysis](../../src/app/api/analysis/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/analysis/route.ts:18,146 |
| [ask/citations/preview](../../src/app/api/ask/citations/preview/route.ts) | GET/POST | 直接或wrapper鉴权，详见证据 | GET/POST query + 签名来源当前权限 | src/app/api/ask/citations/preview/route.ts:9 |
| [ask/conversation-identity](../../src/app/api/ask/conversation-identity/route.ts) | GET | 直接或wrapper鉴权，详见证据 | GET query | src/app/api/ask/conversation-identity/route.ts:16 |
| [ask](../../src/app/api/ask/route.ts) | POST/GET/PATCH | 直接或wrapper鉴权，详见证据 | POST query；兼容模式 durable 要求 manage-runtime；OIDC durable POST 422、GET/PATCH 410，先认证再拒绝，未触发 durable IO | src/app/api/ask/route.ts；prepared-request.ts；runtime.ts |
| [auth/login](../../src/app/api/auth/login/route.ts) | GET | OIDC 登录事务 | 生成绑定浏览器 Cookie 的 state/nonce/PKCE；固定提供方与回调；不授予知识库权限 | src/lib/security/auth-http.ts |
| [auth/callback](../../src/app/api/auth/callback/route.ts) | GET | 一次性登录事务 + OIDC SDK 验证 | Cookie/state/code、PKCE、nonce、签名、issuer/audience；公共回调取配置，不信任转发头 | src/lib/security/auth-http.ts；oidc-client.ts |
| [auth/session](../../src/app/api/auth/session/route.ts) | GET | 服务端会话或 API 凭据 | 安全主体/权限 DTO；凭据只能看到自身绑定 scope；无 Cookie 会话时返回未登录状态 | src/lib/security/auth-http.ts |
| [auth/logout](../../src/app/api/auth/logout/route.ts) | POST | 浏览器会话 + Origin/CSRF | 撤销当前会话、清理 Cookie；不接受 API 凭据代替浏览器会话 | src/lib/security/auth-http.ts；session.ts |
| [auth/credentials](../../src/app/api/auth/credentials/route.ts) | GET/POST | 浏览器会话；POST 额外 Origin/CSRF | 仅本人列表、仅已授权 scope、不能升权；明文仅创建返回一次；API 凭据不能递归签发 | src/lib/security/auth-http.ts |
| [auth/credentials/[credentialId]](../../src/app/api/auth/credentials/[credentialId]/route.ts) | DELETE | 浏览器会话 + Origin/CSRF | 仅本人撤销，未知或他人凭据不泄露存在性 | src/lib/security/auth-http.ts |
| [context-management](../../src/app/api/context-management/route.ts) | GET/POST/DELETE | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/context-management/route.ts:46,120,359 |
| [conversation-expansion](../../src/app/api/conversation-expansion/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/conversation-expansion/route.ts:24,126 |
| [document-search](../../src/app/api/document-search/route.ts) | GET / POST | 直接鉴权 | GET query（只读能力发现）；POST query + corpus scope；显式 retrieval 调参额外要求 manage-runtime | src/app/api/document-search/route.ts |
| [documents/publications/preview](../../src/app/api/documents/publications/preview/route.ts) | POST | 直接鉴权 | ingest + corpus scope，先鉴权再读取正文，不写入索引或数据库 | src/app/api/documents/publications/preview/route.ts |
| [documents/metadata-schema](../../src/app/api/documents/metadata-schema/route.ts) | GET | 共用只读 handler 鉴权 | query + 当前授权scope；仅字段/修订/默认条件数量，no-store；不接受query参数 | src/lib/documents/metadata-schema-http.ts |
| [documents/graph](../../src/app/api/documents/graph/route.ts) | GET | 直接或wrapper鉴权，详见证据 | GET query + publication scope | src/app/api/documents/graph/route.ts:15 |
| [documents/publications](../../src/app/api/documents/publications/route.ts) | POST/GET | 直接鉴权，auth/CSRF早于body | POST及任务GET要求ingest + corpus scope；POST raw/旧JSON异步接收、action=cancel；精确单值action=capabilities允许query读取，acceptsUploads另按ingest计算；均不声称后端已验证 | src/app/api/documents/publications/route.ts；ingestion-upload.ts；postgres-ingestion-job-store.ts |
| [documents](../../src/app/api/documents/route.ts) | GET/PATCH/DELETE | 直接或wrapper鉴权，详见证据 | GET query；PATCH ingest；DELETE delete-document | src/app/api/documents/route.ts:24,69 |
| [domain-vectors](../../src/app/api/domain-vectors/route.ts) | GET/POST | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/domain-vectors/route.ts:276,347 |
| [embedding-config](../../src/app/api/embedding-config/route.ts) | GET/POST | T00/T02 主 agent 处理，见管理接口回归 | 写入/测试 manage-runtime；读取按公开投影与管理详情拆分 | src/app/api/embedding-config/route.ts:20 |
| [entity-extraction](../../src/app/api/entity-extraction/route.ts) | GET/POST/DELETE | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/entity-extraction/route.ts:82,172,295 |
| [files/[filename]](../../src/app/api/files/[filename]/route.ts) | DELETE | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/files/[filename]/route.ts:16 |
| [files](../../src/app/api/files/route.ts) | GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/files/route.ts:12 |
| [health/live](../../src/app/api/health/live/route.ts) | GET | 有意公开 | 最小存活信息 | src/app/api/health/live/route.ts:3 |
| [health](../../src/app/api/health/route.ts) | GET | 有意公开 | 脱敏readiness（模型名称/依赖状态）；建议限流，非管理凭据接口 | src/app/api/health/route.ts:20 |
| [intent-distillation](../../src/app/api/intent-distillation/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/intent-distillation/route.ts:421,568 |
| [knowledge-bases/[corpusId]/preview](../../src/app/api/knowledge-bases/[corpusId]/preview/route.ts) | POST | 统一预览 handler 鉴权 | ingest + corpus scope；Cookie CSRF、路径/查询冲突拒绝，鉴权后受限正文，与 Worker 共用准备引擎 | src/lib/documents/publication-preview-http.ts |
| [knowledge-bases/[corpusId]/config](../../src/app/api/knowledge-bases/[corpusId]/config/route.ts) | GET/POST | 统一配置 handler 鉴权 | GET query仅返回有效配置；POST reindex + corpus/CSRF/CAS，只读观察已准备身份并初始化草稿，不创建模型或激活 | src/lib/knowledge/config-http.ts |
| [knowledge-bases/[corpusId]/config/draft](../../src/app/api/knowledge-bases/[corpusId]/config/draft/route.ts) | GET/PUT | 统一配置 handler 鉴权 | reindex + corpus scope；PUT CAS、Cookie Origin/CSRF | src/lib/knowledge/config-http.ts |
| [knowledge-bases/[corpusId]/config/activate](../../src/app/api/knowledge-bases/[corpusId]/config/activate/route.ts) | POST | 统一配置 handler 鉴权 | reindex + corpus scope；CAS、能力/模型许可及索引一致性校验 | src/lib/knowledge/config-http.ts |
| [knowledge-bases/[corpusId]/config/import-legacy](../../src/app/api/knowledge-bases/[corpusId]/config/import-legacy/route.ts) | POST | 统一配置 handler 鉴权 | reindex + corpus scope；显式导入 draft，不激活 | src/lib/knowledge/config-http.ts |
| [knowledge-bases/[corpusId]/config/revisions](../../src/app/api/knowledge-bases/[corpusId]/config/revisions/route.ts) | GET | 统一配置 handler 鉴权 | reindex + corpus scope；有界分页历史 | src/lib/knowledge/config-http.ts |
| [knowledge-bases/[corpusId]/retrieval-records](../../src/app/api/knowledge-bases/[corpusId]/retrieval-records/route.ts) | GET | 直接鉴权 | query + corpus scope；仅本人只读安全检索记录分页，停用 profile 时拒读 | src/app/api/knowledge-bases/[corpusId]/retrieval-records/route.ts |
| [knowledge-bases/[corpusId]/progressive-source](../../src/app/api/knowledge-bases/[corpusId]/progressive-source/route.ts) | POST | OIDC + 统一发布 active + 显式 canary profile 鉴权 | query + corpus scope；缺失 profile 返回 503 fail-closed，交付前重查 view epoch，`embeddingExecuted=false` | src/app/api/knowledge-bases/[corpusId]/progressive-source/route.ts |
| [knowledge-graph/builds](../../src/app/api/knowledge-graph/builds/route.ts) | POST/GET | 直接或wrapper鉴权，详见证据 | POST ingest；GET query + graph source authority | src/app/api/knowledge-graph/builds/route.ts:34,107 |
| [knowledge-graph/claims/[claimId]/sources](../../src/app/api/knowledge-graph/claims/[claimId]/sources/route.ts) | GET | 直接或wrapper鉴权，详见证据 | GET query + source authority | src/app/api/knowledge-graph/claims/[claimId]/sources/route.ts:23 |
| [knowledge-graph/communities](../../src/app/api/knowledge-graph/communities/route.ts) | GET | 直接或wrapper鉴权，详见证据 | GET query + source authority | src/app/api/knowledge-graph/communities/route.ts:18 |
| [knowledge-graph/entities](../../src/app/api/knowledge-graph/entities/route.ts) | GET | 直接或wrapper鉴权，详见证据 | GET query + source authority | src/app/api/knowledge-graph/entities/route.ts:17 |
| [knowledge-graph/health](../../src/app/api/knowledge-graph/health/route.ts) | GET | 直接或wrapper鉴权，详见证据 | GET query；可管理角色额外细节 | src/app/api/knowledge-graph/health/route.ts:15 |
| [knowledge-graph/paths](../../src/app/api/knowledge-graph/paths/route.ts) | POST | 直接或wrapper鉴权，详见证据 | POST query + source authority | src/app/api/knowledge-graph/paths/route.ts:17 |
| [knowledge-graph/snapshots](../../src/app/api/knowledge-graph/snapshots/route.ts) | GET/POST/DELETE | 直接或wrapper鉴权，详见证据 | GET query；POST/DELETE manage-runtime + scope | src/app/api/knowledge-graph/snapshots/route.ts:23,83,138 |
| [maic/classroom/[courseId]/message](../../src/app/api/maic/classroom/[courseId]/message/route.ts) | POST | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/maic/classroom/[courseId]/message/route.ts:23 |
| [maic/classroom/[courseId]](../../src/app/api/maic/classroom/[courseId]/route.ts) | GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/maic/classroom/[courseId]/route.ts:18 |
| [maic/courses/[courseId]](../../src/app/api/maic/courses/[courseId]/route.ts) | GET/DELETE | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/maic/courses/[courseId]/route.ts:11,25 |
| [maic/courses](../../src/app/api/maic/courses/route.ts) | GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/maic/courses/route.ts:8 |
| [maic/prepare/[courseId]](../../src/app/api/maic/prepare/[courseId]/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/maic/prepare/[courseId]/route.ts:17,42 |
| [maic/upload](../../src/app/api/maic/upload/route.ts) | POST | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/maic/upload/route.ts:24 |
| [milvus](../../src/app/api/milvus/route.ts) | POST/GET | 直接或wrapper鉴权，详见证据 | POST按action映射query/ingest/reindex/manage-runtime；GET query；隔离模式禁止全局动作 | src/app/api/milvus/route.ts:205,740 |
| [milvus/sync](../../src/app/api/milvus/sync/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/milvus/sync/route.ts:45,320 |
| [milvus/visualize](../../src/app/api/milvus/visualize/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/milvus/visualize/route.ts:31,337 |
| [mirofish/graph](../../src/app/api/mirofish/graph/route.ts) | POST/GET/PATCH/DELETE | 直接或wrapper鉴权，详见证据 | GET query；POST ingest；PATCH reindex；DELETE delete-document | src/app/api/mirofish/graph/route.ts:102,308,581,676 |
| [mirofish/interaction/chat](../../src/app/api/mirofish/interaction/chat/route.ts) | POST/GET | 直接或wrapper鉴权，详见证据 | GET/POST query + scoped project/actor | src/app/api/mirofish/interaction/chat/route.ts:10,23 |
| [mirofish/interaction/interview](../../src/app/api/mirofish/interaction/interview/route.ts) | POST/GET | 直接或wrapper鉴权，详见证据 | GET/POST query + scoped project/actor | src/app/api/mirofish/interaction/interview/route.ts:10,42 |
| [mirofish/ontology](../../src/app/api/mirofish/ontology/route.ts) | POST | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/mirofish/ontology/route.ts:22 |
| [mirofish/profile](../../src/app/api/mirofish/profile/route.ts) | POST | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/mirofish/profile/route.ts:29 |
| [mirofish/project/[id]](../../src/app/api/mirofish/project/[id]/route.ts) | GET/PUT/DELETE/POST | 直接或wrapper鉴权，详见证据 | GET query；PUT/POST ingest；DELETE delete-document + scoped project | src/app/api/mirofish/project/[id]/route.ts:30,64,157,184 |
| [mirofish/project](../../src/app/api/mirofish/project/route.ts) | GET/POST | 直接或wrapper鉴权，详见证据 | GET query；POST ingest + scoped project store | src/app/api/mirofish/project/route.ts:17,29 |
| [mirofish/report/[id]](../../src/app/api/mirofish/report/[id]/route.ts) | GET/DELETE | 直接或wrapper鉴权，详见证据 | GET query；DELETE delete-document + scoped report | src/app/api/mirofish/report/[id]/route.ts:9,41 |
| [mirofish/report](../../src/app/api/mirofish/report/route.ts) | POST/GET | 直接或wrapper鉴权，详见证据 | GET query；POST ingest + scoped project/report | src/app/api/mirofish/report/route.ts:10,27 |
| [mirofish/simulation/[id]](../../src/app/api/mirofish/simulation/[id]/route.ts) | GET/POST/DELETE | 直接或wrapper鉴权，详见证据 | GET query；POST/DELETE ingest + scoped project/source graph | src/app/api/mirofish/simulation/[id]/route.ts:27,97,129 |
| [mirofish/simulation/[id]/stream](../../src/app/api/mirofish/simulation/[id]/stream/route.ts) | GET | 直接或wrapper鉴权，详见证据 | GET query + scoped project/source graph | src/app/api/mirofish/simulation/[id]/stream/route.ts:23 |
| [mirofish/simulation/prepare](../../src/app/api/mirofish/simulation/prepare/route.ts) | POST/GET | 直接或wrapper鉴权，详见证据 | POST ingest；GET query + scoped project/job | src/app/api/mirofish/simulation/prepare/route.ts:40,104 |
| [mirofish/simulation](../../src/app/api/mirofish/simulation/route.ts) | POST/GET | 直接或wrapper鉴权，详见证据 | GET query；POST ingest + scoped project/source graph | src/app/api/mirofish/simulation/route.ts:27,107 |
| [mirofish/upload](../../src/app/api/mirofish/upload/route.ts) | POST | 直接或wrapper鉴权，详见证据 | POST ingest | src/app/api/mirofish/upload/route.ts:19 |
| [mcp](../../src/app/api/mcp/route.ts) | GET/POST/PUT/PATCH/DELETE/OPTIONS/HEAD | 专用 MCP handler 鉴权 | OIDC scoped API credential + query；POST 调用只读检索，其余鉴权后 405 | src/lib/mcp/http.ts |
| [model-config](../../src/app/api/model-config/route.ts) | GET/POST | T00/T02 主 agent 处理，见管理接口回归 | 写入/测试 manage-runtime；读取按公开投影与管理详情拆分 | src/app/api/model-config/route.ts:14 |
| [model-selection](../../src/app/api/model-selection/route.ts) | POST/GET | 直接或wrapper鉴权，详见证据 | POST query（仅请求级LLM）；Embedding重建另加reindex；GET query+任务actor/scope | src/app/api/model-selection/route.ts:22,96 |
| [model-warmup](../../src/app/api/model-warmup/route.ts) | POST/GET | 直接或wrapper鉴权，详见证据 | POST/GET query；仅允许已授权模型 | src/app/api/model-warmup/route.ts:13,39 |
| [ollama/models](../../src/app/api/ollama/models/route.ts) | GET/POST | T00/T02 主 agent 处理，见管理接口回归 | 写入/测试 manage-runtime；读取按公开投影与管理详情拆分 | src/app/api/ollama/models/route.ts:261 |
| [pipeline](../../src/app/api/pipeline/route.ts) | POST/GET | 直接或wrapper鉴权，详见证据 | POST ingest；GET query；统一发布不允许旧写入 | src/app/api/pipeline/route.ts:127,554,740 |
| [prompt-optimizer/models](../../src/app/api/prompt-optimizer/models/route.ts) | GET/POST | 直接或wrapper鉴权，详见证据 | GET query（详情manage-runtime）；POST manage-runtime | src/app/api/prompt-optimizer/models/route.ts:21,31 |
| [prompt-optimizer/optimize](../../src/app/api/prompt-optimizer/optimize/route.ts) | POST | 直接或wrapper鉴权，详见证据 | POST ingest + scoped service/store | src/app/api/prompt-optimizer/optimize/route.ts:6 |
| [prompt-optimizer/templates](../../src/app/api/prompt-optimizer/templates/route.ts) | GET | 直接或wrapper鉴权，详见证据 | GET query | src/app/api/prompt-optimizer/templates/route.ts:6 |
| [prompt-optimizer/workspaces/[workspaceId]](../../src/app/api/prompt-optimizer/workspaces/[workspaceId]/route.ts) | GET | 直接或wrapper鉴权，详见证据 | GET query + scoped store | src/app/api/prompt-optimizer/workspaces/[workspaceId]/route.ts:6 |
| [prompt-optimizer/workspaces/[workspaceId]/versions](../../src/app/api/prompt-optimizer/workspaces/[workspaceId]/versions/route.ts) | GET/POST | 直接或wrapper鉴权，详见证据 | GET query；POST ingest + scoped store | src/app/api/prompt-optimizer/workspaces/[workspaceId]/versions/route.ts:7,8 |
| [prompt-optimizer/workspaces](../../src/app/api/prompt-optimizer/workspaces/route.ts) | GET | 直接或wrapper鉴权，详见证据 | GET query + scoped store | src/app/api/prompt-optimizer/workspaces/route.ts:6 |
| [rag-evaluation/datasets/generate](../../src/app/api/rag-evaluation/datasets/generate/route.ts) | POST | 直接或wrapper鉴权，详见证据 | POST query + 当前可见文档检查 | src/app/api/rag-evaluation/datasets/generate/route.ts:31 |
| [rag-milvus](../../src/app/api/rag-milvus/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/rag-milvus/route.ts:26,195 |
| [reasoning-rag/files](../../src/app/api/reasoning-rag/files/route.ts) | POST/GET/DELETE | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/reasoning-rag/files/route.ts:57,173,264 |
| [reasoning-rag](../../src/app/api/reasoning-rag/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/reasoning-rag/route.ts:80,174 |
| [reasoning-rag/stream](../../src/app/api/reasoning-rag/stream/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/reasoning-rag/stream/route.ts:23,257 |
| [reasoning-rag/vectorize](../../src/app/api/reasoning-rag/vectorize/route.ts) | POST/GET/DELETE | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/reasoning-rag/vectorize/route.ts:149,387,446 |
| [reinitialize](../../src/app/api/reinitialize/route.ts) | POST | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/reinitialize/route.ts:25 |
| [self-corrective-rag](../../src/app/api/self-corrective-rag/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/self-corrective-rag/route.ts:33,196 |
| [self-rag](../../src/app/api/self-rag/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/self-rag/route.ts:681,719 |
| [trace-trie](../../src/app/api/trace-trie/route.ts) | POST | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/trace-trie/route.ts:165 |
| [traces/[traceId]/feedback](../../src/app/api/traces/[traceId]/feedback/route.ts) | POST | 直接或wrapper鉴权，详见证据 | POST manage-runtime；OIDC 普通主体的自助历史/反馈继续关闭 | src/app/api/traces/[traceId]/feedback/route.ts:12 |
| [traces/[traceId]](../../src/app/api/traces/[traceId]/route.ts) | GET | 直接或wrapper鉴权，详见证据 | GET manage-runtime（本轮收窄） | src/app/api/traces/[traceId]/route.ts:12 |
| [traces](../../src/app/api/traces/route.ts) | GET/DELETE | 直接或wrapper鉴权，详见证据 | GET/DELETE manage-runtime（本轮收窄GET） | src/app/api/traces/route.ts:9,48 |
| [upload](../../src/app/api/upload/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/upload/route.ts:20,167 |

## 继续保持关闭或受限的敏感数据边界

1. trace 存储并非匿名可读，但原始列表/详情只按部署 defaultTenantId 过滤，列表还合并进程内全局 traces。证据：src/lib/persistence/trace-store.ts:18、36、59；src/lib/persistence/postgres-trace-store.ts:129、147、317。尚无 corpus/actor 级权限，也未依据文档当前可见性过滤 trace 内原始上下文。此次将列表/详情/反馈限制给管理员；恢复用户自助历史/反馈时必须先接入 actor/corpus 授权。
2. MAIC 的仓储SQL含 tenant/corpus 条件，但均取部署配置的 defaultTenantId/defaultCorpusId，并未从请求授权派生（src/lib/maic/course-store.ts:scopeValues）。因此不能以“SQL存在tenant字段”视作HTTP鉴权；目前整体按legacy关闭。
3. MiroFish ontology/profile artifact cache 先前由内容计算key、没有请求scope。即使生成模型override受allowlist限制，也不能代替认证；此次按legacy关闭。
4. health/live 只有存活信息；health 只提供脱敏模型名称与readiness，不返回DSN或密钥，且不会初始化语料（src/app/api/health/route.ts:publicModelConfig）。其匿名访问与管理详情、原始知识库内容不是同一级别；生产探测还需网关限流与运维策略。

## 回归证据

- 新增 src/app/api/legacy-surface.security.test.mjs。修复前原始38项全部失败，明确暴露未经守卫的请求读取/业务调用及 trace viewer/member 权限过宽。修复后增加匿名拒绝、owner/admin 正常管理和 local-dev 课程读取正例，共48项通过。
- 命令：node --test --test-reporter=tap src/app/api/legacy-surface.security.test.mjs src/app/api/traces/route.test.mjs src/lib/security/legacy-route-policy.test.mjs。结果：54通过、0失败、0跳过。
- 新测试转译真实 handler，复用真实 legacy/auth helper；供应商、仓储和文件IO以会报错的依赖替身隔离，拒绝路径断言未发生业务调用。此证据不等于生产部署或全仓测试通过。
- 当前分类统计：legacy 关闭 32 路由；业务直接/wrapper 授权 44（含新增预览）；公开健康探测 2；认证协议及会话/凭据管理 6；未分类 0。认证 GET 的登录/回调并非业务数据公开入口。
- OIDC 模式的普通 Ask 缓存按服务端 actor 分区；旧本地 durable 写入返回 422，检查/恢复/取消入口在认证后、durable IO 前返回 410，待持久会话具备主体隔离后另行开放。

T10b2浏览器已接入现有publications任务GET与POST action=cancel，没有新增路由或method、迁移或权限。先持久取消意图，GET读回cancelled/prepared/failed才能解除保护；200/409与网络未知分别核对，不自动重发，见[本地验收](2026-11-30-rag-ingestion-task-console.md)。

T10b3前端接入现有lifecycle GET/POST revoke、enable及只读proof，无新路由/method或delete命令。member仍按既有delete-document授权；viewer不读取includeInactive或生命周期记录。原UUID/CAS/GET收口、未知与损坏fail-closed已验收，见[本地报告](2026-11-30-rag-document-lifecycle-console.md)。

T10c1复用现有document-search GET能力与POST查询，无新增路由/method或权限。浏览器先核对metadata与能力的完整配置身份，POST回包再次核对；只读调试快照仅安全标量，不持久查询/候选/凭据，显式取消中止读取并隔离迟到返回。现有issued scope、预期主体与CSRF仍生效，见[验收报告](2026-11-30-rag-search-debug-snapshot.md)。
