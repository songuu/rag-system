---
type: implementation-evidence
status: completed-local-slice
created: 2026-11-30
scope: T10b2-ingestion-task-detail-and-cancellation
implementation_complete: true
verification_complete: true
production_activated: false
physical_deletion_authorized: false
---

# T10b2 入库任务详情与取消

按[计划](../plans/2026-11-30-rag-ingestion-task-console.md)与[验收契约](../plans/2026-11-30-rag-ingestion-task-contract.md)实施。前置 T10b1 的 1684 项源码及 202 项证据均读回匹配；8 份将更新的历史文档已按原字节归档。当前候选 1693 项，摘要 `d26ed899e2ee2702d59ea7ea475b0460bd58adf5122bc54ea7ebd13dc872a404`，仅 12 个归属文件变化，迁移、锁文件和服务端取消授权协议不变。

## 实现行为

管理页复用现有有界轮询，接入任务状态客户端和独立任务面板。显示 queued/running/prepared/failed/cancelled 及发布终态，保留原 requestId/documentId 和安全错误代码。prepared 表示交接发布，不能据此宣称已发布；取消 POST 的 200 也不能证明已取消。终态缓存未重新读取时标为“上次记录”。没有新增原任务重试或物理删除动作。

取消仅使用当前客户端发行且最新已完成的 queued/running 快照。先保存独立取消意图，再单次 POST，随后 GET 原身份核对。queued、缺失、读取失败或丢 ACK 均保持未知；只有读回 cancelled/prepared/failed 才解除该意图保护。取消未知锁住重复取消、移除和普通切库，刷新后仍保留；真实账号变化继续清空受保护界面。跨标签首次同时显式点击可能各发一次，复用服务端原请求幂等，不声称跨标签全局只发送一次。

后台仍为每批最多 20 项、3 秒间隔、最多 40 轮；没有第二套轮询。显式查询可读取原终态。GET 10 秒、取消加核对 30 秒，响应最多 32KiB；调用者更短的 AbortSignal 生效。请求序列隔离旧返回，取消推进代次使先前读取失效。客户端构造不访问浏览器存储，维持 SSR。

## 测试与修复

- 管理页新面板集成先出现 15 项/14 通过/1 失败；实现后通过。拆出面板后原 VM 测试改为核对父级未知受理提示与子面板原 phase，保留导航锁断言。
- 状态、客户端、真实 React 面板的缺失模块红测保留。客户端同步 abort 导致的未处理拒绝有独立行为红测，修复后传输与 body 均有界等待。
- Chrome 第一轮完成前 6 组检查后，离屏目录 `content-visibility:auto` 使 `innerText` 等待超时；改为检查 DOM `textContent`，同时加强对隐藏旧账号内容的检测。该轮浏览器/夹具均关闭，未把已完成部分计作完整通过。
- 第二轮复现产品竞态：后台 GET 发起即作废仍可见的取消快照，使取消在 POST 前被拒绝。新增实际失败测试 `.codex-tmp/t10b2-poll-cancel-red.log`，改为只由最新已完成读取替换可用快照，取消仍隔离在途旧 GET；checking 期间禁用取消按钮与事件处理。
- 代码复审确认最后任务完成触发轮询 abort 时可能遗留 checking。单一 in-flight owner 在 finally 释放 loading，新增“最后任务取消→旧读取 abort→显式终态查询”回归。该用例首次运行已是绿色，不冒称红测。
- 最终四文件组合 60/60：状态 10、HTTP 客户端 19、真实 React 面板 14、管理页 17。独立 StrictMode 面板 14/14 与窄类型/lint 通过；不将重跑计数相加。

## Chrome 与复审

最终 `.codex-tmp/t10b2-browser-v3/acceptance.json` 的 9 组检查全部通过：实际任务阶段、取消读回、409/200 竞态、丢 ACK、刷新后未知保护、终态解锁、双账号双库和迟到返回、真实 Cookie CSRF/viewer 拒绝，以及 390px 无横向溢出。浏览器与夹具均关闭，页面异常和外部 origin 请求均为 0。前两轮失败记录保留。

实际 JS/CSS 使用无写入构建逐字节复现，12 项归属文件修改均早于最终夹具启动，见[source binding](../../.codex-tmp/t10b2-browser-v3/source-binding.json)。保留[桌面](../../.codex-tmp/t10b2-browser-v3/task-stages-desktop.png)与[移动](../../.codex-tmp/t10b2-browser-v3/task-details-mobile.png)截图；离屏目录的延迟绘制不作为全部目录行的视觉核验。

代码、TypeScript、静态访问边界三份 v2 报告均绑定完整 12 个 SHA，没有未关闭发现。v1 的两项代码发现和清单漂移限制留作历史，未将变动中的窄测冒称冻结版本验收。

## 完整门禁

| 核对项 | 实际结果 |
| --- | --- |
| 完整测试 | 4654项/4527通过/127跳过/0失败，0取消；190.056秒 |
| 构建前/后类型检查 | 均exit 0 |
| 全量 lint / 生产构建 | 均exit 0；构建140.031秒，原预算、并发与严格依赖检查保持 |
| Chrome / 三类复审 | 9组全部通过；三份v2绑定12个SHA，无未关闭发现 |
| 原严格产物审计 | 48迁移逐字节一致，133清单，私有引用/运维引用/原始源码泄漏0，核对64个运维模块 |
| 同源码 | 候选、门禁前后、审计后1693项完全一致；next-env.d.ts原字节保留 |
| 历史连续性 | T10b1的202个pin及继承T10a的129个pin通过原文归档可重建 |

首次完整回归在已有provider-usage-observer的12ms真实时间下界断言失败（3409项/3282通过/126跳过/1失败），该轮源码稳定且后续门禁未运行。隔离运行10/10通过后，在完全相同源码重跑原五门禁全部通过；没有修改测试或放宽断言，保留计时不稳定限制与失败原文。

原始证据：[完整门禁](../../.codex-tmp/t10b2-final-v2-gates.json)、[产物审计](../../.codex-tmp/t10b2-artifact-validation.json)、[完成凭据](../../.codex-tmp/t10b2-final-confirmation.json)。T10b2本地切片完成，后续[T10b3](../plans/2026-11-30-rag-document-lifecycle-console.md)仅准备实施，整体T10继续进行。

本地 HTTP/Chrome 运行实际 React、会话、授权及配置 HTTP，任务存储与入库结果为显式合成服务。原生数据库、真实解析/向量/模型质量、完整 T10 角色旅程及生产 SLO 仍未验收。跳过项保留，不折算成通过。未提交、推送、配置生产凭据、访问外部模型或执行物理删除。
