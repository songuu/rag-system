---
type: api-capability-inventory
date: 2026-11-09
baseline_commit: 1f799dfb711cb778dc73d16eb3377325eeee8176
status: implementation-working-tree
---

# RAG API 能力清单

本清单覆盖 77 个 route.ts、136 个 HTTP 方法导出。清单于本轮 T00/T02 实施工作树生成。管理配置与 Ollama 的 GET 已要求 query 并按角色脱敏，POST 在请求体解析之前要求 manage-runtime；网关与环境重载的证据见同日首批实施报告。通过源码追踪直接守卫、MiroFish/知识图谱 wrapper、legacy fail-closed 和持久化范围；未对生产接口执行写操作。

## 本轮已落实的边界

- 新增关闭 16 个无可信 scope 的 legacy routes，共 24 个 handler：analysis 三入口、entity-extraction、domain-vectors、intent-distillation、conversation-expansion、trace-trie、MAIC 六入口、MiroFish ontology/profile。生产或任意显式认证模式使用既有 legacy 策略返回 410，且先于读取请求、文件、模型或仓储调用；非生产 local-dev 演示仍可用。
- traces 列表/详情/feedback 原先 query 能力可访问工作区共享内容，现在收窄为 manage-runtime。DELETE 原本已有管理权限，保持原状。
- reinitialize、旧 upload/files、reasoning-rag、agentic/self/adaptive 与 Milvus sync/visualize 原本已 fail-closed，不把它们误报为生产匿名入口。
- MiroFish 项目/报告/模拟/交互经 resolveMiroFishRequestScope 调用 resolveRagSecurityContext；ontology/profile 是原先未保护的例外，本轮按 legacy 关闭。知识图谱经 resolveKnowledgeGraphHttpContext 与 source authority 继续检查；Prompt Optimizer 由服务端 context 传入 scoped store。
- model-selection 的 LLM 选择是请求级选择，不改全局；Embedding重建另行要求 reindex，并对任务 actor/tenant/corpus 验证，不能将普通模型选择误判为全局管理写入。

## 能力与角色

现有角色矩阵：viewer=query；member=query/ingest/delete-document；admin、owner=全部能力（另含reindex/manage-runtime）。现阶段共享 Token 的 actor/tenant/corpus 来自环境变量。旧模块缺少请求身份到仓储scope的可信传递时，单纯补一个认证调用仍无法证明隔离，本轮保持商业模式不可用，后续按 T03 接通。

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
| [ask](../../src/app/api/ask/route.ts) | POST/GET/PATCH | 直接或wrapper鉴权，详见证据 | POST query；durable POST / GET / PATCH manage-runtime（prepared-request / runtime） | src/app/api/ask/route.ts:24 |
| [context-management](../../src/app/api/context-management/route.ts) | GET/POST/DELETE | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/context-management/route.ts:46,120,359 |
| [conversation-expansion](../../src/app/api/conversation-expansion/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/conversation-expansion/route.ts:24,126 |
| [document-search](../../src/app/api/document-search/route.ts) | POST | 直接或wrapper鉴权，详见证据 | POST query + corpus scope | src/app/api/document-search/route.ts:56 |
| [documents/graph](../../src/app/api/documents/graph/route.ts) | GET | 直接或wrapper鉴权，详见证据 | GET query + publication scope | src/app/api/documents/graph/route.ts:15 |
| [documents/publications](../../src/app/api/documents/publications/route.ts) | POST/GET | 直接或wrapper鉴权，详见证据 | POST/GET ingest + publication scope | src/app/api/documents/publications/route.ts:17,53 |
| [documents](../../src/app/api/documents/route.ts) | GET/PATCH/DELETE | 直接或wrapper鉴权，详见证据 | GET query；PATCH ingest；DELETE delete-document | src/app/api/documents/route.ts:24,69 |
| [domain-vectors](../../src/app/api/domain-vectors/route.ts) | GET/POST | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/domain-vectors/route.ts:276,347 |
| [embedding-config](../../src/app/api/embedding-config/route.ts) | GET/POST | T00/T02 主 agent 处理，见管理接口回归 | 写入/测试 manage-runtime；读取按公开投影与管理详情拆分 | src/app/api/embedding-config/route.ts:20 |
| [entity-extraction](../../src/app/api/entity-extraction/route.ts) | GET/POST/DELETE | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/entity-extraction/route.ts:82,172,295 |
| [files/[filename]](../../src/app/api/files/[filename]/route.ts) | DELETE | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/files/[filename]/route.ts:16 |
| [files](../../src/app/api/files/route.ts) | GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/files/route.ts:12 |
| [health/live](../../src/app/api/health/live/route.ts) | GET | 有意公开 | 最小存活信息 | src/app/api/health/live/route.ts:3 |
| [health](../../src/app/api/health/route.ts) | GET | 有意公开 | 脱敏readiness（模型名称/依赖状态）；建议限流，非管理凭据接口 | src/app/api/health/route.ts:20 |
| [intent-distillation](../../src/app/api/intent-distillation/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/intent-distillation/route.ts:421,568 |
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
| [traces/[traceId]/feedback](../../src/app/api/traces/[traceId]/feedback/route.ts) | POST | 直接或wrapper鉴权，详见证据 | POST manage-runtime（本轮收窄，actor级授权留T03） | src/app/api/traces/[traceId]/feedback/route.ts:12 |
| [traces/[traceId]](../../src/app/api/traces/[traceId]/route.ts) | GET | 直接或wrapper鉴权，详见证据 | GET manage-runtime（本轮收窄） | src/app/api/traces/[traceId]/route.ts:12 |
| [traces](../../src/app/api/traces/route.ts) | GET/DELETE | 直接或wrapper鉴权，详见证据 | GET/DELETE manage-runtime（本轮收窄GET） | src/app/api/traces/route.ts:9,48 |
| [upload](../../src/app/api/upload/route.ts) | POST/GET | 生产/认证模式 410；仅非生产 local-dev 可用 | 保持关闭，接入scope前不提供商业访问 | src/app/api/upload/route.ts:20,167 |

## 待 T03 处理的敏感数据边界

1. trace 存储并非匿名可读，但原始列表/详情只按部署 defaultTenantId 过滤，列表还合并进程内全局 traces。证据：src/lib/persistence/trace-store.ts:18、36、59；src/lib/persistence/postgres-trace-store.ts:129、147、317。尚无 corpus/actor 级权限，也未依据文档当前可见性过滤 trace 内原始上下文。此次将列表/详情/反馈限制给管理员；恢复用户自助历史/反馈时必须先接入 actor/corpus 授权。
2. MAIC 的仓储SQL含 tenant/corpus 条件，但均取部署配置的 defaultTenantId/defaultCorpusId，并未从请求授权派生（src/lib/maic/course-store.ts:scopeValues）。因此不能以“SQL存在tenant字段”视作HTTP鉴权；目前整体按legacy关闭。
3. MiroFish ontology/profile artifact cache 先前由内容计算key、没有请求scope。即使生成模型override受allowlist限制，也不能代替认证；此次按legacy关闭。
4. health/live 只有存活信息；health 只提供脱敏模型名称与readiness，不返回DSN或密钥，且不会初始化语料（src/app/api/health/route.ts:publicModelConfig）。其匿名访问与管理详情、原始知识库内容不是同一级别；生产探测还需网关限流与运维策略。

## 回归证据

- 新增 src/app/api/legacy-surface.security.test.mjs。修复前原始38项全部失败，明确暴露未经守卫的请求读取/业务调用及 trace viewer/member 权限过宽。修复后增加匿名拒绝、owner/admin 正常管理和 local-dev 课程读取正例，共48项通过。
- 命令：node --test --test-reporter=tap src/app/api/legacy-surface.security.test.mjs src/app/api/traces/route.test.mjs src/lib/security/legacy-route-policy.test.mjs。结果：54通过、0失败、0跳过。
- 新测试转译真实 handler，复用真实 legacy/auth helper；供应商、仓储和文件IO以会报错的依赖替身隔离，拒绝路径断言未发生业务调用。此证据不等于生产部署或全仓测试通过。
- 分类统计：legacy关闭 32 路由；直接/wrapper授权 43（含本轮模型管理三入口）；公开健康探测 2；未分类 0。
