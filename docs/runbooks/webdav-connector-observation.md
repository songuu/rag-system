# WebDAV 入站连接器：观察与受限文档准备

这是RAGFlow对照计划P2入站连接器的WebDAV分片实现：对一个固定目录执行两次只读属性观察并比较，生成元数据变更计划；独立准备命令可条件读取观察中的单个、整批或属性增量选择的UTF-8文本、PDF和DOCX并调用真实T06准备。观察命令仍不下载正文，所有命令均不递归目录、不连接T05、不发布或撤回文档，也不推进持久checkpoint。

协议依据为 [RFC 4918 §9.1 PROPFIND](https://www.rfc-editor.org/rfc/rfc4918.html#section-9.1)、[§13 Multi-Status](https://www.rfc-editor.org/rfc/rfc4918.html#section-13)和[§8.3 URL Handling](https://www.rfc-editor.org/rfc/rfc4918.html#section-8.3)。实现是受限profile，不承诺支持所有WebDAV服务器扩展。

## 离线演练

默认fixture使用固定合成XML，不出网、不使用真实读取账号：

```powershell
node scripts/plan-webdav-sync.mjs --output webdav-first.json
node scripts/plan-webdav-sync.mjs --previous webdav-first.json --output webdav-second.json
```

第一份计划含一个合成文件和一个子目录；第二份的 `unchangedMetadata` 含两条记录。它们没有准备、入库或正文校验事实。也可用 `pnpm experiment:webdav-sync`；测试入口为 `pnpm test:webdav-connector`，模块及CLI均已纳入 `test:documents`。

输出父目录需存在，目标必须是新文件；以wx和0600创建请求，不覆盖、续写或重用已有报告。报告按源数据的权限保存，尤其在Windows上需沿用目录的访问控制。

## 显式真实只读配置

只有 `--provider configured --execute-read` 同时提供才启用配置读取，参数解析和runner均检查。命令不自动加载 `.env.local`，也不接受任意URL、用户名、密码或请求方法参数：

| 环境变量 | 用途 |
| --- | --- |
| `RAG_WEBDAV_ORIGIN` | 管理员批准的HTTPS根origin，例如 `https://dav.example.com`；默认TLS校验，限默认HTTPS端口 |
| `RAG_WEBDAV_COLLECTION_PATH` | 固定目录路径，例如 `/remote.php/dav/files/reader/knowledge/`，以 `/` 开始和结束 |
| `RAG_WEBDAV_CONNECTOR_ID` | 本地连接器身份 |
| `RAG_WEBDAV_READER_ID` | 读取身份/权限配置修订标识 |
| `RAG_TENANT_ID`、`RAG_CORPUS_ID` | 目标知识库标签，仅用于来源绑定，不授予权限 |
| `WEBDAV_USERNAME`、`WEBDAV_PASSWORD` | 经安全环境注入的只读Basic账号与密码/token |

```powershell
node scripts/plan-webdav-sync.mjs --provider configured --execute-read --output webdav-observation.json
```

本片没有运行此真实读取命令。origin是运维配置，允许指向已批准的内网HTTPS服务；不要从上传文件、响应或未授权用户参数构造该配置。实现仅向该origin的固定目录发请求，响应中的href不能产生新网络目标。来源绑定包含origin、规范目录、connector、reader、账号摘要及tenant/corpus。账号摘要按大小写保留身份差别，不是匿名化、签名或授权证明；读取账号或已知权限模型变化应更新reader配置身份。

## 支持的属性协议

- 固定 `PROPFIND`、`Depth: 1`，只请求 `DAV:resourcetype`、`DAV:getetag` 和 `DAV:getcontentlength`，禁重定向。目录自身必须在响应中出现并确认为collection。
- 响应必须是207以及UTF-8 `application/xml` / `text/xml`；压缩编码拒绝。使用直接锁定的 [saxes](https://github.com/lddubeau/saxes) 6.0.0作严格、namespace-aware解析，DTD、处理指令、未知实体、错误命名空间或不完整XML失败，不访问任何外部实体资源。
- 逐个检查propstat，支持200与明确的404缺属性。文件必须提供200的resourcetype、强ETag及非负安全整数长度；缺属性、弱ETag、其他失败状态、重复资源/属性或不支持的资源类型拒绝整个观察，不输出成功子集。
- collection可缺少ETag/长度，这两项不进入目录记录；仅记录其href和kind。文件记录href、kind、opaque强ETag和长度，不输出文件正文、认证字段或原始XML；路径等元数据仍可能包含身份信息，按源权限保存。
- href仅支持同origin的绝对URL或绝对路径，规范化后必须是目录自身或直系成员；collection需以斜杠结尾。拒绝跨目录、深层成员、点路径、编码斜杠/反斜杠、重复解码歧义和query/fragment。此profile也拒绝编码后的 `?`、`#`、`%` 文件名；不声称覆盖全部合法WebDAV命名形式。百分号编码前后均受512字节路径上限约束，canonical别名按同一资源去重。

`scopeMode=direct-children` 明确限定观察范围。子目录会列为collection，但不会请求其成员，也没有分页/递归回退。当前服务器没有给出足够、符合profile的完整直系属性响应时应修正服务/配置或增加单独适配，不能把拒绝改为空目录。

## 观察、计划与权限含义

`webdav-observation/v1` 的entries按规范href排序，保存两遍相同的所建模属性集合及完整性摘要。两遍相同不证明远端事务快照，也不证明服务账号看到了所有其他主体可见的内容。

`webdav-sync-plan/v1` 分类为added、changed、unchangedMetadata、noLongerVisible。ETag是源服务的opaque HTTP验证器，不是本地SHA或可排序的版本号；`contentLength`同样只是观察值。即便ETag相同，本片也没有读取和校验文件内容，因此 `contentVerification=not-read` 始终保留。摘要绑定整份本地元数据，不伪造正文hash。

previous接受原观察对象或completed报告，最多1MiB、必须是UTF-8 JSON常规文件。先验证schema/摘要与同来源，再开始配置读取；来源/目标/reader不同或摘要错误会拒绝。旧文件仅是观察基线，不是已准备、已同步或已提交状态。

`noLongerVisible`仅表示旧观察中的href当前未出现，可能涉及权限、移动、删除等，不授予删除/撤回资格。观察和计划都保留 `permissionMapping=unverified`、`checkpointAdvanced=false`、`productionCapable=false`；报告的 `queueDispatched=false`、计划的 `dispatchAllowed=false`。账号能读不能替代知识库用户授权，目标scope标签不能当作ACL映射。

## 单个正文的条件读取与准备

默认使用固定42字节合成TXT、合成属性响应和合成GET响应，执行真实builtin准备，不出网、不读取真实WebDAV源凭据：

```powershell
$env:RAG_DOCUMENT_PARSER='builtin'
node scripts/prepare-webdav-document.mjs --output webdav-preparation-fixture.json
```

也可使用 `pnpm experiment:webdav-preparation`。显式读取真实配置的源端文件时，沿用上文源配置，并同时提供读取许可、既有观察和目标href：

```powershell
node scripts/prepare-webdav-document.mjs --provider configured --execute-read --observation webdav-observation.json --href /remote.php/dav/files/reader/knowledge/example.md --output webdav-preparation.json
```

本片没有执行真实配置命令。配置模式只接受与读取配置同source的完整观察，可输入原observation或completed sync report；JSON最多1MiB、必须是UTF-8常规文件。href在首次await前按观察和固定目录核验，只能选已观察的file，不能从任意URL下载、读取collection或补取未观察的路径。fixture模式不接受替换观察/href，也不能在等待输出文件创建时切换模式、路径或源环境。

当前支持 `.txt`、`.md`、`.markdown`、`.pdf`、`.docx`，原件最多2MiB；其他格式在请求前拒绝。当前准备设置必须为builtin，没有其他parser回退；准备配方在首次读取前固定，下载及准备后再次核验。读取后配置变化会拒绝本次结果，不静默采用新配方。PDF和DOCX复用已有T06解析器及ZIP资源校验，不自动调用Docling/OCR。

固定执行一次 `GET`，以观察的强ETag设置 `If-Match`，依据 [RFC 9110 §13.1.1](https://www.rfc-editor.org/rfc/rfc9110.html#name-if-match)采用条件读取。仅接受200、响应ETag完全相同、未压缩的正文；TXT/Markdown要求UTF-8 `text/plain` 或 `text/markdown`，PDF要求 `application/pdf`，DOCX要求 `application/vnd.openxmlformats-officedocument.wordprocessingml.document`，二进制MIME不接受参数或octet-stream回退。声明的Content-Length若存在必须一致，实际完整字节数无论是否有该头都必须等于观察长度。206/304、跳转、弱/缺/变化ETag、字节数或文本UTF-8不一致均失败，404/412记录源已变化而非自动判删除。没有缓存、重试或旧正文回退，不跟随Content-Location或Markdown链接。

正文读取最多4096个流片段、8秒，读取及T06准备合计30秒；支持调用取消、迟到body清理和单调截止复核，不承诺硬抢占同步CPU。原始bytes直接传给 `preparePublicationDocument`；二进制不经UTF-8重解码，格式损坏或不安全DOCX不会回退文本。不增加来源头或修改引用正文，不调用Embedding/生成模型。

PDF必须使用 `PDF_PARSE_OCR_ENABLED=false`。若准备设置请求OCR且选择中包含PDF，单文件或整批在任何GET前返回 `WEBDAV_PREPARATION_OCR_UNSUPPORTED`；关闭OCR时，真实T06发现扫描PDF需要OCR则返回 `WEBDAV_PREPARATION_OCR_REQUIRED`。不会产生伪造的空白成功文件，也不尝试外部OCR服务。扫描件失败的CLI回执为 `receipt=null`；混合批次后续扫描件失败同样没有成功部分manifest。

`webdav-preparation/v1`回执仅保存来源、href/文件名、ETag、字节数及摘要/准备结果，CLI不输出正文、chunks或凭据：

- `sourceByteHash` 为本次实际收到的原始字节SHA-256；`sourceBindingDigest` 绑定源身份、单文件观察属性和该摘要。源ETag变化会改变binding，即使正文相同；其他成员的观察变化只影响 `observationDigest`，不无故改变本文件binding或chunk hash。
- `documentVersion`、`chunkHash`、`configurationDigest`、`sourceTextHash`、chunk数量和OCR状态来自实际T06。loader可能规范化BOM、首尾空白或提取DOCX段落/表格，因此原字节摘要与canonical文本身份不必相同；偏移指向T06的canonical正文，PDF页码沿用实际解析结果。
- `contentVerification=read-and-hashed`、`etagMatched=true`、`byteLengthMatched=true` 仅说明此次读取与所返回验证器/观察长度匹配并计算了摘要。它依赖源服务正确实现ETag，没有与观察中不存在的旧正文hash作独立比较；原观察仍保持 `contentVerification=not-read`，不因一份文件准备而升级整目录事实。
- `knowledgeRevisionVerified=false`、`permissionMapping=unverified` 及queue/checkpoint/production false继续保留。摘要不是知识库配置、授权或同步提交凭据；正式source→document映射仍待接入。

输出仍以wx/0600新建并fsync。参数非法时不预留文件；读取/准备失败回执 `receipt=null`。已开始写入或fsync失败时不截断/重写输出，CLI失败退出，留存文件不能因此作为成功持久回执。`pnpm test:webdav-preparation` 包含观察、条件读取、真实准备和两个CLI；新增测试也进入test:documents。

## 整份观察的文档批量准备

`--all` 准备固定观察中的全部file；与 `--href` 互斥。默认fixture仍为一个文本文件和一个未递归的子目录：

```powershell
$env:RAG_DOCUMENT_PARSER='builtin'
node scripts/prepare-webdav-document.mjs --all --output webdav-batch-fixture.json
```

真实配置使用同一显式读取门禁和观察文件，省略单文件选择器：

```powershell
node scripts/prepare-webdav-document.mjs --all --provider configured --execute-read --observation webdav-observation.json --output webdav-batch.json
```

本片仅执行合成fixture命令及注入合成传输的PDF/DOCX混合批次，未访问实际WebDAV账号。所有file的格式、单文件长度、来源、OCR执行策略以及累计原件长度都在首个GET前验证并固定，随后按规范href顺序串行读取、逐文件调用真实准备。若观察中有HTML等不支持格式或过大文件，整批在读取前拒绝，不静默跳过；单文件模式仍可显式选择受支持文件。源配置、凭据、整个观察、文件选择和fetch引用均为调用时快照，原始输入后续改变不能混入后续请求。

批量上限为64个file、原件累计8MiB、实际分块累计10000块、总截止60秒；属性观察仍最多200个直系成员，file及collection都计入。每个file继续受2MiB/4096流片段/8秒读取及30秒准备限制。累计分块超过上限后不再请求后续文件；任何源变化、格式/字节数/配置/预算/取消失败都不返回成功的部分manifest。先前GET和准备已经做过的工作不会被伪装为未发生，但没有持久发布或同步状态需要回滚。

`webdav-batch-preparation/v1` 清单只保存有序的 `files` 准备回执、`fileCount`、`sourceBytes`、`chunkCount`、来源/观察摘要、`preparationRecipeDigest` 和 `manifestDigest`。`observedEntryCount` 是观察中的直系成员数，不含目录自身；`unreadCollectionHrefs` 明确列出未递归的子目录。没有file的观察可得到0文件/0块、`contentVerification=no-files`；有file成功准备时为 `files-read-and-hashed`，不升级原属性观察的not-read状态，也不证明远端全目录原子快照。

TXT/Markdown/PDF/DOCX的实际parser身份可不同，故批次不提供伪造的统一 `configurationDigest`：每个file保留T06返回的真实值，顶层 `preparationRecipeDigest` 仅绑定本进程固定准备设置，不是已核验的知识库配置修订。批次每个异步步骤前后核对同一设置；单文件的版本、源binding和chunk hash保持兼容。清单为受限规范JSON的完整性摘要，不是ACL、签名或发布许可；`knowledgeRevisionVerified=false`、`permissionMapping=unverified` 及queue/checkpoint/production false继续保留。

输出仍以wx创建新文件，失败回执 `receipt=null`，I/O失败不截断已有证据。当前批次只是整份固定观察的离线文档准备，不复用旧结果，不推进checkpoint，不派发删除/撤回或T05工作。64长文件名+136长子目录的最大成员合成用例已验证清单低于规范JSON的256KiB预算，不能据此声称生产容量或网络时效达标。

## 两份观察之间的增量准备

`--delta --previous old.json` 只准备当前完整观察相对旧观察的added/changed文件，与 `--all`、`--href` 互斥；previous必须成对提供。默认fixture仍不出网，可使用前文生成的本地观察或completed观察报告：

```powershell
node scripts/plan-webdav-sync.mjs --output webdav-old.json
node scripts/prepare-webdav-document.mjs --delta --previous webdav-old.json --output webdav-delta-fixture.json
```

两次fixture的属性相同，因此第二条命令返回0文件、0块和 `contentVerification=no-selected-files`；不是证明旧文件已准备或已入库。真实配置沿用显式读取门禁，需要当前完整观察和旧观察：

```powershell
node scripts/prepare-webdav-document.mjs --provider configured --execute-read --observation webdav-current.json --delta --previous webdav-old.json --output webdav-delta.json
```

本片仅执行本地fixture和注入合成传输的TXT/PDF增量演练，没有访问实际WebDAV账号。current/previous都需通过原观察schema/摘要及同source验证；目标config即使在空选择时也必须匹配。两个输入文件分别受1MiB、UTF-8常规文件限制，不能用准备回执冒充旧观察；失败或跨来源基线不会退回全量读取。模式、所有绝对路径和源环境在首次IO前固定；选集、两份已验证观察结果、源凭据和fetch在首次GET前固定。

`prepareWebDavDelta` 与全量批次共用预算、串行条件GET、真实T06、配方复核和失败处理。新增项或ETag/长度变化的file按href排序读取；新增子目录仅记录，不递归。只有被选文件接受格式、OCR及累计资源预检；未变化的HTML、超大文件或扫描PDF都不读取，不复用任何旧chunk/hash，也不据此宣称这些文件可处理。配方或parser变化不会自动把unchangedMetadata变成新增工作，需要显式 `--all` 重新准备。

`webdav-delta-preparation/v1` 保留逐文件真实回执，另含：

- `baselineDigest` 绑定旧属性观察，`baselinePreparationVerified=false`。它不是持久同步提交、可恢复checkpoint或已验证的旧准备清单。
- `addedHrefs`、`changedHrefs`、`unchangedMetadataHrefs` 均包括各分类中的file及collection。`fileCount` 只计算实际选择并准备的文件；`observedEntryCount` 是当前全部直系成员数。
- `unchangedDisposition=not-prepared-or-reused`，不提供未变化文件的正文验证或准备回执；`noLongerVisible` 仅保留固定“当前不可见”理由，不授予删除/撤回资格。`unreadCollectionHrefs` 包括当前全部子目录。
- `contentVerification=selected-files-read-and-hashed` 仅适用于此次选集，空选集为 `no-selected-files`，原属性观察仍为not-read。manifest不代表整个当前目录内容已校验。

原64个选中文件、8MiB、10000块、60秒总预算继续生效；变化前后的观察最多各200成员。组合清单仍受canonical JSON的256KiB上限限制，两份分别合法的大观察也可能合并超限，此时返回 `WEBDAV_BATCH_LIMIT`，不放宽摘要profile或输出部分成功清单。一个文件失败、设置变化或取消均不返回成功部分结果，CLI失败回执为null。

`knowledgeRevisionVerified=false`、`permissionMapping=unverified` 和queue/checkpoint/production false保持。基线不会被覆盖或自动推进，未变化内容不被当作已入库；完整来源映射、ACL、T05提交和恢复仍待后续。原单文件及全量批次receipt已逐字段验证兼容。

## 预算与失败

属性观察的单目录最多200个直系成员（文件和collection都计入），另有一个目录自身响应；没有截断或忽略超额成员。单响应最多4MiB、两次合计最多8MiB、最多4096个流片段；XML最多4000节点、8层、每节点直接文本4KiB。文件长度字段不授予下载容量，独立正文命令另受2MiB上限约束。

单请求8秒、总观察30秒，包含计时器取消和异步/解析后的单调时钟复核，不承诺硬抢占同步CPU。HTTP错误、错误类型/编码、超限、两遍漂移、取消及迟到响应均失败；未完成body被取消并释放reader，迟到fetch响应也不能输出成功观察。取消原因和原始provider/解析异常不进入报告。

模式、绝对路径及配置环境快照在首次await前固定，等候输出文件创建不能把fixture切换为真实读取或更换账号。失败报告固定 `observation=null` / `plan=null`；写入或fsync已经失败时不截断文件来伪装另一份回执，CLI退出失败。Node现有MODULE_TYPELESS_PACKAGE_JSON提示不代表观察失败。

已提供[稳定来源文档身份清单](connector-document-identities.md)，从完整观察生成逻辑ID，当前状态为unbound。接入T05前仍需真实actor/当前知识库配置、ACL映射、持久来源→文档身份和幂等/恢复，生命周期提交后才可推进checkpoint；其他文件格式、递归和更多服务器profile也未由当前命令支持。真实loopback HTTP及合成观察/正文验证只证明工程合同，不是实际WebDAV服务、人工金标、Recall/MRR或生产容量验收。
