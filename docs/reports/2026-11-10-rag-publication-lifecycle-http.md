---
type: implementation-verification
status: locally-verified
date: 2026-11-10
scope: T07-http-reenable-reference-proof
---

# T07 HTTP、重新启用与清理引用证明验收

本轮完成已授权的本地HTTP接入、全新代际重新启用、受管理索引引用证明与资源pin；生产迁移和部署未执行。原件、PDF、可选图谱的最终物理清理与执行器仍待后续，清理证明始终physicalDeletionAuthorized=false。

## 实现

- 0034绑定queue的生命周期epoch、提交者和知识库快照；撤回取消旧queue/ingestion job，晚到handoff/旧binary begin失效。重新启用保持revoked/disabled/active=NULL，重新获取generation、可信双provider seal和当前ACL/config复核后原子发布；无旧active指针复活窗口。HTTP只读取有界manifest/准备身份，PG内部复制原件与向量。
- 0035维护共享物理资源、active/retained根及reader/backup/publisher pin。默认无限保留；未知结果不能靠TTL变零引用，writer事件和immutable intent/queue provenance变化使drain证据失效。GC协调在配置fence、head和有序资源锁内重新检查；Read Committed由既有配置锁强制，reader入口亦显式检查。只证明Milvus/ES受管理索引，不声称原件/PDF/图谱已经清除。
- 0036按tenant/corpus/document把公开request UUID映射到私有内部UUID，回执和状态还原公开编号；跨租户已用编号与新编号在本租户行为一致。缺失/不可见文档POST统一404，错误不回显内部ID/数据库cause。
- 新GET/POST `/api/documents/lifecycle` 使用现有OIDC会话、CSRF和scoped API凭据；鉴权早于body/store，写入再次核对当前ACL。启用必须允许接收请求；紧急撤回不依赖模型调用。GET提供状态、请求核对和清理引用证明，未知请求不伪称失败/成功。
- 实际retrieval在provider调用前持久pin，全部并行工作settle并fresh-view检查后释放；失败/取消保留unknown。备份在首个索引RPC前独立提交pin，完成加密快照、关闭client、写完成标记后释放；异常保留保护。
- runtime schema/readiness提升0036，standalone包含完整迁移；app仅有限函数EXEC，无私有表/旧base/publisher/GC权限，publisher最小新增claim与当前授权/config读取。控制台由T10承接。

## 已验证证据

| 验收 | 结果 | 本地原始记录 |
| --- | --- | --- |
| 实际HTTP/OIDC/Postgres | 1/1、0跳过；member/admin/owner、viewer拒绝、CSRF、API scope/revoke/expiry、CAS/重放、public/internal UUID隔离、enable queued和六项不存在/外租户404 | `.codex-tmp/t07-http-drill-30aaa9b203bf39e8.json` |
| 重新启用/queue epoch | 1/1、36迁移；claimed queue与running ingestion取消、旧worker/handoff、隐藏直到fresh publish、失败发布回滚、当前配置/模型/ACL失效、丢ACK核对 | `.codex-tmp/t07-reenable-drill-29451c4df0228c6c.json` |
| 引用/权限/并发 | 实际PG17全36迁移；8表拒权、28函数仅3个app接口；共享资源、无限保留、unknown、writer provenance、双连接GC/pin竞争、旧snapshot拒绝 | `.codex-tmp/t07-resource-drill-04d6014c88d63e82.json` |
| 实际可信publisher双后端 | 正常准备交接、Milvus/ES新seal，撤回→reenable queued隐藏→generation1到3发布→真实hybrid检索→删除证明；模型调用0、原件保留 | `.codex-tmp/t07e2e-result.json` |
| 实际备份及隔离恢复 | 64项表/序列清单、36迁移、4对真实资源、52次provider读取；pin先于RPC、固定snapshot不见后生pin、complete后released；8引用表完整、新物理ID/owner-only quarantine、source不变 | `.codex-tmp/t07-live-backup-4e4bfaa93837150d.json` |
| 独立review | code、TS、security、DB；3个P2修复并复核，未留阻断项 | 本会话review记录 |
| 类型/lint/生产构建 | tsc通过；ESLint 0错误/56既有警告；build及postbuild通过，133份manifest、privateReferences=0、standaloneRaw=0、原生SDK可加载 | `.codex-tmp/t07-tsc-final.log`、`t07-lint-final.log`、`t07-build-final.log` |

实际HTTP/PG fixture采用明确的SQL synthetic seals，不代替provider可信封印验收；该缺口由独立真实Milvus/ES闭环补足。第一次provider演练在30秒阶段截止处超时，保留失败代际后销毁任务隔离环境；原因未完全定位，不把冷启动/负载猜测写成事实。全新环境随后完成真实闭环，未放宽provider隔离、验证或超时安全门槛，不据此宣称商业规模时延SLO通过。

所有演练仅使用任务自建Docker命名空间。恢复索引、恢复DB和私有备份目录已逐项核验清理；两个source sandbox按精确ID、image、project、mount和匿名卷独占归属核验后销毁。未停止现有业务容器，未提交或推送代码。next-env仅恢复本次构建生成的type路径，保留共享工作区其他改动。

## 完整项目门禁

最终 `pnpm test`：3444项，3351通过、93项按外部环境条件跳过、0失败、0取消；单独的真实PG/HTTP/provider/恢复验收见上表。最终共享工作区tsc及ESLint也通过，0错误/56既有警告。独立旧首片兼容实库oracle在36迁移下1/1通过（`.codex-tmp/t07-lifecycle-drill-92af0ae1b8b9ea97.json`），有限app执行、private/PUBLIC拒权及回滚/并发断言保留。首轮暴露PDF并发fixture的漏唤醒：先等phase再装hook可能错过entry，导致后续13项取消；已改为先装hook、等待真实进入、有界timeout和finally释放，保留锁/fence/容量断言，整文件38/38及独立review通过。共享工作区随后出现另一个进行中的chunk-enrichment测试，其目标模块一度尚未落盘；保留该独立改动后等待实现并重新验收，不删除或跳过它。

API inventory经TypeScript AST核对：94个route、163个HTTP方法；本轮lifecycle GET/POST已计入。T08仍需替换当前128文档/全库chunk白名单读取上限，完成8分片共享根、迁移切换及扩展备份恢复；本轮证明不等于T08/T12规模验收。

发布产物另行核对：lifecycle route追踪清单包含全部36个迁移文件，next-env恢复到构建前快照，仅generated路径发生过变化。证据`.codex-tmp/t07-release-audit.json`。操作语义见[生命周期手册](../runbooks/publication-lifecycle.md)。

T08已完成代码核查与[可执行分解](../plans/2026-11-10-rag-corpus-index-generations.md)，第一片是独立keyset分页目录；共享protocol/reader/backup v2为后续交付，尚未改在线布局。预留0037目录、0038共享协议，配额至少后移0039。
