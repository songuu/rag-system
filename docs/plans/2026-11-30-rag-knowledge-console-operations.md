---
type: implementation-plan
status: completed-local-slice
created: 2026-11-30
scope: T10b-authorized-scope-and-document-operations
implementation_complete: true
verification_complete: true
---

# T10b 授权库与文档任务操作

前置[T10a本地完整验收](../reports/2026-11-30-rag-knowledge-settings-console.md)通过后进行接口核对并实施T10b1授权选库与状态隔离，现已完成本地完整门禁，见[本片合同](2026-11-30-rag-knowledge-workspace-scope-contract.md)与[当前记录](../reports/2026-11-30-rag-knowledge-workspace-isolation.md)。整体[T10控制台计划](2026-11-30-rag-knowledge-console.md)继续进行。复用现有HTTP能力、认证和CAS，补只读能力快照权限与可选身份一致性前提；不新增数据库迁移，不执行物理删除。

## 开工时核对的能力与缺口（历史）

| 现有证据 | 下一片约束 |
| --- | --- |
| `auth-http.ts` 的session返回当前用户的 `knowledgeBases`，角色取工作区/库/凭据的最低权限；`AuthWorkspace`的现有下拉用于创建凭据 | 复用授权目录，补实际工作区的选库入口；不能把凭据下拉当作全局选库已经完成 |
| `knowledge-access.ts` 接受workspace/corpus头，并逐次读取当前授权；路径/头的库冲突拒绝 | 只从授权列表选库，请求绑定不可变scope快照；服务端继续校验，浏览器不缓存授权结论 |
| `useMetadataSchema`目前无scope输入；目录、预览、配置和搜索分别持有请求状态 | 切库必须统一刷新scope、取消旧请求、清理旧显示/预览，非合作的迟到结果不能覆盖新库 |
| `publication-client.ts` 的v2本地任务记录仅含requestId/documentId/name/phase，键未按用户和库隔离 | 先设计用户+tenant+corpus的缓存边界。旧无归属记录不能自动归到新库，不可向新库轮询或显示旧文件名 |
| `documents/publications`已有POST接收、GET单请求状态及POST `action=cancel`；未知结果不意味着未受理 | 展示queued/running/failed/cancelled/unknown等已知事实；取消后读回核对。没有核对到管理端任意“重试同一任务”接口，不先画该按钮 |
| `documents/lifecycle`已有GET状态/receipt/cleanup proof及POST revoke/delete/enable，带expectedRevision与requestId | 统一发布模式接此路由，展示撤回、重新发布和清理阻塞。`physicalDeletionAuthorized:false`必须保留，不把删除意图显示成物理清理完成 |
| 现有工作区变更仍发`documents` PATCH/DELETE并采用旧成功文案 | 按模式选择明确的客户端协议；兼容路径与统一发布路径分别验收，不能仅替换按钮文案 |

## 实施顺序

1. **T10b1，L3：授权选库与状态隔离。** 先用两个库、两个用户及相同requestId的缓存夹具写红测；实现scope请求适配和工作区选库，覆盖目录、schema、配置、预览与本地任务。切库清空旧页面敏感内容；有未保存编辑或未知写入时明确要求核对，保留原库操作身份，不自动重发、不把旧锁释放成另一库的完成结果。固定单库/兼容模式保持可用。
2. **T10b2，L3：任务详情与取消。** 复用已接收请求的GET状态，增加有界轮询、请求代次与取消。显示真实阶段及错误code，避免虚构百分比。区分服务端cancelled和failed；网络未知继续读回。失败恢复先确认是否仍有原件及可安全重提契约，未核对前只提供状态刷新或明确的新上传，不发明服务器重试能力。
3. **T10b3，L3：撤回、重新启用与清理状态。** 独立生命周期客户端绑定scope、文档、expectedRevision和操作requestId；先测试CAS冲突、丢回执、权限撤销及迟到响应，再接实际UI。撤回成功刷新目录/预览；重新启用的202只表示受理，持续核对到终态。删除展示不可执行清理意图与proof blockers，不提供物理删除动作。

每一片均先完成真实React及本地HTTP/浏览器旅程、代码/TypeScript/安全复审、同版本原五项完整门禁和产物检查，再推进下一片。重点验收跨库串显、账号更换、只读角色、Cookie CSRF、未知提交、上传预览失效及旧请求不能释放新scope锁。原生数据库与生产凭据单列，不以本地夹具替代。

拟复用模块：`auth-client.ts`、`AuthWorkspace.tsx`、`useMetadataSchema.ts`、`DocumentManagementWorkspace.tsx`、`DocumentSearchWorkspace.tsx`、`publication-client.ts`及现有生命周期HTTP契约。实际文件归属在各片开工时冻结，保留并行改动；T13迁移0049仍保留。

2026-11-30：T10b1本地完成，4608项/4481通过/127跳过/0失败，12项Chrome、三类封版复审、原五项完整门禁及48迁移/133清单产物检查通过。随后T10b2任务详情、取消与未知核对已完成（4654项/4527通过/127跳过/0失败、9组Chrome、三类v2复审、原五门禁及严格产物审计），见[报告](../reports/2026-11-30-rag-ingestion-task-console.md)。[T10b3](2026-11-30-rag-document-lifecycle-console.md)已实现并通过96项定向与9组Chrome，本片复审问题已修复；并行连接器仍编辑，完整同源码门禁和迁移清单尚待冻结，不标记结项、不推进T10c；当时本父计划整体implementation/verification仍为false；现以最终结项段为准。

T10b1、T10b2、T10b3三片本地执行均已结项。T10b3最终4720项/4593通过/127跳过/0失败，三类v5复审、Chrome9、1706项同源原五门禁及49迁移严格审计通过，见[报告](../reports/2026-11-30-rag-document-lifecycle-console.md)。整体T10继续进行；不将本地执行范围等同原生服务或生产验收。
