# 私有 corpus root CAS 与共享 reader pin

0044已追加独立[当前墓碑与有界候选读取](corpus-candidate-read.md)，旧四入口严格reader语义保留。新reader及最新17表/66函数metadata恢复约束以该操作说明为准。

本片要求迁移至0043并通过readiness。root是私有候选指针，registry active/retained根和pin真实保护资源；线上仍使用document布局。所有新回执固定`onlineActivationAllowed:false`和`physicalDeletionAuthorized:false`。当前墓碑/候选点查、线上shared检索和物理备份v2须在后续单独验收。

## 配置与最小权限

显式创建两个独立LOGIN，通过`scripts/migrate-postgres.mjs`导出的`grantCorpusRootPublisherRole(client, role)`与`grantCorpusSharedReaderRole(client, role)`分别授权。每个角色只有schema USAGE及各4个协议EXEC；普通migration不会自动授予这两组能力。publisher与reader不能继承其他角色、直接访问表/列、调用私有helper或彼此入口。builder仍11入口，seal coordinator仍2入口，旧app reader仍4入口。

连接必须使用实际受限角色，并分别调用`assertCorpusRootPublisherPostgresCapability`或`assertCorpusSharedReaderPostgresCapability`，不能用owner连接替代。OIDC actor必须来自受信认证适配层，SQL独立核对当前principal、workspace、knowledge membership及API credential；不接受local-dev/token、伪造角色或过期凭据。本片没有新增HTTP认证端点。

## 发布与历史核对

使用`PostgresCorpusRootPublicationStore`读取当前head，固定完整`headRevision/visibilityEpoch/rootId`三元组。prepare传入当前request、leaseToken/fence、planDigest及全部非空shard的选择：

1. `seal`必须来自本request/fence的0042可信双seal，当前journal全ACK且无unknown，resource身份/epoch精确匹配。
2. `reuse`只能引用expected当前根的同shard，inputDigest与index fingerprint相同，实际父registry和完整成员仍保护资源；不能挑任意历史根。
3. SQL保存不可变prepared操作，commit在锁下重验ACL、完整source/config、租约、整resource epoch向量和expected head。单事务登记新registry根、保存注册后epoch、切换候选head，旧根变retained。

原`sealResourceEpoch`保持不变；新root的`resourceEpoch`是本次registry登记后值，正常比captured epoch加1。reuse不会再发provider写入，新build未使用的物理意图继续保持不可dispatch的历史状态。

`CORPUS_ROOT_COMMIT_UNKNOWN`表示无法判断metadata提交结果。只用原scope/operationId调用`readOperation`核对；committed历史不代表仍current，prepared或null也不能证明外部工作未发生。禁止换UUID、自动重发commit/provider/RBAC。参数冲突、55P03和stale视图明确失败；没有自动循环重试。

## 共享 reader 生命周期

`PostgresCorpusRootReaderStore.readView({scope,actor,trust})`返回私有发行的冻结view；JSON拷贝不能当作已发行view。SQL同时独立重算绑定，不能依赖JS对象标记授予authority。

通过`withCorpusRootReaderPin({store,scope,view,signal}, async ({track}) => ...)`运行provider工作。每项异步工作必须使用`track(() => promise)`登记：整个2～16资源向量先原子pin，随后才启动工厂；回调关闭后拒绝晚到的工厂，等待全部已启动工作settle，并在成功返回前重验当前ACL/header/visibility/epoch。正常完成才finish为released。

abort、throw、超时或无法判断结果时保留原pin为unknown。unknown无TTL，普通`finish(true)`和旧generic finish均不能解冻。pin secret只保存在私有WeakMap中，数据库仅保存hash，JSON回执不含secret。持有原opaque handle可调用`readReaderPin({pin,requireCurrent:false})`核对历史，不能据此取得新的查询authority。所有资源都settle后才能申请可信排空核对，不能以时间或干净回读代替证明。

来源/config/ACL发生变化时旧view整体失效，包括A→B→A；当前阶段没有候选墓碑过滤，因此旧根可能整体拒读，不能通过绕过freshness恢复查询。新库empty corpus仍明确拒绝。

## 备份与恢复

metadata备份包含新增6表、根/操作/成员/shard、当前与retained复用关系、active/unknown pin及其secret hash。备份固定MVCC snapshot保留pin内容，同时不对三个operational pin身份表加SHARE锁，允许独立reader在snapshot期间正常acquire/current/finish。

恢复必须进入owner-only quarantine。app、builder、coordinator、root publisher与shared reader的CONNECT/schema/table/function授权不能随dump恢复；immutable guards、索引、原seal/journal、epoch及完整根/pin成员须精确保留。缺少任何root/pin/registry成员时拒绝当前authority。恢复hash不意味着可以公开旧secret，也不授予shared物理恢复或线上激活能力。

## 本地验收

默认运行`pnpm test:corpus-root`。真实PG矩阵需`T08_CORPUS_ROOT_ALLOW_LOCAL_DRILL=1`；metadata restore需`T08_SHARD_RESTORE_ALLOW_LOCAL_DRILL=1`。真实认证SDK组合需`T08_ROOT_CAS_LOCAL_DRILL=1`，测试新建独立认证Milvus/ES栈与无卷PG，仅按精确身份清理本次实例、volumes、runtime和凭据。

SQL fixture使用合成seal；实际SDK组合从真实0042服务签发的双seal开始，来源资产/离线向量仍为合成，模型RPC为0。SDK中的backend只读count使用测试栈admin client探针；不声称生产shared query只读凭据配置已交付。执行结果与完整门禁见[验收报告](../reports/2026-11-11-rag-corpus-root-cas.md)。
