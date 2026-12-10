# S3 入站连接器：观察、计划与文档准备

这是RAGFlow对照计划P2入站连接器的S3实现。固定AWS bucket、region、非空prefix和expected bucket owner，执行两遍有界 `ListObjectsV2`；仅在所建模元数据相同时生成观察及变更计划。观察命令不读取对象正文，独立准备命令可条件读取单个、整份观察或新旧观察差集中的对象并调用真实T06；所有命令均不递归、不连接T05、不发布/撤回，也不推进持久checkpoint。

协议依据为 [AWS ListObjectsV2 API](https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectsV2.html)、[SDK S3 region redirects](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/migrate-s3.html)及 [SigV4 URI编码规则](https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html)。使用直接锁定的官方 `@aws-sdk/client-s3@3.1057.0` 签名和反序列化，不自行实现生产签名。该包已存在锁文件/本地缓存，本片离线提升为直接依赖，安装脚本禁用。

## 离线演练

默认fixture包含一个42字节元数据对象及一个子prefix，正文不存在于演练中。使用合成XML传输，执行真实SDK签名和反序列化；不读取源凭据环境，不调用全局fetch、原生HTTP或实例元数据：

```powershell
node scripts/plan-s3-sync.mjs --output s3-first.json
node scripts/plan-s3-sync.mjs --previous s3-first.json --output s3-second.json
```

第一份plan含两项added，第二份含两项unchangedMetadata。两份完整observation的digest相同，不代表正文已下载或已入库。也可使用 `pnpm experiment:s3-sync`；`pnpm test:s3-connector` 覆盖模块与CLI，二者均进入 `test:documents`。

输出父目录必须存在，使用wx/0600新建并fsync，不覆盖现有报告。metadata中的key、owner和目标scope也应按源数据权限保存；Windows需依赖目录ACL，0600不能代替平台访问控制。

## 显式配置读取

命令不自动加载 `.env.local`，只有 `--provider configured --execute-read` 同时提供才读取源端；不接受任意endpoint、bucket、凭据或HTTP方法参数：

| 环境变量 | 用途 |
| --- | --- |
| `RAG_S3_BUCKET` | 管理员批准的普通bucket，3–63字符、仅小写字母/数字/中划线、无点；不支持ARN、access point或directory bucket |
| `RAG_S3_REGION` | 本profile支持的AWS商业区域，例如 `us-east-1`；不自动发现或跨region回退 |
| `RAG_S3_PREFIX` | 固定非空对象前缀，以 `/` 结束，最多256 UTF-8字节，例如 `knowledge/` |
| `RAG_S3_EXPECTED_BUCKET_OWNER` | 必填12位AWS账号ID，作为签名请求头发送 |
| `RAG_S3_CONNECTOR_ID`、`RAG_S3_READER_ID` | 本地连接器和读取权限配置修订身份 |
| `RAG_TENANT_ID`、`RAG_CORPUS_ID` | 目标知识库标签，仅绑定来源，不授予授权 |
| `AWS_ACCESS_KEY_ID`、`AWS_SECRET_ACCESS_KEY` | 经安全环境注入的只读凭据；不走profile、角色或实例元数据凭据链 |
| `AWS_SESSION_TOKEN` | 可选的临时凭据token；没有时应不设置 |

```powershell
node scripts/plan-s3-sync.mjs --provider configured --execute-read --output s3-observation.json
```

本片没有执行真实AWS读取。bucket/region/prefix/owner必须由运维批准，不能从用户上传、响应链接或未授权参数构造。origin固定为 `https://<bucket>.s3.<region>.amazonaws.com`，仅GET根路径；不支持自定义endpoint、MinIO、China/GovCloud、FIPS、dualstack、加速或S3 Express。

SDK显式固定credentials、region、endpoint、`defaultsMode=standard`、`retryMode=standard`、`maxAttempts=1`、关闭region redirect。配置和源身份在首次await前固定；CLI模式、环境、路径及fetch在首次文件IO前固定。SDK auto defaults会引入传输层外的IMDS探测，不能仅用fetch spy证明fixture离线；回归在新鲜子进程中设置auto/缺失shared config并拦截http/https及全局fetch，验证0额外请求。

## 列表范围与编码

固定 `ListObjectsV2`、`Prefix`、`Delimiter=/`、`MaxKeys=20`、`EncodingType=url`、ExpectedBucketOwner，不请求owner对象字段或正文。SDK构造并签名后，传输层再次核对GET、HTTPS、host/path、完整固定query及owner头；未知query或目标直接拒绝。query按SDK的RFC3986规则编码，空格保留为 `%20`；不将已签名query改为表单 `+` 编码。

响应要求标准S3 namespace的UTF-8 XML和200，无压缩；先做有界读取、严格SAX父子/叶节点、必填/单例/仅namespace属性校验，再交SDK反序列化。DTD、处理指令、未知元素、标量嵌套、重复关键字段及非法UTF-8拒绝，不尝试文本或其他parser回退。允许常见Contents标量StorageClass/ChecksumAlgorithm/ChecksumType，不据此授予正文可用性或内容校验结论。

每页核对Name/Prefix/Delimiter/EncodingType/MaxKeys/KeyCount；KeyCount同时计算对象和CommonPrefixes。键名按url encoding恰好解码一次，作为不透明S3 key保存，`+`与字面 `%2F` 不再做表单解码或URL路径规范化。当前profile限制key为512 UTF-8字节且无控制字符；不能覆盖全部合法S3命名形式。

仅接受prefix自身的零字节占位对象、直系对象以及直系CommonPrefixes。根占位对象保存为 `prefixMarker`，不算普通文档；计划以 `prefixMarkerChanged` 指示其属性变化，不产生删除任务。所有其他子prefix只列元数据，不请求其成员。对象记录key、opaque ETag、size和规范lastModified；ETag不被当作本地SHA、可排序版本或正文校验结果。

IsTruncated、NextContinuationToken和ContinuationToken回显必须一致，截断空页、重复游标、重复key、超scope、错误owner/region的HTTP响应均失败。opaque token只用来重建同一固定列表查询，不能当作URL跟随。每遍必须完整结束，不能输出截断成功子集。

## 观察、计划与预算

`s3-observation/v1` 固定 `scopeMode=direct-children`、`consistency=two-equal-property-observations`，按key排序，并绑定来源、scope、principal摘要和prefix marker。principalDigest只绑定access key身份，不保存secret/token，不是授权、匿名化或账号权限未变化的证明；读取权限变化应提升reader配置修订。

`s3-sync-plan/v1` 分类added、changed、unchangedMetadata、noLongerVisible。只比较所建模的ETag/size/lastModified及类型，未读正文；同属性不代表已准备或可复用旧索引。previous可输入同源原观察或completed sync report，最多1MiB UTF-8常规文件，需schema/digest校验；CLI在远端读取前拒绝坏或跨来源previous。

两遍相同不证明远端事务快照、完整ACL视图或版本历史，未列出的对象可能涉及权限/移动/删除。`noLongerVisible` 仅记录固定“当前观察不可见”理由，不能触发删除/撤回。观察/计划和报告保持content not-read、permissionMapping unverified及queue/checkpoint/production false，计划dispatchAllowed false。读取账号、expected owner和tenant/corpus标签不能代替知识库用户授权。

预算为每遍200个直系成员，另可有一个根prefix marker、每页20项、每遍最多20页；单响应512KiB、两遍累计8MiB、每响应4096片、XML4000节点/8层/每节点8KiB文本。每请求8秒、整个观察30秒，包含取消和异步/解析后的单调截止复核，不承诺硬抢占同步CPU。迟到fetch的body仍会取消，未读完的reader在释放前取消；HTTP、解析和取消原始异常不进入报告。

任一失败不输出成功部分观察，CLI失败报告为 `observation=null/plan=null`。已开始写入或fsync失败时不截断/重写证据，CLI失败退出。标准Node MODULE_TYPELESS_PACKAGE_JSON提示不作为失败或质量结论。

## 单对象正文条件读取与真实准备

默认用42字节合成TXT、合成列表与GetObject响应执行真实builtin准备，不出网、不读取源凭据环境：

```powershell
$env:RAG_DOCUMENT_PARSER='builtin'
node scripts/prepare-s3-document.mjs --output s3-preparation-fixture.json
```

也可使用 `pnpm experiment:s3-preparation`；`pnpm test:s3-preparation` 覆盖观察、准备和两个CLI。真实源配置沿用上文，同时显式提供读取许可、完整既有观察及不透明对象key：

```powershell
node scripts/prepare-s3-document.mjs --provider configured --execute-read --observation s3-observation.json --key knowledge/example.md --output s3-preparation.json
```

本片没有执行真实AWS读取。配置模式支持原observation或completed sync report的本地1MiB UTF-8常规文件，必须与读取配置同source。对象必须已在entries中出现，不能选择prefix、根marker、未观察key或任意URL。CLI模式/源环境/绝对路径/fetch首IO前捕获，执行选择器/凭据/观察在首次await前校验并固定。

支持 `.txt`、`.md`、`.markdown`、`.pdf`、`.docx`，单原件最多2MiB。key已由观察解码，读取不再次decode；SDK编码路径必须与逐段RFC3986编码的完整key相同，保持字面%2F、空格、+、?、#等身份。真实 `.`/`..` 路径段在GET前拒绝，防止URL规范化改变对象目标；这不改变列表对不透明key的观察规则或旧摘要。

固定一次完整 [GetObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html)，以观察ETag设置If-Match并带ExpectedBucketOwner。传输层再次检查固定HTTPS host、精确path、GetObject query及条件头，禁止Range、partNumber、VersionId、payer、ChecksumMode或其他条件请求回退；不发送HEAD、重试、restore或补读。仅接受200、完全相同响应ETag、实际完整长度等于观察size；Content-Length若存在也须一致。206/304、跳转、压缩、content-range、delete-marker、错误类型或字节数均拒绝，404/412只标记 `S3_DOCUMENT_CHANGED`，不判删除。

TXT/Markdown仅接受UTF-8 `text/plain` / `text/markdown`；PDF和DOCX要求精确MIME类型，不接受octet-stream或文本回退。原bytes先在2MiB/4096片/8秒内完整读取并检查，再作为有界Node Readable交给SDK GetObject反序列化；该内部流最终销毁，不把未读取网络流交给T06。原bytes原样进入真实 `preparePublicationDocument`，不添加来源头、不修改引用正文，TXT BOM/空白等规范化及PDF页码、DOCX提取沿用原T06。损坏PDF或不安全ZIP不回退文本。

列表和正文共用 `s3-read-client.ts` 的固定SDK安全配置，保留standard defaults/retry、显式凭据、固定region/endpoint和maxAttempts=1；freshchild测试在auto/缺失共享配置/任意SDK endpoint环境下拦截原生HTTP及全局fetch，确认fixture无隐式网络。显式 `responseChecksumValidation=WHEN_REQUIRED` 且不设置ChecksumMode，避免环境默认值增加未声明请求；参见 [AWS checksum配置](https://docs.aws.amazon.com/sdkref/latest/guide/feature-dataintegrity.html)。本轮只报告实际收到bytes的本地SHA，不宣称服务器checksum已验证。

准备合计截止30秒，builtin配方在下载前固定并在下载及准备后复核。非builtin在GET前返回 `S3_PREPARATION_UNAVAILABLE`；PDF设置要求OCR时在GET前返回 `S3_PREPARATION_OCR_UNSUPPORTED`，关闭OCR而真实解析发现扫描件时返回 `S3_PREPARATION_OCR_REQUIRED`。不自动启用Docling/OCR、Embedding或生成模型；支持调用取消、迟到响应body取消及单调截止检查，不承诺同步CPU硬抢占。

`s3-preparation/v1` 仅枚举key/文件名、源/观察/binding摘要、ETag、长度、原字节SHA和真实T06版本/块hash/配置摘要/文本hash/块数/OCR状态，CLI不输出正文、chunks或凭据。`sourceBindingDigest` 绑定source、已观察单对象属性及实际字节SHA；其他成员变化只改变observationDigest，不改变该对象binding或T06 hash；同正文ETag变化仍会改变binding。

`etagMatched=true`、`byteLengthMatched=true`、`contentVerification=read-and-hashed` 仅表明此次读取与返回验证器/观察长度匹配并计算摘要，依赖源服务正确执行If-Match；没有与观察中不存在的旧正文SHA比较。lastModified仍为原属性观察值，本轮不声明与GET头相等；未提供VersionId不构成固定旧版本读取。原目录观察仍not-read，单对象成功不能升级整个prefix为已校验。

输出仍wx/0600/fsync，失败receipt=null；写入开始或fsync失败不截断已有证据。准备回执不是KB配置、签名、ACL或提交凭据：knowledgeRevisionVerified false、permissionMapping unverified及queue/checkpoint/production false保持。

## 整份观察的批量准备

`--all` 选择固定观察中的全部object，与 `--key` 互斥。默认fixture仍是42字节合成TXT和一个未递归子prefix，不读取真实源环境或调用外部网络：

```powershell
$env:RAG_DOCUMENT_PARSER='builtin'
node scripts/prepare-s3-document.mjs --all --output s3-batch-fixture.json
```

真实配置沿用显式读取门禁和完整观察，省略单对象选择器：

```powershell
node scripts/prepare-s3-document.mjs --all --provider configured --execute-read --observation s3-observation.json --output s3-batch.json
```

本片仅执行默认fixture及注入合成传输的TXT/PDF混合批次，没有读取实际AWS账号。所有对象的key、格式、单体长度、源配置/凭据、完整观察和fetch在首个GET前校验并固定；单对象入口也复用同一个选择器。包含不支持格式、过大文件、累计字节超限或PDF要求OCR时，整批在任何GET前拒绝，不静默跳过。空对象集合仍核验同source和受支持builtin配方，不把无读取当作来源已授权。

批次按规范key顺序串行复用单对象If-Match GetObject与真实T06。上限64对象、原件累计8MiB、实际分块累计10000块、总截止60秒；单对象2MiB/4096片/8秒读取及30秒准备继续生效。每个异步步骤前后核验同一准备设置；累计块数超限后不再读取后续对象。任一对象变化、扫描件需要OCR、配置漂移、取消或预算失败都不返回成功部分manifest。已发生的GET不会被伪装为未发生，但本片没有持久发布/同步状态需要回滚。

`s3-batch-preparation/v1` 只保存有序 `objects` 真实准备回执、objectCount/sourceBytes/chunkCount、源/观察摘要、准备设置摘要 `preparationRecipeDigest` 和 `manifestDigest`。不同格式保留各自真实 `configurationDigest`，不提供伪造的统一配置摘要；recipe摘要只是固定进程设置，不是已核验的KB修订。

`observedEntryCount` 计算全部直系成员，不含根marker；`unreadPrefixKeys` 列出全部未递归子prefix，`unreadPrefixMarkerKey` 单独记录未读取的根占位key或null，二者都不发GET。没有object时返回0对象/0块、contentVerification=no-objects；有对象成功准备时为objects-read-and-hashed，原列表观察仍not-read，不证明prefix的远端原子快照或其他账号的完整权限视图。

规范清单仍遵守现有canonical JSON 256KiB上限，超限明确返回 `S3_BATCH_LIMIT`，不截断清单或提升profile。64长key对象+136长子prefix及根marker的普通字符最大成员夹具可以成功；包含大量JSON需转义字符的合法观察仍可能使最终回执清单超限，测试确认完成64次有界GET后拒绝输出成功manifest，不能将“观察可接受”当成“所有批次输出必成功”。

CLI输出仍wx/0600/fsync、失败receipt=null及写入失败不重写；参数与all布尔模式在首IO前固定。single及all均受新鲜子进程的零隐式网络回归约束，原单对象receipt已与前片完整逐字段核对兼容。

## 同源观察的增量准备

`--delta --previous` 必须成对提供，并与 `--all`、`--key` 互斥。previous必须是完整、摘要有效且与current同source的 `s3-observation/v1` 或completed `s3-sync-report/v1`；准备回执、缺失、损坏或跨来源基线均拒绝，不回退全量。previous不是已入库或已提交checkpoint的证明。

默认fixture可与先前的合成观察比较，结果为零对象、零字节、零块：

```powershell
node scripts/plan-s3-sync.mjs --output s3-old-observation.json
node scripts/prepare-s3-document.mjs --delta --previous s3-old-observation.json --output s3-delta-fixture.json
```

真实配置要求显式读取和两份完整本地观察：

```powershell
node scripts/prepare-s3-document.mjs --delta --previous s3-old-observation.json --provider configured --execute-read --observation s3-current-observation.json --output s3-delta.json
```

只选择added及changed.after中的object，按key排序串行执行现有If-Match GetObject和真实T06。ETag、size或lastModified任一所建模属性变化均选择该对象，ETag不被当作正文SHA。两份观察、source/凭据、选择及fetch在首个GET前固定；CLI还在首IO前固定mode、绝对路径及源环境。previous沿用1MiB UTF-8常规文件边界，输入失败不发对象GET。

未变化项列在 `unchangedMetadataKeys`，`unchangedDisposition=not-prepared-or-reused`；本轮不读取、校验其格式或大小，也不复用其旧块。它们可能从未成功准备，属性一致也不证明正文或权限一致。当前配方变化不自动使属性未变项重新准备，需要重做时显式使用 `--all`。`noLongerVisible` 只保留“本轮观察不可见”的固定原因，不生成删除或撤回。子prefix和根marker始终不GET；marker变化/移除仅以 `prefixMarkerChanged` 和当前 `unreadPrefixMarkerKey` 表示，不混入不可见文档列表。

`s3-delta-preparation/v1` 绑定source/current/baseline摘要，记录全部属性变化类别与实际选中对象的有序真实准备回执。`addedKeys`、`changedKeys` 也可能包含仅记录的子prefix；`objectCount` 仅统计实际准备对象。`baselinePreparationVerified=false` 明示未验证旧基线的发布状态。有实际准备时 `contentVerification=selected-objects-read-and-hashed`，无选中对象时为 `no-selected-objects`；原列表观察仍not-read。

增量与全量共用选择预校验、64对象/8MiB原件/10000实际块/60秒总截止，以及单对象限制、配方漂移/取消/错误处理。预检只针对选中对象；空选集仍核验完整观察、same-source和builtin配方。任何选中对象不支持、源变化、需OCR或超限都没有成功部分manifest。合并两份各自合法的观察后，变化类别与回执清单仍可能超过canonical JSON 256KiB，明确返回 `S3_BATCH_LIMIT`，不截断或放宽profile。

CLI保持wx/0600/fsync及失败receipt=null；single/all/delta均通过新鲜子进程零隐式网络测试。实际合成configured演练只GET变化TXT和新增PDF共635字节/2块，未变化对象、不可见对象、子prefix和根marker均未读取；旧single回执和完整all manifest逐字段一致。本片未读取实际AWS账号。

已提供[稳定来源文档身份清单](connector-document-identities.md)，从完整观察生成逻辑ID并独立保留来源/属性证据；当前状态为unbound。版本/持久来源→文档映射、ACL与T05/生命周期提交及恢复仍待后续；只有确认提交后才有资格推进持久checkpoint。合成数据、HMAC重算及真实loopback HTTP只验证工程合同，没有真实AWS账号、人工金标、检索质量或生产容量验收。
