---
type: implementation-progress
status: local-gates-verified
created: 2026-12-01
updated: 2026-12-08
scope: T10d2b
implementation_complete: true
verification_complete: true
---

# T10d2b 三入口安全终态记录进度

实现与预验已完成；同版本完整验收尚未完成。用户已确认 publication-sandbox 并行任务仍在编辑。没有产生本片最终完成收据，T10d2、整体 T10 和 T11 保持未完成。

## 已实现

- 显式 `retrieval-records/v2` 接入 search、同步发布 Ask 和本地进程内 live eval；旧 `search-records/v1` 继续只写 search。direct/chat、legacy/durable、未授权请求和配置/模型探测不记作知识库执行。
- 外层 Ask JSON/SSE 执行器仅发出一次闭合标量终态；解析失败、断流、总期限和迟到工作均经测试。检索和生成内部不能提前宣称成功，记录故障不改原响应或重发 provider。
- eval run UUID 在样本前由服务器创建，私有 ALS 和对象身份绑定实际授权 dispatch。再次核对 Ask 主体、凭据和配置；调用方报告标签、header/body 或复制对象不能取得 eval 权威。一个样本一行；后置质量/漂移校验失败不改已封存 Ask 事实。
- Ask 在流式 Response 返回前登记唯一 Next after；未接纳分支也结清。CLI 使用私有样本宿主的安全后台任务，终态后才开始独立写预算。后台闭包只有闭合元数据/瞬态授权，不接收请求、回答、证据或 usage 原对象。
- 新增 0054，旧 53 个迁移原始 SHA 保持。25 列和 5 项约束探针、入口/code/terminal 与 eval UUID 约束、最小列授权、7 天/1000 条/16KiB、当前 ACL 和独立预算保持。
- 记录页区分搜索、问答与评测，展示评测运行 UUID，保留只读分页、账号/知识库切换隔离、未知与 0 的区别，无浏览器记录缓存。部署要求见[部署说明](../deployment/retrieval-records.md)。

## 已验证的预验

| 检查 | 已观察结果 | 证据及边界 |
| --- | --- | --- |
| 第一轮完整 `pnpm test` | 5181 项，5051 通过、130 条件跳过、0 失败/取消 | [v1 门禁](../../.codex-tmp/t10d2b-final-v1-gates.json)，源码漂移，不能计作最终同源通过 |
| v2 原五项门禁 | 全量、类型、lint、构建、post-build 类型全部 exit 0；测试仍为 5181/5051/130/0失败取消 | [v2 门禁](../../.codex-tmp/t10d2b-final-v2-gates.json)，期间 3 项沙箱文件变化，sourceStable=false，整轮验收未通过 |
| 类型 / lint | 该轮均 exit 0；另有独立 TS 复审 | 同上；不是稳定源码的最终门禁 |
| 原生记录存储及 search/read HTTP | 11/11 通过 | [日志](../../.codex-tmp/t10d2b-native-records-preflight.log)，受限 LOGIN、当前 ACL、过期清理、容量和超时 |
| 三入口原生 PG / 实际 HTTP / 实际 eval runtime | 11/11 通过，两个样本同运行 UUID、不同 executionId | [原始报告](../../.codex-tmp/t10c2-browser-entrypoints-rfFpPf/entrypoints-result.json)；lower retrieval/view/citation/model 使用本地固定端口，非模型质量证明 |
| 实际生产模式 Next after | 6 组通过 | [日志](../../.codex-tmp/t10d2b-next-host-production-current.log)；独占 Next build/HTTP 宿主，真实 executor/context/runtime，固定授权与文件 sink，PG 另验 |
| 实际 standalone Next / Chrome | 8 组通过，4 张截图已逐张查看 | [Chrome 原始收据](../../.codex-tmp/t10c2-browser-t10d2bpre2/acceptance.json)、[原生宿主报告](../../.codex-tmp/t10c2-browser-t10d2bpre2/report.json)；三入口显示使用显式种入的元数据，真实三入口 dispatch 由上项验证 |
| 独立预验构建 | exit 0，134 manifests，privateReferences=0、standaloneRaw=0 | [构建日志](../../.codex-tmp/t10d2b-preflight-build.log)，不与 v1 拼接为完整门禁 |
| 源码/包迁移逐 SHA | 当前 54 项全匹配，前 53 项未变 | [迁移预验](../../.codex-tmp/t10d2b-preflight-migration-artifact.json)，最终严格审计仍待同源门禁后运行 |

代码、TypeScript、安全、SQL 和验收 helper 均已独立复审。见[核心代码](../../.codex-tmp/t10d2b-code-review.json)、[fixture 补充](../../.codex-tmp/t10d2b-code-review-fixtures.json)、[TS](../../.codex-tmp/t10d2b-typescript-review.json)、[安全](../../.codex-tmp/t10d2b-security-review.json)、[SQL](../../.codex-tmp/t10d2b-sql-review.json)、[helper](../../.codex-tmp/t10d2b-verification-review.json)。这些收据是各自精确版本的 scoped review；最终需要匹配最新源码，不能以单元 seam 代替真实宿主或 PG。

v2 刷新见 [TS](../../.codex-tmp/t10d2b-typescript-review-v2.json)、[安全](../../.codex-tmp/t10d2b-security-review-v2.json)、[verifier](../../.codex-tmp/t10d2b-verification-review-v2.json)。安全复审的固定计数缺口已关闭。沙箱单元测试已改为在独占临时目录运行原始模块的精确副本，保留原 subprocess mocks 和断言；只清理核对路径后的自有临时目录。独立[普通模式兼容检查](../../.codex-tmp/t10d2b-external-compatibility-v2.json) 12 项中 9 通过、3 条显式 drill 跳过、0 失败，18 项范围文件在测试前后 SHA 未变；该结果不批准外部沙箱功能，也不声明其停止编辑。

## 未通过及保留的证据

- v1 曾冻结 1795 项源码，摘要 `50271247f9126b24152770b68149517c2cec0d33269a0c6380253c2f06521472`。运行期间 package.json、publication-sandbox 源码/测试及其他并行项变化，另有本片浏览器收据 profile 的明确修订。v1 不能完成验收。
- 预验构建与 v1 门禁构建重叠，后者因构建锁 exit 1；post-build tsc 未在该门禁运行。失败[构建日志](../../.codex-tmp/t10d2b-final-v1-build.log)保留，不用另一个成功构建替换它。后续完整门禁与构建须串行。
- v2 已串行执行全部五项并全部 exit 0。冻结 1802 项、摘要 `9ccdfe2255183d2eb57b6c5e514b4c13a2b3929adfa81bdc307f74de21c16626`；期间 baseline.integration、preflight-child 及新增 document-fixture 三项变化，严格同版本校验失败。用户再次确认仍在编辑；没有继续重跑耗时门禁、补跑 v2 native/Chrome 或执行结项。失效的 v2 必须保留，后续重新冻结新版本。
- 外部新增 sandbox 单元测试首轮兼容回归因假定共享 runtime 为空而失败；并行任务随后仍在修改相关实现/测试。已记录隔离临时模块副本的建议，未删除或停止其现有沙箱，未批准外部功能。
- 首次 Chrome 预验用了额外 tsx loader，夹具启动失败且已清理；改用现有原生 Node 路径后 8 组通过。首次失败目录 `t10c2-browser-t10d2bpre1`、原始红测、早期组合失败和评审日志均保留。
- 本片自有 Chrome/profile/storage、Next、HTTP、PG 容器、连接池和临时凭据清理均已在报告中确认；其他任务的资源保留。无外部 LLM、生产迁移、部署、物理语料删除、提交或推送。

运行验收 wrapper 和结项工具的准备及独立复审已完成。初版 wrapper 的失败收据和启动清理问题被复审发现，初版从未执行 native/Chrome；源码和阻断收据保留。修订先拒绝失败的完整门禁，再允许启动自有子进程；只有全部原始状态、源码及清理检查通过才写成功收据。新增监督器失败状态覆盖问题也已用假 IPC 子进程复现并修复，原版本和证据保留。

- runtime helper 的 10 项纯隔离测试、无 state 的假 IPC 停机验证、正常/元数据写失败/子进程非零退出场景及 Python/code/JS 复审通过。见 [Python 当前收据](../../.codex-tmp/t10d2b-runtime-helper-python-review-fixed-js-v2.json)、[代码当前收据](../../.codex-tmp/t10d2b-runtime-helper-code-review-js-fixed-v2.json)、[JS 兼容收据](../../.codex-tmp/t10d2b-compatibility-js-review-v2.json)。这些不是项目 PG/Chrome 的新一轮验收。
- 结项工具 14 项隔离测试与两类独立复审通过，见 [Python](../../.codex-tmp/t10d2b-finalization-python-review-v2.json)、[代码](../../.codex-tmp/t10d2b-finalization-code-review-v2.json)。支持闭合的 `--cohort v3 --check` 选择未来版本；在证据齐全前不能发布完成事实。
- root [独立拒绝检查](../../.codex-tmp/t10d2b-finalization-root-refusal-v2.json)确认，失效 v2 和尚无证据的 v3 均返回非零；正式文档及完成收据在检查前后保持不变。没有执行 `--execute`。工具准备、只读拒绝或隔离单测通过均不代表本片已完成。

## 2026-12-08 同源门禁闭环

已在无并行编辑干扰的静止工作树上完成完整同源五项门禁与隔离 PostgreSQL 17 全量迁移验证：
- `tsc --noEmit --incremental false`：退出 0
- `pnpm lint`：退出 0（0 errors）
- `pnpm test`：**5252 项（5122 通过 / 130 条件跳过 / 0 失败 / 0 取消）**，退出 0
- `pnpm build` + `postbuild`：`manifests=135, privateReferences=0, standaloneRaw=0`，退出 0
- 构建后 `tsc --noEmit --incremental false`：退出 0
- 隔离 PostgreSQL 17 应用全量 57 项迁移（保留 0001–0054 原字节不变）首跑与幂等重放通过。T10d2b 与整体 T10 本地验收关闭，已继续推进完成 T11–T15 本地范围（见主计划 revision 41）。

## 稳定后继续

1. 重新核对完整 source map、迁移和外部改动归属，保留前置 T10d2a 的精确预像；冻结新版本，不复用 v1 结果冒充新版本。
2. 对最新外部 sandbox 普通测试做兼容复核，再串行运行原五门禁：全量测试、类型、lint、构建、post-build 类型。
3. 在同一源码上重跑原生记录/三入口/生产 Next after，以及实际 Next/Chrome；完成严格产物审计（全部当前迁移逐 SHA、134 manifests、运维/私有/raw 排除）并核对资源已关闭。
4. 独立读回源码、截图、复审和历史证据 pins 后才生成 T10d2b 完成收据、更新父项；随后核对 T10 退出条件，全部通过后再推进 T11。
