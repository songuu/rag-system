---
type: implementation-evidence
status: completed-local-slice
created: 2026-11-30
scope: T10b3-document-lifecycle-console
implementation_complete: true
verification_complete: true
production_activated: false
physical_deletion_authorized: false
---

# T10b3 撤回、重新启用与清理状态

按[计划](../plans/2026-11-30-rag-document-lifecycle-console.md)与[契约](../plans/2026-11-30-rag-document-lifecycle-contract.md)实施。开工1693项源码与T10b2的摘要 `d26ed899e2ee2702d59ea7ea475b0460bd58adf5122bc54ea7ebd13dc872a404` 相同；118项历史证据读回匹配。更新文档和旧源文件先保存前镜像，未回退已有脏文件。

## 已实现并定向验证

统一目录对ingest角色读取includeInactive，撤回文档仍可打开详情；viewer及兼容模式不添加该参数。统一行接入生命周期详情，保留兼容操作协议；成员实际具有delete-document权限，可以撤回。新入口不发送旧PATCH/DELETE，也不提供物理删除动作。

独立客户端先读取当前文档head，再使用私有已发行快照、原documentId、action、expectedRevision及新requestId发起单次revoke/enable。immutable intent必须先持久化，未知只GET原回执、不重发。202不是完成；queued/publishing记录受理，允许离页但阻止同文档新写。回执终态与当前文档另行读取，历史enabled/cleanupState不能代替当前状态。

操作journal采用追加键，两个标签的不同UUID都能发现。已确认POST拒绝与GET权限失败区分；后者不能释放未知保护。损坏或读写失败保守锁定。可选Storage listKeys一次枚举当前namespace，避免逐键重复全库扫描；发现最多4096键、200操作，网络和证明正文有界。

未知保护owner在ingest角色下常驻。capability未返回或目录失败仅禁用操作，不卸载owner或释放未知锁。关闭详情、换分页不能解除保护；真实换号清空界面。重新启用pending单循环最多40轮、每批20项，unknown仅手动核对。清理表单只读取既有UUID的索引资源proof，展示blockers和root/pin/unknown-writer计数，始终明确不授予物理删除权限。

## 发现、失败与修复

- 分页includeInactive、目录详情集成先有失败测试。原VM跨上下文对象比较改为逐字段断言，旧分页路径预期补上明确的新参数；原目录、上传和任务测试保留。
- 客户端新增写入期间凭证竞态红测：变更进行中读取到的旧head不能在写结束后继续作为新写凭证。intent保存后的finally再次隔离该代次；存储失败且未发POST时原凭证仍可安全重试。初版UUID重复导致的异常消息失败与真正竞态红测分别保留。
- 初审发现枚举经String转换接受JSON数组，可能把queued数组误判为终态。`t10b3-enum-red.log`先失败，state/receipt/provider改为严格string枚举；journal不能据非法值解除unknown。
- 初审复现目录失败或capability尚未读回时，条件挂载会移除未知保护owner。`t10b3-owner-red.log`先失败，改为ingest角色常驻、未确认统一模式时disabled；旧兼容VM断言不把禁用的保护组件误认为显示了可用动作。
- Chrome v1因驱动选择器引号错误中止；v2二次打开详情未触发读取，增加多帧布局稳定等待和原生点击记录；v3发现合成夹具改写enable回执修订号。真实服务返回immutable acceptedRevision，修正夹具而未放宽产品校验。四轮浏览器和夹具均已关闭，前三轮不计作完整通过。

最终六文件组合 **96/96**（状态13、客户端21、真实React面板21、storage12、catalog9、管理页20），见[定向证据](../../.codex-tmp/t10b3-combined-reviewed.log)。窄类型/lint及两次项目类型检查通过；这些结果不是原五项完整门禁。

## Chrome与资产

[v4 Chrome](../../.codex-tmp/t10b3-browser-v4/acceptance.json)9组全部通过：撤回及非活动目录、202跨库恢复与发布终态、真实handler CAS409、丢回执跨关闭/刷新恢复、只读清理证明、双库双账号迟到状态、成员权限与跨库404、真实Cookie CSRF/viewer拒绝、390px布局。旧状态读取在换号时确实处于进行中，服务端记录连接提前关闭，迟到返回未串显。

浏览器/夹具关闭、页面异常和外部origin请求均已核对。JS/CSS使用无写入构建逐字节复现，16项归属修改均早于夹具启动，见[运行资产绑定](../../.codex-tmp/t10b3-browser-v4/source-binding.json)。该记录明确`passed-runtime-assets-only`、`fullSourceGateAccepted:false`。保留[桌面proof](../../.codex-tmp/t10b3-browser-v4/lifecycle-proof-desktop.png)与[移动](../../.codex-tmp/t10b3-browser-v4/lifecycle-mobile.png)截图；全页截图的sticky位置及离屏延迟绘制不作为整页逐行视觉验收。

本地夹具运行实际React、session、授权和生命周期HTTP handler；文档/任务/回执/proof存储是明确合成实现，没有原生数据库、真实解析、向量服务、外部模型或物理清理。

## 上一轮尚未完成的退出门禁（历史）

用户于2026-11-30确认并行连接器任务仍在编辑。其新增0049迁移、Postgres绑定存储及测试、connector-ingestion-binding和package脚本均单列外归属，不删除、不更名、不在本片执行迁移。v3整树快照1706项、`a17823c7b51c49dfe2b31a95a62fba9f7254b22bdaae072018b3db8d9447e2c9`仅是当时快照，不能称最终稳定源码；本片归属16个文件，package为共享文件。

原T13/0049预留和48迁移审计基线与新迁移冲突。共享代码稳定后，需要重新核对迁移归属与清单，绑定三份最终复审，再执行同源码完整测试、前置tsc、全量lint、生产构建、后置tsc及严格产物审计。不得隐去新增迁移或修改原辅助函数来制造通过。

上一轮封存时尚未执行最终完整五门禁、未写完成收据，T10b3、T10b及T10整体completion均保持false，不推进T10c。此前v2复审中的旧清单漂移和修复记录保留；后续v3静态报告只确认本片修复，不代表整树已冻结。未提交、推送、配置生产凭据或执行物理删除。

三份v3代码、TypeScript及静态访问复核已落盘，均无未关闭发现。15个非共享文件SHA匹配；共享package.json再次被连接器任务更新，报告保留声明值与观测值，不声称16项全源冻结。生命周期三项测试入口仍保留。详见[代码](../../.codex-tmp/t10b3-code-review-v3.json)、[类型](../../.codex-tmp/t10b3-typescript-review-v3.json)及[访问边界](../../.codex-tmp/t10b3-static-access-review-v3.json)。

## 恢复最终验收时的快照（历史）

当前整树1706项两次观察一致，摘要`0cb4ab7aa787ff3acbfc05364d451be38f4503a84a8d2a75d0ce56ff12051f1e`。本片15个非共享文件未变，共享package已包含连接器最终测试脚本。连接器手册与独立PG凭据明确0049归属；本片只冻结49份源/包SQL的逐字节审计，不执行任何数据库迁移。原48份SHA逐项保持，原严格审计辅助文件未改，适配器保留其他全部guard。最终五门禁及产物结果待读回，completion仍false。

## 最终本地验收

用户明确暂停并行编辑后，重新冻结1706项源码，摘要`8693bcc8012ef577a2fd6954cfcd8179bcc81b59d1da3bbe85b64d87f59b0c2e`。16个本片归属文件、5个外归属变更以及共享package分别记录，未回退连接器实现。三份v5复审绑定全部16个SHA并关闭之前的整树漂移；没有未关闭发现。

| 门禁 | 实际结果 |
| --- | --- |
| 完整测试 | 4720项/4593通过/127跳过/0失败，0取消；380.085秒 |
| 构建前/后完整类型检查 | 均exit 0 |
| 全量lint / 生产构建 | 均exit 0；构建545.233秒，原预算/并发/依赖检查保持 |
| Chrome与当前资产 | 9组全部通过；15个非共享文件早于夹具，package仅三处测试脚本变化，JS/CSS按当前候选逐字节复现 |
| 三类v5最终复审 | 16SHA全部匹配，无未关闭发现 |
| 严格产物审计 | 49迁移名称和每份SHA匹配冻结源/包，旧48未变；133清单；私有/运维引用和原始源码泄漏均0，检查64个运维模块 |
| 同源码 | 候选、五门禁前后及审计后1706项逐项相同；next-env.d.ts原字节保留 |

历史48版审计辅助文件未改。适配器只改函数名及两处迁移数量常量，AST反向核对等价，既有其余guards全部执行；另对49份SQL做完整源/包冻结SHA校验。6项正负检查保留，未屏蔽连接器0049。其独立PG凭据仅作外归属说明，不计作本片原生数据库验收。

原始证据：[五门禁](../../.codex-tmp/t10b3-final-gates.json)、[49迁移产物审计](../../.codex-tmp/t10b3-artifact-validation.json)、[当前资产绑定](../../.codex-tmp/t10b3-browser-v4/source-binding-final-v5.json)、[完成凭据](../../.codex-tmp/t10b3-final-confirmation.json)。此前等待记录、失败Chrome、初审与进度收据均保留，T10b2的118个pin及上一轮进度135个pin可通过原文归档读回。

T10b3与T10b本地执行范围完成，整体T10仍待[T10c](../plans/2026-11-30-rag-retrieval-debug-and-role-journeys.md)。原生服务、真实模型/解析/检索质量和生产放行不在本片通过声明内；跳过项不计通过。未提交、推送、执行数据库迁移或物理删除。
