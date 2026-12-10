# 统一发布生命周期（T07）

适用schema0036、统一发布active模式。当前管理入口是 `/api/documents/lifecycle`；管理控制台接入由T10承接。沿用实例配置的OIDC会话/CSRF或scoped API凭据，不接收客户端指定tenant、actor或trust权限。viewer不能调用生命周期管理接口。

## 调用与核对

1. `GET /api/documents/lifecycle?documentId=<id>` 读取 `state.headRevision`，按需指定已授权的单个corpusId。
2. `POST /api/documents/lifecycle` 提交JSON：

```json
{"documentId":"<id>","requestId":"11111111-1111-4111-8111-111111111111","expectedRevision":"<headRevision>","action":"revoke"}
```

requestId是每次逻辑操作生成并持久保存的UUID；重试复用同一编号和原参数，不因断线生成新编号。expectedRevision是十进制字符串。action支持revoke/delete/enable；未知字段、重复query或超限body拒绝。浏览器Cookie写入须带可信Origin及现有x-rag-csrf-token。

3. `GET /api/documents/lifecycle?documentId=<id>&requestId=<uuid>&action=<action>` 核对结果。200/unknown表示尚无可见回执，不代表已回滚；503且带operationRequestId时先按该公开编号核对。CAS冲突409后先读最新状态，不把旧请求直接改成新revision重放。
4. delete后用 `GET /api/documents/lifecycle?documentId=<id>&cleanupRequestId=<uuid>` 查询引用证明。请求必须属于该服务端授权scope；外租户/未知编号统一unknown，不泄漏物理资源。

## 状态含义

- revoke立即提交可见性fence并取消旧queue/入库job，保留原件和历史。重新启用使用新的requestId和最新revision提交enable；202/queued及publishing期间持续隐藏。
- enable复用经摘要核验且与当前配置兼容的准备材料；当前ACL、模型策略或配置失效会拒绝或阻止发布。缺失/不兼容recipe返回409，需要重新准备。只有新generation取得可信双provider seals并原子发布后，GET才显示enabled=true。
- delete提交deleting墓碑和持久清理意图，不能通过enable撤销删除意图。202不表示物理清除；本轮没有物理删除执行器。

## 引用保护与运维

清理证明最多4096个受管理Milvus/ES资源，列出active/retained根、reader/backup/publisher或unknown pin及writer drainage等阻塞。共享资源按后端身份及physical ID去重，不按文档名或配置摘要推断独占。默认历史无限保留；TTL不是零引用或RPC已结束的证明。

检索在provider读取前提交reader pin；正常完成并fresh-view核验后释放，失败/取消保留unknown。备份同样在首RPC前持久pin，见[备份恢复手册](../deployment/rag-backup-restore.md)。只有可信协调者可核对未知操作、设置明确保留政策或请求GC fence；Web app不能直接写私有表、调用旧base或签发物理删除许可。

所有响应固定physicalDeletionAuthorized=false。证明仅覆盖受管理的双索引资源；原件/PDF/可选图谱最终清理和共享8分片布局仍分别由后续T07/T08任务验收。上线使用既有G2/G3门禁，先备份再由operator迁移和授权，不从Web执行DDL。
