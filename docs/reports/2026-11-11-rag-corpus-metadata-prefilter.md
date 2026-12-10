---
type: implementation-verification
status: locally-verified
created: 2026-11-11
verified: 2026-11-20
scope: T08-4b1-private-canonical-metadata-prefilter
implementation_complete: true
verification_complete: true
---

# T08-4b1：canonical metadata 前过滤

依据[0045合同](../plans/2026-11-11-rag-corpus-metadata-prefilter.md)实现，使用见[操作说明](../runbooks/corpus-metadata-prefilter.md)。本片只新增一个SQL入口，无新表/helper；新六入口filtered reader与旧五入口candidate reader分离。T13预留顺延0046。线上仍document；T08整体及完整共享检索未完成。

## 已实现与定向验证

新入口在原secret pin current核对之后，按完整prepared PK读取manifest source与prepared created_at。逐条/整页独立length-framed hash、完整计数、UTF8/C排序、墓碑排除、source身份/预算均强制核对。不读chunk payload、原件或identity bytes，不返回完整manifest。投影1000文档/16MiB、单条32KiB、source16KiB、proof累计64MiB/单4MiB，超限整体拒绝。

TS以冻结schema合并default/request filters，复用canonical matcher生成document allow IDs；日期等价、显式null/缺失、uploaded_at毫秒精度及page交集保持。空mask明确skip并编译为拒绝所有行；完整provider包256KiB预算不截断。mask由原store/view/pin的WeakMap发行，复制/跨store/unknown/released pin拒绝；SQL自动track、排空及最终current规则保持。

协议11/11、旧/新工作边界29/29、角色/readiness14/14通过；focused命令20pass/4默认opt-in skip。独立TS复审另做1500组metadata/page差分一致、getter/Proxy攻击零hook；安全复审58/58及13项authority攻击断言通过。独立DB真实PG3/3无skip，无遗留高置信findings；集成code复审亦通过。

0045审查SHA256 `a433afbd944e9122f7d22eba89829b80291535e3c4c486e7dff9d465b4c09cf2`；纯协议 `e95c6bec691c739b0924cf62050cacca425d049bfe3d4be7ff0b9908c0030201`；reader authority边界 `d7d17ea4953b098c08cf7d95bffafa64f879575c0f3a775220cb2ae0ab89e44c`。

恢复v5实测4/4无skip，初次报告`.codex-tmp/t08-shard-restore-drill-f0961f5cec06a333.json`：45迁移、17张非空私有表、67份函数定义/属性一致、7角色quarantine；固定snapshot内新filtered连接完成5条完整metadata投影与全部hash核对、pin释放，snapshot后新pin不入dump。原active/unknown非空墓碑历史保持，906188字节custom dump、临时PG/凭据/明文dump均清理。后续以最终PG矩阵指定报告为准。

SDK首轮测试被真实`KNOWLEDGE_CONFIG_REINDEX_REQUIRED`拒绝：初始gen1使用默认两个metadata字段，后续才新增日期/null测试字段。修正fixture为从初始准备即使用相同四字段schema，生产reindex门禁不改；旧fixture默认不变，补充code review通过。失败实例与认证栈均已精确清理，红灯日志`.../t08-prefilter-sdk-schema-guard-red.log`。

修正后的认证SDK功能预验收1/1通过、42项verified均true，约216秒。报告`.codex-tmp/t08-provider-dispatch-drill-3474b36f6ab54ef4.json`：每provider1200行，等价日期匹配1200、显式null和null-in只匹配有null的600而不包含missing、false匹配600；空文档mask及null page均0且无RPC；page `[null,1.5,2]`匹配1、日期加page `[1,2]`匹配3、多page条件交集匹配1、uploaded_at毫秒等价匹配600。17次测试backend只读探针、2个额外canonical候选核对通过；再串接0044原32项断言。测试栈及无卷PG均精确清理。

该SDK预验收运行期间两份Confluence测试被并行编辑，sourceStable为false，因此仅作为功能诊断，最终证据以冻结版本重跑为准。记录保留在`.codex-tmp/t08-prefilter-prior-drift-evidence/`；本任务未回退并行编辑。

## 最终门禁

最终退出门禁已关闭。`.codex-tmp/t08-prefilter-final-gates.json`为`finalAccepted:true`，`.../t08-prefilter-final-release-audit.json`为`status:passed`。完整门禁、认证SDK与最终审计使用同一1549文件源码/配置快照，摘要`e59419675d7dfdad67ce8b4d4acedd9a765faf45a7fb36061831a9389facf4e6`。

计划与操作说明更新后再次核对，当前1549文件仍与完整门禁、SDK快照一致，所有已审查实现hash匹配，42项SDK断言均true；见`.codex-tmp/t08-prefilter-final-confirmation.json`。

| 检查 | 结果 |
| --- | --- |
| `pnpm test` | 3899项：3782pass/117环境skip/0fail/0cancel，退出0 |
| 完整类型检查、ESLint | 均退出0；ESLint为既有56warnings、0errors |
| `pnpm build`含postbuild | 退出0，standalone实际运行时依赖检查通过 |
| 源码一致性 | 1549文件在完整门禁、SDK与最终审计间一致，next-env保留，两项类型import有效 |
| SQL bundle | 45迁移与源码逐字节相同，0045审查hash一致 |
| 产物边界 | 133manifest（131server+2framework），private/operator引用0，standalone raw0，私有operator源码未打包 |
| 实际PG/隔离恢复 | 30/30、0skip；17表非空、67函数定义/属性及墓碑pin历史完整，七运行角色quarantine |
| 实际认证SDK | 1/1、0skip；42项断言通过，约155秒，全部临时资源精确身份清理通过 |

最终SDK报告`.codex-tmp/t08-provider-dispatch-drill-23361587f8432bb1.json`，认证栈清理报告`.../corpus-trusted-stack-4208ff55881780a423782c2a.json`；`.../t08-prefilter-auth-sdk-final.json`另外核对owned容器、volumes及runtime/凭据均不存在。十组metadata差分、17次只读backend探针、2个额外canonical候选及原0044的32项断言均通过；backend admin探针仍不代表生产只读凭据。

最终PG/清理矩阵见`.codex-tmp/t08-prefilter-postgres-matrix.json`：30/30、20份独立临时实例报告均通过且清理，受保护SQL/权限/readiness/fixture/reader源码一致。矩阵指定恢复报告`.../t08-shard-restore-drill-f542307d09fe07f8.json`，906256字节custom dump；新filtered连接在固定snapshot期间完成完整5条投影、摘要与pin生命周期，snapshot后新pin不混入dump，原active/unknown非空墓碑历史保持，容器/凭据/明文dump均销毁。

117项skip沿用默认opt-in策略，本片真实PG/恢复与SDK均另行开启并通过；未把skip当作实测。配置胶水的最后code review另完成14/14，确认测试script仅追加、六入口授权/旧角色deny/schema45/readiness/67函数恢复与打包消费者同步，无遗留高置信findings。

## 验收期间续接与并行编辑

2026-11-20续接验收时，1547份源码与中断前逐文件一致。上一轮完整测试进程已中断，退出码1073807364，不能作为通过；其日志中的OpenAI SDK取消用例已单项及整文件复验通过（整文件15/15），未改源码或放宽断言。本次实际环境为Node25.5.0/pnpm12.3.4，只对本任务子进程指定TAP reporter以准确统计。中断证据保存在`.codex-tmp/t08-prefilter-interrupted-20261112/`。

续接首轮完整test（3769pass/117skip/0fail）、tsc/lint/build/postbuild均成功，但8份Confluence/切分文件在门禁期间变化，其中新增2份separator-free源码/测试，源码一致性未通过；该轮证据保存在`.codex-tmp/t08-prefilter-prior-source-drift-20261120/`。用户确认暂停相关编辑后，包含全部并行改动的1549文件当前版本重新通过上述完整门禁、SDK与最终审计。未覆盖或回退其他任务代码。

本片不声称生产只读backend凭据、完整八分片召回/deadline/总候选/补召回/ranking及Ask/search/eval adapter已经交付；这些在T08-4b2接续。query模型和正式质量/规模SLO不由合成来源/离线向量的本地SDK探针代替，物理backup v2与线上切换仍另行验收。未提交、推送、发布或执行生产迁移。
