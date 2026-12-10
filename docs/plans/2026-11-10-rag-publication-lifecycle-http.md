---
type: implementation-plan
status: locally-verified
created: 2026-11-10
scope: T07-http-reenable-reference-proof
---

# T07 HTTP、重新启用与引用证明

本轮承接0033事务撤回：接入实际OIDC/API凭据授权，支持新代际重新启用，建立不可凭空声明零引用的资源注册表。沿用T08a冻结的8分片方向；本轮在线路径仍是每文档不可变配对，T08负责共享布局切换。

## 已实现的协议

1. 0034把queue绑定生命周期revision、提交者与知识库配置。撤回在配置fence/head事务内取消旧queue和入库job；旧worker、晚到handoff和旧binary begin不能绕过。重新启用消耗CAS revision并保持隐藏，取得新generation与双provider seals后才原子切回可检索。HTTP只读取有界准备证明，原件与向量在PG内复制；当前ACL、模型策略和配置在claim及publish前复核。
2. 0035维护backend+physical-ID全局资源、active/retained根、reader/backup/publisher pin、writer provenance及GC fence。默认无限保留；失败和未知调用保留pin，过期不是drain证明。仅Read Committed可进入读pin/GC协调。共享资源按物理身份去重，不能用configDigest冒充后端身份。
3. 0036按tenant/corpus/document命名空间化公开UUID，并保存私有只读映射。GET回显公开UUID；知道另一个租户的公开或内部编号不改变本租户新请求的行为。
4. /api/documents/lifecycle提供GET状态/回执/引用证明和POST revoke/delete/enable，鉴权先于body读取；实际CSRF和API scope/revocation走现有认证。请求有界、只输出闭合集合DTO。202代表已提交意图，queued/publishing不代表可检索或已物理删除。
5. 检索在provider调用前提交reader pin，全部并行调用settle并核对fresh view后释放。备份在首个索引RPC前独立提交backup pin，完整加密备份落盘后释放；异常保持保护。
6. runtime schema升至0036；完整迁移打包进standalone；app仅获得有限HTTP/read函数，旧private bases、publisher、GC协调和私有表全部拒权。

## 验收与边界

窄测、三个真实PG/HTTP演练、真实Milvus/ES重新启用闭环、备份与隔离恢复、独立code/TS/security/DB审查及完整项目门禁完成后，转入T08。缺失配置/recipe、当前权限失效、commit丢ACK、旧snapshot和双连接fence竞争必须有回归证据。

物理删除执行器、原件/PDF/可选图谱最终清理、管理控制台仍是后续工作。证明覆盖Milvus/ES受管理索引，始终physicalDeletionAuthorized=false；不以逻辑撤回代替物理清除。生产迁移、发布和清理沿用G2/G3 gate。

本轮已完成全部验收；全量3351通过/93环境跳过/0失败/0取消，类型/lint/build/postbuild通过。真实演练及边界见[验收记录](../reports/2026-11-10-rag-publication-lifecycle-http.md)。开始T08实施准备，未标记共享布局或物理删除执行器完成。
