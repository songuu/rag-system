---
type: implementation-verification
status: locally-verified
created: 2026-11-11
scope: T08-2f-private-corpus-root-CAS-shared-reader-pin
implementation_complete: true
verification_complete: true
---

# T08：root/resource CAS 与共享 reader pin

合同见[0043实施计划](../plans/2026-11-11-rag-corpus-root-cas.md)，配置与故障核对见[操作说明](../runbooks/corpus-root-cas.md)。本片追加0043，旧迁移不改；T13预留顺延0044。

## 已实现

- 新增6张私有表、独立root publisher与shared reader各4入口。保存不可变prepared/committed操作、root/成员/shard绑定、完整资源向量和secret reader pin。readiness要求0043及完整对象；builder、coordinator和app原入口数量保持不变。
- prepare固定OIDC ACL fingerprint、expected完整head三元组、sealed plan、当前journal与resource epoch。commit在同一锁序下重验所有条件，原子登记registry、绑定登记后epoch、保存完整成员并切换私有候选head；旧根retained，历史seal epoch不改。
- reuse只接受当前父根同shard的相同inputDigest/index fingerprint，重新核验旧seal、当前journal、registry实际成员和epoch。第二根复用物理资源，不新增provider写入；旧根仍保护GC。
- 当前ACL、配置、document head和canonical asset变化使旧view失效，visibility epoch阻止A→B→A复活。旧writer反序持锁时NOWAIT失败，避免持document行等待corpus head。admission仅接受Read Committed。
- shared reader在任何provider工作前原子pin整个2～16资源向量。TS使用私有发行view和opaque pin handle，secret只留内存、SQL只存hash；登记全部异步工厂，关闭后禁止晚到工作，等待已启动工作settle，成功前再次检查当前性。
- throw/abort/掉ACK保留原pin为unknown，无TTL或普通finish解冻；旧generic finish不能释放新pin。commit unknown只用原operation历史核对，不重发provider/RBAC/commit。
- metadata备份/隔离恢复覆盖原10表及新增6表、root复用/retained、active/unknown pins、57份函数和受影响索引。固定MVCC snapshot保留内容，pin身份表不加阻塞新reader的SHARE锁；owner-only quarantine不恢复运行角色授权。

新registry根active代表私有资源保护，publication head仍是候选指针。线上仍为document布局，所有新DTO固定`onlineActivationAllowed:false`、`physicalDeletionAuthorized:false`；本片未接公开HTTP、Ask、shared retrieval或模型。

## 复审与修复

独立DB、TS、code和security审查覆盖以下问题：

1. 部分恢复缺少root/pin成员时不能仍返回active authority；现在要求完整registry/root/pin向量匹配。父根复用也检查实际registry保护，不能只信不可变摘要。
2. 新prepare与旧register竞争同一UUID可绕过预留检查。新增全局UUID advisory锁，放在config/head之后、resources之前，覆盖同scope和跨scope。旧finish也在scope config锁内检查新pin归属，关闭acquire窗口。
3. 固定备份snapshot期间对新增pin身份表加SHARE会阻塞reader INSERT。移除该operational表的SHARE锁，MVCC dump和inventory仍完整包含其内容；独立连接在固定snapshot期间完成acquire/current/finish。
4. 三个新增外键缺少完整索引已补齐；旧register/retire/retention/release对current与retained managed根均拒绝，私有旧kernel无运行角色EXEC。
5. TypeScript对null selection改为显式闭合输入错误；actor UUID要求canonical小写。DTO/hash由SQL签发，TS独立重算；prepared captured epoch与root post-registration epoch明确区分。
6. 旧publisher capability只拒绝未允许SECDEF入口，遗漏新增表的误授raw/column权限。真实LOGIN红跑复现六表SELECT、secret_hash列SELECT、visibility_epoch列UPDATE的direct/PUBLIC来源共16场景；新增6表deny inventory后要求全部拒绝，撤销后恢复正常admission。默认grants本身没有泄漏。

0043审查SHA256：`c33c99bca5ba2526615c4844a259576f1f18de17830c31cac4d91ef919387801`。

## 验证范围与限制

最终PG及清理协议矩阵23/23通过，0skip/0fail/0cancel，受保护的SQL/能力/backup/readiness源码前后一致。见`.codex-tmp/t08-root-postgres-matrix.json`，包含旧feed/dispatch/build/shard/catalog、root状态机/并发/权限和metadata restore；13份独立临时实例报告均通过且容器/凭据已清理。

恢复报告`.codex-tmp/t08-shard-restore-drill-695b25d25ef62061.json`：43迁移，16张私有表均带数据，822243字节custom dump，57份函数定义/属性及受影响索引保留。包含prepared与committed、current与retained、复用资源、active与unknown pins、原seal/journal/epoch；固定snapshot期间另一连接acquire/current/finish通过。5组运行角色均未恢复授权，immutable guards及部分恢复失败关闭验证通过；临时PG、凭据和明文dump已清理。

最终认证SDK组合1/1通过、0skip，约165秒；报告`.codex-tmp/t08-provider-dispatch-drill-560682a11c090593.json`，17项verified均true。真实双seal接首根CAS，完整向量在实际只读RPC前pin，正常释放；第二根复用同一对资源、未增加provider写入，旧根retained；真实PG wire代理丢最终commit ACK后按原operation恢复历史，旧view拒绝、失败读保留unknown pin。专用认证栈清理报告`.codex-tmp/corpus-trusted-stack-6d376d6ff80cd10a6fd82db4.json`通过，额外按精确project核对容器、volumes和runtime/凭据均已移除。

SQL fixture使用合成seal，provider/model RPC为0。实际SDK组合从真实0042服务签发的双seal接入root CAS与pin，两份同shard文档generation2/1共1200行/每provider；来源资产及离线F32向量仍为合成、模型RPC为0。backend只读count是测试栈admin探针，不代表生产shared query只读凭据配置已交付。总演练时长包含临时栈准备与清理，不作为查询或入库SLO。

当前empty corpus仍拒绝，当前源头变化可能令旧根整体失败关闭；候选墓碑过滤与有界候选点查尚待后续。metadata restore不代表shared物理备份v2已完成。T08整体保持in-progress，未提交、推送、执行生产迁移或发布。

## 最终完整门禁

用户确认暂停并行编辑后，在同一1519文件源码/配置快照完成完整门禁、认证SDK组合和最终产物审计。退出门禁已关闭，证据`.codex-tmp/t08-root-final-gates.json`的`finalAccepted:true`及`.codex-tmp/t08-root-final-release-audit.json`的`status:passed`：

| 检查 | 结果 |
| --- | --- |
| `pnpm test` | 3804项：3694pass/110环境skip/0fail/0cancel，退出0 |
| `pnpm exec tsc --noEmit --incremental false` | 退出0 |
| `pnpm exec eslint .` | 退出0，56warnings |
| `pnpm build`含postbuild | 退出0，实际standalone运行时检查通过 |
| 源码快照 | 1519文件在完整门禁、认证SDK及最终审计间一致，next-env保留，两项类型import均有效 |
| SQL bundle | 43迁移与源码逐字节相同，0043审查hash匹配 |
| 产物边界 | 133manifest（131server+2framework），private/operator引用0，standalone raw0，私有operator源码未打包 |
| 实际PG/恢复 | 23/23、0skip，16私有表带数据与57函数保留 |
| 实际认证SDK | 1/1、0skip；17项断言及身份核验清理均过 |

冻结版本摘要：`e482b5f3e123bf81265d15225a0455a9b59e9ee867f8fe155662b232d33bac28`。110项环境skip沿用opt-in策略，本片PG矩阵与认证SDK已显式开启并实际通过。

更新文档后再次核对，1519文件仍与完整门禁及SDK快照完全一致，见`.codex-tmp/t08-root-final-confirmation.json`；本片29文件核对亦通过，见`.codex-tmp/t08-root-owned-final-source.json`。

此前Confluence与Ask并行编辑期间的结果只保留为诊断；最新稳定版本已纳入全部改动，没有回退其他任务代码。暂停后的Ask契约定向14/14及最终完整门禁均通过，源码一致性阻塞已解除。下一实施项为当前墓碑与有界候选点查，随后根感知备份v2；线上shared仍未激活，T08整体继续in-progress。
