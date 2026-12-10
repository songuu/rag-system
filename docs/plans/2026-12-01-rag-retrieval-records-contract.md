---
type: implementation-contract
status: complete
created: 2026-12-01
scope: T10d2a-safe-retrieval-records-and-search
acceptance_frozen: true
implementation_complete: true
verification_complete: true
---

# T10d2a 安全检索记录：开工边界

前置 T10d1b/T10d1 已完成本地验收，见[完成报告](../reports/2026-12-01-rag-ingestion-retry-ui.md)及[收据](../../.codex-tmp/t10d1b-final-confirmation.json)。收据原始 SHA 为 `5555556dea6ceb7add7ed8b5f5db7fe8389129bea7f536fcc0c5ffc33d57e46e`；1757 项源码摘要为 `93791e21d5a9b5beaf911afb7b825fd92bf73c792cc6e161e32725ae93c145a1`。

已保存开工源码清单，以及前置 395 项证据中 37 个项目文件的精确预像和映射。当前全部 52 个迁移保持原字节；新增编号在实际编写迁移前重新核对，当前不占用编号。

本文件从[已批准父计划](2026-11-30-rag-ingestion-retry-and-records.md)收敛下一片范围，尚待代码证据核对后冻结。仅建立开工边界，不代表记录功能已经实现或验收。

## 本片结果

- 先接 search 的服务端安全摘要、当前主体/当前库的只读分页，以及独立记录面板。Ask/eval 接入留给 T10d2b。
- C1 当次内存调试快照及其合同保留；`/api/traces` 仍要求 manage-runtime，不作为普通用户记录页。
- 只有服务器生成的 execution UUID 可确定一条执行记录。客户端 requestId 仅作有限相关字段，不作为覆盖或跨主体幂等键。

## 数据与权限约束

- 白名单仅含身份与 scope、入口、配置身份、起止时间、固定终态/错误 code、服务端耗时、结果数量和最多 6 个安全阶段汇总。缺失值为 null，0 不改成缺失。
- 禁止 query、问题、提示词及其哈希；禁止文档/候选 ID、片段、模型输出、原始请求/响应、headers、cookies、tokens、DSN、trace payload 与任意 JSON 兜底。投影函数不接收原始 Request、正文或证据对象。
- 仅授权且能确定主体/库的执行可进入用户历史。读写再次核对当前主体、当前库权限及当前凭据的最小角色；viewer 不提升为 ingest。
- 默认只读自己的记录，不新增管理员跨用户查询权限。撤权、禁用、换号换库及迟到返回不得恢复旧记录列表。
- 一个服务器 execution 只写一个终态；失败、超时、取消和未执行 Embedding 如实保留。取消不证明外部 provider 已停止。

## 有界存储与故障行为

- 显式部署 profile 为 7 天保留、每主体/库最多 1000 条、每条最多 16KiB；缺失生产 profile 不宣称功能可用。
- 列表默认 20、最大 100；cursor 绑定主体、库与排序边界，无正文搜索、原始 trace 链接、CSV 或批量导出。
- 记录故障不改变原检索事实，不重发检索、不延长原检索总预算；向界面明确区分记录不可用与空列表，并保留安全计数。
- 事务有界清理最旧元数据，读取立即过滤过期项。独立分批清理 CLI 默认预览；执行只涉及本表元数据，最小 DELETE 权限须经原生验证。语料、任务和模型日志不在清理范围内。

## 冻结前要核对的代码证据

1. search 的实际授权、配置身份、执行预算、权威终态与取消边界；确认摘要写入故障的反馈不破坏既有响应协议。
2. 现有 query 授权锁、服务端主体/库获取、最小 PG 角色与迁移能力探测；确定是否需要 query 专用窄锁端口。
3. 当前搜索面板的身份切换、请求取消与迟到结果围栏；确认记录面板独立于 C1 内存快照。
4. 当前完整迁移清单及并行文件归属；冻结具体 SQL、字段类型、固定错误集与 cursor 协议后再写实现。

先补白名单拒绝、终态幂等、分页隔离、保留/条数上限、当前 query 角色、撤权竞争与故障预算红测，再实现。退出需真实受限 PG/HTTP、React/Next Chrome、三类复审与 SQL 专项、同源码原五门禁和完整迁移逐 SHA 产物审计。当前 T10d2a、T10d2 和整体 T10 均保持未完成。

## 2026-12-01 冻结补充

以上四项已完成只读核对，证据为 `.codex-tmp/t10d2a-storage-architecture.json`、`.codex-tmp/t10d2a-ui-inventory.json` 和当前 search/runtime 源码。原草案精确预像保存在 `.codex-tmp/t10d2a-contract-draft-before-freeze.md`。编写前再次核对仍为 52 个迁移，本片使用独立新增 0053，不修改前 52 个 SQL。

- 首片生产能力仅支持 `RAG_ACCESS_MODE=oidc`、统一发布 active 和显式 `RAG_RETRIEVAL_RECORDS_PROFILE=search-records/v1`。缺失/错误 profile、固定 token/local-dev 或旧检索路径不降级为内存历史，列表返回固定 unavailable；旧 search 的 JSON、HTTP 状态及预算保留。Ask/eval 仍未接入。
- execution UUID 服务端生成；correlationRequestId 仅保留规范 UUID，否则 null，避免任意客户端 header 文本进入历史。授权身份为瞬时参数，不保存 credential ID、role 或 session 数据。scope 和 actor 存入记录以限定归属。
- DTO 闭合字段：executionId、correlationRequestId、entrypoint(search)、actorId、tenantId、corpusId、configSource(active/legacy/null)、configRevision(string/null)、configDigest/indexFingerprint(null 或 sha256)、startedAt/endedAt、elapsedMs、terminal(succeeded/failed/timed-out/cancelled)、code(SEARCH_OK/SEARCH_FAILED/SEARCH_TIMEOUT/SEARCH_CANCELLED/SEARCH_CONFIGURATION_UNAVAILABLE/SEARCH_REJECTED)、resultCount、embeddingExecuted(boolean/null)、stages。阶段仅 name(dense/lexical/fusion/parent-dedup/rerank/context)、state(completed/disabled/empty)、elapsedMs/inputCount/outputCount，最多 6 个唯一名称；未知 null，0 保留。结果/阶段计数上限 2147483647，耗时上限同值。时间规范 UTC ISO 毫秒。
- 检索响应选定时封存一次终态。运行时只增加标量观察端口，区分既有 timeout、请求取消与实际 Embedding 调用；不透传候选/证据，不修改既有超时和错误响应语义，迟到 provider 不能二次封存。取消仅证明服务端观察到取消。
- 使用本地 Next `after` 在响应后执行一次有界元数据写入：独立总预算 500ms（含连接及事务），连接至多 100ms，SQL/锁使用剩余绝对期限，超时销毁专用连接；不重用可等待 5 秒的 app pool，不新增检索重试或检索等待。响应 header 明确 scheduled/unavailable/disabled；scheduled 不表示 committed。宿主未执行 after、提交回执丢失及故障均可能无记录，不能承诺完整审计。失败只增加固定维度安全计数。
- 列表 GET `/api/knowledge-bases/[corpusId]/retrieval-records`，pageSize 默认 20、最大 100，cursor 规范 base64url、绑定 actor/tenant/corpus/排序/页尺寸；可选 focusExecutionId UUID 与 cursor 互斥，只读核对同主体执行是否已可观察。响应 focus 为 observed/not-observed/null，not-observed 不证明从未提交。整个页面最大 2MiB，记录最大 16KiB。
- 新表单行不可变终态，typed stage arrays，无 JSON payload。复用 role-neutral `rag_lock_ingestion_authorization` 后断言 query，读写事务重查 principal/ACL/API credential 最小角色，读写仅当前 actor+scope。app metadata 凭据与 provider query-reader 完全分离；不新增跨用户 API。
- 写事务按 actor+tenant+corpus advisory lock 串行，保留 7 天、最多 1000；过期读取立即隐藏，清理有界。app 仅本表白名单 SELECT/INSERT/DELETE，无 UPDATE/TRUNCATE。独立 cleaner 只 SELECT(execution_id,expires_at)+DELETE 本表，CLI 默认预览、执行单批默认 100 最大 1000，不授予 UPDATE、不使用要求 UPDATE 的 FOR UPDATE SKIP LOCKED。
- UI 独立于 C1，当页仅内存，GET 翻页/刷新，未保存的新执行须明确“尚未确认，记录可能暂不可用”，不能显示为保存成功。身份、库或角色变化清空页面，迟到读取/解析/错误/finally 均受 owner+generation 围栏。

冻结为 L4 数据隔离改动。上述退出门禁、原生授权/保留/超时负例、Chrome 和严格产物审计全部通过后才标记完成；本冻结不等于验收。

## 完成凭据

本地同版本验收完成，见[完成报告](../reports/2026-12-01-rag-retrieval-records.md)。冻结起点的精确字节保存在 `.codex-tmp/t10d2a-contract-frozen-v4.md`；Ask/eval、整体 T10 与生产放行仍未完成。
