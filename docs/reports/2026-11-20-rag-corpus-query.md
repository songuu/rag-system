---
type: acceptance-report
status: locally-verified
created: 2026-11-20
schema_version: '0046'
production_activated: false
physical_deletion_authorized: false
---

# T08-4b2：只读凭据、八分片召回与消费者接入

实施范围见[合同](../plans/2026-11-20-rag-corpus-query.md)，配置与回退见[运行手册](../runbooks/corpus-query.md)。同版本地验收已完成，`finalAccepted:true`；生产激活仍受后续门禁约束。

## 实现结果

共享查询已从旧的按篇整库 `PublicationView` 分离。Ask/search/eval 共用真正的 corpus adapter 和独立 answer authority；文档模式保留原有契约。服务端只能显式开启 `private-canary`，且调用者必须是当前 OIDC owner。请求体不能提供后端、SDK 客户端或授权回调。

| 边界 | 实现 |
| --- | --- |
| 数据库 | 0046 增加一个资源证明函数，无新表；独立 query LOGIN 只有七入口，旧五/六入口不增权。应用五类 profile 也拒绝意外获得该新入口 |
| 资源身份 | 整个 root 向量先 pin；从原可信 seal/journal 取得 binding/schema，核对完整集合、resource ID/epoch、摘要、schema/index/aliases 和写保护 |
| 后端凭据 | 只解析受信 manifest 和 env secret refs，自建独立 reader；实际核对自身有效权限，不接收 admin 或 caller SDK |
| Milvus | 精确 collection/default 的 Query/Search/GetLoadState 单项权限；SDK 实测对象为 Collection，拒绝 Global 权限组替代；核对固定 public metadata baseline |
| Elasticsearch | HTTPS/CA、cluster monitor、精确 index 的 read/view_index_metadata；拒绝额外、未知、DLS/FLS、远程及写权限 |
| 长期 reader | C42 expectedReaders 显式闭集及无秘密配置摘要；空清单保留原行为与摘要，允许合法 reader 下继续增量 seal |
| 召回 | 最多八个 dense 分支；每轮 lexical 为覆盖选中 ES 资源的一次全局 DFS，复用原 RRF/weighted/threshold 规则 |
| 证明与过滤 | metadata/page 在召回前形成精确 mask；raw header 与 canonical Candidate8 双重验证；fileType 与 parent 去重后有界补召回 |
| 生命周期 | 全 port 实际 SDK 并发最多四个，包括 count/search、权限和身份检查；所有已启动任务及关闭排空后才能 release，失败保留 unknown |
| 引用 | 同请求用私有 canonical member/provenance；独立预览用新 pin 精确点查逻辑 ID；复用现 v2 token，物理重建不破坏仍有效的逻辑引用 |
| 原文 | PDF 使用现有单篇 source SQL、摘要与字节/来源映射检查；图片不可用时降级为已验证文本，无旧整库 view 依赖 |
| Eval | root/resource vector/recipe/view 与实现源码绑定；经真实 Ask handler 调用，拒绝观察后 root 漂移 |

当前物理协议仍为 768 维与 cjk schema。topK/排名池最多 64、最多三轮、每分支深度 64、累计 raw hits 1024、唯一 canonical 候选 256、canonical 页合计 4 MiB、SDK 单响应 2 MiB/合计 8 MiB、截止 30 秒。canonical 逐条读取避免合法大行误触批次单页上限。尚未证明耗尽且预算到界时明确失败，不返回伪完整结果。

默认 metadata 仅由 pinned recipe 合并一次，诊断保留默认与请求的有效组合。`embeddingExecuted`/`modelUsage.embedding` 是查询向量逻辑阶段标记，包含缓存命中；真实 RPC/token 由原 provider usage observer 独立记录。

## 独立复审与修复

数据库、TypeScript、安全、一般代码及 Python 门禁脚本均做了独立复审。发现并修复的实际边界包括：

- count/search 和身份检查的内部 fan-out 使实际 RPC 达到八个，现统一在 wire 边界限制四个。
- 非前缀 ANN 补召回生成合法 parent top-k 决定，eval 现接受该闭集值并继续严格验证最终选择。
- cleanup 的后续失败覆盖首个安全诊断，现保留首错，assert/close 仍完整 track 并排空到 unknown。
- Milvus 单项直接授权的实际 Collection 形状与原权限组 Global 不同；用户名遵守部署版本的 32 字符限制。
- 旧应用 profile 的禁止入口清单遗漏 0046，已补实际 grant 漂移拒绝与 revoke 恢复验证。
- 默认 filter 在 runtime 与 mask 协议重复合并，已覆盖 18 条默认规则加一条请求规则的回归。
- shared Ask 原按 evidence 是否为空报告 embedding 使用，现按查询向量阶段事实报告。
- 门禁不能以缺失、截断或缺零值 counter 的 TAP 通过；PG 证据绑定完整文件集合及哈希。
- Windows 临时 tracing fixture 清理出现 EPERM；改用有界重试的异步删除，保留 workspace、owner marker 与非链接路径检查，清理失败仍使测试失败。
- SDK 测试服务增加真实 HTTP 就绪检查，只对 fetch 明确报告的禁止端口重新绑定。独立复核发现 helper 未返回地址，先以真实 HTTP 回归复现，再修正为返回已探测 origin；SDK oracle 另行断言其地址等于自有 listener。

复审记录保存于 `.codex-tmp/t08-b2-{db,ts,security,code,gate-runner}-review*`。依赖漏洞数据库审计及额外 security ESLint 插件检查未完成，不计入本轮通过证据。

## 验收口径

真实 SDK fixture 使用 130 篇当前文档、131 行、全部八个非空分片和 16 个真实可信 provider seals。原 prepared source 的 SQL seal 是合成 fixture；共享分片由真实 C42 服务写入、fence 和 native 回读封存。查询运行时使用真实 reader；测试管理员只负责自有隔离环境的授权配置。

验收覆盖三策略、全局 DFS、canonical 过滤/点查、空 mask 不发 RPC、匿名/错密码/写入/跨资源读取拒绝、Search/Ask/preview HTTP handler、eval、七片复用、一片重建、精确凭据切换、引用存续和撤回。生成响应来自本地受控 HTTP oracle，engine 向量为离线 F32；真实 runtime keyword 流程不调用 embedding。它证明协议、权限和消费者组合，不证明真实语料质量或延迟 SLO。

SDK fixture 对项目 TS 执行与 Next 编译等价的参数属性/类型导入转换；没有替换真实 handler、认证、adapter 或 provider。错误 observer 只记录脱敏事实，原响应和成功断言不变，失败后的诊断重试不能把原请求计为成功。

第 8 轮探索曾出现一次未定位的冷 HTTP 500，失败后执行器重试成功；未据此盲改生产代码或声称修复根因。第 9 轮与冻结后的 SDK 复验均为成功冷请求；保留 observer 和失败断言以便再次出现时取得事实。

首次完整门禁和 SDK 功能测试均通过，但 SDK 期间另一个任务修改了三份 WebDAV 文件，因此该轮不能关闭同版验收。证据归档至 `.codex-tmp/t08-b2-source-drift-20261120-1/`；用户确认暂停后重新验收，其他任务的改动完整保留。

后续完整回归曾在兼容 SDK 取消测试出现早期连接失败，旧日志没有保留根因或端口，不能将该次失败归因为禁止端口。本机动态端口范围确实覆盖 fetch 禁止的 10080，现有回归用真实 fetch 和禁止联网的 dispatcher 验证该边界，并验证其他连接/HTTP 错误不重试。取消测试即时观察 SDK 结果，保留 native abort 与最终答案断言，以有界等待避免失败后悬挂；27/27 兼容测试通过后重新冻结全部源码验收。

<!-- final-verification:start -->
最终验收绑定同一份 1587 文件源码及配置清单，覆盖 `src/scripts/db/deploy` 和项目构建配置；生成的 sandbox runtime 不计入源码。完整测试、PG 矩阵、认证 SDK 与最终审计均对照完整路径集合及 SHA-256，未发生源码漂移。快照摘要为 `c92e0b037b83ae3524226f8ea31f604b9b4de01aad852ee30ef2db82acad1f4a`。

| 门禁 | 最终结果 |
| --- | --- |
| 完整 `pnpm test` | 4002 项：3883 pass、119 环境 skip、0 fail、0 cancelled；170.069 秒 |
| 类型 / lint | `tsc --noEmit --incremental false` 通过；全仓 lint 0 errors、56 条现有 warnings |
| 构建 / postbuild | `pnpm build` 通过，standalone 依赖实际加载通过；保留原 `next-env.d.ts`，两个生成类型导入均存在 |
| 真实 PostgreSQL | 31/31，通过且无 skip；21 份隔离报告全部 passed，容器及测试凭据清理完成 |
| metadata 隔离恢复 | 17 张非空私有表、68 个受保护函数保留；8 类运行角色 quarantine；固定快照下 query pin/resource proof 可用，目标不恢复 reader grants，明文 dump 已销毁 |
| 认证 Milvus / ES SDK | 1/1，37 项断言全部为 true；130 篇当前文档、131 行、八分片、16 个可信资源、document generation 2 和 root 1→2；125.033 秒 |
| 消费者组合 | 真实认证 Search/Ask/preview HTTP handler、eval 的真实 Ask 调用、七片复用与一片重建、凭据切换、逻辑引用存续、撤回拒绝通过；oracle chat=1、runtime embedding=0 |
| 产物审计 | 46 份迁移逐字节匹配、133 份 manifest；privateReferences=0、privateOperatorReferences=0、standaloneRaw=0 |
| 复审与清理 | code/TS/security 与当前源码哈希一致，五份 Python runner 与独立审查哈希一致；本轮成功及失败的自有隔离栈、卷、秘密和 runtime 均确认清理 |

最终串行流程的首次 SDK 启动在隔离 Milvus 就绪阶段超时，尚未调用查询演练，具体根因未定位。失败证据和独立清理确认保存在 `.codex-tmp/t08-b2-milvus-readiness-failure-20261120/`。保持源码、预算与断言不变后，重新创建隔离栈完成 SDK 验收，再运行最终审计；没有通过延长超时、跳过断言或重跑已通过的完整测试掩盖该失败。

最终证据为 `.codex-tmp/t08-b2-final-gates.json`、`t08-b2-final-release-audit.json`、`t08-b2-postgres-matrix.json`、`t08-b2-auth-sdk-final.json`；实际 SDK 报告 `t08-provider-dispatch-drill-ff9e8317696468ef.json`，恢复报告 `t08-shard-restore-drill-24131b4d49c16ee5.json`。最终审计全部检查通过，已签发 `finalAccepted:true`。
<!-- final-verification:end -->

## 放行边界

本片不配置真实生产账户，不部署、提交或推送；线上布局仍为 document，仅交付受限 private-canary。onlineActivationAllowed、productionAuthorized、physicalDeletionAuthorized 继续为 false。T08 总体及商用放行仍需后续 T08-5 根感知物理备份/恢复和正式质量、规模及运行门禁。
