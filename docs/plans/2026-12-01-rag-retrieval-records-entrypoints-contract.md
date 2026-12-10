---
type: implementation-contract
status: awaiting-source-stability
created: 2026-12-01
scope: T10d2b-ask-search-eval-terminal-records
acceptance_frozen: true
implementation_complete: true
verification_complete: false
---

# T10d2b：Ask/search/eval 安全终态记录

前置 T10d2a 已完成本地同版本验收，见[报告](../reports/2026-12-01-rag-retrieval-records.md)与[收据](../../.codex-tmp/t10d2a-final-confirmation.json)。收据原始 SHA 为 `e0b932ff4cf90cfa31f7309f022294f556731db33ee88b81eff3af9aa19b5fbb`，1785 项源码摘要为 `1a84cf144e8ff1c261bbe82fd247370deb2fba61963b09b0883597c8e285ec0a`。

已保存开工源码清单和前置 224 项证据中 55 个项目文件的精确预像，53 个迁移作为开工基线保留。尚未分配新增迁移编号；实际编写前重新核对完整清单。本文件是[已批准父计划](2026-11-30-rag-ingestion-retry-and-records.md)的下一片准备，不代表验收合同已冻结或功能已实现。

## 结果边界

- 复用安全记录端口接入 Ask/eval 的实际授权执行；嵌套调用共享服务器持有的执行上下文，一次 Ask 或一个实际 eval 样本只产生一个终态，不能信任客户端字段或 header 声明入口/父执行。
- Ask 只在权威 result/error 终态封存；SSE draft/status/heartbeat 不形成记录。取消、断流、总预算超时及迟到 provider 不产生第二终态；取消不证明模型已停止。
- eval 的配置观察、模型身份探测不是实际样本，不记为成功检索。样本须能绑定服务器确定的主体、知识库、配置身份及运行身份，不持久化评测正文、查询哈希或模型输出。
- 保留闭合 DTO/SQL 白名单、当前 query 授权及 credential 最小角色、只读自己、7 天/1000 条/16KiB、缺失与 0 区分、记录故障不改变原检索事实。入口/code/schema 的兼容扩展方案待代码证据核对后冻结。
- 不改原 T09 的 JSON/SSE 协议、令牌预算、绝对执行期限及最终权限围栏；不重发 Ask、检索或 provider 请求。普通用户不获得原始 trace 或管理员跨用户记录能力。

## 冻结前的核对与测试

1. 盘点 `request-execution.ts`、Ask route/publication runtime 中的权威终态、真实授权/配置身份、取消及迟到围栏；安全端口只能接收显式标量，不能接收 Request、正文、证据或 usage collector 原对象。
2. 盘点 eval 实际样本、配置/模型探测、in-process 与 HTTP target 的差异，明确共享执行上下文的可信边界与防重复计数机制。
3. 核对当前 DTO、profile、只读分页和 0053 的 entrypoint/code 约束；不修改旧 53 个迁移或伪造旧历史入口。
4. 先做三入口配置身份、终态唯一、SSE 草稿/取消/断流/迟到、无授权及保留/清理故障的组合红测，再实施最小接入。

退出需独立代码/TS/安全复审、必要 SQL 专项、真实受限 PG/HTTP、实际 Next 记录页与本地固定响应三入口验收，以及同源码原五门禁和当前全部迁移逐 SHA 严格产物审计。固定响应只证明协议，不代替实际模型质量、正式负载或生产放行。T10d2b、T10d2 和整体 T10 均保持未完成。

## 已核对的接入问题

只读证据已保存为 `.codex-tmp/t10d2b-ask-inventory.json` 和 `.codex-tmp/t10d2b-eval-inventory.json`，未修改运行时代码或执行新测试。

- Ask 的封存点必须在外层执行器。内部检索返回后，生成、引用、新鲜度校验和 mixed composition 仍可能失败；SSE 最后解析也可能改变终态，断流时可能没有发出终态事件。
- 流式 Response 返回后才选择终态，不能直接照搬 search 在封存时调用 `after` 的方式。需冻结并验证宿主生命周期；预先登记等待安全终态的唯一 after 任务目前只是候选方案。
- live eval 当前在进程内直接构造请求并调用真实 Ask POST，配置/模型观察与实际样本是不同边界。默认 runId 在样本循环结束后才产生，现有 target 输入也没有贯穿的服务器 run/case 身份；必须先定义可信运行/样本身份和共享 execution，再接记录。
- 当前 DTO、运行时和 0053 都限定 search。入口、固定 code、配置 profile 及旧历史读取的兼容扩展须一并冻结；旧 `search-records/v1` 不能被无说明地改换语义。
- 独立 HTTPS producer 当前明确 `serverBindingAuthenticated:false`，不能因为返回数据形状相同就升级为可信 eval 来源。direct/chat 范围、无终态断流、结果数量口径及终态优先级也仍待冻结。

## 实施冻结（2026-12-01）

以上盘点中的待定项按下列选择实施，历史准备叙述保留。

- 新 profile 为 `retrieval-records/v2`，仅 OIDC + unified active 启用三入口；旧 `search-records/v1` 继续只接纳 search。读取端可读取升级后的三入口历史，停用 profile 时仍拒绝读取。
- 增量迁移 0054，保留 0053 及前 53 项原始字节；增加 nullable `eval_run_id` UUID。入口为 search/ask/eval，eval 必须有运行 UUID，其余必须为 null。旧 search DTO 可省略 evalRunId，解析后仅 eval 返回该字段，保留旧 search 输出字节形状。迁移后能力探针要求新列/约束，部署须先迁移再切换 v2；不承诺旧二进制与新 schema 滚动兼容。
- 保留全部 SEARCH 固定 code；Ask/eval 只新增各自的 OK/FAILED/TIMEOUT/CANCELLED 四项，不持久化任意错误 code/message。入口、code、terminal 必须匹配。
- 仅同步、发布知识库 RAG 路径在完成真实认证后接纳；direct/chat、旧 durable/legacy、不合格身份、配置/模型探测不接纳。配置解析失败可留下配置为 null 的失败；配置解析成功就保存同一不可变身份。
- Ask 每次外层执行器只有一次标量终态回调。JSON 采用最终 Response 状态；SSE 采用最终 JSON 解析后的 result/error，解析失败记 failed；客户端断流即使没有终态事件也记 cancelled。现有总期限、取消宽限、状态码和响应协议保持，迟到响应不能重新接纳/封存。检索内部 interruption 不覆盖外层权威终态。
- 成功 resultCount 是实际交给答案上下文的 `includedEvidence.length`，0 是明确的空上下文；失败一律 null。实际 embedding IO 沿用安全 scalar observer，不使用旧 wire 的模型使用推测；context 阶段只新增计数，不传证据 ID/正文。
- Ask 在返回流式 Response 之前预登记唯一 Next after，任务只等待闭合 DTO/瞬态授权或 null，未接纳分支也必须结清。终态之后才开始独立 500ms 数据库预算；after 调度/写入失败不能改原响应或重试模型。
- eval runner 在样本循环之前创建服务器 UUID，调用方 report runId 仅为报告标签。服务器私有 AsyncLocalStorage/对象身份把运行与经过真实授权、配置校验的实际样本绑定；真实 Ask 再核对身份和配置后使用 eval 入口，一次样本只有一个 executionId。HTTP header/body、复制对象及普通 HTTPS producer 无法取得该权威。
- 本片 eval 仅覆盖已有本地进程内 live target。该 CLI 宿主在实际 dispatch 前注册只持有安全终态 promise 的独立后台任务，避免依赖不存在的 Next request context；它与 Ask 共用同一次封存/500ms 写预算。CLI 结束前须读回写入结果验收。后置 eval 质量/漂移校验失败不重写已完成的 Ask 事实，不补第二行。无新增 HTTP eval 管理入口。
- 共享接口由 root 所有：`retrieval-record-execution-context.ts` 提供 `createAskRetrievalRecordLifecycle({correlationRequestId?,startedAt},options?)`，返回 `run(work)` 与 `seal({terminal})`；`admitCurrentAskRetrievalRecord({authorization})` 返回 null 或 `setConfig/observe/setResultCount` 标量端口；eval 提供 `createEvalRetrievalRecordRun()`（受对象身份保护的 runId）、`withEvalRetrievalRecordRun(handle,work)`、`withAuthorizedEvalRetrievalRecordSample({authorization,knowledgeConfig,fallbackRun?},work)`。终态枚举沿用四种闭合取值。无 Response/Request/usage collector 参数。

文件所有权：root 实现共享上下文/运行时和组合验收；Ask 子任务只改 core request-execution、Ask route/publication-runtime 及对应测试；eval 子任务只改 eval runner/publication-eval-runtime 及对应测试；存储子任务只改 DTO/store/0054/migrator/cleaner能力及对应测试。所有协作者保留并行任务改动，不提交。完成后仍需本合同全部退出门禁，任何部分通过均不标记整片完成。

## 当前执行状态

实现与本地定向/PG/生产 Next/Chrome 预验已完成，见[进度报告](../reports/2026-12-01-rag-retrieval-records-entrypoints-progress.md)。用户确认 publication-sandbox 仍在编辑，因此同版本完整退出验收保持未完成。v1 冻结合同原始字节保存在 `.codex-tmp/t10d2b-contract-frozen-v1.md`，本次只更新状态，不改上述验收语义。未推进 T11。
