---
type: implementation-plan
status: completed-local-slice
created: 2026-11-30
scope: T10b2-ingestion-task-detail-and-cancellation
implementation_complete: true
verification_complete: true
---

# T10b2 入库任务详情与取消

前置[T10b1完整本地验收](../reports/2026-11-30-rag-knowledge-workspace-isolation.md)通过后核对既有接口。本片状态详情与安全取消已完成完整本地验收，见[报告](../reports/2026-11-30-rag-ingestion-task-console.md)与[完成凭据](../../.codex-tmp/t10b2-final-confirmation.json)，不增加任意任务重试接口、迁移或物理清理操作。

## 已确认的服务端契约

- `GET documents/publications`要求ingest、当前scope以及原requestId/documentId，先读ingestion job，再按内部队列身份查发布状态；queued、running、prepared、failed、cancelled是实际入库状态。准备完成和202受理都不等于已发布。
- `POST documents/publications?action=cancel`要求ingest、Cookie Origin/CSRF及当前身份，正文只接受原requestId。取消与原件接收开关分离，停止新接收仍允许取消既有工作。
- Postgres cancel在原scope锁定job；queued/running变为cancelled并清租约，prepared交接后拒绝，返回409 `INGESTION_NOT_CANCELLABLE`。failed/cancelled返回原状态，不能仅凭200把它标为已取消。
- 浏览器现有`PublicationPhase`将cancelled折成failed，且phase存储单调。取消提交未知不能简单把pending写回unknown，否则原pending优先级会掩盖未知状态；取消操作结果需独立于原发布phase维护。
- Worker内部有租约重试能力，没有核对到向普通用户开放的原任务重试API。原件或浏览器File不一定仍可用，不提供假重试按钮。

## 实施步骤

1. **状态客户端与投影，L3。** 复用T10b1 issued fetch及scoped Storage，不新建认证协议。先写queued/running/prepared/failed/cancelled、发布终态及不完整响应红测；有界解析单请求状态，只展示实际阶段和安全错误code，不虚构处理百分比、后端核验或阶段细节。保留原requestId/documentId与phase兼容。
2. **取消操作与未知核对，L3。** 使用当前库中已发行的任务身份，单次POST取消后核对原GET状态。单独记录取消in-flight/unknown/confirmed状态，保持原发布phase单调；未知时锁住重复取消与普通切库，读回不自动重发。实际账号变化继续清空界面，旧结果不能覆盖新scope。409交接后拒绝、200但failed、丢ACK、读取失败和非合作迟到均需真实行为测试。
3. **任务界面与恢复，L3。** 复用管理页现有有界轮询，避免增加第二套后台轮询。展示请求详情、实际阶段、终态和错误原因；仅queued/running允许申请取消，读回cancelled才显示已取消。明确受理pending任务可离页，未知变更必须核对。失败后优先查询原请求；只有明确新上传动作才重新选择文件和生成新requestId，不重复发送旧未知请求。
4. **退出门禁。** 真实React及本地HTTP/Chrome覆盖两个用户两个库、角色、CSRF、取消成功/交接竞态/丢ACK/换号/迟到；三类复审后运行同源码原完整五门禁及产物审计。原生数据库仅在已有隔离环境明确启用时单列验收，未启用保留跳过，不折算成已通过。

预计新增任务客户端与任务面板及测试，接入`DocumentManagementWorkspace.tsx`，复用`publication-client.ts`、`publication-storage.ts`与现有publications路由；开工时冻结实际归属。T10b3撤回/重新启用/清理证明、T10c完整角色旅程及T13预留0049保持后续范围。
