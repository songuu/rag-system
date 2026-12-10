---
type: implementation-verification
status: locally-verified
created: 2026-11-11
scope: T08-4a-private-current-tombstones-bounded-candidate-read
implementation_complete: true
verification_complete: true
---

# T08：当前墓碑与有界候选读取

依据[0044合同](../plans/2026-11-11-rag-corpus-candidate-read.md)实现，使用方法见[操作说明](../runbooks/corpus-candidate-read.md)。追加0044，旧migration checksum不改，T13预留顺延0045。线上仍为document，T08整体未完成；所有新DTO的激活和物理删除标志均为false。

## 实现与独立复审

新增一张私有候选pin表、独立五入口candidate reader及四个owner-only helper。新view保存完整recipe和当前墓碑：root成员的当前header不再精确匹配时隐藏该成员，其他成员仍可读；ACL/config/root/build/journal/registry失效仍整体拒绝。逐成员header检查不加载全库chunk描述。

candidate按原始数量、闭集、唯一logicalChunkId和字节预算准入，最多64项。PG按root-member及完整canonical chunk PK选中数据，核对prepared/双旧seal manifest、source descriptor、逻辑ID及payload摘要。TS使用root实际physical generation重建物理行、独立核对rowDigest，并只发行安全canonical正文/来源/metadata。原逐文档及严格root reader入口不增权，旧语义保留。

整向量pin先于provider与SQL工作，等待全部已登记异步任务settle并最终重验当前性后才释放。失败/取消/掉ACK保持原handle与unknown保护，无TTL；旧finish不能操作新pin。错误采用闭集code/status，不带原始SQL、provider、取消reason或cause。

独立DB、TS、security与集成code review已完成。修复并回归：

- 超量墓碑返回明确容量错误；容量测试改为实际超过1MiB，避免用未超限fixture声称预算失效。
- 对异常不再执行未知原型链上的`instanceof`，不透出受污染domain错误；Proxy原型和异步过程中新增signal accessor均零hook拒绝。
- 旧publisher的宽泛SECDEF扫描不足以拒绝invoker/trigger helper误授，增加九个新函数的明确deny inventory；真实LOGIN的direct/PUBLIC误授18场景均拒绝，撤销后恢复准入。
- 备份固定snapshot不对新operational pin身份表加SHARE锁；MVCC inventory/dump仍包含完整新状态。

0044审查SHA256：`180d67bffab2710018a33042dad34291775ec57d3da130fc8a92830708c5a38e`。TS reader审查SHA256：`6563ffb180c7455102ba3f9bea9d780722537670c4a7d7a6844a4d8265c51a01`。

## 实际验证

定向候选读取24/24通过，涵盖六种hash、PG JSON文本、UTF8/C排序、全批次拒绝、复制authority、输入getter/Proxy、取消漂移、错误脱敏、未知pin、settled工作边界及墓碑编译。默认`pnpm test:corpus-candidate`为29pass/4环境skip/0fail；四项opt-in在真实PG矩阵与SDK组合单独开启。

真实PG/清理协议矩阵27/27通过，0skip/0fail/0cancel，受保护的migration/能力/readiness/backup/reader源码前后一致。包括当前墓碑、重新启用/ABA、partial restore失败关闭、64候选完整PK的EXPLAIN索引断言、超限整体拒绝、ACK历史、旧协议兼容与扩展恢复。证据`.codex-tmp/t08-candidate-postgres-matrix.json`。

metadata restore v4报告`.codex-tmp/t08-shard-restore-drill-fb5b2b88a829f872.json`：44迁移、17张非空私有表、66份函数定义/属性及相关索引一致，898058字节custom dump。保留current/retained/reuse、active/unknown候选pin及非空墓碑view；固定snapshot期间旧reader和新candidate reader均完成独立acquire/current/finish。六组运行角色quarantine、immutable guards、部分恢复拒绝均通过，临时容器、凭据及明文dump已销毁。

真实认证SDK组合功能测试1/1通过，约165秒、32项verified为true。初次成功报告`.codex-tmp/t08-provider-dispatch-drill-b6dda82e7ebcd85f.json`：真实0042双seal→root CAS→第二根复用，两个document generation2/1、同shard每后端1200行；provider真实命中经canonical点查核对。测试owner撤回第一份文档后，新墓碑隐藏其600行，未变文档的600行在真实Milvus绑定过滤/ANN与ES结构化过滤下仍可读；旧候选view拒绝、失败pin unknown，清标志并写回旧generation仍不能恢复旧成员。两次成功边界共验证7个canonical候选，provider operation数仍2、资源向量不变。

该SDK首轮功能结果通过且精确身份清理完成，但运行期间其他任务修改Ask判断题文件，源码一致性为false；它仅作为诊断，不作为最终同源码验收证据。Windows测试进程另修正PATH解析，OpenSSL追加末尾以保留原生whoami/icacls优先级；失败启动产生的本次目录按精确路径及无owned容器核对后清理。

SQL fixture的seal为合成；SDK双seal与backend RPC真实，来源资产/离线F32向量仍为合成、模型RPC为0。backend查询用测试栈admin只读探针；撤回用test-owner header变更，不代替HTTP/lifecycle授权验收，也不代表生产只读backend凭据已完成。总演练时长不作为查询SLO。

## 最终门禁

最终退出门禁已关闭。`.codex-tmp/t08-candidate-final-gates.json`为`finalAccepted:true`，`.../t08-candidate-final-release-audit.json`为`status:passed`。完整门禁、认证SDK及最终审计使用同一1534文件源码/配置快照，摘要`d6e7df06552542ceaf10f77a4252507f236adae3d0d3d47397df2d676736d6d1`。

| 检查 | 结果 |
| --- | --- |
| `pnpm test` | 3850项：3736pass/114环境skip/0fail/0cancel，退出0 |
| 完整类型检查、ESLint | 均退出0；ESLint为既有56warnings、0errors |
| `pnpm build`含postbuild | 退出0，standalone实际运行时依赖检查通过 |
| 源码一致性 | 1534文件在完整门禁、SDK与最终审计间一致；next-env保留，两项类型import有效 |
| SQL bundle | 44迁移与源码逐字节匹配，0044审查hash一致 |
| 产物边界 | 133manifest（131server+2framework），private/operator引用0，standalone raw0，私有operator源码未打包 |
| 实际PG/隔离恢复 | 27/27、0skip；17表非空、66函数及墓碑pin历史完整，六组角色quarantine |
| 实际认证SDK | 1/1、0skip，32项断言通过，约160秒；精确身份清理通过 |

最终SDK报告`.codex-tmp/t08-provider-dispatch-drill-87cb14eb6d219c40.json`，认证栈清理报告`.../corpus-trusted-stack-5b92d2c707fde5ffd0386db6.json`；`.../t08-candidate-auth-sdk-final.json`另核对owned容器、volumes及runtime/凭据均不存在。114项skip沿用默认opt-in策略，本片真实PG/恢复与SDK均另行开启并通过，未把skip当作实测。

## 门禁期间排障

首轮完整测试在既有`runtime-module-import.test.mjs`的tsx子进程20秒超时（2501pass/113skip/1fail），该轮源码一致。独立复审随后原用例连续两次3/3通过，首项约1.48秒；逐项六模块探针及禁用缓存的六轮诊断均成功、服务I/O为0、进程自然退出，相关源码hash未变。尚不能确定超时根因，不以推测代替修复结论；保留原超时配置和源码，错开重负载后的完整回归已通过。日志见`.codex-tmp/t08-loader-original-retest.log`及`.../t08-loader-probe-cold-result.jsonl`。

第二轮已通过上述导入测试，但既有durable result崩溃恢复测试失败：它假设一次GC必定回收目标reservation，却沿用生产默认50ms扫描预算。GC允许在遍历256个桶期间截止并返回`bounded:true/reclaimedReservations:0`；TTL伪时钟不控制这个墙钟预算。临时强制deadline探针确定性复现红灯，仅给该恢复语义测试fixture新增`gcMaxDurationMs:5000`及WHY，生产默认不变；原文件27/27通过且独立review通过。证据`.codex-tmp/t08-candidate-gc-budget-{red,green}.log`，测试源码SHA256 `616ed94ba6942560364f4e2e9e238eeb991bd645c7d41431d14f3ef95f9b2761`。原两轮失败证据分别保存在`.../t08-candidate-prior-timeout-evidence/`与`.../t08-candidate-prior-gc-budget-evidence/`。

用户再次确认暂停判断题编辑后，包含该fixture修正及全部并行改动的当前版本已完成上述完整门禁与SDK；没有回退其他任务代码。

T08-4b继续处理custom metadata的provider前召回语义、八分片扇出/总候选/补召回/deadline、生产只读backend凭据及Ask/search/eval共用adapter。shared物理backup v2、隔离迁移和线上切换仍待后续验收；未提交、推送、部署或执行生产迁移。
