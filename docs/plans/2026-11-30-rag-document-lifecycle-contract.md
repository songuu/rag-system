---
type: frozen-local-contract
status: completed-local-slice
created: 2026-11-30
scope: T10b3
implementation_complete: true
verification_complete: true
---

# T10b3 生命周期控制台验收契约

前置 T10b2 的 1693 项源码、摘要 `d26ed899e2ee2702d59ea7ea475b0460bd58adf5122bc54ea7ebd13dc872a404` 及 118 项证据已读回匹配。按[批准计划](2026-11-30-rag-document-lifecycle-console.md)实施，风险 L3；无数据库迁移、生产凭据或物理删除。

## 可观察行为

- 统一模式目录为 ingest 角色读取 includeInactive 分页，以便撤回后仍有重新启用入口；viewer 保持 query 目录，不读取任务与生命周期。兼容模式不发送该分页参数，保持原操作协议。
- 当前文档状态与历史操作回执分开读取。私有已发行状态快照绑定当前客户端、文档及 headRevision；新查询尚未完成时不作废最近已完成快照，实际变更则隔离旧读取。POST 仅支持 revoke/enable，不提供 delete 命令。
- 操作身份包含原 requestId、action、documentId、expectedRevision 和创建信息，先持久化再单次 POST。未知结果不重发、不生成替代 UUID；仅核对原 GET receipt。两个标签并发使用各自 UUID，追加记录不能因可变单指针覆盖而丢失任一未知意图。
- 202 不证明完成。原 GET receipt 为 queued/publishing 时显示受理，可离页但阻止同文档新写；只有终态回执证明该操作结果。旧回执 enabled/cleanupState 可随后续操作变化，不能代替当前 state。
- 已确认的 POST 结构化明确拒绝可以记录 rejected；GET 权限失败、未知、网络错误或无法确认的响应均不能据此证明原写入未提交。CAS 冲突后须读取新 state 才能再次变更。
- unknown、进行中的写入、损坏或无法读取的 journal 阻止普通切库；关闭详情或切页不解除保护。真实换号/权限变化清空界面，非合作迟到响应不得覆盖新实例。
- 保护 owner 在有 ingest 角色时常驻，能力尚未返回或目录读取失败只禁用网络操作，不卸载未知记录保护；viewer 不挂载。兼容模式没有生命周期记录时不显示新面板。
- 单次 GET 最长 10 秒、写入加原回执核对 30 秒；状态/回执最大 64KiB、清理证明最大 1MiB。操作最多 200 项、发现键最多 4096；存储键使用一次有界快照，避免对每个键重复扫描所有其他账号/库。
- 生命周期后台仅核对已确认受理的 pending 操作：单循环、3 秒间隔、最多 40 轮，每批最多 20 项。未知操作只显式核对，不自动重新发送。入库轮询保持 T10b2 原预算。
- 清理表单只接受已有清理请求 UUID，读取原文档的 proof，明确覆盖索引资源、blockers、active/retained roots、pins 与 unknown writers；physicalDeletionAuthorized 始终 false，不显示物理清理成功或执行按钮。

## 文件归属与退出门禁

状态/journal 与可选 Storage listKeys 由状态子任务负责；请求协调由客户端子任务负责；真实 React 生命周期面板、样式和测试由界面子任务负责。主任务负责目录/分页集成、原行为测试、测试链、专用 HTTP/Chrome 夹具、文档及最终验收。所有人使用共享工作树，保留原有脏文件与历史证据，不提交或推送。

先有行为红测，再验证撤回、重新启用受理到终态、CAS、丢回执、刷新恢复、并发记录、权限撤销、迟到返回及清理证明。真实 React 与本地 HTTP/Chrome 覆盖两账号两库、member/viewer、Cookie CSRF 和移动布局；三类独立复审后跑同源码原完整五门禁及严格产物审计。原生数据库、真实模型/解析质量、完整 T10c 旅程及生产放行单列为未验收；跳过项不计通过。

## 上一轮未关闭的退出条件（历史）

本片96项定向组合、9组Chrome及运行资产复现通过，但共享树仍在变化，尚未执行最终完整门禁。用户已确认连接器并行任务仍在编辑；新增0049迁移、绑定代码和package脚本不属于T10b3。原先T13/0049预留及48迁移审计约束暂不能作为当前整棵源码的验收结论。必须待并行修改稳定，重新记录外归属差异并冻结迁移清单；不得修改原审计辅助函数或隐去新增迁移来制造通过。本片completion标志继续为false。

## 49迁移验收清单重新冻结

继续验收时连续两次整树快照一致：1706项，`0cb4ab7aa787ff3acbfc05364d451be38f4503a84a8d2a75d0ce56ff12051f1e`。连接器[运行手册](../runbooks/connector-document-identities.md)及其独立PG凭据已明确0049属于绑定收据任务，临时库已清理；0001–0048与开工SHA逐项相同。本片未执行迁移，不占用或更名连接器0049；T13后续迁移编号开工前重新冻结。

最终产物审计要求源和包内恰好49份、名称与冻结清单完全相同、每份SHA都匹配，缺失/额外/篡改均失败。历史48版辅助文件保留原字节；适配器仅将函数名及两处迁移数量常量参数化为49，其余trace/private/operator/raw-source/type/runtime guards全部原样执行，并在调用前后核对完整49清单与同源码。6项正负检查证明额外/缺失/篡改迁移及审计锚点变化会失败；不屏蔽0049。三类v4复审后才运行原五门禁，当前尚未标记完成。

## 本地结项

4720项/4593通过/127跳过/0失败，三类v5复审、9组Chrome、原五门禁与49项严格产物审计通过。1706项同源摘要8693bcc8，旧48迁移不变；本片不执行数据库迁移。详见[最终报告](../reports/2026-11-30-rag-document-lifecycle-console.md)。
