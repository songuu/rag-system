---
type: implementation-plan
status: in-progress
created: 2026-11-30
scope: T10d-ingestion-retry-and-safe-retrieval-records
implementation_complete: false
verification_complete: false
t10d1a_implementation_complete: true
t10d1a_verification_complete: true
t10d1b_implementation_complete: true
t10d1b_verification_complete: true
t10d1_implementation_complete: true
t10d1_verification_complete: true
t10d2a_implementation_complete: true
t10d2a_verification_complete: true
t10d2b_implementation_complete: true
t10d2b_verification_complete: false
t10d2_implementation_complete: false
t10d2_verification_complete: false
---

# T10d 安全失败恢复与检索记录

前置[T10c2 本地验收](../reports/2026-11-30-rag-next-role-journeys.md)已完成：同一1724项源码摘要`2e768f1eb43d2ca14bfe688ee0dc87fb45bd52b8cb15769d3f6cc880bf125738`，原五门禁、4817项测试（4690通过、127条件跳过）、原生PG50、Chrome10组/70次RSC与严格产物审计通过。T10d1a 已完成本地服务端验收，见[本片报告](../reports/2026-12-01-rag-ingestion-retry-server.md)；原收据保持。T10d1b 已完成恢复界面与未知结果保护的本地验收，见[界面报告](../reports/2026-12-01-rag-ingestion-retry-ui.md)；T10d2a 已完成；T10d2b 实现与预验完成，待稳定源码上的完整退出验收，见[进度](../reports/2026-12-01-rag-retrieval-records-entrypoints-progress.md)。

[总计划T10](2026-11-09-rag-commercial-readiness.md)仍包含失败重试、调试与线上检索记录。[父项核对](../../.codex-tmp/t10c2-parent-exit-audit.json)确认这两项尚未收口。因此按T10d1服务端→T10d1界面→T10d2记录存储/搜索→T10d2三入口的顺序推进，全部通过后再核对T10退出条件并进入T11。T11的严格证据、人工语义质量、正式负载和生产发布不由本计划证明。

## 已核对的约束与设计选择

| 事实 | 当前源证据 | 对实现的约束 |
| --- | --- | --- |
| `failed/prepared/cancelled`终态不可变，身份与fence不可倒退 | `db/postgres/migrations/0030_ingestion_jobs.sql`的`rag_guard_ingestion_job` | 不把原失败行改回queued，不改旧trigger来绕过保护 |
| 一个job独占一个`upload_id`；原件按256KiB存储，最多50MiB/200块，受理后不可改 | 同迁移的jobs唯一约束、source trigger；`ingestion-job-store.ts`常量 | 新任务不能直接复用原upload_id，也不整文件读进浏览器或Node |
| documentId固定为`upload:<外部requestId>`，`accept()`相同输入只返回原job | `postgres-ingestion-job-store.ts:25`、`:63`、`:82`、`readJob()` | 重受理必须有新requestId/documentId及新upload，原失败记录继续存在 |
| `retry()`要求当前未过期lease；`readSource()`也要求有效lease | `postgres-ingestion-job-store.ts:139`、`:157`；`ingestion-worker.ts` | 不暴露worker内部retry，不给终态任务伪造lease读取原件 |
| 发布交接以内部`job.id`作为queue request key；HTTP外部身份为`job.requestId` | `ingestion-worker.ts`的`handoff`/`enqueue(lockedJob.id,...)`；publications GET | 原交接检查使用旧`job.id`，不能误查外部requestId；还需检查原documentId已有发布状态 |
| 配置写入、enqueue与handoff共用同一DB配置锁 | `0028_knowledge_config_revisions.sql`、`0034_publication_lifecycle_runtime.sql`、store的`lockConfig()` | 复用SQL定义的锁键和read-committed隔离，不在JS另造锁键 |
| 开工时POST只支持上传/cancel；本片已加服务端retry，任务UI仍仅有核对、取消、移除 | `src/app/api/documents/publications/route.ts`；`IngestionTasksPanel.tsx` | 先交付真实后端能力，再显示恢复按钮 |
| C1是当前页面的白名单内存快照；traces含input/output且读取需manage-runtime | `search-debug-state.ts`、C1合同；`src/app/api/traces/route.ts`、`postgres-trace-store.ts` | 新记录使用独立安全投影和逐主体/库ACL，不开放原始trace |

选择**“重试：创建关联的新任务”**，不选择原UUID重开。这样原失败审计、三次自动尝试上限和旧取消意图保持原义；旧UUID的迟到cancel不会影响新任务。新受理仍不等于发布，发布结果继续走现有T05/T07协议。

## T10d1a：原件恢复受理与HTTP核对（优先，L3）

本片已完成服务端闭环，现有publications路由支持严格的`POST ?action=retry`与`GET ?action=retry`。界面按钮由T10d1b承接。

### 1. 身份、原件与重复发布前置条件

1. POST仅接收`parentRequestId`与新的`retryRequestId`，原件/配置身份由服务端从锁定parent派生；小JSON有界、拒绝未知字段。tenant、corpus、actor、role、credential均从当前服务端context产生。保留ingest、当前ACL/凭据收窄、Cookie CSRF和intake暂停检查。
2. 最小版本仅允许当前主体恢复自己在同一accessMode/库提交的失败任务；不引入管理员跨主体原件克隆权限。缺失、外库或外主体按不可用处理，不泄露任务是否存在。新job绑定当前主体、当前权限与当前凭据ID，不复制旧角色或旧credential。
3. 在同一事务按现有配置锁→原job行锁顺序读取，要求旧状态确为`failed`且没有有效lease。`queued/running/prepared/cancelled/unknown`均不恢复。按原内部`job.id`核对publication queue，按原documentId核对已有request/head/attempt；任何已交接、已存在发布状态或核验不可用都拒绝，不能只相信UI的failed标签。
4. 原件元数据、块序、总字节数和原始SHA必须完整可读；没有原件、块损坏或已清理则明确要求重新选择文件，不能借用其他任务的原件。
5. 当前active/legacy配置身份必须与旧快照的source/revision/configDigest/indexFingerprint一致，且模型准入仍有效。配置/解析/Embedding变化返回稳定冲突，不默默使用新配置，也不绕过T04重建规则。旧快照中没有凭据可复用。
6. 首片拒绝已绑定连接器的任务，包括0049锚和0050版本记录；改变外部requestId会改变`upload:`身份，不能悄悄脱离连接器logical-document/head协议。用窄化的服务端存在性检查，不为此授予普通应用全量连接器写权限。连接器重试由其版本协议单独承接。

### 2. 原子复制与幂等回执

- 已新增不可变`ingestion_manual_retries`，绑定scope、parent/root/child请求、深度及包含冻结源/配置身份的intent digest。外键限制同scope；每个parent最多一个child；同retry UUID/同输入返回同一child，异输入冲突。已存在child时不再复制原件，返回可授权核对的原关联。
- 默认每条恢复链最多3个手工child。每个child仍独立执行现有最多3次worker自动尝试；旧attempts/lease_generation不重置。只允许继续恢复最新的failed child，不从旧parent并行分叉。这个限制是本功能的局部界限，不代表T14已实现工作区总配额。
- 新upload、新job与关联回执在一个受理事务提交。提炼现有`accept()`的事务内有界写入，新增仅供该事务使用的failed-source块读取端口；不复用需要lease的公开`readSource()`，不提供原件下载路由。逐块读取/复制并重新计算SHA，验证原件身份后才插入job；块≤256KiB、总量≤50MiB，不使用整文件Buffer。
- 不修改0030的`upload_id unique`、终态不可变或documentId约束；新job的documentId仍是`upload:<retryRequestId>`。完整回执与新原件持久化后才202，失败/取消全部回滚。锁等待、语句和总预算沿现有受理上限，保持150秒idle_in_transaction限制与原HTTP预算，copy另有120秒单调总deadline；新增copy路径须测RSS和锁占用，不能预称已达正式时效。
- 受理和提交前用`assertIngestionAuthorized(...,{lock:true})`复核当前权限；worker继续在原件读取、模型调用与handoff前后做既有当前授权/配置校验。新复制源受既有immutable trigger保护。
- 丢COMMIT ACK返回新retry UUID的unknown。GET必须同时核对parent/child关联、scope和主体，不能仅以任意新job存在当作该恢复成功。`not_observed`不证明以后不会提交；未知意图只读核对原UUID，不自动重发POST、不换UUID、不按超时自动解锁。

### 3. 文件责任与红测

| 责任 | 主要文件（新文件为拟新增） | 必须先失败的行为 |
| --- | --- | --- |
| 数据约束与最小应用权限 | 新迁移，编号开工重新冻结；`ingestion-job-store.ts`、`postgres-ingestion-job-store.ts`及测试 | 原终态被重置；跨scope关联；并发双child；UUID异输入；链深度超限；复制失败残留 |
| 恢复协调与服务端投影 | 拟新增`src/lib/documents/ingestion-retry.ts`及测试；复用`ingestion-authorization.ts`、配置store、publication queue | 用外部UUID误查queue；旧配置/原件缺失；旧主体被当新主体；已交接/旧head被重复受理 |
| HTTP接入与受理能力 | `src/app/api/documents/publications/route.ts`及route/integration tests；`publication-reader-capability.ts` | viewer、跨库/主体、缺CSRF、intake暂停；action重复/多余字段；未知ACK错误回显或重放 |
| 原生fixture与发布链兼容 | 新`scripts/tests/ingestion-retry*.test.mjs`；复用T05隔离PG/worker模式 | 两个真实连接并发、撤权/激活竞争、copy中断、commit丢ACK、旧租约/旧cancel、只交接一个child |

T10d1a退出：真实受限PG LOGIN、HTTP与store闭环证明新job/原件/回执一致，原failed行及旧fence未变，worker只将child交给既有queue一次。应用角色不能改回执、改原件或改终态；不以mock202代替真实事务证明。随后做三类源码复审、同源码原五门禁及当前全部迁移严格产物审计，才进入界面片。

## T10d1b：明确的新任务恢复UI（依赖T10d1a，L3）

本片已完成，收据绑定当前精确源码快照。恢复写入要求具备稳定主体/库身份的OIDC工作区与Web Locks；固定实例和缺锁浏览器保留只读核对。原failed记录保留，child使用服务端规范创建时间。见[完成报告](../reports/2026-12-01-rag-ingestion-retry-ui.md)。

- 扩展publications能力/状态安全投影，提供服务端可观察的恢复可用性与固定拒绝原因；布尔值只是展示依据，POST再次授权。只有确认failed、无未知取消/提交意图且资格满足时显示“重试（创建新任务）”。不把prepared或发布失败与准备failed混为一类。
- 复用`ingestion-task-client.ts`的issued snapshot/代次、认证transport和scope storage；拟新增`ingestion-retry-state.ts`记录parent/new UUID意图。先落意图再单次POST，失联只GET同一关联。刷新、换号/换库、降权、storage损坏和迟到响应不能恢复旧控件或生成另一个child。
- `IngestionTasksPanel.tsx`展示原失败任务→新任务关联，原错误/attempts继续保留；`DocumentManagementWorkspace.tsx`只在确认受理后把新child加入既有任务集合/轮询，不创建第二套轮询。旧取消journal继续按旧requestId绑定。
- 先做state/client/真实React红测，再接UI。Chrome使用实际Next/RSC，至少覆盖成功、双击/双标签、原件缺失、配置变化、已交接、unknown恢复、旧cancel迟到、两账号两库、viewer/member/admin及凭据撤销。所有事务结果未知期间保持相应写入围栏，不以页面刷新重发。
- 本片独立完整五门禁、原生PG/HTTP回归、三类复审和严格产物审计后，才把“安全人工失败恢复”标为完成。

## T10d2a：最小安全记录与搜索入口（依赖T10d1退出，L3）

本片已完成本地快照验收，见[完成报告](../reports/2026-12-01-rag-retrieval-records.md)。下一片为 T10d2b；T10d2 和整体 T10 继续待办。

保留C1的内存快照及原合同；新增独立的服务端安全记录，不扩展原始trace权限。拟新增`src/lib/rag/retrieval-records.ts`、`src/lib/persistence/postgres-retrieval-record-store.ts`及测试，独立schema/白名单SQL列，禁止任意JSON输入输出兜底。

- 仅记录服务端产生的execution UUID、有限correlation requestId、entrypoint、principal/tenant/corpus、配置source/revision/digest/indexFingerprint、起止时间、终态/固定错误code、服务端耗时、结果数量与最多6个安全阶段汇总。缺失值为null，0仍为0。禁止query/问题/提示词、文档与候选ID、片段、原始请求/响应、模型输出、header、cookie、token、DSN及原始trace payload；不以查询哈希变相保留可枚举正文。
- execution UUID由服务器新建；客户端requestId只作相关字段，不能作为跨主体覆盖键。唯一终态写入，重入不会重复记录；不允许客户端POST“成功/已取消”覆盖服务端事实。失败、超时、取消和未执行Embedding如实记录；取消不等于外部provider已停止。
- 首先接`src/app/api/document-search/route.ts`在已有认证/配置解析及权威执行周围收敛安全摘要；投影函数不接收原始Request/正文/证据对象。拒绝未经授权或无法确定scope的请求进入用户历史。record写入失败显示“记录暂不可用”并有安全计数，不伪造成功记录、不延长原检索总预算或重发检索。
- 记录读写都校验当前主体/当前库权限，凭据角色取当前最小值。若现有授权锁仅支持ingest，新增query专用窄授权锁端口，不能给viewer临时提升为ingest。普通用户默认只读自己的记录；本片不新增管理员跨用户查询权限。撤权/禁用后新读拒绝，换主体/库立即清空旧列表与迟到返回。
- 拟新增`src/app/api/knowledge-bases/[corpusId]/retrieval-records/route.ts`只读分页；默认20、最大100，cursor绑定主体/库/排序边界。以固定白名单行展示，无原始trace链接、正文搜索、CSV或批量导出；`/api/traces`继续保持manage-runtime。
- 部署profile显式配置7天保留、每主体/库最多1000条、每记录最多16KiB；缺失生产profile时该功能不宣称可用。存储事务有界清理最旧记录防止条数无限增长；过期读取立即过滤，独立分批清理CLI默认只读预览，执行模式与索引/最小DELETE权限经原生验证。只清理本表元数据，不删语料/任务/模型日志。正式容量、TPS和全工作区配额仍由T14验证。
- `DocumentSearchWorkspace.tsx`增加独立安全记录面板及client/state测试，当前`SearchDebugPanel`仍只显示当次内存快照。浏览器不持久化查询、片段或token，不把运维trace列表作为普通用户记录页。

T10d2a退出：先完成投影/拒绝字段、按主体库分页、条数/保留期/并发终态幂等、query角色与撤权竞争、store故障预算红测，再执行真实PG/HTTP、React/Next Chrome和原完整门禁；此时只声明search记录完成，Ask/eval仍待下一片。

## T10d2b：Ask/eval终态与保留闭环（依赖T10d2a，L3）

- 复用安全记录端口，接`src/lib/rag/core/request-execution.ts`、`src/app/api/ask/publication-runtime.ts`及`src/lib/rag/eval/publication-eval-runtime.ts`的实际授权执行边界；与`publication-search-runtime.ts`、`corpus-query-runtime.ts`的嵌套调用共享同一execution上下文，避免一次Ask或eval样本被重复记成两次独立用户检索。
- Ask仅在result/error权威终态形成一条摘要，SSE draft/status/heartbeat不形成记录；客户端断开、总预算超时、迟到provider返回不得再生成第二终态。eval的配置观察/模型身份探测不是检索，不伪造成功记录；每个实际样本以服务端执行身份入账并绑定运行身份，不暴露评测正文。
- 加三入口同配置身份、终态数量、取消/断流/迟到、保留过期与清理失败的组合红测；记录写失败不改变原T09已冻结的响应/流协议、令牌预算与当前权限最终校验。
- 以真实PG/HTTP、实际Next只读记录页、全三入口本地固定响应测试、三类复审、同源码原五门禁及当前全部迁移逐SHA产物审计结项；固定响应只证明协议，不是T12人工质量、正式负载或生产放行。

## 实施顺序与共同门禁

| 顺序 | 最小可独立验收片 | 退出后允许推进 |
| --- | --- | --- |
| 1 | T10d1a：新任务关联受理、原件有界复制、HTTP原UUID核对 | T10d1b |
| 2 | T10d1b：有资格的failed任务UI、unknown围栏、真实用户旅程 | T10d2a |
| 3 | T10d2a：安全记录store、search写入与当前主体分页、保留限制 | T10d2b |
| 4 | T10d2b：Ask/search/eval终态组合与保留/清理闭环 | 核对T10父项，再准备T11 |

每片先保存已验收收据和拟修改旧文档的预像，冻结当时源文件、配置、依赖与完整迁移集；0050仍归连接器。本片开工后冻结使用0051；后续编号仍须重新核对，不改旧50个迁移字节。新增SQL/索引/最小角色授权须做数据库专项复审，不以新增测试数量替代权限证明。

测试固定原预算与业务断言，保留每次失败和取消记录；独立代码/TypeScript/静态权限复审绑定同一文件SHA。最终运行原`pnpm test`、前置tsc、全仓lint、`pnpm build`、后置tsc以及原严格审计的明确数量适配，源码前后必须一致；条件skip不计为真实通过。新原生夹具仅用自有回环/tmpfs容器，核对真实LOGIN/DB身份、当前全部迁移和清理，不复用生产DSN，不打印密钥，不更改其他任务文件。

T10d1a已完成实现、真实受限PG/HTTP/worker、三类复审与SQL专项、同源码原五门禁及51迁移严格产物审计；见[完成报告](../reports/2026-12-01-rag-ingestion-retry-server.md)。T10d1b与T10d1已完成本地快照验收；T10d2和整体T10仍未完成。下一片为T10d2b的Ask/search/eval终态组合，见[界面报告](../reports/2026-12-01-rag-ingestion-retry-ui.md)。生产迁移、部署、物理删除和提交/推送不在本次执行范围。
