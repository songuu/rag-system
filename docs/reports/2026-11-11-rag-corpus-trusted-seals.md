---
type: implementation-verification
status: locally-verified
created: 2026-11-11
scope: T08-2e-trusted-dual-seals-writer-drainage
implementation_complete: true
verification_complete: true
---

# T08：可信双 seal 与 writer drainage

合同见[实施计划](../plans/2026-11-11-rag-corpus-trusted-seals.md)，配置与故障核对见[操作说明](../runbooks/corpus-trusted-seals.md)。本片新增0042，实际来源与物理写入协议沿用0038–0041。

## 已实现

- 新增三张私有表，保存新请求的可信 lineage、双 provider seal 和有界 append-preserving RBAC events。固定 scope/request/fence/shard、coordinator session、service token hash、实际 backend/resource；旧0041 completed 不可补签可信 seal。
- 独立 coordinator 只有两个协议入口，无原表/列权限或 build/root/backend-attest 能力。builder 保持11入口，32 helper 禁止直调；app/PUBLIC 不能访问新表或 seal 入口。readiness 要求0042及完整对象。
- `TrustedCorpusSealService` 从 closed config 内部构造真实 PG/SDK clients，独立 writer/readonly observer 凭据仅留内存。每个真实 RBAC mutation 必须先持久 begin，再发一次 RPC，最后记录 ACK；所有未知结果不可接管或重发。
- 真实 PG dispatch 工厂完成全部写入且全 ACK/no unknown 后，实际撤销并删除 writer，再完整回读。Milvus 用 Strong 精确 ID 集合点查和前后 count，核对 HNSW 参数及 Finished；ES 用单 PIT、精确 total、逐 hit 游标和前后 write-block。实际 vector/rowDigest、manifest、ID/marker/schema 均校验。
- 回读按 fresh expected 的 wire JSON、F32 raw 与固定 envelope 计算保守预算，每页最多64行/1MiB；小 descriptor index 有13500行/16MiB序列化预算，不保留全 shard 内容或向量。客户端 transport cap 与实际响应 copy cap 仍为1MiB。
- observer 退休及最终 owner 检查完成后，单独提交原子双 seal。SQL重新校验 source/lease、0041 completed/全ACK/no unknown，并将 operation revision、resource UUID/epoch 纳入 sealDigest。物理阶段持有旧 publisher 合作锁；该锁不代替远端排空证明。
- 最终 SQL 掉 ACK 使用 `CORPUS_SEAL_COMMIT_UNKNOWN`，仅按原身份历史核对，不重发 provider/RBAC，不改写已确认的 retirement。operator/coordinator 断线触发 sticky abort，连接、锁、statement/query 均有内部超时；commit 前另有同步失败检查。

旧0041 `sealed` 仍为 false，新 seal 保存于独立表；publisher pin 保留，`rootActivationAllowed/physicalDeletionAuthorized` 固定 false。当前服务要求 localhost 专用认证 backend，线上仍为 document 布局。

## 复审与修复

DB、TS、code/security 独立复审已关闭阻断，关键修复包括：

1. 原生凭据 lineage 不能由旧 completed、注入 SDK port 或 data-only observation 推导。新服务从尚无0041 operation的新请求开始，私有 WeakMap proof 与独立 SQL coordinator 分离权限。
2. pinned Milvus SDK 的 `flushSync` 丢 collection_name 且忽略失败 poll status。改成一次 flush 加精确 collection/db 的有界 getFlushState；int64 segment IDs 保留字符串精度。load 同样改为一次 loadCollectionAsync 加有界 progress 轮询，避免无限循环。
3. 独立 PG idle 连接缺少 error/end listener 会导致进程退出。已在 connect 前注册监听，并用真实子进程/终止 backend 验证受控失败；锁等待同样有界。
4. 最终 seal 已提交而响应丢失，与物理 RPC 未知是不同状态。真实 PG wire relay 只丢已提交响应，历史双 seal 和全部 retirement ACK 保持完整。
5. 1200行逐个 Strong 点查实测超过300秒物理阶段期限。改为按保守字节预算分批，完整 ID 集合、摘要、计数和1MiB硬上限保留。合法近最大行、Unicode/control转义、大 metadata、极值F32、错组/重复/缺失/短页均有回归；独立27/27通过。
6. 故障子进程导入 SDK 前发送 IPC 配置可能丢消息。改为 ready 握手，startup/service 超时分开，服务耗时从收到配置开始计；不放宽内部1/2秒故障测试超时。握手2/2与独立复审通过，凭据只经私有 IPC。

0042 审查 SHA256：`28950f9bee066ae28372db05de1e4a9a2e47b128196d1208bce44aa972c2c677`。readback descriptor 字节预算是序列化上限，不声称整个 V8 heap 有16MiB上限。Milvus visible-set bijection 不证明隐藏PK版本排空，排空仍依赖受控 writer lineage 与全部真实 mutation 的正常 settlement。

## 真实数据库与认证 SDK

实库矩阵16/16通过，0skip/0fail；见`.codex-tmp/t08-seal-postgres-matrix.json`。包括旧 build/shard/catalog、0040 feed、0041 owner/dispatch、0042独立权限/状态机、真实 metadata dump/restore。矩阵受保护的SQL/能力文件前后一致。

恢复报告`.codex-tmp/t08-shard-restore-drill-9015f9b0b075fcab.json`：42迁移，10张私有表均非空，24份函数定义/属性和受影响索引逐项保留；双 seal、events、旧journal/pin及resource epoch不丢失。owner-only quarantine 中app、builder及新coordinator均无CONNECT/schema/function/table权限；immutable guards恢复。临时PG、凭据及明文dump已销毁。

根任务最终认证演练1/1通过，0skip；见`.codex-tmp/t08-seal-auth-sdk-final.json`和`.codex-tmp/t08-provider-dispatch-drill-d4fc0f9832ca4644.json`。两份同shard文档generation2/1，各600块：Milvus30批、ES19批，分别写入1200行，完整回读和双trusted seal通过；writer/observer真实退休，历史read匹配，旧0041 sealed仍false，pins保留。

同一次演练验证匿名和默认root密码拒绝、完整权限 inventory、source/coordinator真实断线、锁等待有界、真实createUser成功后丢ACK永久unknown且不重发、source代际变化拒绝、最终SQL已commit但掉ACK后历史双seal/全部ACK不变。19项verified均为true。SDK测试耗时约190秒，包含临时栈启动、来源准备、主流程、故障及清理；该总时长不作为入库或查询SLO。

专用栈启用Milvus认证及轮换root密码、ES HTTPS/CA/native-only认证，未启动Neo4j或修改全局服务。清理报告`.codex-tmp/corpus-trusted-stack-00adf44d595debaf7194f9da.json`通过；根任务又按精确project核对容器、project volumes及私有runtime目录均已移除。SDK期间1490个受检源码/配置前后一致，生成sandbox runtime不计入源码集合。

来源资产使用 synthetic SQL seals 和离线F32向量，模型RPC为0；provider写入、认证、撤权、回读与故障均为实际SDK/PG。本片不构成生产部署、模型质量或商用规模SLO结论。

## 最终完整门禁

最终证据为`.codex-tmp/t08-seal-final-gates.json`的`finalAccepted:true`及`.codex-tmp/t08-seal-final-release-audit.json`的`status:passed`。预算优化、握手及同步guard均已纳入同一冻结版本；首轮或会话中断结果仅保留为诊断记录。

| 检查 | 结果 |
| --- | --- |
| `pnpm test` | 3728项：3625pass/103环境skip/0fail/0cancel，退出0 |
| `pnpm exec tsc --noEmit --incremental false` | 退出0 |
| `pnpm exec eslint .` | 退出0，56个既有warnings，无新增warnings |
| `pnpm build`（含postbuild） | 退出0 |
| 源码与配置 | 1490文件在实际认证SDK及完整门禁前后一致 |
| SQL bundle | 42迁移与源码逐字节一致，0042审查hash匹配 |
| 产物 | 133manifest（131 server+2 framework），private/operator引用0、standalone raw0 |
| next-env | 最新类型import保留，两项生成文件均存在 |
| 真实PG及metadata恢复 | 16/16通过、0skip；10表/24函数及索引、seal/pin/epoch保留 |
| 真实认证SDK及故障 | 1/1通过、0skip；两provider各1200行及19项verified均过 |
| 临时环境 | PG、四服务、project volumes、私有runtime/凭据/明文dump均已清理 |

冻结快照摘要：`5595ee58c9dab4147e476dad1b32c6f2d72c19dc0320dc39ae96f702c4c04b5a`。103项环境skip沿用既有opt-in策略；本片SQL与认证SDK已显式开启并实际验收，不用默认skip替代外部服务证据。

下一片为root/resource向量CAS、共享reader/pin、当前墓碑与候选点查，再推进根感知备份v2。使用seal时仍须核对当前journal revision/resource epoch，历史sealed不自动授予新的root或删除能力。T08整体继续in-progress；未提交、推送、应用生产迁移或发布。
