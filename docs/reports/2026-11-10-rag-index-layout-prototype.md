# T08a 索引布局原型与结构基准

日期：2026-11-10。T06完整测试、类型、lint、build/postbuild均通过后开始。当前为隔离命名空间原型，`productionCapable:false`，没有接入生产发布、CAS、ACL或seal，不改变现有文档head与索引。

## 原型和不变量

`index-generation.ts` 对比单共享不可变代际与按文档ID稳定hash的8分片代际。计划绑定命名空间、scope、固定CJK布局/hash版本、Embedding模型/修订/维度/schema，以及每篇原件版本、prepared manifestDigest与块数；16项原型测试和code/TypeScript复核通过；与基准工具组合26/26、0skip。

prepared manifestDigest必须参与复用：T06文本清洗或切分改变后，原件documentVersion和chunkCount都可能不变。未变分片复用旧物理资源和generation，不能用新根generation过滤旧分片。查询始终应用当前scope、trust与撤回墓碑，不加载10万chunk白名单。原型仅接受本进程发行的冻结计划；命名空间冲突、跨scope/模型/布局及代际覆盖明确拒绝。

原型限制为非空、1000文档/10万块、安全整数代际。它不验证调用者已获授权，不提供墓碑freshness、双后端完整seal或CAS。未来T07/T08必须分别保存文档发布generation与物理索引generation，避免重建改变未变化文档的原件、引用或撤回状态；同时保留现有filename/fileType/page等过滤语义。复用分片的清理需要根/在途读者引用证明，不能随旧根一起删除。

## 工具及环境

`pnpm index:layout:bench` 默认dry-run，计算计划且不创建client、不隐式写文件。实际执行必须显式新namespace和新的 `.codex-tmp/*.json` 输出，只接受无内嵌凭据的loopback端点。创建前保留owner与计划资源清单；清理需所有权marker及实际collection ID/index UUID匹配，未知RPC结果保留核对，不盲删。

本轮宿主8逻辑CPU、约31.1GiB物理内存；Docker8CPU/约15.2GiB；Node22.22.0、Milvus2.5.10、Elasticsearch9.5.3。服务健康探测通过，使用现有本地服务上的全新 `codex_t08a_*` / `codex-layout-t08a-*` 命名空间。同机服务共享资源，未把它声明为冻结商业部署profile。

合成数据使用1000文档×100块、768维固定种子向量，不调用Embedding/LLM。测初始构建、单篇版本变化、0%/10%已撤回，拆分写入、flush、索引、load、refresh和有界校验耗时。每Milvus资源取10个候选后合并全局10；记录分片扇出和原始候选数。ES使用全索引DFS全局size10，再做RRF60。块数分布及最大分片单独记录，不按平均1/8外推偏斜资料。

## 实测结果

10文档×10块、16维、每场景10查询/并发2的live smoke已完成，两布局、两代际、0%/10%撤回共8个场景均0失败/0泄漏。9对新命名空间资源已清理，原始结果 `.codex-tmp/t08a-smoke-3184699f4b2a9844.json`。小样本耗时不外推规模指标。1000文档/10万块、768维的结构基准已完成：每场景100查询、并发10，共800查询，全部0失败/0泄漏/0不足。原始计时、每块分布和所有场景延迟保留在[基准数据](data/2026-11-10-t08a-index-layout-benchmark.json)。完整运行约198.44秒，11对规模测试资源全部删除；独立只读核对48对已创建或仅计划过的资源，全部不存在。

| 指标 | 单共享代际 | 8分片代际 |
| --- | ---: | ---: |
| 初始写入/加载及有界校验 | 47.01秒 | 88.29秒 |
| 单篇增量索引阶段 | 47.60秒 | 9.66秒 |
| 增量重写分块 | 100000 | 12300 |
| 增量向量字节 | 307200000 | 37785600 |
| 最大/平均分片分块 | 100000/100000 | 13500/12500 |
| 初代0%撤回查询P95 | 76.09ms | 58.25ms |
| 初代10%撤回查询P95 | 183.51ms | 77.82ms |
| 更新后0%撤回查询P95 | 50.06ms | 47.18ms |
| 更新后10%撤回查询P95 | 203.31ms | 69.29ms |

初建8分片约1.88倍成本；单篇更新的行数与向量字节降低约8.13倍、实测耗时降低约4.93倍。两个后端并行；8分片最多80个dense原始候选、单共享最多10个，之后都取全局10与ES全局10做RRF，不据此声称召回质量相等或更好。

indexMs仅为createIndex提交耗时；loadCollectionSync阶段可能包含后台建索引等待，本轮未独立读取Finished及indexed-row状态。表中的时间是观察到的写入/flush/load/refresh和有界校验时间，不是完整索引/生产seal验收上界。T08正式索引配置及时效验收前须补齐完成状态与完整manifest证明。

前两次smoke在10%撤回时由严格结果校验捕获dense泄漏，均已停止并清理。独立100块差分探针 `.codex-tmp/t08a-filter-probe-5860775a0d8e66b5.json` 记录：本机Milvus2.5.10 + Node SDK3.0.1的模板化 `not (document_id in {ids})` 返回scalar100块（含撤回10块）、ANN含撤回2块；参数化逐项 `!=`、字面量NOT-IN及字面量!=均返回scalar90块、ANN0泄漏。因此原型使用逐项参数绑定!=，profile升为v2:bound-ne/v1，仍保留1000项/256KiB预算及所有scope/trust/generation约束。此为该实例组合的实证；接口用法已核对[官方Node3.0 search文档](https://milvus.io/api-reference/node/v3.0.x/Vector/search.md)，生产需保留同类实际回归。

中途本机Docker引擎退出，localhost:19530拒绝连接；后台恢复Docker并重新核对两个服务健康后完成上述成功smoke。连接失败还暴露SDK构造时启动Promise的未处理拒绝：现已立即观察，并在资源准入阶段传播原失败；不会吞错后继续创建。该次失败仅有pending计划，无已创建资源。

代码/安全复审另外修复：query失败取消同伴并等待worker结算后清理；已派发mutation在超时/取消回调同步标unknown；派发微任务前再查取消；ES删除必须明确ack；两个client独立尝试关闭。未知资源保留owner恢复证据。所有修复有先红后绿测试。

## 解释边界与下一步

这些指标可比较结构成本和写放大，不能宣称AC-08/14已通过：未包含真实解析、Embedding、rerank、端到端回答、生产完整seal、真实数据分布或30分钟持续负载。index-only time-to-searchable不是从202开始的完整入库时效。

## 布局方向冻结

冻结8个有界不可变分片作为T07/T08的实现基线，生产默认shardCount=8；单共享代际保留为实验对照。当前逐文档job尚无corpus批量合并，8分片的增量成本余量优于单共享，初建增加可接受。不是因为单共享的单次更新不达标，也不以短时P95宣称商用性能验收通过。

必须保留版本化hash、实际index参数、Embedding身份及prepared manifests；正式layout身份显式绑定它们。需要最大/热点分片rows/bytes预算及超限策略、整个资源向量的CAS切换、保留根/在途读者/备份的资源引用追踪、文档与索引两层generation，以及回滚后的当前ACL/墓碑。当前原型仍不提供这些生产权限及seal能力。

按满库时一次更新成本重复1000次计算，索引阶段情景模型为单共享13.22小时、8分片2.68小时；这是稳态逐篇更新的保守规划模型，**不是实际初始导入预测**，不含模型。正式AC-08/14仍由冻结部署profile上的T08/T12证明。

T08a本地原型、结构基准与方向决策完成；下一依赖任务为T14a最小备份恢复，再进入T07/T08生产路径实施。最终当前工作树完整门禁：`pnpm test`退出0，TAP合计3316 tests、3228 pass、88 skip、0 fail/0 cancelled（执行次数合计，非去重；包含共享工作树的兼容增量）。`tsc --noEmit --incremental false`退出0；全仓ESLint 0错误/55既有警告；`pnpm build`及postbuild退出0。131份runtime manifests、privateReferences=0、standaloneRaw=0，SDK从发布产物加载成功，运行时声明的迁移摘要副本一致。next-env逐字节恢复到本次构建前版本；本次构建前已是.next/dev，保留该当前值，不回写T06阶段的历史.next-publication/dev值。

最终回归曾再次遇到既有真实compiler的20秒预算超时；将追踪套件3个文件串行执行后30/30及完整门禁通过。未扩大原预算或减去断言；资源竞争为推断，未声称单独证明了所有超时根因。临时测试全部为本地独立命名空间，未执行生产迁移、发布、提交或推送。
