---
type: verification-report
status: locally-verified
created: 2026-12-01
scope: T10d1b-ingestion-retry-ui
implementation_complete: true
verification_complete: true
---

# T10d1b 恢复界面与未知结果保护

当前主体可在有资格的 failed 任务上选择“重试（创建新任务）”。原失败记录和错误保留，新 child 独立进入既有任务列表与轮询，使用真实 job 的规范创建时间。恢复写入要求具备稳定主体/tenant/corpus 身份的 OIDC 工作区与 Web Locks；固定实例或缺锁浏览器保留只读核对。

T10d1b 与安全人工恢复父项 T10d1 已完成当前精确快照的本地验收。T10d2、整体 T10、T11、实际模型质量、正式负载与生产放行继续待办，下一片为 T10d2a。见[合同](../plans/2026-12-01-rag-ingestion-retry-ui-contract.md)、[父计划](../plans/2026-11-30-rag-ingestion-retry-and-records.md)及[完成收据](../../.codex-tmp/t10d1b-final-confirmation.json)。

## 验证结果

| 项目 | 当前结果 |
| --- | --- |
| 同源完整门禁 | 1757 项；摘要 `93791e21d5a9b5beaf911afb7b825fd92bf73c792cc6e161e32725ae93c145a1`；原五个命令全部退出 0，前后源码相同 |
| 全量测试 | 5020 项；4891 通过、129 条件跳过、0 失败、0 取消 |
| 原生 PostgreSQL / HTTP | 真实受限 LOGIN、52 个迁移及 ledger 逐 SHA；20 组 / 23 项通过 |
| Chrome | 实际 Next/Link/RSC、原生 Web Locks 和真实恢复 PG；8 组通过、3 张截图已检查 |
| 独立复审 | 代码、TypeScript、安全三类及 SQL 专项绑定当前 SHA；仅批准本片范围 |
| 严格产物检查 | 52 个迁移、133 份清单；private/operator/raw 引用均 0 |
| 资源清理 | 自有容器、Next/Chrome 已关闭；数据库池关闭，控制文件、凭据与隔离 profile 均清理 |

原五门禁仍为 `pnpm test`、前置 `tsc --noEmit --incremental false`、全仓 `eslint .`、`pnpm build`、后置同一 tsc。原 51 个 SQL 保持原字节；并行连接器的 0052 按本片冻结字节纳入全部 52 迁移的运行与产物兼容验证，不表示该连接器功能已由本片独立验收。

## 行为和边界

- 严格只读 `GET ?action=retry-eligibility&parentRequestId=...` 只返回固定资格/拒绝原因和安全 child 标量；GET 不读取整件 bytes、不复制源、不计算完整源 SHA。POST 仍执行完整源、配置和当前授权校验，D1a 的两 UUID POST 与原 pair GET/ACK 字段保持。
- 同一主体/库/parent 使用持久 journal 与 Web Lock；资格读取绑定读取开始时的意图代次，锁内及内部资格 GET 后再次比较。明确拒绝后的另一个旧标签快照只核对原尝试；新人工尝试须先取得新的资格观察。
- 丢 ACK、abort、不可信响应和超时均保持 unknown，只 GET 原 pair。资格或其他 child 不证明原 pair 回滚，`not_observed` 不解除保护。损坏存储、缺 pointer 和孤立未决意图不自动清空。
- child 时间取真实服务器 job；共享 PG Date 投影保留毫秒。受理后列表写失败保留规范 child，跟踪成功前不能移除 parent。原失败状态、旧取消和既有轮询保持。

Chrome 覆盖真实上传后的失败恢复/双击、双标签单 POST、源/配置/连接器/已交接拒绝、真实 COMMIT 后丢 ACK 与刷新保护、损坏存储及移动端、两主体两库与 viewer/member/admin、凭据撤销与降权迟到响应、实际 Next Link/RSC。目录、预览与固定准备为明确的合成部分；真实认证、配置、源/恢复事务和 queue 另由原生存储/HTTP验证，不代表实际解析、检索或索引正式发布。

## 保留的失败与未知项

代码复审复现过明确拒绝后两个旧标签发出两次 POST；绑定读取开始时的 journal 代次后，原复现为一次 POST。首次 Chrome 因 PG Date 转字符串丢失毫秒失败（`.000Z` 对数据库 `.924Z`）；新增确定性红测后修复，并在原生测试直接读取 raw PG 时间独立比对。修复前失败与清理证据保留。

v1 原五个命令虽均退出 0，但三个连接器相关文件变化，且处于毫秒修复之前，未计最终通过。v4 全量因合成 Turbopack 编译超过原 60 秒预算失败，831 项为不完整结果；随后同一原预算独立复现约 16 秒通过，原失败保留。随后 candidate v4 的 v5 原五命令通过，但严格产物审计因后续六处外部源码变化而拒绝，该轮未结项；v6 冻结后四处外部源码变化使其启动前即被拒绝，完整回归未开始；当前收口只接受 candidate v7 / gate v7 的全新同源证据。原生早期 23 项通过但整仓源码变化的轮次也未作为最终同源证据。

冻结时最近用户答复为连接器仍在编辑。本片只接受收据所绑定的精确源码快照和本片范围，不据时间经过推断外部任务已停写，也不批准 19 项外部功能。全部 1757 项源码保存在[源码压缩快照](../../.codex-tmp/t10d1b-candidate-v7-source.zip)，原始 SHA 为 `7efb1363719f237d946644d5902a479de944ecdb9af59e7305e89e0fa8c75490`；入口集合与每个文件 SHA 均直接核对，未解压或执行。D1a 的 209 项证据及其 C2/C1 的 313/141 项历史 pin 可还原。未执行生产迁移、部署、物理删除、外部模型调用、提交或推送；本机固定响应不证明正式质量或 SLO。
