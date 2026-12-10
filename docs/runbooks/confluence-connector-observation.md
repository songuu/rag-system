# Confluence 入站连接器：只读观察与增量计划

这是 P2 入站连接器的分片实现：读取单个 Confluence Cloud 空间的当前可见页面，进行两遍完整观察并比较，生成增量观察计划；另提供匹配该观察的 ADF 正文离线转换及真实 T06 准备/hash 回执。上述观察/离线CLI不连接T05、不发布文档、不执行撤回，也不推进同步checkpoint；新增可信服务端首次接收桥接见后文，不能记为完整连接器上线。

观察接口按 [Atlassian Cloud REST v2 Page 文档](https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-page/)及[官方 OpenAPI](https://dac-static.atlassian.com/cloud/confluence/openapi-v2.v3.json?_v=1.8516.155)核对。观察CLI只使用 `GET /wiki/api/v2/spaces/{id}/pages`，固定 `depth=all`、`status=current`、`body-format=atlas_doc_format`，结合 limit/cursor 分页。

## 离线试运行

默认是内置合成 fixture，不读取真实凭据、不访问网络：

```powershell
node scripts/plan-confluence-sync.mjs --output confluence-fixture-first.json
node scripts/plan-confluence-sync.mjs --output confluence-fixture-second.json --previous confluence-fixture-first.json
```

第一遍会观察到两个合成页面；第二条命令的 plan 将它们列为 `unchanged`。这只表示两份观察中的内容未变，不表示已入库。输出文件必须是新文件，父目录需存在；已存在时直接拒绝，不覆盖。也可使用 `pnpm experiment:confluence-sync` 和 `pnpm test:confluence-connector`。

## 配置真实只读观察

只有显式指定 `--provider configured --execute-read` 才启用真实读取；参数解析和 runner 都会检查。以下设置来自进程环境，不自动读取 `.env.local`，也不接受 URL、email 或 token 命令行参数：

| 环境变量 | 用途 |
| --- | --- |
| `RAG_CONFLUENCE_ORIGIN` | 例如 `https://your-site.atlassian.net`，只能是单站点 HTTPS 根 origin |
| `RAG_CONFLUENCE_SPACE_ID` | 正整数文本空间 ID |
| `RAG_CONFLUENCE_CONNECTOR_ID` | 本地连接器身份 |
| `RAG_CONFLUENCE_READER_ID` | 本地读取配置身份/修订标识 |
| `RAG_TENANT_ID`、`RAG_CORPUS_ID` | 计划的目标知识库标签，用于来源绑定，不授予知识库权限 |
| `CONFLUENCE_EMAIL`、`CONFLUENCE_API_TOKEN` | 经安全环境注入的源端 Basic 认证凭据 |

```powershell
node scripts/plan-confluence-sync.mjs --provider configured --execute-read --output confluence-observation.json
```

本轮没有执行该真实读取命令。当前仅支持直接站点的 [Basic API token 认证](https://developer.atlassian.com/cloud/confluence/basic-auth-for-rest-apis/)，不包含 Data Center、OAuth/网关或 scoped token 特定路由。读取配置、环境及绝对文件路径在首次 await 前固定，等待输出文件打开时不能把 fixture 改为 configured，或更换目标/凭据。

## 权限与来源边界

官方[空间页面接口](https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-page/)只返回该凭据可见的页面；[游标分页](https://developer.atlassian.com/cloud/confluence/rest/v2/intro/)不提供知识库最终用户的授权映射，也不提供远端事务快照。本实现据此保持以下边界：

- 观察/计划的 `permissionMapping` 恒为 `unverified`。服务账号能读，不代表目标知识库用户能读；目标 scope 只是计划标签。
- `noLongerVisible` 仅表示旧观察中存在、当前完整观察不再可见。可能涉及删除、移动、归档或权限变化，不能宣称已删除；本片不自动执行 KB 禁用/撤回。
- `queueDispatched=false`、`checkpointAdvanced=false`、`productionCapable=false`，且 plan 的 `dispatchAllowed=false`。没有已提交的同步状态，不能把观察文件作为 T05 发布或撤回回执。
- 两遍内容一致只证明两次观察相同，不证明其间没有变化或远端存在原子事务。
- 来源绑定包括 origin、空间、连接器、目标 scope、readerId 和读取账号的摘要。不同来源/目标的基线会拒绝。账号不明文输出；摘要是完整性/来源对照，不是匿名化、签名或 ACL 授权凭据。已知读取身份或权限模型变更应更新 readerId，不能假定旧观察可直接沿用。

## 观察与增量内容

报告保存页面 ID、标题、源版本号、ADF 规范 JSON 的 digest 和字节数，不保存正文、作者资料、email、API token 或原始响应。ADF 按整体 JSON 计算摘要，不执行宏、不取附件，也不声称完成 ADF 语义验证或转换为入库文本。报告仍包含标题和标识，按源数据的权限管理。

`plan` 分为 added、changed、unchanged、noLongerVisible。版本升高、标题或正文摘要变化都会被识别；同版本变化标记 `unversionedChange=true` 供核对，不能静默当作 unchanged。源版本倒退、基线摘要不匹配或来源不同会失败。旧报告可以作为 `--previous`，也可传入其中完整 observation 对象的 JSON 文件；它们都不是已提交 checkpoint。

## ADF 正文离线准备

以下独立命令默认只使用同一套合成 fixture，无网络、真实凭据读取或队列派发：

```powershell
$env:RAG_DOCUMENT_PARSER='builtin'
node scripts/prepare-confluence-page.mjs --output confluence-preparation.json
```

也可使用 `pnpm experiment:confluence-preparation`。已有本地观察及对应 REST 页面对象时，可传入文件；`--observation` 接受原 observation 或 completed 的 sync report，`--page` 必须是包含 `body.atlas_doc_format.value` 的原 API 单页对象，而不是只有正文的 ADF 文件：

```powershell
node scripts/prepare-confluence-page.mjs --output confluence-local-preparation.json --observation confluence-observation.json --page confluence-page.json
```

两个输入必须同时指定，每份最多1 MiB、必须是 UTF-8 JSON 常规文件；单页 ADF 仍受256 KiB限制。命令不代取缺失正文，不提供 configured/URL/token 参数。正文文件按源权限管理。本地提供的观察会校验完整性摘要，页面 ID、空间、标题、版本、正文摘要/字节数须与观察一致；这些摘要不是签名或可信来源授权。

转换 profile 固定为 `confluence-adf-text/v1`。按官方 [ADF 文档结构](https://developer.atlassian.com/cloud/jira/platform/apis/document/structure/)处理常用文本子集：段落、标题、换行、代码、引用、分隔线、列表及规则表格，输出 UTF-8 `.txt`。其中标题/列表/表格使用纯文本结构符号，不是 HTML/Markdown 渲染。保留代码缩进与 Unicode；[orderedList 起始序号](https://developer.atlassian.com/cloud/jira/platform/apis/document/nodes/orderedList/)可为0；[单元格合并](https://developer.atlassian.com/cloud/jira/platform/apis/document/nodes/table_cell/)及不等列数不支持，明确失败。

宏/extension、媒体、附件、mention、卡片、未知语义节点或标记整体拒绝，不输出部分成功文本。已支持的视觉 marks 和 link 目标省略，记录在 `omissions`，保留 link 可见文字，不读取目标。当前 profile 不保留视觉布局、样式、代码语言、ADF localId 等展示属性；不承诺完整 ADF 渲染或 Confluence 页面原始坐标映射。转换最多10000节点、16层、32列，完整投影最多256 KiB；仅空白/结构符号的正文拒绝。

页面来源命名空间、ID、标题、源版本和原 ADF 摘要进入 binding digest；转换 profile 与 binding 写入准备文本头，再调用已有 `preparePublicationDocument` 的真实 builtin TXT 路径。没有伪造知识库配置或 embedding 身份；Docling 设置明确拒绝，没有备用 provider。`documentVersion`、`chunkHash`、`configurationDigest`、`sourceTextHash`、chunk 数量与 OCR 状态来自实际准备结果，偏移指向转换后的准备正文。原始投影末尾空白可能被 TXT loader 规范化，因此 `textDigest` 不等于 `documentVersion` 并不表示失败。

源版本变化即使可见正文相同也产生新 binding/hash；其他页面变化只改变 `observationDigest`，不会无故改变本页投影。回执不保存正文或 chunks，仅摘要与标识；同样用新文件 wx 写入，不覆盖。失败回执的 `receipt=null`，不包含源正文或原始异常。`knowledgeRevisionVerified=false`、`permissionMapping=unverified`，以及 queue/checkpoint/production false 始终保留，不能把离线回执用作线上预览确认、发布凭据或已同步 checkpoint。

`pnpm test:confluence-preparation` 覆盖原观察/规划、转换、真实准备及离线 CLI。它不需要人工金标，只验证确定性、完整性和边界，不证明真实页面语义质量或检索指标。

## 整份观察的离线批量准备

`--all` 准备当前观察中的全部页面。默认 fixture 含两页；本地模式的 `--page` 改为完整 REST 页面对象数组，仍需同时提供观察文件：

```powershell
$env:RAG_DOCUMENT_PARSER='builtin'
node scripts/prepare-confluence-page.mjs --all --output confluence-batch-fixture.json
node scripts/prepare-confluence-page.mjs --all --output confluence-batch-local.json --observation confluence-observation.json --page confluence-pages.json
```

输入必须精确覆盖观察中的每页一次，缺页、重复、来源/正文不匹配或任一不支持的 ADF 都会拒绝整批。所有正文在首次异步准备前完成验证并固定，之后按数字页面ID排序逐页调用真实 builtin TXT 准备；每页前后复核准备配方和配置摘要。中途取消、配置变化或超限不返回部分 manifest。空观察允许输出0页/0块清单，`configurationDigest=null`，不表示源端已删除文档。

批量 API 最多200页，规范 ADF 正文累计16 MiB、投影 UTF-8 文本累计16 MiB、实际分块累计10000块，总截止时间60秒。单页限制仍生效；CLI 的每个本地 JSON 输入仍最多1 MiB，并未扩大到批量 API 的预算。截止通过取消信号及异步调用前后的单调时钟检查执行，不承诺硬抢占同步 CPU 工作。

`confluence-batch-preparation/v1` 清单仅含有序页面准备回执、总页数/块数、观察/来源/配置摘要及规范 JSON 的 `manifestDigest`，不保存正文或 chunks。摘要供完整性对照，不能证明签名、ACL 或已发布状态。输出仍以 wx 创建新文件；失败报告 `receipt=null`。`knowledgeRevisionVerified=false`、`permissionMapping=unverified`、`queueDispatched=false`、`checkpointAdvanced=false`、`productionCapable=false` 保持不变。它是全量离线准备清单，不是增量提交、T05 派发或持久 checkpoint。

## 两份观察之间的增量离线准备

`--delta --previous` 准备当前观察相对于旧观察的新增/变更页面，必须显式提供旧观察；与 `--all` 互斥。可先用默认合成fixture演练无变化批次：

```powershell
$env:RAG_DOCUMENT_PARSER='builtin'
node scripts/plan-confluence-sync.mjs --output confluence-baseline.json
node scripts/prepare-confluence-page.mjs --delta --previous confluence-baseline.json --output confluence-delta-noop.json
```

两条命令使用同一固定fixture，第二条应准备0页并列出两个未变化ID。实际有本地前后观察和正文时：

```powershell
node scripts/prepare-confluence-page.mjs --delta --previous old-observation.json --observation current-observation.json --page changed-pages.json --output confluence-delta.json
```

`--previous` 接受原 observation 或 completed 的 sync report，与当前输入遵守同样的1 MiB、常规文件及UTF-8 JSON限制。旧/当前观察都校验完整性及同一来源，源版本回退拒绝；旧准备manifest不作为观察输入。本地 `--page` 数组必须精确覆盖added+changed，不能缺页、重复或混入未变化页。同版本的标题/正文变化也会准备，并标记 `unversionedChange=true`。fixture模式自行从合成页面选出修改集，不代取真实正文。

`confluence-delta-preparation/v1` 保留真实逐页准备回执及 `manifestDigest`，另外绑定 `baselineDigest`、`addedPageIds`、`changedPages`（前后版本/同版本变化）、`unchangedPageIds` 和 `noLongerVisible`。`pageCount` 是本次准备页数，`observedPageCount` 是当前观察页数；未变化页与不再可见候选不计入准备数量。没有修改页时，`pageCount=chunkCount=0`、`configurationDigest=null`；无变化和仅有不再可见页面都允许产生明确的零准备清单。

旧观察没有记录已发布或已准备事实，因此清单恒为 `baselinePreparationVerified=false`、`unchangedDisposition=not-prepared-or-reused`。未变化仅指两份内容观察相同，不能据此假定旧索引可用、旧配方与当前相同或跳过配置重建。准备配方/转换语义变化或缺少正式提交基线时，后续生产接入仍需完整重建或另行核验；当前可用 `--all` 重新准备全份观察。零准备清单仍检查当前受支持的builtin配方，不把Docling环境当成可用的离线TXT替代。

修改集复用同一批量引擎的页数/正文/投影/块数/截止预算；两份观察和全部选中正文在首次await前固定，逐页复核配置。新增文件参数和模式在首次文件IO前捕获。准备失败保持 `receipt=null`，无部分manifest；参数不合法时不预留输出文件，已有文件不覆盖。`knowledgeRevisionVerified=false`、`permissionMapping=unverified` 及queue/checkpoint/production false继续保持；不再可见页面仅供核对，不自动撤回。

## 读取限制与失败处理

- 每批最多20页、每遍最多200页/20批，共进行两遍；超过任何上限直接失败，不输出成功的部分观察或消失计划。
- 单响应最多4 MiB、整个观察最多16 MiB；单页 ADF JSON 最多256 KiB，标题最多512 UTF-8字节。规范 JSON 还遵守现有深度、Unicode 与数值限制。
- 单次 HTTP 读取8秒、整个观察30秒；支持调用取消。非配合或迟到响应不能越过本地截止，迟到 body 会被取消；不承诺撤销源端已经进行的处理。
- `redirect:error`，只向指定 origin/空间发 GET。next 链接仅用于读取 opaque cursor，校验同 origin、精确路径及固定查询后重新构造请求；不把远端链接当通用 URL 跟随。游标循环、重复页、错误空间/status、冲突分页提示均拒绝。
- HTTP 401/403/404/429/5xx、格式错误及两遍漂移都失败，无重试或旧数据回退。响应 body 在提前拒绝、超限、取消及迟到路径清理，释放 reader 锁前先取消未完成读取。
- 输出以 wx 预留，失败报告中的 observation/plan 为 null，不伪装成功空计划。写入已经开始后的 I/O 失败不截断既有内容来伪造失败回执；CLI 返回失败，checkpoint 始终未推进。

## 后续接入条件

已提供三类连接器共用的[稳定来源文档身份清单及可信服务端桥接](connector-document-identities.md)，可从完整观察生成跨正文/读取身份变化稳定的逻辑ID。离线观察仍输出unbound；2026-12-01已接通当前页版本/ADF核对、严格文本投影、当前授权与配置T06准备，以及T05/持久绑定原子首次接收，隔离PG通过。T05保存生成投影，原ADF不保留；不声明ETag校验或远端跨提交事务保证。

完成连接器仍需：核验源端页面限制到知识库用户授权的映射；以真实账号验收当前页读取和完整provider发布；把版本替换及不再可见候选接入受当前head/CAS约束的KB生命周期操作。只有相关操作确认提交后，才有资格推进持久checkpoint。

本片的本地测试覆盖合成观察、真实 loopback HTTP 的 GET/Basic/分页/拒绝重定向、流资源清理、准入快照、输出防覆盖及失败报告。没有读取真实 Confluence 账号、生产知识库或人工金标，也没有更改 S3/WebDAV、生产网关或数据库。
