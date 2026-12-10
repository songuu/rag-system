# 连接器来源文档身份清单

这是入站连接器的逻辑身份、T05交接及版本替换合同。读取已有 Confluence、WebDAV 或 S3 完整观察，生成确定性的文档身份及观察证据摘要。身份 CLI 仍输出 `mappingStatus=unbound`、`persistenceVerified=false`；可信服务端可执行授权预检、首次绑定、原子接收、发布前替换，以及正式撤回旧发布后接收新版本。真实源同步、完整发布闭环和权限映射尚未整体接通。

## 运行

先使用已有观察命令生成合成输入，再执行身份 CLI：

```powershell
node scripts/plan-s3-sync.mjs --output s3-observation.json
node scripts/plan-connector-identities.mjs --observation s3-observation.json --output s3-identities.json
```

其他来源使用 `scripts/plan-confluence-sync.mjs` 或 `scripts/plan-webdav-sync.mjs` 生成观察，同一身份 CLI 自动识别类型。`pnpm experiment:connector-identities --observation ... --output ...` 使用相同入口。命令只读取指定文件，不接受网络来源/凭据参数，也不自动加载环境文件或联系源端。

输入接受原 observation，或同类型且 completed 的 `*-sync-report/v1`；失败报告、准备回执和类型不匹配的包装报告拒绝。文件须为常规文件、严格 UTF-8 JSON，累计读取最多 1MiB。模块还按现有 canonical JSON profile 限制观察为256KiB，先拒绝 Proxy、getter 等可执行输入并固定普通 JSON，再复用既有连接器的 schema、来源范围、成员及摘要校验。

输出文件父目录必须存在；使用 wx/0600 创建新 `.json` 文件并 fsync，已有文件不覆盖。参数不合法时不预留输出；读取/观察验证失败为固定错误码与 `manifest=null`。写入已经开始后的 partial-write/fsync 失败保留现场证据，命令失败，不重写为另一份回执。Windows 文件访问控制仍由目录 ACL 决定。

## 身份规则

使用版本化 canonical JSON 元组和 SHA-256：

1. `sourceIdentityDigest` 绑定 provider、tenant/corpus、connectorId、origin 和远端命名空间。
2. `logicalDocumentId` 为 `connector:<64位小写SHA>`，绑定上述来源身份摘要与 sourceKey。
3. `observedSourceDigest` 保留完整来源（含 readerId/principalDigest）的证据摘要；`observationDigest` 绑定完整观察，逐文档 `observedMetadataDigest` 绑定实际观察属性。

| 来源 | 远端命名空间 | sourceKey | 排除项 |
| --- | --- | --- | --- |
| Confluence | origin、spaceId | pageId | 不把 title 当文档身份 |
| WebDAV | origin、collectionPath | 已验证的规范 href | collection |
| S3 | origin、bucket、region、prefix、expectedBucketOwner | 观察中的原始 key | CommonPrefixes 与根占位 marker |

标题、正文版本、ETag、size、lastModified、reader 配置或读取主体摘要变化，不改变同一配置命名空间中的逻辑 ID。正文属性变化会改变 `observedMetadataDigest`；读取身份变化会改变 `observedSourceDigest`。scope、connectorId 或远端命名空间变化产生独立身份。

`connectorId` 是管理员配置的来源命名空间。若更换读取主体改变用户特定资源视图，应更换 connectorId 或另行核验持久映射；相同逻辑 ID 不证明两个账号看到相同对象，也不证明权限未变。既有同步计划的同源约束保持：reader/principal 变化仍不能直接沿用旧观察做同源增量。

S3 key 按原值处理，空格、`+`、字面 `%2F` 和不同 Unicode 序列互不折叠；不执行 URL 解码、Unicode 归一化或路径化简。WebDAV href 沿用连接器已有的规范路径校验。文件/key 改名产生新逻辑 ID，Confluence 标题变化保留 pageId 身份；本轮没有跨改名追踪或自动删除。

## 清单与接入边界

`connector-document-identities/v1` 按既有观察顺序列出 `{sourceKey, logicalDocumentId, observedMetadataDigest}`，并绑定 scope、来源/观察摘要及 `manifestDigest`。容器列在 `ignoredContainers`，S3 根 marker 单独列为 `ignoredRootMarker`；空观察允许0文档。清单不保存标题、正文、chunks、reader/principal 或凭据。身份计算也不代表格式已支持或正文已读取，`contentVerification=not-read` 保持。

当前 T05 的 `ingestion_jobs.document_id` 仍由 `upload:<request UUID>` 约束。这里的 logicalDocumentId 是待绑定的来源业务键，不能直接充当现有上传接口的 documentId。正式接入需要持久映射、真实 actor/当前知识库配置与权限、幂等及未知提交恢复；实际提交确认后才能推进 checkpoint。

`permissionMapping=unverified`、`knowledgeRevisionVerified=false`、`dispatchAllowed=false` 及 queue/checkpoint/production false 固定。哈希只用于完整性和确定性对照，不是签名、ACL、已准备或已发布证明。清单包含输入声称的 scope 标签，后续写入仍须由当前授权决定目标知识库。

`pnpm test:connector-identities` 覆盖三类来源、内容/凭据变化、命名空间隔离、特殊 key、200长key、容器排除、坏输入及 CLI 输出失败。新鲜子进程同时禁止 HTTP/global fetch 和敏感凭据环境属性读取，验证0调用；实际演练使用既有合成观察和真实 CLI，没有真实源账号或人工金标验收。

## T05 已接受任务的绑定预检

`prepareConnectorIngestionBinding` 生成 `connector-ingestion-binding-candidate/v1`。输入为完整观察、sourceKey、已接受任务的 request UUID、调用方原件字节，以及服务端已认证的上下文。原件限现有预览预算2MiB；入口拒绝Proxy/accessor并固定字段，使用TypedArray原生访问器读取实际容量后复制字节，避免长度属性或getter切换绕过预算。

预检先核验 ingest capability 和观察scope与当前上下文相等，再检查当前授权，随后才查询当前scope中的任务。任务须属于同actor/access mode/API凭据，保留 `upload:<UUID>` 身份，且处于queued/running/prepared。原件SHA/长度必须匹配已接受任务，S3/WebDAV还核对已观察长度；当前配置的source/revision/digest/indexFingerprint及scope须匹配任务快照。最后按原任务提交角色再次检查当前授权。

`createPostgresConnectorBindingPreflight(client)` 组合既有 PostgreSQL 任务查询、`assertIngestionAuthorized` 和知识库配置resolver；该预检工厂本身没有数据库写操作。依赖注入接口只供可信服务端代码和测试使用，不能把调用方自报context或空授权回调当作线上认证。

返回值保留逻辑ID、实际upload文档ID、任务/配置/观察/字节摘要与 `candidateDigest`，不包含原件或凭据。`sourceVerification=caller-bytes-match-accepted-upload` 仅证明调用方字节匹配已接受任务；Confluence字节是调用方提供的原件，不表示与ADF正文或投影已经完成条件绑定。源端条件读取、ADF投影及ACL映射仍须走相应连接器合同，`sourceAclMapping=unverified` 保持。

候选为 `mappingStatus=candidate`、`transactionRecheckRequired=true`，持久化/派发/checkpoint/production均false。当前授权核验不等于源端ACL授权；任务状态和配置仅为预检读取时的快照。写入者必须在同一事务的锁与唯一约束下重新验证，不能直接持久化外部候选或把queued/prepared声明为已发布。`pnpm test:connector-binding` 覆盖候选、首次持久绑定及既有身份、授权、上传和Worker合同。

## 首次持久绑定

`PostgresConnectorBindingStore.bind(input, context)` 接受与预检相同的原始输入，在事务中重新运行全部预检。按既有交接顺序锁定知识库配置、上传任务及当前授权；任务查询前先做一次当前授权检查。事务设置语句、锁和空闲时限，返回前再次检查取消信号。

新增迁移 `0049_connector_document_bindings.sql` 保存 `connector-document-binding/v1` 收据，关联同scope内已有的上传请求。scope/逻辑ID及scope/request UUID分别唯一；同一输入重试返回 `replayed=true`，不同绑定返回 `CONNECTOR_MAPPING_CONFLICT`，不替换已有记录。收据保留实际 `upload:<UUID>` 文档身份和摘要，不存正文或凭据，也不改变活动发布指针。

迁移不自动授予应用角色权限。后续接入须为可信绑定服务角色单独配置该表的 SELECT/INSERT；当前模块不提供 UPDATE/DELETE。数据库所有者仍有管理权限，因此该边界不等于抵抗所有者篡改；删除原任务时外键会级联删除其收据。0001–0048保持不变，本轮只在临时验收库应用0049，未迁移业务库。

事务回调完成后提交确认异常返回 `CONNECTOR_MAPPING_UNKNOWN` 并保留原请求UUID。调用方应使用 `get(originalRequestId, context)` 核对，不能换UUID重发。读取核对当前授权、scope、actor、完整收据字段及摘要，返回前再次授权；历史收据允许在活动配置变化后读取，但再次bind仍要求配置匹配原任务。普通数据库异常统一脱敏，不输出驱动信息或凭据。

成功收据为 `mappingStatus=recorded`；`publicationVerified`、`queueDispatched`、`checkpointAdvanced`、`productionCapable`仍为false。`sourceVerification=caller-bytes-match-accepted-upload` 和 `sourceAclMapping=unverified`固定。记录成功只证明来源逻辑身份与已接受上传的首次关联，没有发起源端读取、T05任务派发、发布、替换或撤回。

## 原件接收与首次绑定原子交接

`PostgresConnectorBindingStore.acceptAndBind(input, context, upload, options)` 将原件、已有T05格式的排队任务及首次绑定收据放在同一事务中。它复用 `PostgresIngestionJobStore.accept`，嵌套存储操作始终使用同一事务连接，只有最外层可以提交。原件仍限2MiB；不新增队列表或迁移，不绕开Worker的租约、准备和发布门禁。

`input` 与预检相同，request UUID由调用方固定；context必须来自可信服务端认证。`upload`要求 `filename`、`contentType`、`expectedKnowledgeRevision`，还可指定`expectedChunkHash`和`expectedKnowledgeSnapshotDigest`两个SHA-256围栏；除此之外的字段拒绝。先通过canonical JSON固定输入，再复用文件名/类型/hash校验。修订须明确指定活动修订或`legacy`，完整知识库identity摘要也在配置锁内核对；不接受自报配置对象、actor、scope或源ACL字段。分块hash存入已有T05任务，由Worker准备时再次核对。

```typescript
const result = await new PostgresConnectorBindingStore(client).acceptAndBind(
  { observation, sourceKey, requestId, sourceBytes },
  securityContext,
  { filename, contentType, expectedKnowledgeRevision },
  { signal },
);
```

接收遵守现有入口开关：`RAG_UNIFIED_PUBLICATION_MODE=active`且`RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS=true`。事务内多个异步步骤后及返回前重新检查暂停/取消，并复用发布队列数据库能力检查。数据库连接必须使用受限角色真实LOGIN；所有者连接或所有者登录后SET ROLE模拟应用均拒绝。本模块没有新增HTTP入口，也不自动抓取真实来源；源端条件读取、ADF投影和ACL映射仍需另行接入。

成功返回顶层 `handoffStatus=accepted`、受控的 `ingestion` 状态和 `binding` 收据。T05接受不等于已准备或已发布；重试可能读到queued/running/prepared，`ingestion.replayed`与`binding.replayed`分别描述两个动作。嵌套绑定收据的 `queueDispatched=false`仍只描述记录映射这一动作，T05接收以顶层handoff和ingestion为准。顶层publication/checkpoint/production仍为false。

同UUID、相同输入可幂等重放。已有逻辑ID绑定不同请求、请求内容变化或其他后置检查失败，均回滚本次新增的原件块、上传记录、任务和收据，不留下可被Worker领取的孤立任务，也不覆盖旧绑定。COMMIT确认丢失仍返回 `CONNECTOR_MAPPING_UNKNOWN` 和原UUID；即使接收暂停，也可调用 `get(originalRequestId, context)`重新鉴权核对。首次接收入口继续拒绝覆盖；发布前替换须显式使用下一节的CAS入口。

## 发布前版本替换与历史

新增迁移 `0050_connector_binding_versions.sql` 保留0049表及旧收据，增加版本历史和逻辑来源的当前接收head。已有0049记录原文回填为revision 1；首次绑定同时写0049锚点、版本1和head，后续版本只追加历史并CAS更新接收head。head表示最后接受的版本，**不是检索发布指针**。当前含撤回证据的模块需要0052，不回退到旧schema写路径。

历史通过同scope/逻辑ID/request UUID/收据摘要/revision的复合外键链接精确前驱，前驱revision由数据库生成为当前revision减1；head同样引用精确历史版本。服务角色另行配置两张新表的SELECT/INSERT，以及head表 `request_id,binding_digest,revision` 三列的UPDATE；不自动授予，不提供历史UPDATE/DELETE。历史保留还会阻止直接删除其上传任务，后续清理须独立设计保留策略；数据库所有者仍属于可信管理边界。本轮未迁移业务库，0001–0049内容不变。

`acceptReplacement(input, context, upload, expected, options)` 使用新请求UUID接收同一逻辑来源的新原件，`upload`和接收开关沿用原子首次接收。`expected`必须是闭合对象，包含旧request UUID、`bindingDigest`及字符串形式的`bindingRevision`；版本为正bigint，不能用同一UUID替换自身，也不能溢出递增范围。调用前可从先前接收结果或经授权的`get`取得旧收据；历史读取不保证仍是当前head，最终由事务CAS核对。

```typescript
const next = await store.acceptReplacement(newInput, securityContext, upload, {
  requestId: previousBinding.binding.requestId,
  bindingDigest: previousBinding.bindingDigest,
  bindingRevision: previousBinding.bindingRevision,
}, { signal });
```

事务先锁配置，再按scope/逻辑ID串行化并锁head，随后锁旧任务并重验当前授权。旧绑定及任务必须属于同actor，任务access mode和API凭据也须匹配。旧任务为prepared，或按旧job ID／request UUID任一观察到发布队列记录，返回 `CONNECTOR_MAPPING_WITHDRAWAL_REQUIRED`，不取消、不接收新原件、不调用撤回或删除。该阻断包含已进入发布流程的版本，不能把普通取消当作发布撤回。

其余旧queued/running任务通过既有T05取消操作使旧租约失效，failed/cancelled状态保持。旧任务取消、新原件和任务接收、预检、新历史记录及head CAS共用最外层事务。新版本仍保留自己的`upload:<新UUID>`身份；历史原件与收据保留。任何冲突、后置故障、暂停或取消均回滚所有变更，包括恢复旧任务状态和head。

同一前驱的两个并发替换只有一个成功，另一个返回 `CONNECTOR_MAPPING_CONFLICT`且不留下新任务。当前版本相同输入及相同前驱可幂等重放；head已经继续推进后，旧操作不再移动head，应使用`get(原操作UUID, context)`核对历史结果。未知COMMIT仍保留新操作的原UUID。返回绑定增加`bindingRevision`和只读`predecessor`，publication/checkpoint/production及源ACL状态不变，不代表已发布、已撤回或真实源ACL已映射。

## 正式撤回后接收新版本

`acceptReplacementWithWithdrawal(input, context, upload, expected, withdrawal, options)` 显式复用正式生命周期撤回协议，在同一事务中撤回旧发布、接受新T05任务、追加版本和更新接收head。普通`acceptReplacement`仍对prepared/已观察发布队列的旧版本返回 `CONNECTOR_MAPPING_WITHDRAWAL_REQUIRED`，不会自动替调用方撤回。

`expected`是来源绑定的旧UUID/digest/revision；`withdrawal`是另一个闭合对象，只含新的撤回request UUID和`expectedRevision`。后者是旧文档的**发布生命周期revision**，与来源绑定revision独立，不能混用。撤回UUID须与新旧上传UUID不同，不能使用已消费的撤回收据；所有输入仍在首次异步等待前复制并校验。context须为已认证服务端上下文，旧任务actor/access mode/API凭据和当前授权要求不变。

```typescript
const accepted = await store.acceptReplacementWithWithdrawal(
  newInput, securityContext, upload, expectedBinding,
  { requestId: withdrawalRequestId, expectedRevision: publicationRevision },
  { signal },
);
```

同scope事务沿用现有排他配置advisory锁。入口持有原协议的撤回UUID锁后，先查询该UUID未被消费，再以固定`action=revoke`调用正式撤回；旧prepared状态保持，队列取消和旧发布epoch/lease失效由原协议完成。目录/发布状态尚不足以正式撤回时继续阻断，不以手改状态或普通任务取消代替。没有新增HTTP入口或物理删除操作，原撤回函数及其权限合同保持。

新增迁移 `0052_connector_replacement_withdrawals.sql` 为历史增加撤回证明字段，复合FK把撤回UUID、scope、旧文档、actor、expected/withdrawal revision和固定revoke精确链接到既有不可变撤回收据。旧文档、actor和action由数据库生成，缺失字段不绕过FK；无新增私表读取/写入授权。`get(新上传UUID, context)`会返回只读`withdrawal`历史证明，旧版本为null；该字段不代替当前生命周期读取，之后独立授权的重新启用会改变可见性。

新方法的成功仅表示旧发布已撤回且新原件已接受，顶层`publicationVerified=false`。新版本准备/发布之前可能存在检索空档。任何后置失败或取消都会回滚撤回、队列取消、历史和新任务，恢复旧可见性。COMMIT确认丢失仍按新上传原UUID核对并保留原撤回UUID；未读到收据也不能证明并发提交不会稍后完成，不换UUID盲目重发。同一已提交输入可重放，重放不再次撤回；旧撤回后重新发布的文档不能用该旧收据开启另一次替换。

0052只在临时隔离库应用，业务库未迁移；0001–0051未由本项修改。正式源条件读取/ACL映射、真实provider发布及质量验收仍按各自门禁推进。

## S3条件原件到T05首次接收

`createPostgresS3Ingestion(client)`构造可信服务端依赖；返回的函数接受闭合`{observation, sourceKey, requestId, expectedKnowledgeRevision}`、已认证context、服务端S3配置，以及可选signal。测试可注入fetch，生产不接受调用方自报凭据、原件字节或离线准备回执来替代读取。无新HTTP入口、自动扫描或环境凭据自动加载。

```typescript
const receive = createPostgresS3Ingestion(client);
const accepted = await receive(
  { observation, sourceKey, requestId, expectedKnowledgeRevision },
  securityContext, serverS3Config, { signal },
);
```

入口在首次异步等待前固定观察、选择、来源凭据和上下文，先检查scope/ingest能力及接收开关，再查询当前授权与知识库配置。单次GET继续复用既有签名路径、固定bucket/prefix/owner、If-Match、响应ETag、格式、字节数和2MiB预算，禁止Range、版本回退和重定向。读取之后、真实T06准备之后分别重新检查当前授权。

准备采用当前活动知识库配置及与Worker相同的scope/document/knowledge metadata；legacy路径沿用Worker的准备规则。原件、分块hash及知识库identity摘要一起提交`acceptAndBind`。写事务重新检查当前权限、修订及完整identity摘要（source/revision/configDigest/indexFingerprint），将`expectedChunkHash`存入任务。准备期间发生不兼容配置变化不会静默接受另一套配方；Worker后续会再次核对分块hash。桥接总预算沿用单文档准备30秒，源读取保留自身8秒限制。timer与performance.now绝对截止共同校验，服务端单调deadlineAt传入接收事务并在SQL后及提交回调完成前核对；不持久化该本地时钟值。超时中止/回滚不能将已成功或未知的COMMIT改标为取消。

成功返回`s3-ingestion/v1`，包含条件读取的摘要证据、T06文档/分块/配置hash以及已接受任务和绑定，不返回原件、正文、凭据或完整观察。`sourceAclMapping=unverified`、publication/checkpoint/production均false；数据库绑定的`sourceVerification=caller-bytes-match-accepted-upload`合同保持，外部回执和哈希本身不授予ACL。

本入口仅首次接收，同源已有head时沿用冲突处理，不自动选择替换或撤回。ETag变化、撤权或准备失败不提交任务；COMMIT成功/UNKNOWN优先于之后的取消状态，未知提交保留原上传UUID，先用既有`get`核对。幂等重放仍会执行新的条件GET，不把旧读取当作当前源状态。WebDAV使用下一节同一受权流程；Confluence桥接、增量checkpoint、真实源ACL以及Worker真实embedding/发布闭环仍待后续。

## WebDAV条件原件到T05首次接收

`createPostgresWebDavIngestion(client)`提供与S3一致的可信服务端调用形状。`sourceKey`使用观察中规范的文件href，例如`/kb/example.txt`，不使用任意外部URL；配置来自服务端。输入仍为闭合`{observation, sourceKey, requestId, expectedKnowledgeRevision}`。

```typescript
const receive = createPostgresWebDavIngestion(client);
const accepted = await receive(
  { observation, sourceKey: href, requestId, expectedKnowledgeRevision },
  securityContext, serverWebDavConfig, { signal },
);
```

适配器只选择一个已观察file，collection、缺失或不安全href在请求前拒绝。首次异步等待前固定来源、凭据和观察，读取闭包仅使用这份快照；等待授权时修改调用方密码或connector配置不会改变目标。GET沿用Basic认证、If-Match、响应强ETag、长度/类型/编码校验及2MiB/8秒预算，禁止重定向、Range、目录递归和版本回退。输出不包含原件、用户名、密码、Basic串或完整观察。

`conditional-source-ingestion.ts`共享两类条件源的三次当前授权、知识库配置和Worker metadata、真实T06准备、完整knowledgeIdentity摘要/分块hash、30秒单调截止及T05事务重验。提供方适配器仅处理各自选择和读取，S3原有函数、错误前缀和schema保持。成功返回`webdav-ingestion/v1`，包含同结构的读取hash证据、准备hash和已接受任务/绑定。

首次接收的重试仍条件重读；412或读取中撤权不写任务，UNKNOWN按原UUID核对。该入口不消费离线回执作为读取/授权证明，不自动替换已有head，不推进checkpoint，不传播源ACL；publication/production仍false。真实WebDAV账号、完整源权限和Worker embedding/发布验收不由本批合成测试替代。

## 隔离 PostgreSQL 验收

`scripts/tests/connector-binding.integration.test.mjs` 默认跳过实库步骤。显式启用时复用项目现有隔离夹具：只启动随机命名、回环地址随机端口、无持久卷的临时 PostgreSQL，使用本地已有 `postgres:17-bookworm` 镜像（不自动拉取），应用当前迁移并授予受限应用角色。它不接受业务库URL，也不使用主库fallback。

```powershell
$env:RAG_CONNECTOR_BINDING_ALLOW_LOCAL_DRILL='1'
pnpm test:connector-binding:postgres
```

测试以真实 `PostgresIngestionJobStore.accept` 接收原件并确认幂等重放，再通过实际预检工厂核对候选。它比较重复预检前后的任务整行及任务/原件/发布队列计数，并实际验证字节不符、外部actor、成员撤销、任务取消和活动配置变化的拒绝。配置漂移使用可执行且索引兼容的上下文预算变更，保留全部配置门禁。

持久绑定部分先确认默认应用角色无权访问新表，再只授予测试角色SELECT/INSERT；验证首次写入、重复绑定、两个独立连接并发绑定仅落一条收据、冲突拒绝、禁止UPDATE、SQL缺失/null字段拒绝、提交确认丢失后读取核对、撤权后读写拒绝，以及配置变化后可读取历史收据。

夹具校验精确容器身份后清理容器和临时凭据，报告位于 `.codex-tmp/t08-provider-dispatch-drill-<随机后缀>.json`，profile为 `connector-binding-pg/v1`。首次持久绑定阶段2026-11-30实际通过报告为 `.codex-tmp/t08-provider-dispatch-drill-632b398fd7e221f6.json`：应用49个迁移，provider/model调用均为0，容器及临时凭据已清理。该阶段使用合成来源观察与真实数据库授权SQL，证明首次绑定的工程合同，未包含T05接收；后续原子交接验收见下。

首次绑定阶段工程回归：定向66通过、1个实库默认跳过；迁移器18/18；文档入库1343通过、73个环境门禁跳过、0失败。TypeScript、定向ESLint及后端/安全复审通过。跳过项未计入实测通过，独立启用的绑定PG验收为1/1、0跳过。

2026-11-30原子交接补充报告：`.codex-tmp/t08-provider-dispatch-drill-9697c9717f34c06f.json`（1/1，0跳过）。真实受限LOGIN下验证首次接收、双独立连接并发重放、冲突/长度/修订/插入后故障/取消/暂停时全部计数回滚、未知提交核对、撤权拒绝，并由真实T05 `claim`及`readSource`读回相同字节；所有者和SET ROLE会话拒绝。未调用模型、provider或Worker准备/发布，未迁移业务库，临时容器及凭据已清理。原子交接定向回归68通过、1个实库默认跳过；文档入库1345通过、73个环境门禁跳过、0失败；TypeScript、定向ESLint及最终复审通过。

2026-12-01发布前替换验收报告：`.codex-tmp/t08-provider-dispatch-drill-8e0d9428fdb835ed.json`（真实PG 1/1，0跳过）。隔离容器中应用50个迁移，并在第二个临时数据库验证含原件块和0049收据的存量升级、旧账本checksum不变及二次迁移0执行；同时验证历史v1–v4、重试、CAS单胜者、旧租约heartbeat/handoff失效、head更新后故障/取消/暂停的整体回滚、未知提交核对、跨actor拒绝及prepared阻断。prepared负例为合成终态，不声称真实发布或撤回验收。provider/model调用均为0，临时容器及凭据已清理。

发布前替换最终回归：定向70通过、1个实库默认跳过；迁移器19/19；文档入库1381通过、73个环境门禁跳过、0失败。TypeScript、定向ESLint及后端/安全最终复审通过。跳过项不计作实际验收通过；独立启用的真实PG为1/1、0跳过。

2026-12-01正式撤回替换验收：`.codex-tmp/t08-provider-dispatch-drill-53cc228c31030058.json`，真实PG 1/1、0跳过，应用52个迁移。使用真实协议及合成SQL发布封存验证已发布旧文档退出视图、旧引用失效、队列取消、暂存发布lease失效、撤回后故障/取消整体回滚、撤回证明重放、未知提交核对，以及owner夹具恢复并重新发布后旧撤回UUID拒绝。双连接通过`pg_blocking_pids`和未获advisory锁证明配置锁串行化，随后普通旧revision撤回明确冲突；不宣称复现过旧协议死锁。未调用真实provider/model，未做物理删除；临时容器和凭据已清理。

正式撤回替换工程回归：定向71通过、1个实库默认跳过；迁移器19/19；文档入库1390通过、73个环境门禁跳过、0失败。TypeScript、定向ESLint及最终复审通过。上述SQL封存/恢复夹具不代替真实后端发布或HTTP重新启用的端到端验收。

2026-12-01 S3首次桥接真实PG验收：`.codex-tmp/t08-provider-dispatch-drill-b2ac2ca07c3c6001.json`，1/1通过、0跳过。临时知识库显式使用本机builtin parser revision；其他SQL-only夹具缺省配方不变。6次注入条件GET覆盖首次/重放、412零写、读取中撤权零写和未知提交核对；配置摘要不符也零写；真实插入后推进单调时钟过期，确认原件/任务/历史/head整体回滚。真实T05租约领取并读回原件，再以该任务配置和Worker metadata调用共享T06，分块hash与持久化的expectedChunkHash相等。真实AWS、模型及检索后端RPC为0，未执行Worker embedding或新版本发布，容器和凭据已清理。无新增迁移或业务库写入。

S3桥接最终定向77通过、1个实库默认跳过；文档入库1396通过、73个环境门禁跳过、0失败；全仓TypeScript、定向ESLint（含页面）及后端/安全最终复审通过。工程测试不替代真实源账号、ACL或人工金标验收。

附带共享页面修复：能力状态为空时禁用恢复；快照与其client归属存于同一份React状态，渲染不读ref，异步防串scope门禁保留。桥接、预算和既有两份工作区行为测试39/39通过。

2026-12-01 WebDAV首次桥接验收：`.codex-tmp/t08-provider-dispatch-drill-e60ba8c4495582e2.json`，真实隔离PG 1/1通过、0跳过。6次注入WebDAV条件GET覆盖首次/重放、412零写、读取中撤权零写、UNKNOWN核对及重放；真实T05租约回读原件，以任务配置和Worker metadata重算T06，hash匹配持久化expectedChunkHash，报告不含Basic或用户名密码。S3原6次条件GET及预算回滚同时回归。真实源/模型/检索后端RPC为0，容器和凭据已清理，无新迁移或业务库写入。

WebDAV桥接最终定向82通过、1个实库默认跳过；两类源独立单元10/10通过；文档入库1401通过、73个环境门禁跳过、0失败。TypeScript、定向ESLint及后端/安全最终复审通过。共享流程重构不将来源读证据升级为ACL或发布证明。

## Confluence当前页与ADF投影桥接（2026-12-01）

可信服务端入口为`createPostgresConfluenceIngestion(client)`，调用合同与S3/WebDAV一致：传完整观察、`sourceKey=pageId`、新的request UUID、预期知识库修订和当前actor。配置与观察、所选页和凭据在首次等待前复制并校验；未观察ID、跨scope及viewer在任何IO前拒绝。不新增HTTP入口或自动同步。

读取固定HTTPS Atlassian origin上的`GET /wiki/api/v2/pages/{id}?body-format=atlas_doc_format&status=current`，遵循[官方Get page by id API](https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-page/#api-pages-id-get)。不附历史`version`查询、不跟随重定向，也不宣称API提供If-Match保证。当前响应必须匹配所选pageId、space、current状态、版本、标题以及完整规范ADF摘要和长度；同版本正文变化也拒绝。该条件是读取时一致性检查，不能跨远端与本地提交构成事务或保证远端之后不再编辑。

单次读取8秒、最多4MiB/2048块，单页ADF仍受256KiB及既有深度限制；桥接整体30秒，使用timer与单调绝对截止。取消、超限、提前失败及非配合fetch迟到响应均清理body/reader，不等待非配合运输取消。

通过既有严格`confluence-adf-text/v1`投影后，入队文件是`confluence-{spaceId}-{pageId}.txt`。文本头绑定profile、来源摘要、页ID、版本和标题；不支持的ADF节点失败，不执行宏或读取媒体URL。**T05保留生成的文本投影，不保留原始ADF。**回执明确`uploadedSource=generated-adf-projection`、`originalBodyRetained=false`、`versionMatched=true`、`bodyDigestMatched=true`，附原ADF摘要/长度、投影摘要和omissions；不输出ETag/原件长度匹配标志。`sourceByteHash/sourceBytes`指实际入队的UTF-8投影，不能解读为原ADF字节。

共用流程在读取前、读取后及当前配置T06准备后重新授权；同一事务原子接收投影、T05任务及绑定，并围住活动修订、完整配置摘要与expectedChunkHash。Worker按任务配置与metadata重新准备时仍校验hash。入队成功/未知COMMIT不能被随后取消改写；UNKNOWN使用原request UUID读取和重试核对。首次绑定保持不覆盖现有head，来源ACL映射仍unverified，publication/checkpoint/production标志仍false。

隔离PG报告：`.codex-tmp/t08-provider-dispatch-drill-2b5fad0dd7c5dde4.json`，真实PG 1/1、0跳过，52个迁移仅应用临时库。8次注入Confluence GET覆盖首次/幂等、版本及同版本正文变化零写、不支持ADF零写、读取中撤权零写、UNKNOWN核对；真实T05租约读回生成投影，再按Worker metadata及任务配置重算T06，分块hash一致。S3/WebDAV各6次GET同时回归，真实源/模型/检索后端RPC为0，容器及临时凭据清理完成。回执不含email/token/Basic、原ADF或投影全文。本地合成证据不代替真实账号、源ACL映射、完整发布或人工金标质量验收。

Confluence桥接最终回归：定向90通过、1个实库默认跳过；三来源单元18/18通过；文档入库1411通过、73个环境门禁跳过、0失败。TypeScript、定向ESLint及后端/安全最终复审通过。实库默认跳过不计作实际验收通过；上述独立启用PG为1/1、0跳过。

## 条件读取后的发布前版本替换（2026-12-01）

三类来源新增独立可信服务端工厂：`createPostgresS3Replacement(client)`、`createPostgresWebDavReplacement(client)`及`createPostgresConfluenceReplacement(client)`。调用形状为`replace(input, context, connectorConfig, {fetch?, signal?})`，input严格接受以下五字段：

```typescript
{
  observation: currentObservation,
  sourceKey,
  requestId: newUploadRequestId,
  expectedKnowledgeRevision,
  expected: {
    requestId: previousBinding.binding.requestId,
    bindingDigest: previousBinding.bindingDigest,
    bindingRevision: previousBinding.bindingRevision
  }
}
```

前驱来自当前actor有权读取的绑定收据，由调用方明确选择；不从来源观察猜测head，不把离线差集当作已提交基线。新UUID必须区别于旧UUID；修订必须为可递增的正int64，摘要须为规范SHA。复用存储层同一前驱验证器，并在首次await前复制完整input/context/来源配置；缺失、额外字段、getter/Proxy及不安全选择均在IO前拒绝。旧首次接收接口仍只接受原四字段，携带expected/withdrawal也拒绝，不自动切换操作。

替换沿用原条件读取及当前T06准备：S3/WebDAV校验If-Match、响应ETag与长度；Confluence核对当前页并生成有版本绑定的文本投影，原ADF不保留。读取前后及准备后重新授权，事务内再检查当前授权、actor/accessMode/credential、完整知识库配置摘要与预期修订，保存本次分块hash。共享绝对单调截止继续传入同一事务。

只调用既有`acceptReplacement`。前驱三元组必须匹配当前head，旧任务取消、新原件/任务接收、历史记录及head切换同一事务提交。旧运行lease立即失效，旧任务不能再heartbeat/handoff；新任务由Worker按自身metadata/配置重算T06并校验hash。回执追加`operation=replace-before-publication`；新版本只进入T05，尚未准备或发布。新请求仍为当前head时，同一新UUID、同前驱及同输入可幂等重放；历史收据读取不证明它仍为当前head。陈旧head或竞争失败为`CONNECTOR_MAPPING_CONFLICT`；UNKNOWN必须先按原新上传UUID读取核对，源状态和知识库仍匹配时才能用同输入重试，不生成新UUID盲重发。

prepared或已有发布队列观察的旧任务保持`CONNECTOR_MAPPING_WITHDRAWAL_REQUIRED`。此桥接不接收withdrawal参数，不调用正式撤回接口，也不授权物理删除。正式撤回存储协议已另有验收，条件来源到该协议的桥接仍待后续。任何来源变化、撤权、CAS冲突、写入后失败、取消或截止过期均不留下部分版本切换。

隔离PG报告：`.codex-tmp/t08-provider-dispatch-drill-357a2b76829089fa.json`，1/1、0跳过。三来源各13次注入GET，验证条件失败/读中撤权零写、head切换后故障/取消/单调超时整体回滚、v2切换及重放、旧lease失效、双独立受限LOGIN同前驱CAS单胜、v4 UNKNOWN核对及重放。真实claim/readSource回读本次源字节（Confluence为生成投影），以任务配置和Worker metadata重算T06，hash与任务expectedChunkHash相同；prepared负例只合成SQL状态，不冒充provider发布验收。原首次接收S3/WebDAV各6次、Confluence8次同时回归。52个迁移仅应用临时无卷库，provider/model调用为0，容器和临时凭据已清理；业务库未写入，无新迁移或HTTP入口。来源ACL仍unverified，不自动同步、替换已发布文档或推进checkpoint。

条件替换最终回归：定向108通过、1个实库默认跳过；三来源首次/替换独立单元36/36；完整文档回归1429通过、73个环境门禁跳过、0失败；TypeScript、定向ESLint及后端/安全复审通过。实际隔离PG单独启用为1/1、0跳过，不将默认跳过计为验收成功。

## 条件读取后的正式撤回替换（2026-12-01）

三来源新增独立可信服务端工厂`createPostgresS3WithdrawalReplacement(client)`、`createPostgresWebDavWithdrawalReplacement(client)`、`createPostgresConfluenceWithdrawalReplacement(client)`；直接模块入口为对应的`replace*ObservedDocumentWithWithdrawal`。调用仍是`replace(input, context, connectorConfig, {fetch?, signal?})`，但input严格六字段：原四字段加`expected`绑定CAS和`withdrawal`生命周期CAS。

```typescript
{
  observation: currentObservation,
  sourceKey,
  requestId: newUploadRequestId,
  expectedKnowledgeRevision,
  expected: {
    requestId: previousBinding.binding.requestId,
    bindingDigest: previousBinding.bindingDigest,
    bindingRevision: previousBinding.bindingRevision
  },
  withdrawal: {
    requestId: freshWithdrawalRequestId,
    expectedRevision: previousPublicationRevision
  }
}
```

绑定修订与发布修订是两个不同的CAS，不可互换。撤回UUID必须独立于新上传及旧绑定UUID，预期发布修订须为可递增正int64；复用原存储层同一验证器，在首次await前复制/校验，getter/Proxy不会执行。共享分支显式区分首次接收、普通替换、正式撤回替换；旧入口只接受原四/五字段，不因多传withdrawal而升级操作，缺失或不合法撤回参数也不降级普通替换。

只有新内容通过原条件读取、当前T06及三次授权，才调用已有`acceptReplacementWithWithdrawal`。同一事务核对当前actor/accessMode/credential、旧绑定head与旧发布revision，执行正式revoke及旧队列取消，接收新原件/T05并切换绑定历史/head。hash/完整配置摘要、接收开关与绝对截止围栏不变。条件失败、撤权、错误CAS及提交前故障/取消/超时/暂停不会撤掉旧发布或留下部分新任务；已确认成功或UNKNOWN也不会被随后取消改写。

回执追加`operation=replace-with-withdrawal`，`binding.withdrawal`保留原正式撤回证明（旧documentId、requestId、expected/withdrawal revision、action=revoke及physicalDeletionAuthorized=false）。这份证明记录已提交的操作，不保证旧文档后来未被独立重新启用；历史绑定收据也不证明当前head或可见性。新版本只进入T05，仍需Worker准备及provider发布，旧版本退出后可能存在检索空档，publicationVerified/productionCapable/checkpointAdvanced仍false。Confluence保持生成文本投影及原ADF不保留的标签，不把来源读取成功升级成ACL授权。

UNKNOWN先使用原新上传UUID读取核对；同一新请求仍为head、来源及配置仍匹配时，才以原六字段重试。不同撤回UUID或修订不能替代原请求重放；跨文档使用已消费撤回UUID返回既有`CONNECTOR_MAPPING_WITHDRAWAL_REQUIRED`，不得用其他文档的收据当作本次撤回证明。原生协议对同文档已消费UUID与重新发布的围栏保持。本入口不选择不可见候选、不自动删除或物理清理、不推进同步checkpoint。

隔离PG报告：`.codex-tmp/t08-provider-dispatch-drill-9fe8cc68dccf5ea8.json`，1/1、0跳过，52迁移只应用临时无卷库。三来源各17次注入GET，覆盖条件/读中撤权、错误两类CAS和跨actor拒绝，head更新后故障/取消/单调超时/暂停均恢复原view/head/队列且计数不变；双独立受限LOGIN同前驱撤回替换只有一条新T05和一份撤回证明。提交后旧view/chunk引用失效、旧队列取消；原六字段重放不增计数，错误撤回身份拒绝；下一实际来源版本UNKNOWN核对/重放、真实claim/readSource及Worker metadata/配置重算T06 hash一致。跨文档撤回UUID复用被拒绝并保持现有发布可见，三代publication assets均保留。

上述发布使用明确标注的SQL合成封存和原生正式revoke，不是实际provider、模型或真实源账号验收；provider/model调用为0。首次与普通替换原用例同时回归，业务库未写入，无新迁移、HTTP入口或协议/约束修改。夹具初次验证发现终态租约、相同内容发布唯一性及错误码预期问题，按原约束修正夹具后通过；失败与成功容器、临时凭据均清理，失败报告保留供审计。

正式撤回桥接最终回归：定向126通过、1个实库默认跳过，三模式独立单元54/54；完整文档回归1447通过、73个环境门禁跳过、0失败；TypeScript、定向ESLint及后端/安全复审通过。独立显式启用PG为1/1、0跳过，不将默认环境跳过计为实测成功。

2026-12-01后续已完成[三来源首次接收到默认Worker与正式队列的隔离验收](connector-worker-handoff.md)：真实默认准备/embedding适配器/原生handoff，不注入prepare或enqueue；向量仅由回环HTTP协议夹具生成，9份prepared队列资产已claim核对。原三模式PG兼容复验通过，新文档尚未provider发布或可检索，不推进checkpoint。
