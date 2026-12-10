---
type: frozen-local-contract
status: locally-verified
created: 2026-12-01
scope: T10d1b-ingestion-retry-ui
implementation_complete: true
verification_complete: true
---

# T10d1b 恢复界面与未知结果保护

前置D1a收据SHA为`86e712ddbf36b9bf8daa52b00b1ce94e838952a87d4727136029ab7f49d8eb08`。开工1733项源码摘要`828e233ed67c2adf347869dd1c8b3a35c60ebe24a8856d0bd09c2f2fbff9bb84`一致；所有源码预像和209项证据中的29个项目文件已另存，旧收据与旧证据不覆盖。沿[父计划](2026-11-30-rag-ingestion-retry-and-records.md)只做D1b，不实现检索记录，不新增迁移，51个SQL保持。

## 服务端展示协议

新增严格的`GET /api/documents/publications?action=retry-eligibility&parentRequestId=<UUID>`；只有这两个query键，各出现一次。先核对parent的当前主体、tenant/corpus、accessMode和ingest权限，缺失/外主体404，当前撤权保持既有401/403。普通任务GET的failed不构成恢复资格。

响应只含`{success:true,parentRequestId,backendVerified:false,eligibility:{allowed,reason},child?}`。reason固定为`AVAILABLE`、`ALREADY_RETRIED`、`INTAKE_PAUSED`、`NOT_FAILED`、`NOT_ELIGIBLE`、`SOURCE_UNAVAILABLE`、`CONFIGURATION_CHANGED`、`MODEL_NOT_ALLOWED`、`LIMIT_REACHED`之一。allowed仅与AVAILABLE同时为true；已有child仅与ALREADY_RETRIED同时返回。

child白名单为`{retryRequestId,rootRequestId,depth,ingestionState,createdAt}`，时间采用真实job的规范UTC时间。不能返回source/knowledge正文、SHA、角色、凭据、内部job.id、SQL或cause。当前合并blocker不能精确区分连接器/head/queue，展示合并拒绝原因。

只读资格事务沿现有config锁→parent→当前授权次序，复用现有配置解析、模型准入、lineage、source形状及窄bool blocker。已有关联先返回历史child，intake暂停不妨碍读取它。新资格拒绝当前配置/模型变化、非failed、已交接/连接器、源形状缺失、链深度超限与intake暂停；故障仍503，不以“无资格”伪装不可核验。GET不复制源、不读取整件bytes、不重算完整SHA；AVAILABLE表示可尝试提交，完整源校验仍只在原POST执行。

D1a的两个UUID POST与原pair GET/ACK保持语义和字段不变。资格快照不是提交回执，不能用它或不同child解除原unknown意图。

## 浏览器协议

扩展既有task client，保留其issued snapshot/最新完成代次、取消journal和单一轮询。配置恢复端口后，普通任务读取确认failed时读取资格；未知恢复则只核对其原pair。新增journal放独立`rag.ingestion-retry.v1:`键，使用现有按principal/tenant/corpus隔离的storage。

采用Web Locks协调同一principal/tenant/corpus/parent的意图分配与单次派发；锁名不包含role或credential。localStorage写后重读不当CAS。浏览器不支持锁时关闭恢复写入，保持状态读取。锁内再次核对当前journal和服务端资格，只有新资格且无未知取消/上传/恢复时才分配新UUID。先保存不可变意图再单次POST；跨标签后续动作只读同一pair。存储失败不发送请求，损坏、丢pointer、孤立未决意图均保持保护，不自动清空。

journal只保留当前parent绑定、retry UUID、必要时间、固定结果和规范child记录，不存文档/配置正文或凭据。允许明确拒绝后再次人工核对并申请新的意图；旧意图/明确结果保留，每parent至多16条本地尝试。未知意图不能被覆盖或按时间解锁。受理超时、abort、丢ACK及非可信响应一律unknown，后续只GET；已知拒绝仅接受固定错误code/status，不用任意message解锁。

child的PublicationRecord用parent的已绑定本地name与服务端child.createdAt，不能临时Date.now生成另一个身份。首次受理和unknown恢复均先取得原pair接受证明，再读资格仅获取同child的规范时间；不以资格的allowed/其他child证明原pair回滚。仅发现既有child且没有未知pair时，可只读跟踪，不POST。parent保留failed，独立追加child，交由原有轮询跟踪。

新恢复与50MiB原始上传同为125秒浏览器写预算；认证transport只将严格retry POST纳入此上限，cancel与其他路径保持原30秒。资格/状态读取保持有界时间与32KiB响应上限。scope/账号变化、卸载及迟到结果不能安装旧快照或触发第二次提交。

## 界面与门禁

沿用当前紧凑任务面板。只有已观察failed、服务端资格AVAILABLE、浏览器支持安全锁且无未决意图时显示“重试（创建新任务）”。受理后展示原任务→新任务关联，旧错误与记录保留；源缺失或配置变化提供固定说明。未知恢复保留核对入口，阻止重复提交、移除parent、普通切库/离页与新上传；刷新后恢复同一围栏。只读角色不显示写控件。

先做state/client红测，再接React UI。定向验证成功、双击/双标签、已关联child、资格/源/config拒绝、缺锁、存储失败/损坏、old cancel隔离、unknown/刷新/迟到/换号换库、凭据撤销。实际Next/RSC/Chrome使用自有回环夹具与真实PG认证；目录/模型等合成部分明确标记，恢复PG/HTTP另有真实存储验收，不将模拟202当事务证明。

最终三类源码复审；涉及SQL查询时做数据库专项复审；同源码原五门禁、真实PG/HTTP回归、实际Chrome及当前52迁移逐SHA严格产物审计全部通过后才完成D1b与D1。保留D1a的209项证据及其313/141历史pin可重建。生产迁移、部署、物理删除、外部模型、提交/推送继续不在本片范围。


## 实施时补充（2026-12-01）

- 已验证固定实例的storage按挂载保留内存，无法跨标签/刷新共享未知恢复意图；Web Locks只能串行，不能替代持久journal。因此本片UI恢复写入只对具备principal/tenant/corpus的OIDC工作区开放，并要求Web Locks；固定实例保留资格与原结果只读，不启用旧磁盘缓存。D1a服务端其他accessMode能力保持。这是明确的浏览器保证边界，不以“DB最多一个child”冒充“客户端单次POST”。
- 并行连接器任务新增0052_connector_replacement_withdrawals.sql，用户确认仍在编辑。本片不改该SQL或旧51个SQL；最终须核对完整稳定清单，若为当前52迁移则逐SHA包含全部52，不能仅验旧51。固定数量guard的兼容修订单列，其他安全条件保持。
- child仅在关系确认后加入既有任务集合；列表容量尽可能在派发前检查。服务器已受理而列表写失败时，journal保留规范child，parent不能在child入列表前被移除；恢复存储/腾出完成记录后只读核对。

## 本地退出记录

已按当前精确快照完成同源码原五门禁、真实受限PG/HTTP、Chrome八组旅程、三类源码与SQL专项复审、52迁移严格产物审计。开工时51迁移的历史描述保留；0052来自并行连接器任务，本片仅验证所绑定字节的兼容性，不代表连接器任务已结束。见[完成报告](../reports/2026-12-01-rag-ingestion-retry-ui.md)和[完成收据](../../.codex-tmp/t10d1b-final-confirmation.json)。T10d2和整体T10继续待办。
