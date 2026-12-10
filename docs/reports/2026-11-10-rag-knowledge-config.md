---
type: implementation-report
date: 2026-11-10
scope: commercial-rag-t04
status: local-validation-complete
---

# T04 知识库配置与版本

本轮实现服务端知识库配置 schema、不可变修订、draft/active、共同 head version 的 CAS，以及统一发布路径的配置快照。配置 API 使用已有 OIDC 会话、API 凭据和逐请求知识库 ACL；未配置生产身份参数，未执行生产迁移或发布。

配置结构参考原商用化计划，复用项目已有 publication retrieval policy、切分引擎和发布队列。新增能力通过现有执行路径验收；未实现的字段可以保存为合法草稿，激活时明确返回 422，不把草稿可保存等同于功能可用。

## 已实现的行为

- `src/lib/knowledge/config-schema.ts`：严格、全层级、最大 32 KiB 配置校验；拒绝未知字段、凭据字段和非 JSON 数据；元数据类型与过滤值关联校验。生成完整配置摘要和独立索引指纹，避免上下文预算等查询设置触发无关索引变化。
- `0028_knowledge_config_revisions.sql`：配置 head、只追加修订和审计；同一 head version 用于保存与激活，防止相互覆盖。数据库约束、触发器及列级授权共同保护不可变性，直接应用角色 SQL 也不能绕过已有资料的首次激活检查。
- `config-http.ts`：5 个路由、6 个方法。active 读取要求 query；草稿、激活、显式旧配置导入与历史要求 reindex（知识库 admin/owner），不需要实例系统管理员。Cookie 写入校验 Origin/CSRF，跨 scope 返回 404；授权早于正文和配置 IO。
- `config-resolver.ts`：一次请求冻结完整快照，Ask、检索、调试及评测携带相同配置身份。查询与回答使用同一快照，评测使用修订前提条件防止观察配置与实际请求之间漂移。数据库读取失败、损坏配置均关闭；只有读取成功且 active 明确为 null 才使用 legacy。
- 上传和预览使用相同配置驱动的准备引擎。上传在耗时解析/Embedding 后，通过短事务锁重新核对 active 修订再入队；配置切换后，旧准备结果不能被接收为新配置的资料。网络调用不持有配置事务锁；丢失 COMMIT 结果保留请求级未知提交语义。
- 旧配置显式导入 draft，不自动激活；投影使用实际 provider 的模型解析和维度，忽略旧的非运行时别名，不复制密钥或服务地址。配置激活及每次 active 解析重新检查实例模型白名单。
- 当前 active Embedding 绑定实例批准源模型、已存在的内容寻址 alias、模型摘要、维度和运行时修订；上传、查询及查询向量缓存命中均复验，不创建 alias。知识库管理员不能借历史 alias 绕过当前模型出口策略。

## 激活范围和限制

当前统一发布执行支持 Ollama 固定 alias/revision、内置解析 general/one，以及已配置 Docling 的受支持切分模式；解析器修订必须与实际准备引擎一致。支持 semantic/keyword/hybrid、候选预算、RRF/加权融合、已有评分阶段阈值与中文词法 profile，以及回答模型、上下文和输出预算。

OCR、父子块、自定义分隔符/文本预处理、自定义元数据/过滤、重排、严格证据和流式输出等尚未接入统一执行，激活明确拒绝。它们分别由后续 T06/T09/T11 承接。控制台配置界面属于 T10，本轮只提供服务端契约。

空知识库可首次激活已固定且可执行的配置。有已发布或待发布资料、却缺少历史准备身份验证的知识库返回 `409 KNOWLEDGE_CONFIG_LEGACY_INDEX_UNVERIFIED`；保留旧 active/legacy 行为，不推断历史解析器身份。已有 active 的索引指纹发生变化返回 `409 KNOWLEDGE_CONFIG_REINDEX_REQUIRED`，后续 T08 的验证重建授权才能切换。本轮未实现索引重建或历史资料迁移，不能算作 AC-07 完成。

V1 只使用实例当前批准的一个 Embedding 源配置，不提供每库多提供商凭据路由；源模型发生摘要变化时拒绝继续使用不匹配的旧 alias。上传仍受原有同步准备和文件上限约束，50 MB/先持久化再异步准备由 T05 实施。

## 验证证据

环境为 Windows、Node 22.22.0、pnpm 12.3.4。新增 PostgreSQL 测试仅使用本任务创建的 PostgreSQL 17 临时容器、回环端口、独立 owner/application 身份及专用测试库；连接前拒绝远端、普通库及 URL 覆盖参数。没有使用业务库或付费模型服务。

| 检查 | 结果 | 日志 |
| --- | --- | --- |
| 配置、上传、模型源、Ask/search/debug/eval 定向组合 | 162 pass、0 fail、2 skip；两个 skip 是单独显式执行的 PostgreSQL 集成，不计作通过 | `.codex-tmp/t04-final-targeted.log` |
| 真实 PostgreSQL/HTTP 配置与存储集成 | 4/4，0 skip；含应用身份、ACL/CSRF、并发 CAS、不可变授权、直接 DML 防护和实际发布队列 fence | `t04-http-and-store-postgres-green.log` |
| 新迁移后的真实 OIDC HTTP/SDK/PostgreSQL 回归 | 3/3，0 skip；保持原回环及专用库限制 | `t04-auth-schema-compat-green.log` |
| 源模型许可及上传 HTTP 错误契约 | 28/28，0 skip；拒绝源 tag 移动、策略收紧及缓存借用 | `t04-source-authorization-final.log` |
| 检索模型策略错误契约增量 | 27/27，0 skip；底层检索与 GET/POST 保留安全 `MODEL_NOT_ALLOWED` 403，未构造后端 | `t04-search-policy-status-green.log` |
| 完整 `pnpm test` 最终复验 | 退出 0；TAP 摘要合计 3033 项、2954 pass、79 skip、0 fail；主脚本存在重复覆盖，不是去重用例数 | `t04-full-test-release.log`、`t04-full-test-summary.json`；构建追踪修复前的成功完整复验另存 `t04-full-test-final.log` |
| `tsc --noEmit --incremental false` | 最终退出 0 | `t04-typecheck.log` |
| 全仓 ESLint 及后续增量 ESLint | 均退出 0；全仓 0 errors / 55 既有 warnings | `t04-global-lint.log`、`t04-error-status-lint.log`、`t04-ui-fixture-review-lint.log` |
| API AST 与清单核对 | 90 路由、152 方法，未列入清单的 route 为 0；T04 新增 5 路由、6 方法 | `t04-api-count.json`、API 能力清单 |
| 构建追踪增量与真实 Turbopack 对照 | 28/28，0 skip；保留原时间预算、公共资产正对照与私有数据拒绝 | `t04-tracing-final.log` |
| 完整 `pnpm build` / postbuild | 退出 0；129 manifests、privateReferences=0、standaloneRaw=0，运行依赖从发布产物加载 | `t04-build-final.log` |
| 最终产物与开发声明核对 | 0028 配置迁移存在且 SHA-256 与源码一致；环境文件 0；构建生成的 Next 类型引用恢复为原值 | `t04-artifact-verification.json` |

保留红例：直接 DML 激活绕过、REPEATABLE READ 旧快照 fence、真实事务包装导致 CAS 409 误报 503、模型白名单与旧配置投影，以及检索 403 误报。修复采用共同数据库 advisory 锁、READ COMMITTED 限定和实际 callback 错误身份透传；没有修改历史迁移账本、弱化业务断言或延长测试时间预算。认证集成旧测试把最大迁移版本固定为 0027，已改为验证认证迁移确实存在，允许后续已应用迁移。

首次类型检查发现 ES2017 目标不允许 BigInt 字面量，已使用等价 `BigInt(...)` 构造修复，未调整全局编译目标。完整测试的 79 个 skip 不代表真实外部服务、质量或负载验收；正式商用质量与容量仍由 T12 承接。

首次完整测试停在共享工作树新增的 PDF 引用组件导入：旧 UI fixture 未声明 `CitationPagePreview` 和 `page-preview-contract`，原检索总数测试无法加载。修复仅为该 fixture 显式加载两个真实模块；未知导入仍抛错、原断言和生产 UI 不变，定向 48/48 通过，见 `t04-ui-fixture-green.log`。首轮全量日志为 `t04-full-test.log`，最终全量另存。

代码、TypeScript 与安全复审发现均已关闭。临时数据库容器、其 tmpfs 数据及私有凭据文件已清理，清理前核对了准确容器 ID、名称、镜像和回环端口；记录为 `t04-postgres-cleanup.json`，没有创建持久卷。共享工作树已有独立的 `0029_publication_citation_chunk.sql`，未修改它；计划中的后续新迁移预留编号顺延，实施前仍须重查空闲编号。

首次生产构建的编译、TypeScript 和页面生成均通过，但 postbuild 原始源码检查拒绝了 48 个文件。逐 NFT 定位到共享工作树的 `/api/v1/chat/completions`：该入口间接复用原生 Ask，未同步既有的路由级追踪排除（core 35、multimodal 13）。仅对这个精确路由添加同一 helper 的扩展名限定规则；不修改 v1 业务逻辑、检查器或运行资产。配置路由 NFT 未包含这些文件。红/绿配置测试、scoped lint、独立复审及真实编译器 28 项均通过，诊断见 `t04-trace-diagnosis.json`，首轮构建日志保留为 `t04-build.log`。

部署前需要按 G2 在目标环境审查并执行追加迁移；缺少配置表或读取失败会关闭请求，不降级使用未确认的全局设置。本轮仅在独立临时库验证迁移，未升级既有业务库。

T04 本地实现和完整门禁已完成，计划下一优先项为 T05 异步入库。未执行提交、推送、生产迁移或发布；未把 fixture 质量指标或跳过项标记为商用质量与容量放行。

后续实现更新：T05 已将 HTTP 上传改为原件/job 持久化后异步准备，见 [T05 验收](2026-11-10-rag-asynchronous-ingestion.md)。本报告的同步准备叙述为 T04 当时的验证快照；配置身份及短事务 fence 继续沿用。
