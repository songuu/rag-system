---
type: implementation-contract
status: locally-verified
created: 2026-11-20
scope: T08-5a-managed-root-backup-inventory-and-v1-coverage
implementation_complete: true
verification_complete: true
---

# T08-5a：共享备份清单、保护 pin 与旧格式失败关闭

前置 [T08-4b2](2026-11-20-rag-corpus-query.md) 已完整验收。本片是 T08-5 的第一片，交付备份读取前的数据库 authority，不交付可用的共享物理归档。后续 5b 实现分批加密归档、实际后端数值保存及新物理资源隔离恢复；reconcile、完整规模演练仍需后续退出门禁。document 默认、生产激活和物理删除授权均保持原状态。

<!-- design-authority:start -->
## Design Authority（shadow）

- 问题与用户价值：v1 只枚举按篇索引，不能把包含共享副作用的数据库标成完整备份；新共享备份必须由数据库枚举全部 active+retained 根，并在任何外部读取前保护去重后的完整资源集合。
- 范围：修复 v1 备份/恢复的覆盖拒绝；新增一个 managed backup pin 表及三个最小权限入口，发行有界冻结清单；实现 TS 严格解析、secret 幂等恢复和排空后终结。没有 provider RPC、共享归档完成标记、生产配置写入或物理删除 consumer。
- 备选与选择：不扩大旧文档 backup admission 的权限，也不复用只支持 current epoch 的 reader validator。复用 publication_resource_pins/members 保存实际保护，新增 corpus_backup_pins 保存 secret hash、原 actor/scope 和冻结清单；比无状态重传全向量更容易处理掉 ACK，且不改旧根历史摘要。
- 状态与错误：active→released 或 unknown；unknown 不可由普通 settled finish 解除。相同 pin/secret 回读原清单，不能因根变化改绑；容量、身份、权限或封印不完整均失败，不截断。secret 不出现在清单和安全错误中。
- AC-1：WHEN v1 来源或已认证输入含共享 writer/sealer/publication 副作用 THE SYSTEM SHALL 在成功标记和外部索引读取/恢复前明确拒绝；旧 document 备份继续工作，纯未 dispatch 分片计划不冒充物理副作用。
- AC-2：WHEN 当前 owner 获取共享 backup pin THE SYSTEM SHALL 在 Read Committed 中由数据库枚举 scope 的全部 sealed active+retained corpus roots，验证历史 root/registry/seal/journal 与当前 live 物理身份，按 provider/backend/physical ID 去重后原子 pin 全集合；两根七片复用必须只保护九对资源。
- AC-3：WHEN 获取结果丢 ACK 或调用终结 THE SYSTEM SHALL 用原 pin/secret 回读不可变清单，并阻止错 secret、跨 scope、旧 generic finish/backup finish/reconcile 绕过；unknown 不因 TTL 或普通 settled 调用释放。
- AC-4：WHEN 新角色或旧角色访问数据库 THE SYSTEM SHALL 只给新 LOGIN 精确三个 SECURITY DEFINER/固定 search_path 入口，拒绝 table/column/sequence/owner/成员/其他入口权限；旧角色不增权。
- AC-5：WHEN 固定 PG 备份快照和 backup pin 并行 THE SYSTEM SHALL 保留新 managed 表在 dump/inventory 中，同时不因 SHARE 表锁阻塞独立 admission；TS 核对完整清单和摘要，并在所有已启动工作排空后才终结，失败保留 unknown。
- AC-6：WHEN 本片验收 THE SYSTEM SHALL 通过真实 PG 的历史根/九对资源/掉 ACK/权限/旧释放拒绝及 metadata 隔离恢复、v1 兼容和完整 test/tsc/lint/build/产物检查；源码变化必须重新核对，不把本片计为完整 T08-5 或商用放行。
<!-- design-authority:end -->

## 冻结接口与预算

新增 `0047_corpus_backup_pins.sql`，不改旧 migration checksum；实际落盘后 T13 预留顺延 0048。新表 `corpus_backup_pins` 引用 generic pin，保存 `secret_hash=sha256(uuid_send(secret))`、scope、actor 和不可变 inventory JSON。保护表从 17 增至 18，恢复 quarantine 增加第九类 runtime role；保护函数按实际 DDL 清单逐项核验。

独立角色仅有：

1. `rag_acquire_corpus_backup_pin(uuid,uuid,text,text,jsonb)`：pin、secret、tenant、corpus、当前 owner actor；不接受 caller 资源列表。
2. `rag_read_corpus_backup_pin(uuid,uuid,text,text,boolean)`：false 只回读原身份/状态；true 额外校验当前 owner 和 live 资源，不允许 unknown/released 发起新工作。
3. `rag_finish_corpus_backup_pin(uuid,uuid,text,text,boolean)`：true 表示全部已知工作 settled，false 表示 unknown。terminal 状态不可反转。

receipt：`profile:corpus-backup-pin/v1,pinId,tenantId,corpusId,state,inventoryDigest,roots,resources,archiveComplete:false,onlineActivationAllowed:false,physicalDeletionAuthorized:false`。

root 项：`rootId,generation,state,rootDigest,resourceVectorDigest,resourceReferenceIds`，按 generation/UUID 排序；引用按 shard/Milvus/ES 排序。resource 项：`provider,shardId,physicalGeneration,resourceReferenceId,resourceEpoch,sealAttemptId,operationId,backendId,backendIdentity,resourceId,resourceName,rowCount,manifestDigest,sealDigest,schemaDigest,bindingJson`，按 provider/backend/physical ID 排序。绑定仅含原可信身份，无租约或凭据。相同物理资源的不同根证明必须一致，历史 resourceEpoch 可以小于当前 live epoch，不能改写历史根。

每 scope 最多 32 根、512 个 provider 资源；inventory UTF-8 最多 2 MiB，单 binding JSON 最多 8192 bytes。使用 limit+1 或完整计数拒绝超限，不能省略 retained 根或过期保留条目。root frame 为 `corpus-backup/root/v1` 加该项所有标量及资源引用数量/序列；resource frame 为 `corpus-backup/resource/v1` 加上述全部字段；inventory frame 为 `corpus-backup/inventory/v1,pinId,tenantId,corpusId,rootCount,resourceCount` 加全部 root/resource frame hash。沿用四字节大端长度前缀 UTF-8 SHA-256。

锁序延续 config/owner ACL → corpus head/历史 root → seal/journal → canonical provider/backend/physical ID → generic pin/session；generic binding 绑定 profile、scope、secret hash、actor 和完整 inventoryDigest。旧 finish/reconcile wrapper 保留精确原 ACL，新历史 aliases 均私有。只读协议不能调用旧 current reader 来过滤墓碑，也不能据当前 document head 丢弃历史物理行。

实现适配记录：全局 build 帧 helper 的单字段上限为 4096 bytes；本片资源帧采用同样的四字节大端长度前缀编码和独立 8192-byte binding 预算，不提高全局限制。保护函数实际新增10个（3入口、5helper、2历史alias），metadata恢复核对78个；为保留原OID和精确ACL，旧public finish/reconcile使用CREATE OR REPLACE，历史逻辑复制到私有alias，而非重命名原入口。

v1 guard 覆盖任意 `corpus_provider_operations`（包括 resource_id null/unknown）、trusted seal attempts/events/seals、corpus publication operations/roots，以及 registry root_kind=corpus。缺少这些新表的旧 schema 仍可使用 v1；不在通用 PG metadata export 上加拒绝，以保留隔离恢复测试。已认证 manifest inventory 可先拒绝已知 shared 表的非空计数；registry-only 场景在恢复 PG 后、任何索引创建前再次检查。

## 任务与验证

| 顺序 | 文件 owner / 内容 | 风险与证据 |
| --- | --- | --- |
| B1 | root：v1 coverage module、indices/state 接入及 tests | L4，真实 PG 拒绝 roots 前副作用、无 complete/索引 RPC；旧文档兼容 |
| B2 | SQL worker：0047 与独立真实 PG integration test | L4，AC-2/3/4，双根八片去重18资源、retained epoch、secret/旧释放拒绝、并发 admission |
| B3 | root：corpus-backup protocol/store/capability、grant/readiness、恢复 fixture、package scripts | L4，严格清单/摘要、排空/unknown、旧权限不漂移、18表/九角色隔离恢复 |
| B4 | root 串行集成与独立 DB/TS/code/security 复审，完整及真实 PG 门禁、文档 | L4，AC-6，同版哈希、迁移 bundle 与 private/operator/raw 边界 |

跨文件接口以本合同为准，SQL/TS 消费者未集成前不宣告 B2/B3 完成。共享工作树保留其他任务改动，不提交、推送、部署或修改其他 Sprint 指针。退出后接续 5b；v1 对共享来源继续拒绝，直到完整 v2 验收后显式选择新格式。

计划自检：接口、预算、历史 epoch、旧释放路径、v1/metadata 区别和消费者均明确；没有 placeholder；本片与整体 T08-5、生产放行边界独立。

2026-11-20 本片本地完整验收完成，见[验收报告](../reports/2026-11-20-rag-corpus-backup-pins.md)与[运行手册](../runbooks/corpus-backup-pins.md)。同一1603文件快照完整3918pass/124环境skip/0fail/0cancel，tsc/lint/build/postbuild通过；真实PG36/36、18非空表/78函数/九角色metadata恢复、既有认证八分片SDK1/1及37项兼容断言、47迁移/133manifest及private/operator/raw审计全部通过，finalAccepted:true。独立复审发现的二级授权链升级2BP01和跨collation锁序问题已修，旧OID/完整ACL/grantor保持，新增scopeFK索引。T13预留0048；接续5b流式物理归档及隔离恢复，T08-5和T08整体仍未完成，archiveComplete/生产激活/物理删除均false。
