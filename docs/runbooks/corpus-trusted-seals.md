# 私有共享分片可信双 seal

本服务要求新建、尚无 0041 provider operation 的 sealed plan/shard。旧 `completed` 操作缺少凭据 lineage，不能补签可信 seal。当前入口只供显式配置的 localhost 专用认证环境；线上 shared root、查询切换和物理删除仍未授权。

## 配置与能力

迁移至 0042 并通过 readiness checksum 检查。构建 operator 保持 11 入口，32 helper 禁止直调。单独创建 seal coordinator LOGIN，使用 `grantCorpusTrustedSealCoordinatorRole(client, role)` 只授予 schema USAGE 与两个 seal 协议入口；该函数不会由普通迁移自动调用。coordinator 无原表/列权限、角色继承、backend attest、build/旧 seal/root 能力。

`TrustedCorpusSealService` 构造器接收 closed config：`enabled:true`、同一数据库的独立 operator/coordinator 连接参数、Milvus address/admin/backend、ES HTTPS node/CA/admin/backend，另可传 `env/timeoutMs`。PG 仅接受 `host/port/database/user/password`，内部固定连接、锁及查询超时；不接受 connectionString、SDK clients、verification callbacks 或调用方 proof。凭据只放私有部署配置/内存，不写日志或操作 journal。

Milvus 必须开启认证并轮换默认 root 密码。ES 必须 HTTPS/CA 校验、认证开启、native-only 可枚举 realm；禁止未知 API key、service token、run_as 或额外 writer。Milvus backend identity 依赖可信部署映射，不能拿 endpoint/version hash 替代；ES identity 与实际 cluster_uuid 核对。baseline oracle 不通过时先修部署配置，禁止放宽旧 publisher 角色或改用匿名后端。

## 执行与封存

持有当前 request/lease 后调用 `service.buildAndSeal({scope,requestId,token,fence,shardId})`。服务自行构造真实 admin、operation 专属 writer、独立 readonly observer：

1. 读取并完整验证当前有界 prepared feed，生成冻结 manifest 与小 descriptor index；不保留全 shard 行/向量。
2. 持有旧 publisher 全局合作锁，在首个 RBAC mutation 前登记新 lineage。每个事件先持久 begin，再发一次 RPC，成功后持久 ACK。
3. 通过真实 PG owner 工厂运行 0041 多批次 dispatch；全部写入 RPC 正常 settle、journal 全 ACK 且无 unknown 后，撤销并删除 writer user/role，并用认证 oracle 验证无写入旁路。
4. 独立 observer 完整回读：Milvus 按字节预算 Strong 批量 ID 点查加前后 count，ES 单 PIT 精确 total/match_all。验证 actual ID、marker、schema/HNSW Finished、vector/rowDigest、manifest；ES write-block 前后均成立。
5. 逐 RPC retire observer，baseline 恢复；物理阶段完成并通过最终 owner 检查后进入独立 SQL commit。数据库再次核对 source/lease、0041 revision、resource UUID/epoch，原子封存双 provider。

Milvus flush/load 各只发送一次 mutation；completion polling 保留精确 collection/default DB 和 int64 segment IDs（flush），并检查每次 status、abort 和总 deadline。回读逐行计算保守响应预算，每页最多 64 行/1MiB，合法大行自动使用较小页；每页检查 owner/断线及定时续租，完整 source 检查保留在回读前后、RBAC 事件和最终 SQL seal。

返回的固定 profile 为 `milvus-corpus-auth-fenced-strong/v1` 与 `elasticsearch-corpus-auth-write-block-pit/v1`。新表保存 seal，旧 0041 `sealed` 仍为 false；publisher pin 继续保留，`rootActivationAllowed/physicalDeletionAuthorized` 固定 false。

## 故障与历史核对

- 物理 RPC/RBAC timeout、掉 ACK、pending 或 unknown：当前 attempt 永久隔离，不重放、不接管旧 session。干净回读、撤 grant、TTL 或合作锁消失均不能证明已排空。保留原身份供独立核对，新 fence 使用新物理身份。
- operator/coordinator 断线：sticky abort 阻止后续操作；尽力保存历史 unknown。coordinator 不可用时 pending 仍不允许 seal，禁止跨 session 恢复写入。
- `CORPUS_SEAL_COMMIT_UNKNOWN`：物理阶段已正常结束，最终 SQL 可能已提交。只用 `PostgresCorpusTrustedSealStore.read(context)` 或私有 `rag_read_corpus_trusted_seal` 核对原 attempt/configurationDigest/manifestDigest/双 seal。不能凭错误断言未提交，不能重发 provider/RBAC，不能改写已确认的 retirement。
- sealed 历史只供核对，不重新授予租约、root 或删除权限。恢复库 owner-only quarantine 保留三张新表、函数、索引、events 和 resource epoch；coordinator 权限不随 dump 恢复。

## 本地验收

默认定向回归：`pnpm test:corpus-trusted-seal`。真实 SQL 演练需 `T08_TRUSTED_SEAL_ALLOW_LOCAL_DRILL=1`，真实认证 SDK 演练需 `T08_TRUSTED_SEAL_LOCAL_DRILL=1`；均只操作本次创建的临时实例。SDK 演练新建随机 compose project 的 etcd/MinIO/Milvus/ES 子集，不启动 Neo4j，不改现有服务；清理先核验精确 project、container、labels 和 mounts，再销毁本次凭据/实例。

SQL fixture 使用 synthetic metadata，不能证明真实 RPC；认证 SDK fixture 的来源 seal/向量仍为 synthetic，模型调用为零。只有实际执行的认证、撤权及回读证据可声明本地协议通过；商用模型质量、规模 SLO、shared root/query 和备份 v2 仍需后续验收。
