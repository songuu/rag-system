---
type: implementation-contract
status: completed-local
created: 2026-11-20
scope: T08-5b-streamed-mixed-layout-backup-and-quarantined-restore
implementation_complete: true
verification_complete: true
---

# T08-5b：分段加密物理归档与隔离恢复

前置[0047/T08-5a](2026-11-20-rag-corpus-backup-pins.md)已完成本地完整验收。本片显式引入新格式，保留旧 document-v1 及其共享覆盖拒绝；不重写原根/seal/registry，不连接生产、不自动迁移/部署或物理清理。

2026-11-26 本地验收完成：同一1657项/`4f59daed…`源码通过完整五项、PG38、认证SDK37断言、正式small、50000逐条fsync、十万行真实来源及252资源/828000实际行加密备份与隔离恢复，最终十项审计全部通过。见[验收记录](../reports/2026-11-20-rag-corpus-backup-v2.md)与[完成凭据](../../.codex-tmp/t08-b5b-4f59-final-confirmation.json)。原设计、容量、权限和时限要求保持，生产激活与物理删除均未授权。

<!-- design-authority:start -->
## Design Authority（shadow）

- 问题与价值：旧单JSON/256MiB归档不能覆盖100000行及保留共享根，也不能把canonical重建向量冒充后端实际值。新备份须有完整物理覆盖、明确预算、逐段认证、先保护后读、先认证后恢复。
- 支持来源：本片支持一个显式声明tenant/corpus的document保留配对与shared active+retained混合资源。PG仍是全public固定快照；存在其他scope的物理lineage、mutable legacy、Neo4j或未覆盖/unknown实际资源时必须拒绝，不能签发整库complete。其他无外部物理检索资源的metadata完整保留。不把shared scope pin当全库覆盖证明。
- 选择：独立v2 codec与state/router，不扩大v1常量。单逻辑PG custom dump流切成独立GCM段；provider按资源/有界批次输出实际行。共享资源使用0047 pin，document资源使用旧独立backup pin；完整认证/落盘和排空后才终结。
- 恢复：新owner-only空PG及新quarantine物理资源；保留原payload/physicalGeneration/rowDigest和实际F32字节，目标使用独立restore name/marker/schema metadata，并输出旧身份→新nativeID映射。原PG root/seal只作历史；生产authority重新绑定/可信封印另受gate，不把quarantine目标冒充原生产binding。
- 状态：pending→verified artifacts→complete；任一失败不出成功标记，未确认mutation保留durable计划与unknown，禁止重发创建、猜名称清理或TTL释放。数据与manifest已durable后才能结束pin；完成标记最后发布。
- AC-1：WHEN选择corpus-v2备份 THE SYSTEM SHALL 用同一固定PG快照证明声明scope的document/shared完整物理覆盖，拒绝其他未覆盖来源，提交所有实际资源pin后才读provider。
- AC-2：WHEN导出实际资源 THE SYSTEM SHALL Strong完整count/可信ID点查Milvus、PIT/search_after完整扫描ES，并用历史prepared事实重算manifest/逐行bijection；不使用当前墓碑、ANN或弱queryIterator count来替代全量。
- AC-3：WHEN写入归档 THE SYSTEM SHALL 对连续PG流及逐资源行流有界分段、独立nonce/AAD/GCM/SHA、连续序号与总摘要，严格区分v1/v2，不构造全库rows/vectors数组。
- AC-4：WHEN恢复 THE SYSTEM SHALL 完整认证原输入并创建新的私有密文副本、再次认证后才打开目标；PG完整inventory和物理计划一致后才创建provider资源，每次mutation前durable planned，未知结果不重试/删除。
- AC-5：WHEN创建quarantine资源 THE SYSTEM SHALL 使用新name/nativeID/marker并完整回读actual rows、index Finished/loaded及ES write block，保留向量精度和逻辑payload，保持角色/原authority隔离，不改写源seal。
- AC-6：WHEN取消、关闭失败、掉ACK或内容漂移 THE SYSTEM SHALL 跟踪并排空所有已启动SQL/SDK/文件工作，失败关闭并保留原pin/journal，错误不泄漏凭据或原provider正文。
- AC-7：WHEN验收 THE SYSTEM SHALL 保留v1回归，并完成混合layout、两根七复用仅九对shared资源、100000当前shared行/一次增量/两次完整根的真实归档与隔离恢复，记录唯一行数/字节/RSS/耗时；同版全量、PG、SDK、权限/篡改/清理及独立复审通过后才关闭本片。
<!-- design-authority:end -->

## 格式与预算

格式`rag-consistent-backup/v2`、magic `RAGBAK02`，CLI显式`--format corpus-v2`；默认`document-v1`且原v1 API/AAD/limits不变。v2 source/target仍要求原PG精确容器与owner-only隔离校验。source context私有文件含声明scope及当前OIDC owner actor；backend source使用独立只读credential manifest，不回退应用/admin凭据；target writer由独立显式配置选择，只能写新quarantine namespace。配置和secret refs保留服务端，不写日志/报告。

固定上限：单明文段8MiB、单artifact16GiB、全archive明文32GiB、总段数4096、manifest8MiB、单record512KiB、单SDK响应32MiB、实际RPC并发4、单资源13500shared行/历史descriptor16MiB。document资源沿用每代最多1000canonical块，按资源有界处理；不扩大v1整库数组。超过任何预算明确失败，不截断。测试可降低预算，不能提高生产上限。总provider行预算7000000；PG/source/provider总deadline显式，最多4小时。

每段文件名由artifactId与ordinal内部生成，不能信任输入path。AAD绑定format/backupId/createdAt/kind/artifactId/完整identity/ordinal；每段独立12-byte nonce、GCM tag、cipher SHA/bytes、plain bytes，总artifact SHA/bytes。manifest加密并由小型complete-v2.json绑定；缺失、重复、重排、额外段/文件或format混用均拒绝。manifest不含密码或pin secret，secret仅在独立加密operator journal中保存。

codec API（独立于provider）：

```ts
createArchiveV2({directory,key,keyRef,limits?}) -> writer
writer.header // format/backupId/createdAt/keyRef
writer.writeArtifact({artifactId,kind,identity,source:AsyncIterable<Uint8Array>}) -> descriptor
writer.prepare(metadata) -> manifest // 独占持久化并冻结 manifest，仍不发布成功标记
writer.complete(metadata) -> manifest
admitArchiveV2({directory,privateDirectory,key,keyRef,limits?}) -> opaqueHandle
inspectArchiveV2(handle) -> manifest
readArtifactV2(handle,artifactId) -> AsyncIterable<Uint8Array>
```

writer管理全部descriptor，prepare不能遗漏或包含未结束/失败artifact；prepare后禁止追加artifact。编排先prepare并fsync/close所有密文和manifest，在pin仍有效时完成校验，再排空/关闭客户端并结束pin，最后complete发布标记。complete可省略已冻结metadata，显式提供时必须完全一致；原complete(metadata)调用兼容内部先prepare。admission先完整认证受限manifest和原文件，再在新owner-only spool复制密文，认证完整私有副本/比对初次manifest；之后只读私有副本。每段在验证tag后才向consumer吐明文，不把首次认证流直接送进pg_restore/provider。单逻辑PG流按manifest顺序串回单次pg_restore。

## 物理计划与SDK端口

`rag-backup-resource-plan.mjs`在PG owner固定快照中枚举document的全部保留配对和0047 shared清单，验证supported-source closure、原scope/后端authority/manifest，按provider/backend/nativeID去重，生成无正文/向量的有界headers与planDigest。恢复PG后用相同枚举重新计算，对照归档完整集合，不只比较数量。

历史shared descriptor来源仅为原request/fence的shard receipt、build member_json及原generation publication assets/chunks；不调用current feed/lease/header检查。每片流式重建物理row和原streamedManifest，确认manifestDigest==0047 proof，仅保留有界ID/rowDigest/源descriptor。Milvus显式Strong count前后相等，按可信ID批量点查；ES用单资源PIT完整扫描并核对expected集合。输出实际Milvus F32 bytes（base64包含-0）和实际ES embedding_base64/正文，禁止canonical生成值代替actual归档。

provider ports由私有factory创建；read-only credential grammar与query16资源接口分开，实际自身有效权限必须精确。合法长期backup readers由独立expectedBackupReaders清单纳入C42审计并绑定无秘密configurationDigest，空清单保持旧digest/行为；不扩大原query限制。target独立quarantine adapter不能伪造C41 permit或生产rag_corpus binding。

完整原生目录为独立 admission：每个参与后端在首批资源行读取前及 manifest prepare 前，核对实际默认数据库/索引命名空间的全部名称和 native ID 与计划精确相等。Milvus 专用备份角色额外且仅有 `Collection:*:default:IndexDetail`，不得使用仍可能返回过滤视图的 `Global ShowCollections` 替代；未知集合的数据 Query 仍拒绝。ES 排除原生 system 索引，另只排除两个明确的引擎观测数据流 `.logs-elasticsearch.deprecation-default`、`ilm-history-7` 的 hidden backing indices；名称形态、hidden/system/@timestamp 及同一 cluster-state 的 stream membership 和 UUID 必须全部匹配，不能按点号前缀豁免。归档 receipt 绑定参与 backend identity 和名称/ID 清单摘要；该备份权限语义使用 `corpus-backup/readers/v2`，原 query 权限与空配置历史摘要不扩大。

首版 corpus-v2 要求至少一个物理资源：创建在 dump/读取前拒绝空计划，恢复在打开目标前拒绝已认证但空计划的归档。没有参与后端时不能把未扫描的原生命名空间声明为已验证；纯 metadata 来源继续使用已有 document-v1。单个受支持来源中的其他无物理资源 metadata 仍随全 public PG 快照保留。

逐资源artifact为有界记录流，identity至少包含layout/provider/完整源native身份/原binding或document proof/expectedRows/manifest与schema身份。schema/index参数有界白名单并随archive认证。所有已启动底层RPC纳入同一个并发/排空边界，不能只追踪内部Promise.race helper的先返回promise。

## 任务、责任与门禁

| 顺序 | 唯一文件owner | 风险/证据 |
| --- | --- | --- |
| V1 | codec worker：新rag-backup-archive-v2.mjs及tests | L4；GCM/路径/输入交换/段预算/流式大于旧文件限额的逻辑流/拒绝未完成与篡改 |
| V2 | resource-plan worker：新source plan/document stream模块及tests，必要旧indices纯提取 | L4；mixed完整closure、历史descriptor与SQL快照、不可遗漏其他scope/unknown资源，旧v1仍拒绝shared |
| V3 | provider worker：新source实际读/target quarantine写SDK模块及tests | L4；actual字节、Strong/PIT、全量bijection、新身份、journal先于mutation、drain/unknown |
| V4 | root：credential/C42接入、state/router/CLI、混合真实fixture/规模/文档、串行集成 | L4；AC-1～7和原0047/查询/旧文档兼容 |
| V5 | 独立code/TS/security/DB（如SQL变更）与脚本复审，完整test/tsc/lint/build/PG/SDK/产物同版审计 | L4；所有scope检查、47迁移或实际追加迁移、private/operator/raw排除、owned资源及秘密清理 |

接口冻结后不重叠文件可独立实现，root串行集成。旧迁移不回写；初始版本预留0048给T13，现按下方性能修订追加0048，T13顺延0049。未满足完整物理/规模验收时不标本片或T08-5完成。线上document/private-canary、productionActivated:false和physicalDeletionAuthorized:false保持，不提交、推送或修改其他Sprint指针。

## 2026-11-22 性能修订：100000 块快照请求

正式规模源构造完成后，初始 `rag_request_corpus_build` 返回 UNKNOWN。独立纯 PG 探针用 SQL 确认 100 active heads/100 assets/100000 current-generation chunks，在原 30000ms statement timeout 下于 30008ms 收到原生 `57014`，原 request 不存在，且 source hashes 稳定、容器和凭据清理；见 `.codex-tmp/t08-b5b-scale-request-probe-8471b6c403f4e566.json`。先前真实 PG 用例只覆盖较小数据，不能据此关闭100k门禁。

追加 `0048_corpus_snapshot_manifest_cache.sql`，仅原位替换既有 `rag_corpus_build_snapshot`：每文档在原文 SHA 验证后解析两份 provider manifest 一次，保留 root count 先验和所有 descriptor/digest/容量/768维有限值/锁/摘要语义。缓存不跨文档或调用，不新增可调用入口；保留 SECURITY INVOKER、VOLATILE、非 STRICT、PARALLEL UNSAFE、search_path 及原 OID/owner/完整 ACL。0047和其他旧迁移字节不变，T13预留顺延0049。

修订门禁：47→48 升级前后完整 snapshot JSONB/摘要相等；多文档不同块数确认缓存覆盖更新；原始 SHA 漂移、provider 非数组/数量错误和首尾 descriptor 漂移仍拒绝；函数身份、ACL/grantor/grant option 和全部属性保持。独立100×1000 PG 请求、claim、prepare 在原30秒预算内完成后，再以真实原生源重跑正式规模；不提高超时、不减少数据、不改已应用迁移。此修订需要独立数据库及代码/脚本复审，并将48迁移/新PG用例纳入完整同版验收。

## 2026-11-22 性能修订：共享分片批处理

单片真实C42诊断确认物理阶段在约300秒命中owner总时限，Milvus已确认10373行、Elasticsearch尚未开始；service返回时的租约观察仍有效。此前完整13000行expected-index扫描约32.5秒完成，不能把物理阶段超时归因于八片累计租约。该诊断采用明确标注的SQL文档seal、真实共享SDK；期间S3变化使其不满足正式同版门禁，只用于定位。

保持原接口及30秒RPC/300秒lease和owner时限，runtime暂存以64行和1MiB JSON双界限装箱，flush时完整测量实际provider wire。超wire的尚未发出行按连续前后半拆分；后缀在前缀ACK后重新读取operation/resource/sequence。每个实际命令继续完整测量、持久化begin、一次性permit及ACK；任何非法测量、异常或unknown立即停止，不重发。此处不要求最大prefix，不假设measure单调，不缓存跨命令授权。

追加回归覆盖小行测量工作量、64/65行、wire精确1MiB及超一字节、单行超限、非单调测量、暂存JSON界限、未知写入停止全部后续命令及原late-ACK语义。修订先跑同一100k来源/单13000行真实C42，再重跑稳定源码的完整、PG、查询、small和正式scale；原schema48与旧迁移校验保持。不把进程级候选或诊断替代最终备份恢复验收。

## 2026-11-22 性能修订：有界 Strong 回读

原生方法计时显示串行Milvus回读345次Query累计约129秒，整个回读跨度约151秒；owner窗口进程CPU约104秒，总时限300秒仍失败。读方法累计可重叠，CPU采样诊断不作正式吞吐验收。此处只优化Milvus只读点查，保持全部Strong语义、每组64行/1MiB和原30秒RPC/300秒owner预算。

最多四组构成一波，各组独立验证ID集合和实际行，整波全部settled并验证后再进入下一波；任务只返回完成，不保留整波正文。前后全局count/schema检查保持串行屏障。owner校验以实际promise尾链串行，拒绝后不恢复，避免并行触发重复续租。任何失败、取消或超时停止新工作；返回前排空实际Query、identity复合任务及owner callback，不能把timeout race当成原生ACK。identity内四个metadata方法逐次执行停止检查，晚到ACK不得续发后续metadata RPC。ES/PIT、service接口、写许可和角色权限保持。

该片先建立并发上限、整波屏障、乱序一致性、真实RPC/owner排空、取消/超时止发及metadata晚ACK红测，再实施并独立代码/TS/安全复核，最后重做单片及完整同版物理验收。已发现的重复角色清单覆盖缺口另以精确唯一集合和完整users预检修复，原grant读取仍串行，不将其当作超时根因。

计划自检：包含完整physical覆盖、单scope支持边界、历史行/向量、输入认证、PG/SDK生命周期、quarantine与后续authority gate；预算有限且不依赖全库JSON；无placeholder或隐含线上授权。


### 封存CPU余量修订（R3，验收预算保持）

有界Strong回读后的13k真实双provider诊断在297792ms通过，但余量不足3秒。继续消除重复计算：feed初始/每页/最终freshness页完整校验plan、layout与五项embedding字段，逐行使用现有validated-binding工厂；adapter只在私有深冻结command内复用已验证编码，所有公开入口、实际wire字节、权限与permit保持。以第二页/最终页漂移、原SOURCE_CHANGED语义、八分片双provider旧工厂对照及wire字节对照验收。先完成真实13k复测，再运行完整同版门禁；不得增加30秒RPC或300秒owner/lease时限、跳过Strong回读、缩减正式数据或将诊断SQL seal当正式备份证据。


## 2026-11-23 恢复性能细化（验收与wire上限保持）

C30正式scale完成82表/252资源/828000实际provider记录的加密备份后，在隔离恢复阶段由原14400000ms总时限自然取消，最后资源为Milvus corpus resource-000229。原finally、三进程退出及11项独立清理检查已通过；该轮不能作为完整归档恢复验收。

定向消除每行三次F32/native→archive roundtrip：首次严格校验后的decoded payload仅由当前私有batch保持，原ids集合改为首次canonical id→hash pin；完整第二遍仍认证、strict copy并逐行匹配first pin，保持第二遍顺序、全部原生F32/哈希/身份/count/schema验证和原verificationDigest。写入按最多256行、归档JSON UTF8和1MiB、native DATA根数组20万节点、native JSON视图8MiB联合装箱；Milvus另含1024B包络预留，ES为实际bulk NDJSON项计量。每批及一条lookahead有明确有界暂存；原512KiB单record仍支持，实际内存须新原生验证。每实际mutation继续独立durable plan、一次串行SDK及durableACK；任何异常、部分确认、未知写入或取消均停止后续，不盲重试。

本修订不改原wire响应32MiB、四槽、plain-data20万节点/depth32、RPC30秒、provider/集成四小时、Strong point4×32或ES PIT32串行，也不改100份真实文档×1000块、四根、252资源及828000实际provider记录的正式数据与验收断言。先完成有效真实模块RED与独立code/TS/security复核，再以新冻结源码重跑全部五步、PG、认证查询、small、50000日志、正式scale和最终release审计；离线CPU与fake journal事件量不替代native/fsync/RSS或完整四小时结果。生产激活和物理删除仍沿用原gate。


2026-11-24 实现细化：C3 正式备份完整成功后，恢复仍在原四小时截止自然取消（resource-000247）；原全部清理完成，完整规模门禁保持未通过。按真实 SDK/journal 的有界诊断，先修复 backup 与 dispatch 严格复制对超限数组提前分配整包 descriptors 的问题，并以逐索引 descriptor 遍历降低密集向量复制开销。各自原数组/节点/深度/字节、UTF8、symbols/原型/祖先环及隐藏属性拒绝保持；对象分支不变。六项正式回归先红后绿，纳入原 test:backup-v2 入口；局部 unknown[] 输出仅修正 TypeScript 候选类型问题。除四个文件（两复制实现、新回归、测试脚本注册）外，不改原读写调度、F32 roundtrip、两遍及所有准入/回读/持久化和验收预算。源码冻结后仍执行原完整五步、PG、认证查询、small、50000条真实日志、正式scale和最终审计，CPU候选或target-only原生诊断均不替代正式规模验收。
