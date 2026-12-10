---
type: acceptance-report
status: locally-verified
created: 2026-11-20
schema_version: '0047'
archive_complete: false
production_activated: false
physical_deletion_authorized: false
---

# T08-5a：根感知清单、managed backup pin 与 v1 覆盖拒绝

范围见[合同](../plans/2026-11-20-rag-corpus-backup-pins.md)，操作边界见[运行手册](../runbooks/corpus-backup-pins.md)。本片是 T08-5 的 authority 前置，不把资源清单或 metadata 恢复宣称为完整共享物理备份。

## 实现结果

- v1 来源与已认证旧归档含共享副作用时拒绝，覆盖根前 writer、resource ACK 未到及 unknown；registry-only 在恢复隔离 PG 后、索引创建前拒绝，纯准备计划兼容。
- 0047 增加一个 managed 表及独立三入口角色，复用 generic pin/member 的实际保护；数据库枚举完整 active+retained 根，保留历史摘要，并区分历史 epoch 与当前 live epoch。
- 最多32根、512个provider资源、清单2MiB；按物理身份去重，完整 proof 与原 binding 进入 TS/SQL 相同帧摘要，没有正文、向量或秘密投影。
- secret 幂等回读原清单，旧 finish/reconcile 不可绕过；active→released/unknown，unknown 无普通 settled/TTL 解除。TS 在已登记任务全部排空后终结，安全错误仅带非秘密 pinId。
- 固定备份快照包含 managed 表数据，但不持阻塞独立 admission 的 SHARE 表锁。metadata 恢复核对18非空表、78受保护函数、九角色 quarantine，另行比对旧 public reconcile wrapper 并验证恢复后旧入口仍拒绝解除 unknown backup pin。

## 独立复核与修复

code/TS/security/DB 审查与门禁脚本记录保存在 `.codex-tmp/t08-b5-*-review.json`。真实 PG 发现并修复旧 public ACL 重授在 owner→A（WITH GRANT OPTION）→B 委派链下抛 `2BP01` 的升级阻塞；新代码保留 CREATE OR REPLACE 的原 OID/ACL/grantor，仅清理10个新增函数的默认权限，二级委派回归先红后绿。

独立 PG17 ICU en-US probe 证明默认排序与显式 C 对混合大小写 ID 的顺序不同，由此推断新 acquire 与旧 finish 可能反序加锁；没有声称已复现全链死锁。现将资源加锁对齐既有数据库顺序，清单输出继续 C 排序。8192-byte binding 采用相同长度前缀的局部帧实现，8193 拒绝，没有提高全局 build helper 的4096上限。

<!-- final-verification:start -->
最终串行完整验收通过，已签发 `finalAccepted:true`。源码及配置共1603个文件，完整路径集合和SHA-256在 full/PG/SDK/最终审计间一致，无漂移；快照摘要 `c880ccfe4d227dbcd8f8c9ad52955e5ac0807e1209c918e28aaf7b2b0af6222f`。独立 code/TS/security/DB 复审及五份 Python 门禁脚本哈希均与最终文件一致。

| 门禁 | 最终证据 |
| --- | --- |
| `pnpm test` | TAP累计4042项：3918 pass、124环境skip、0 fail、0 cancelled；245.084秒。不是独立用例数或全部外部服务测试通过的替代 |
| 类型 / lint / 构建 | tsc、ESLint、生产 build/postbuild 全部退出0；lint 0 errors、56条现有warnings。standalone原生依赖实际加载，保留原next-env.d.ts且两个生成类型导入均存在 |
| 真实PG矩阵 | 36/36、0skip；26份隔离报告全部passed，容器和测试凭据全部销毁 |
| managed backup五项 | 双根八片七复用一重建去重18资源、历史epoch、secret/掉ACK原清单、owner/RC/容量/GC/late unknown/partial restore、旧释放拒绝、固定快照admission、真实0046→0047 OID/二级委派ACL/grantor保持全部通过 |
| metadata隔离恢复 | 18张非空私有表、78个协议函数和相关索引保留；三个managed sessions为active/unknown/released，secret hash/冻结清单/状态不变；另行比对public reconcile定义，恢复后旧finish/reconcile依旧拒绝解除managed pin。九类runtime role没有带入权限，明文dump销毁 |
| 既有认证双后端SDK兼容 | 1/1、37项断言全部true，195.183秒；130篇当前文档/131行/八片/16个可信资源，召回、Search/Ask/preview HTTP、eval、七片复用/一片重建、凭据切换和撤回通过。生成和engine向量为受控fixture，runtime embedding=0；此项证明查询兼容，不是共享物理备份验收 |
| 发布产物 | 47份迁移逐字节一致、133份manifest；privateReferences=0、privateOperatorReferences=0、standaloneRaw=0 |
| 清理与放行 | 自有PG与SDK栈、卷、凭据、manifest和私有runtime均确认清理；code/TS/security/DB及脚本审查无未关闭发现。archiveComplete/productionActivated/physicalDeletionAuthorized均false |

证据：`.codex-tmp/t08-b5-final-gates.json`、`t08-b5-final-release-audit.json`、`t08-b5-postgres-matrix.json`、`t08-b5-auth-sdk-final.json`、`t08-b5-stable-acceptance.json`。SDK原始报告 `t08-provider-dispatch-drill-f6db134e9b4152d0.json`，metadata恢复报告 `t08-shard-restore-drill-bb5aeea44fbbb8b3.json`。此前B2验收证据保留，没有覆盖。依赖漏洞数据库或未安装的额外Python静态分析工具不计入本轮证据。
<!-- final-verification:end -->

## 后续边界

5b 的分资源/分批加密归档、精确保留后端数值、新 physical ID 隔离恢复与重新封印仍待实现。100000当前行、一次增量及两次完整根的真实归档规模/RSS/耗时未验收。unknown reconcile、生产迁移、共享流量激活和物理删除 consumer 未开放，T08-5 及 T08 整体继续进行。本轮未提交、推送、部署或写入生产。
