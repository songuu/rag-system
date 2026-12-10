# 连接器到默认Worker与发布队列的隔离验收

2026-12-01补齐三来源进入T05后的工程门禁：直接运行`runIngestionOnce`，不注入`prepare`、`enqueue`、授权或配置解析替代函数。使用真实PostgreSQL受限LOGIN、租约、原件回读、T06、生产`publication-embedding`适配器、immutable asset构造和原生队列交接事务。

## 运行与隔离

```powershell
$env:RAG_CONNECTOR_WORKER_ALLOW_LOCAL_DRILL='1'
pnpm test:connector-worker:postgres
```

测试为`scripts/tests/connector-worker.integration.test.mjs`；缺少显式开关时跳过，不访问数据库、源账号或模型。`pnpm test:connector-binding`及`pnpm test:documents`包含该门禁和回环HTTP夹具单元测试，默认跳过不算实库验收成功。原`RAG_CONNECTOR_BINDING_ALLOW_LOCAL_DRILL`只启用原绑定PG测试，不会隐式启用Worker测试。

复用已有临时无卷PostgreSQL夹具：随机容器/库/回环端口，本地已有postgres镜像，不读取业务库URL或fallback。应用角色实际LOGIN，默认禁止直接读取队列私表及领取发布请求；仅显式授予测试所需的绑定表SELECT/INSERT与head三列UPDATE（包括行锁权限）。实际Worker使用受限角色；测试侧owner仅作为发布方领取队列资产并校验，不把owner当作Worker能力验收。

模型端为独立`127.0.0.1`高位端口HTTP协议夹具，仅实现`/api/tags`、`/api/version`、`/api/embed`，其他路由拒绝，不提供copy/pull或模型管理。alias和runtime-derived revision满足原不可变身份合同，实际embedding适配器校验源tag/alias digest、runtime、dimension及embedding前后身份；向量由夹具固定生成，**不运行真实模型**。全局fetch护栏只允许该精确origin，来源GET另用显式合成fetch，不得回退用户的Ollama、Milvus、Elasticsearch或云端地址。退出时恢复fetch/env和模型工厂配置，关闭本轮HTTP服务，并清理精确临时容器和凭据。

共享SQL-only夹具缺省模型身份不变。仅本测试显式传`embeddingSettings`，在知识库初次激活前设置由协议夹具计算的model/revision/dimension；不在已发布夹具上通过配置漂移绕过准备或模型门禁。

## 已验证合同

- S3/WebDAV/Confluence条件读取首次接收后，真实Worker将任务置prepared，正式发布队列与prepared状态同一事务提交。发布方claim读出的原件字节、source identity digest、768D向量、不可变模型revision、chunk配置身份、完整知识库准入快照及提交者actor均与任务/接收回执相符。Confluence读回的是生成投影，原ADF不保留。
- 使用下层可信接收器刻意保存过期expectedChunkHash，Worker以`PUBLICATION_PREVIEW_CHANGED`失败，embedding批次为0；该负例不声称正常桥接会生成错误hash。模型digest变化也在embedding前拒绝；返回错误向量维度时不交接队列。
- embedding期间撤销当前成员后，任务失败且不入队；embedding期间激活索引兼容的新知识库修订，也因配置变化拒绝交接。新修订只存在本测试临时库。
- 原生enqueue写入后故障注入，整个handoff回滚，任务保持queued且无部分队列记录。测试侧仅推进该临时任务的到期时间，再运行默认Worker，成功交接一次。
- handoff实际COMMIT后模拟丢失确认，Worker抛`INGESTION_UNKNOWN`并携带原请求UUID；任务已prepared、队列只新增一条、attempts仍为1。按原任务/队列核对，不重做准备或盲目生成新任务。无到期任务时idle不产生HTTP或源IO。

这些断言验证Worker与队列的工程交接；新文档均没有active publication、不可检索。未运行T08 provider staging/seal/publish或生成答案，也没有把固定向量当作Recall/MRR、OCR、容量或人工金标质量通过。原件/任务/队列状态、来源ACL及同步checkpoint的语义不变，完整provider发布和源ACL仍待后续闭环。

## 验收证据

成功报告：`.codex-tmp/t08-provider-dispatch-drill-c07caae0b8a1d8d7.json`，profile=`connector-worker-pg/v1`，实库1/1、0跳过，52迁移只应用临时无卷库。9个任务prepared、9份正式队列资产claim成功。所选文档合成GET为S3 7次、WebDAV 6次、Confluence 6次；回环HTTP为tags 60次、version 60次、embed 19次，unexpected为0。`workerPreparationInjected=false`、`workerEnqueueInjected=false`、`syntheticVectors=true`、`backendPublicationVerified=false`；`providerCalls/modelCalls=0`指没有真实检索后端或模型运算，不代表没有HTTP适配器调用。

失败试跑只修正夹具权限和合同断言（head行锁列权限、完整准入快照与紧凑身份的区别、合成对象精确42字节）；未修改生产Worker、准备引擎、embedding或队列协议来使测试通过。所有试跑报告保留，容器/临时凭据已清理。无业务库写入、迁移变更或新HTTP产品入口。

原三模式绑定PG兼容复验也1/1通过，报告`.codex-tmp/t08-provider-dispatch-drill-e42cc6d46e68c689.json`。最终定向128通过、2个显式实库默认跳过；回环HTTP单元2/2；完整文档回归1449通过、74个环境门禁跳过、0失败；TypeScript、定向ESLint及后端/安全复审通过。报告的`idleNoIo`仅指不增加来源/模型HTTP调用，空闲领取仍执行PG查询；默认环境跳过不计作实库通过。

## 普通版本替换后的默认Worker（2026-12-01）

同一隔离测试进一步覆盖三来源实际版本变化后的普通CAS替换，不修改生产Worker、接收/替换协议或模型适配器：

- 先接收并真实claim旧T05任务，再条件读取新版本并执行显式CAS替换。旧任务cancelled，原lease heartbeat失败、handoff拒绝，旧版本无发布请求；新版本运行默认Worker并由发布方claim核对资产。
- 新版本实际prepared后，继续用普通替换入口申请下一版本，明确返回WITHDRAWAL_REQUIRED；新UUID无任务，队列计数不变，原prepared状态保留。该负例来自真实Worker交接，而不是直接SQL写prepared。
- 在旧任务默认embedding HTTP调用期间，通过回环夹具回调执行实际来源CAS替换。旧Worker返回lease-lost，队列计数不增加；随后新任务默认准备成功，只新增一份队列资产。回调只用于安排并发时序，不替换Worker的prepare/enqueue、当前授权或配置解析。

新增来源观察重新计算完整摘要，S3/WebDAV使用新ETag及匹配42字节正文，Confluence使用新页版本和ADF正文/投影。作用域、connector命名空间及sourceKey保持，显式前驱来自实际绑定收据。

报告`.codex-tmp/t08-provider-dispatch-drill-f5a986f59e059268.json`，真实PG 1/1、0跳过，15个prepared任务及15份claimed资产；所选文档GET为S3 12次、WebDAV 11次、Confluence 11次，回环tags/version各87次、embed28次、unexpected=0。原首次接收及失败门禁同轮回归，临时容器和凭据清理完成。没有真实模型运算或新文档provider发布；正式撤回后的默认Worker联调、来源ACL与持久checkpoint仍是后续门禁。本轮仅新增集成测试及文档，使用针对性PG、连接器回归和ESLint验证，不将上一阶段全量回归统计作为本轮重跑结果。

## 正式撤回替换后的默认Worker（2026-12-01）

三来源进一步衔接显式WithWithdrawal和真实默认Worker。旧版本先由默认Worker准备及原生队列claim，再由既有owner夹具进行SQL合成封存/发布，仅用于建立旧版可见性。撤回前实际读取chunk并核对原文，正式撤回后旧view和chunk均必须以明确的“Publication view changed during retrieval.”错误拒读，旧claimed队列变cancelled。

新版本的撤回接收事务与后续Worker交接事务分开：

- 新Worker在原生enqueue后注入故障，handoff整体回滚、新队列不存在、任务回到queued。此前已经提交的旧版本撤回保持有效，不恢复旧检索视图。
- 仅推进临时任务到期时间后，默认Worker重新准备；真实handoff COMMIT后模拟确认丢失，返回携带原UUID的INGESTION_UNKNOWN。新任务prepared、attempts=2，队列恰增加一条，由发布方claim核对完整原件/向量/模型和准入快照。
- 两次Worker执行前后，撤回证明与撤回表计数不变；旧队列继续cancelled，旧view/chunk继续失效，旧publication asset仍保留。Worker重试不重复调用来源撤回，也不物理删除旧资产。

最终报告`.codex-tmp/t08-provider-dispatch-drill-f05fbd2f5da50960.json`，真实PG 1/1、0跳过，18个prepared任务及18份claimed资产；所选文档GET13/12/12次，回环tags/version各105次、embed34次，unexpected=0，容器和临时凭据清理完成。回归128通过、2个实库默认跳过，定向ESLint及复审通过；仅测试和文档改动，未重跑全量或类型检查。旧版发布是SQL合成夹具，不是实际Milvus/ES封存；新替换输出尚未provider发布或可检索，固定向量未运行真实模型。报告使用workerHandoffDoesNotPublish描述Worker本身的边界；来源ACL、真实后端发布与持久checkpoint仍待后续。

## 发布队列领取后的begin准入（2026-12-01）

三来源各增加一份默认Worker准备并真实claim的队列资产，直接调用生产`beginPublicationClaim`及原生SQL函数。测试侧owner用于调用原生发布控制函数，不作为完整生产publisher角色/运行时验收；受限Worker权限检查保持。

- claim后撤销当前知识库成员，begin必须以42501及明确的submitter不再授权错误拒绝；heads/admissions完整JSON快照、attempt及asset计数保持。恢复成员后同一领取操作能够begin。
- 有效begin只新增一个逻辑generation/attempt，不stage新资产、不创建后端资源。相同operation和collection重放返回相同candidate，逻辑状态快照不变；该断言不声称数据库没有对相同值执行物理UPDATE。
- 旧任务正式撤回、队列cancelled后，原领取operation不能begin，必须返回P0001及明确的admission unavailable错误，状态快照不变。
- 最后在临时库实际激活索引兼容的新知识库修订，三份已领取/已begin的旧配置操作均以P0001及明确的configuration changed错误拒绝重放，状态快照不变。领取快照不替代开始发布时的当前配置和授权。

最终报告`.codex-tmp/t08-provider-dispatch-drill-27861d174242bf86.json`，PG 1/1、0跳过，累计21个prepared/claimed资产；所选源GET14/13/13，回环tags/version各114、embed37、unexpected=0。成功及初次快照查询表名错误的试跑容器/凭据均清理。定向128通过、2个实库默认跳过，ESLint及复审通过；仅测试/文档改动，未重跑全量或类型检查。begin只产生控制面意图，未验证真实provider创建、写入、封存或发布；来源ACL及持久checkpoint仍未完成。

## 发布尝试租约与资产暂存（2026-12-01）

三来源有效begin后，由测试侧owner调用生产control.claim/renew与PostgresPublicationAssetStore，保持生产SQL及权限不变：

- 错误leaseToken暂存必须以P0001及具体asset attempt conflict拒绝，heads/admissions、完整attempt行（含状态、token和expiry）及asset计数不变。
- 有效租约暂存后，readStaged返回的完整asset与队列领取原件、identity、manifest及chunks完全一致；同资产重放不增加asset，逻辑状态快照相同，不声称没有物理UPDATE。
- 有效租约和暂存资产齐备，但未创建后端资源/身份/封存时，publishPublicationClaim必须以P0001及具体Elasticsearch identity unavailable拒绝；快照不变。该用例只证明首先到达的ES身份门禁，不冒充已单独隔离验证Milvus seal等后续门禁。
- 使用旧rag_publish_document_generation尝试绕过生命周期入口，必须以具体queue publication requires lifecycle-bound publish拒绝。暂存文档的currentlyActive仍false，检索view不包含新文档。
- 正式abandon尝试后，原租约再次暂存被明确拒绝且无状态变化；资产不物理删除。

报告`.codex-tmp/t08-provider-dispatch-drill-c185d3a669293f71.json`，真实PG 1/1、0跳过；累计21份prepared/claimed资产，其中三份实际进入上述暂存验收。源GET14/13/13、回环tags/version各114、embed37、unexpected=0；临时容器/凭据已清理。定向128通过、2个实库默认跳过，ESLint及复审通过，仅测试/文档改动，未重跑全量或类型检查。owner仅作原生控制面夹具调用，不构成完整publisher运行时/角色验收；未创建真实Milvus/ES资源或执行真实模型、provider封存/发布。真实后端、来源ACL及checkpoint仍待后续。

## 暂存读取失效与最终发布重检（2026-12-01）

三来源已暂存资产进一步验证：错误token不能readStaged；abandon后原租约不能回读、续租或暂存，同一operation的begin必须因idempotency conflict拒绝。abandon是failed终态，不在本轮虚构同operation恢复或直接改SQL状态重领。

对于有效staging尝试，stage/read成功后撤销当前成员，最终publish必须以42501及明确submitter错误拒绝，完整状态快照不变；恢复成员后，同一attempt仍能到达缺ES身份门禁，排除先前租约无效导致假绿。每来源另建一份实际默认Worker准备、claim/begin/claim/stage/read且能到达ES身份门禁的独立live尝试；真实知识库配置激活变化后，最终publish必须因明确configuration changed拒绝，快照不变。控制面owner只作夹具调用，未绕过原生产函数授权/配置检查。

报告`.codex-tmp/t08-provider-dispatch-drill-1ac4fb72dcdc3f3c.json`，真实PG 1/1、0跳过，累计24份prepared/claimed资产；源GET15/14/14、回环tags/version各123、embed40、unexpected=0。容器及凭据已清理，定向128通过、2个实库默认跳过，ESLint及复审通过。仅测试和文档改动，未重跑全量/类型检查；固定向量与原有旧版SQL合成发布不代替真实模型、后端资源创建/封存/发布、来源ACL或持久checkpoint验收。

## 逐项封存门禁与生命周期SQL发布（2026-12-01）

三来源各新增一份默认Worker准备、真实队列claim及有效begin/claim/stage的资产。仅测试侧owner录入明确的合成SQL证明，不创建真实后端资源：

- 补齐匹配当前attempt/manifest/collection的ES bound identity后，最终publish精确以Milvus seal unavailable拒绝，状态快照不变。
- 使用原生rag_record_publication_seal记录合成Milvus manifest/profile/资源ID后，publish精确以Elasticsearch seal unavailable拒绝，状态快照不变。
- 再录匹配ES identity的合成ES seal，原生publishPublicationClaim成功；校验回执、head.active_generation和attempt.status=published，publication view的chunk原文与实际Worker资产一致。原operation/attempt重放回执及逻辑状态快照一致。

这两条负例分别隔离到了实际seal门禁，不再用更早的ES identity错误代替。合成proof、resource ID、证据digest和manifest是受信owner夹具数据，不能证明真实Milvus/ES资源已封存或验证器已执行，也不代表全部seal变体/篡改负例已覆盖。

特别边界：直接原生SQL发布未建立完整publication_operation_intents关联。依照0020合同，队列result仍currentlyActive=false、attemptState=null；测试明确断言缺失intent不被虚构。正向SQL发布由回执、head/attempt和原文view独立核对，不能据此声称产品发布状态、operation journal或完整publisher运行时已闭环。初次试跑错误地预期队列状态active，按既有合同修正夹具断言，未修改生产状态查询。

报告`.codex-tmp/t08-provider-dispatch-drill-5335c57ce7bc5bc9.json`，PG 1/1、0跳过，累计27份prepared/claimed资产，其中三份执行本节SQL发布；源GET16/15/15、回环tags/version各132、embed43、unexpected=0。成功及失败试跑容器/凭据已清理。定向128通过、2个实库默认跳过，ESLint及复审通过；仅测试/文档改动，未重跑全量/类型检查，无业务库写入或真实模型/provider调用。真实后端封存、完整运行时/journal、来源ACL及checkpoint仍待后续。

## Operation intent与队列状态关联（2026-12-01）

三来源SQL正向发布用例改为生产调用顺序：真实queue claim后，使用PostgresPublicationIntentStore在begin前预留原operationId、scope、contentVersion、manifestDigest及rag_publication命名空间的collection。未直接INSERT intent或修改状态查询。

- 受限Worker不能prepare intent（42501）；只有测试侧owner能调用。真实prepare提交后模拟确认丢失，通过原operation的read/list核对已持久化身份；相同输入重放不新增或改变intent，不能换新ID盲重发。
- 同operation换collection必须以identity conflict拒绝；跨corpus inspect必须以intent unavailable拒绝。失败前后完整intent/head/admission/attempt快照保持。
- Intent-only时read为not_observed，queue为false/null，不把预留当作begin或发布；not_observed也不是可回收身份的失败终态。begin后queue/intent均queued，claim/stage后均staging，补合成SQL seal并原生publish后均published/active。queue generation及headRevision与发布回执一致。
- 发布及相同intent重放后逻辑状态快照稳定，queue继续active。另一组无intent对照仍保持attemptState=null，不虚构缺失关联；上节缺intent的SQL发布只是旧阶段边界，并非产品状态接口缺陷。

报告`.codex-tmp/t08-provider-dispatch-drill-6ef710cf9c809547.json`，PG 1/1、0跳过，累计27份prepared/claimed资产；源GET16/15/15、回环tags/version各132、embed43、unexpected=0，容器及凭据清理完成。定向128通过、2个实库默认跳过，ESLint及复审通过；仅测试/文档改动，未重跑全量/类型检查。此处贯通的是原生operation intent和队列结果SQL合同；未运行完整trusted publisher服务、真实Milvus/ES或grant创建/撤销、HTTP/UI状态轮询。合成SQL证明不代替真实后端封存，来源ACL与持久checkpoint仍待后续。

## Intent关联发布后的正式撤回（2026-12-01）

三来源已关联intent并完成合成SQL发布的版本，先核对active及原文/引用可读，再通过生产PostgresPublicationLifecycleStore执行正式revoke：

- 错误发布修订以LifecycleConflict拒绝，包含heads/admissions/attempts/intents、withdrawals与queue状态的快照不变，原队列仍active。
- 原生withdraw实际提交后模拟确认丢失，返回LifecycleUnknown及原撤回UUID；通过readRequest核对原expectedRevision、withdrawalRevision=expected+1与executable=false，不生成新UUID重发。
- 队列queueState=cancelled、currentlyActive=false；历史attemptState仍published。intent同样保留历史published，但headRevoked=true、currentlyActive=false，headRevision与撤回回执一致。历史完成不等于当前可检索，不强行把已完成attempt重写为未发布状态。
- 旧publication view读取chunk及source均因明确view changed拒绝，新view不含旧文档。原命令及intent重放快照稳定、不重新激活；旧operation的begin/publish分别以admission unavailable/lifecycle admission changed拒绝，旧asset保留且不物理删除。

报告`.codex-tmp/t08-provider-dispatch-drill-09d413aebab37c49.json`，PG 1/1、0跳过，累计27份prepared/claimed资产；源GET16/15/15，回环tags/version各132、embed43、unexpected=0。容器/凭据已清理，定向128通过、2个实库默认跳过，ESLint及复审通过。仅测试/文档改动，不写业务库或修改生产状态合同；仍使用owner控制面夹具与合成SQL seal，没有真实后端封存、物理清理或HTTP/UI全链路验收。

## 撤回后的显式重新启用准入（2026-12-01）

三来源使用生产PostgresPublicationReenableStore及真实受限client，不注入authorize、resolveKnowledge或configStore：

- 必须使用独立请求UUID与撤回后修订，复用撤回UUID或旧发布修订均明确ReenableConflict且完整状态快照不变。当前配置/模型策略和保留准备结果的metadata、manifest、embedding身份由原适配器检查，不通过SQL伪造兼容性。
- 实际重新启用事务COMMIT后模拟确认丢失，要求ReenableUnknown携带原UUID；readReenableRequest核sourceGeneration、acceptedRevision=withdrawalRevision+1及enabled=false。原请求重放不重复接收，也不直接启用检索。
- 发布方领取新请求，admission.kind=reenable、sourceGeneration及lifecycleRevision准确；完整asset与原Worker保留资产相同，没有额外embedding调用。独立operation intent和原生begin分配新generation/collection，claim/stage/read后仍enabled=false，旧intent不active，view不包含旧文档。
- 新generation的seal计数为0，不能继承旧代证明；publish仍因缺新ES身份而拒绝。begin解除旧revoked围栏是为了新尝试，不等于document启用或active publication。
- 在新尝试已claimed后，重放旧撤回命令和原reenable请求都不改变快照、不取消新队列；新attempt还参与实际配置激活后的最终publish拒绝用例。

报告`.codex-tmp/t08-provider-dispatch-drill-17d6092acccf1f65.json`，PG 1/1、0跳过，27个T05 prepared/claimed资产另加3个reenable claims。源GET16/15/15、回环tags/version各132、embed43、unexpected=0，表明本片复用保留准备，未增加embedding运算；容器/凭据已清理。定向128通过、2个实库默认跳过，ESLint及复审通过，仅测试/文档改动，未重跑全量/类型检查。重新启用尚未完成真实后端证明或最终发布，也不代表完整publisher服务、HTTP/UI、来源ACL或checkpoint验收。

## 重新启用的新代际SQL发布（2026-12-01）

三来源已暂存的reenable尝试补齐新generation对应的独立合成ES identity/indexUUID及Milvus/ES seal，使用原生publishPublicationClaim提交。测试侧SQL helper按target的doc/generation/revision/token/collection绑定，旧代证明不复用。

缺新后端身份的publish失败后，额外核对enabled仍false，证明事务内试设retrieval_enabled也整体回滚。补齐新证明并真实COMMIT后模拟确认丢失，通过原operation的state、readReenableRequest、queue、intent核对：当前enabled=true/revoked=false、published/active且generation为新代；旧intent仍inactive。受理回执enabled=false保持不可变，读取请求的currentlyEnabled=true才表示实时启用状态，二者不能混用。

新view回读原文及chunk与保留Worker资产一致，旧sqlView仍因明确view changed拒读，即便正文相同也不复活旧引用。发布重放回执修订与当前head一致、快照不变；旧撤回命令及原reenable受理请求重放不撤掉新发布，旧operation的publish仍被明确拒绝。最后实际配置漂移后，旧配置发布重放依然受准入围栏约束。

报告`.codex-tmp/t08-provider-dispatch-drill-6b008b7ee510183e.json`，PG 1/1、0跳过，27份T05 prepared/claimed另加3份reenable claim；源GET16/15/15、回环tags/version各132、embed43、unexpected=0，容器/凭据已清理。定向128通过、2个实库默认跳过，ESLint及复审通过，仅测试/文档改动，未重跑全量/类型检查。这里完成的是合成证明下的原生SQL重新发布与状态合同，未执行真实backend封存、完整trusted publisher服务或HTTP/UI；也未写入业务库、物理清理或推进checkpoint。
