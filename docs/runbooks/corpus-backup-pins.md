# 根感知备份清单与保护 pin

范围见 [T08-5a 合同](../plans/2026-11-20-rag-corpus-backup-pins.md)。本片只交付备份读取前的 authority，清单始终为 `archiveComplete:false`。分批加密归档、实际后端数值保存及新 physical ID 隔离恢复由 5b 接续，不能把清单或 metadata 恢复当作完成的物理备份。

## v1 格式覆盖

现有 `rag:backup` / `rag:restore` 继续支持 document publication pairs。任意 shared writer/sealer/publication 副作用或 corpus registry 根都会导致明确拒绝，包括尚未拿到 resource ACK、unknown、retained 历史。空 shared schema 和纯未 dispatch 准备计划仍兼容。

已认证的旧归档若 inventory 显示共享副作用表非空，在打开恢复目标前拒绝。registry-only 无法仅凭表计数区分，在恢复到 owner-only 隔离库后、任何索引创建前再次校验并拒绝。不要清空 metadata、改 manifest 或回退旧代码来绕过覆盖检查。

## 独立角色与清单

0047 沿用原迁移工具单独部署；`grantCorpusBackupRole` 只为独立 LOGIN 授予 acquire/read/finish 三个入口。运行时拒绝成员、owner、表列、序列或额外函数权限，不复用应用、writer、sealer 或 query reader 凭据。

调用者必须是当前 OIDC owner，数据库再次核对实际 ACL。acquire 不接受调用者资源数组，而是枚举 scope 全部 sealed active+retained roots，核对历史 binding/seal/journal 与当前 live 物理身份。两根八片复用七片时，32 个根/provider 引用去重为 18 个物理资源。合法 epoch 增长不改写旧根或旧清单。

限额为 32 根、512 个 provider 资源、清单 UTF-8 2 MiB、单 binding 8192 bytes；超限明确失败，不截断或按 TTL 丢历史。加锁采用既有协议的数据库排序，清单输出单独固定 C 排序以保持跨环境摘要一致。

## 生命周期与恢复

1. `createCorpusBackupPinIdentity(scope)` 生成 pin/secret；在 acquire **之前**把它持久写入操作员私有加密 journal。secret 不进入命令行、报告、日志或浏览器。
2. `PostgresCorpusBackupStore` 只接收独立 PG client。`withCorpusBackupPin({store,identity,actor,signal},work)` 取得并核验清单；未来归档任务的所有已启动工作须由 `work.track()` 登记，完整认证及 durable 落盘完成后 callback 才返回。
3. 所有已登记任务排空后再次复核，成功为 released；失败、取消或无法确认时尝试 unknown。unknown 没有普通 settled 或 TTL 自动解除，本片不提供 unknown reconcile。
4. 掉 ACK 用原 identity 调用 `store.read(identity,false)`，回读原冻结清单，不分配替代 pin。历史回读不能授权 unknown/released 清单发起新工作。

旧 generic finish、旧 backup finish 及 generic reconcile 都不能解除 managed backup，即使 partial restore 漏了 session，shared resource lineage 仍使旧路径拒绝。不要调用私有 alias 绕过 secret；后续排空证明与受审核 reconcile 另行实施。

## 验收与回退

`pnpm test:corpus-backup` 收集协议、store、能力、旧格式保护和 metadata 恢复回归。真实 PG 显式设置 `T08_CORPUS_BACKUP_ALLOW_LOCAL_DRILL=1`；metadata dump/restore 使用 `T08_SHARD_RESTORE_ALLOW_LOCAL_DRILL=1`，仅在测试自建的隔离环境运行。

metadata 恢复保留 secret hash、冻结清单和 pin 终态，但不恢复九类 runtime role 的连接/schema/表列/函数权限。它不授权接入流量、物理恢复、重新封印或删除。回退停止新任务，保留 durable metadata/pins 和 v1 覆盖拒绝；不做 down migration 或解除 unknown。
