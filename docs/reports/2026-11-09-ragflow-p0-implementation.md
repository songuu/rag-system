---
title: RAGFlow 对照路线图 P0 首批实施
type: report
status: in-progress
date: 2026-11-09
updated: 2026-11-10
related:
  - "[[2026-11-09-ragflow-architecture-comparison]]"
  - "[[2026-11-09-rag-commercial-readiness]]"
---

# P0 首批实施：解析、切分与预览

执行依据：[对照路线图 §10](../research/2026-11-09-ragflow-architecture-comparison.md)。本次工作树包含用户原有的大量暂存及未暂存修改；没有提交、推送、迁移数据库或修改运行中的服务配置。

## 状态与边界

| P0 | 本批状态 | 剩余验收 |
| --- | --- | --- |
| T06：解析插件、版面 sidecar、块切分 | 已实现插件、Docling 客户端、五种模板、预览 API 与前端预览确认闭环及部署模板 | Docling 实际部署与扫描/表格样本验收；知识库级持久配置依赖 T04/T05；人工基线依赖 T12a |
| T09：中文分析子字段、weighted、分阶段阈值 | 本地显式候选实现、合同与真实 SmartCN 集成通过 | 人工金标 Recall@10/MRR；知识库配置持久化及商用 T09 其余范围；保留 cjk/RRF 默认行为 |
| T10：可调参检索测试台 | 已扩展现有搜索页并复用 T09 服务；管理员/viewer 浏览器旅程通过 | 商用 T10 的完整知识库配置、元数据与持久检索记录依前置任务继续推进 |

**不宣称商用 T06、T09、T10 或 AC 已整体完成。** 研究路线图三项 P0 的本地代码已推进；真实 Recall@10、MRR、引用回读质量和 OCR 时效尚无本批测量结果。仓库前批工作报告中的 T12a 仍等待授权语料与人工金标。

用户在本次续批中确认：暂时没有可验证的人工金标。因此质量门禁保持待验收，不自动生成“人工”标注，不以合成样本结果代替真实质量指标，也不切换默认策略。

## 已实现的行为

- `DocumentParserPort` 接受文件字节与取消信号；Docling 转换只向服务端配置的 `/v1/convert/file` 发送文件，不接受用户指定的解析 URL。
- 内置加载器包装为规范化文本块；默认 general 路径保留原有 `splitDocument` 与稳定 chunk ID。Docling 规范化 reading-order tree，保留标题链、页码、坐标原点、bbox；页眉页脚不进入规范化正文。
- `general`、`heading`、`table-row`、`page`、`one` 共用切分引擎。长结构块仍受块大小与总数预算限制；one 超出持久化上限时显式失败。表格行保留原文切片，识别为列头的首行只在后续行的 embedding 输入中补充。
- 保留 UTF-16 原文偏移、源文本 hash、原始文件和解析器身份；解析依赖版本、PDF provider/OCR 配置、splitter 版本、profile 进入配置指纹。
- `POST /api/documents/publications/preview` 在读取正文前要求 `ingest` 权限，返回 `no-store` 的块预览、定位与 `chunkHash`。它不写数据库，不调用 Embedding。
- 发布请求可携带 `expectedChunkHash`；正文、分块、embedding 输入或页码/bbox/标题等定位发生变化时返回 `409 PUBLICATION_PREVIEW_CHANGED`，不执行 Embedding 或入队。hash 排除 createdAt、scope 等与分块无关的易变字段。
- 解析时间预算 30 秒，取消或超时后及时响应；底层不支持取消的解析结束前继续保留准备槽。限制文件、响应字节、页数、块数、引用树深度和表格单元数量；拒绝部分成功与多区域 provenance，避免捏造跨页引用位置。

## 本地接入

默认无需新增配置，继续使用内置解析及 general 切分。结构化解析是显式候选，尚未改为默认值。

```dotenv
RAG_DOCUMENT_PARSER=docling
RAG_CHUNK_PROFILE=table-row
RAG_DOCLING_URL=http://127.0.0.1:5001
# 与实际部署镜像的 digest 一致；必须使用 sha256:<64位十六进制>。
RAG_DOCLING_REVISION=sha256:<approved-image-digest>
```

Docling 分支当前只接受 PDF/DOCX；内置分支支持 general/one，其余结构模板需版面解析器。未实现 qa、parent-child、人工 chunk 编辑或 PDF 高亮界面。多页表格/文本若含多个 provenance，当前明确失败，待实现行/字符到各页的映射后再支持。

部署模板：[docker-compose.docling.yml](../../docker-compose.docling.yml)。此处首批模板的外部模型缓存和 loopback 端口说明，已由 2026-11-10 的真实 sidecar 验收修订取代：当前要求模型内置于固定摘要镜像，不发布宿主端口。复现与应用网络接入按 [Docling 隔离运行手册](../runbooks/docling-sidecar-validation.md) 执行；初批模板本身不能作为完成部署的证据。

预览和入库请求均沿用现有 JSON 格式：`requestId`（UUID）、`filename`、`contentType`、`contentBase64`，文件上限仍为 2 MiB。预览返回的 `chunkHash` 用作发布请求的 `expectedChunkHash`，权限和 scope 仍由服务端决定。

## 验证证据

- 测试先因插件/模板模块缺失而失败，再完成实现。
- 定向测试覆盖五种模板、字节/块预算、循环引用、部分解析失败、非法 offsets、预览/入库 hash 一致、OCR 配置漂移、仅页码变化、取消/超时和鉴权。
- 最终 `pnpm test:documents`：307 项，276 通过，31 个真实依赖集成测试跳过，0 失败。原始日志保存于本次 BB 线程存储的 `ragflow-p0-documents.tap`。
- TypeScript、定向 ESLint、`git diff --check` 与 preparation 的 esbuild 打包通过。
- `RAG_PUBLICATION_ISOLATED_APP=true pnpm exec next build` 退出码 0，完成编译、类型检查、114 个静态页面生成及 standalone 输出；构建输出位于 `.next-publication`。未运行完整 `pnpm build` 的前后置发布脚本；构建后恢复了用户原有 `next-env.d.ts`。原始日志为线程存储的 `ragflow-p0-next-build.log`。
- 独立 TypeScript 和代码/安全审查已执行，修复定位 hash、解析器 revision、预览超时、正文日志及跨页定位问题。

环境事实：Docker 正常运行；本机未发现 Docling 容器或镜像。未拉取大型解析镜像、下载模型或发送真实用户文档。Docling 对接依据[官方 REST API](https://docling-project.github.io/docling/usage/api_server/rest_api/)与[Docling Serve 用法](https://github.com/docling-project/docling-serve/blob/main/docs/usage.md)；进一步读取官方源文件失败，真实服务兼容性仍需验证。

## T09/T10 续批：共享检索和测试台

### 参数与评分

`publication-retrieval-policy.ts` 统一校验 dense/lexical 候选预算（各 1–100，均不小于 final topK）、融合方式、词法 profile 和阶段阈值。拒绝额外键、显式 null、非有限数、非法权重与未接入的 rerank/fusion 阈值。

- `rrf` 使用可配置 rankConstant，默认 60。
- `weighted` 要求 semanticWeight + keywordWeight = 1。语义侧取正值 cosine 并限制到 [0,1]；词法侧使用同一次全局 DFS 候选集中的最大 BM25 归一化。零总贡献候选不进入最终结果。
- `threshold: {stage: "dense", value: ...}` 仅控制语义准入，不把融合分当作 cosine；独立命中的关键词证据仍保留。没有启用重排时拒绝 rerank 阈值。
- 诊断提供原始 cosine、BM25、最终评分类型及配置指纹；阶段 metadata 必须经有限数值与白名单投影，旧路径不采纳文档自带的阶段声明。

统一搜索和 Ask 使用同一服务端策略解析。live eval 把策略写入独立的 `retrieval.publicationPolicy` 实验因子，避免调参被误识别为模型变化；代码与模型环境的其他漂移检查继续生效。配置错误和缺失中文子字段在搜索与 Ask 均映射为固定、安全的 422，错误发生后不生成答案。

默认未设置 `RAG_PUBLICATION_RETRIEVAL_POLICY` 时保留原有行为。显式候选示例：

```json
{
  "denseCandidateK": 48,
  "lexicalCandidateK": 48,
  "lexicalProfile": "cjk",
  "fusion": {"mode": "weighted", "semanticWeight": 0.7, "keywordWeight": 0.3},
  "threshold": {"stage": "dense", "value": 0.4}
}
```

把以上 JSON 作为服务端 `RAG_PUBLICATION_RETRIEVAL_POLICY` 的值。浏览器测试台的 `retrieval` 参数仅作用于本次请求，额外要求 `manage-runtime`，不能注入 scope、backend client 或模型出口。GET 能力发现仅要求 query，不返回服务地址或凭据。

### 中文子字段与代际

新增 `cjk-smartcn` profile 保留 content 的 cjk 基线，并增加 `content.zh` SmartCN 子字段；查询显式使用 `content.zh^2`、`content`、`source^0.2`。插件需要安装在所用 ES 节点，版本应与 ES 匹配，见 [Elastic 官方说明](https://www.elastic.co/docs/reference/elasticsearch/plugins/analysis-smartcn)。候选镜像定义为 [Dockerfile.smartcn](../../deploy/elasticsearch/Dockerfile.smartcn)。

`RAG_PUBLICATION_LEXICAL_PROFILE=cjk-smartcn` 在准备时进入预览配置指纹与不可变 manifest，发布适配器只读取 staged manifest，不使用 Worker 当时的环境值。索引 builder 只创建新索引；没有原地更新 mapping、现有发布 head 或生产开关。查询前后检查实际子字段；所选文档含不兼容旧索引时明确要求重建，禁止静默回落。仅语义查询不要求未使用的中文词法字段。

### 实证与限制

- 最终 `pnpm test:documents` 已纳入索引与 Ask 合同回归，共 366 项：334 通过、32 个外部依赖集成跳过、0 失败。
- 真实本地 SmartCN 集成另行开启执行，1/1 通过：独立 ES 9.5.3 + 插件镜像、loopback 临时容器、新命名空间索引；验证 CJK/SmartCN 分词、中文子字段查询、trust/tenant/发布清单过滤。测试索引与容器已清理，现有 ES 未改动。日志为线程存储 `ragflow-t09-smartcn-integration.tap`。
- 实测合成文本“中华人民共和国差旅报销”：CJK 输出双字片段，SmartCN 输出“中华人民共和国 / 差 / 旅 / 报销”。这是分析器接入验证，不能推导真实召回率提升。
- 独立无头 Chrome（已安装 Playwright 库）通过：管理员提交预算/融合/阈值、展开阶段分数、390px 无横向溢出、viewer 隐藏调参控件、页面异常为 0。使用明确标注的模拟 API 响应；真实 API 权限和参数由 node:test 另验。截图与脚本位于线程存储 `ragflow-t09-desktop.png`、`ragflow-t09-mobile.png`、`ragflow-t09-ui.cjs`。
- BB browser-automation 不支持本机 win32-x64；agent-browser CLI 守护进程与 CUA 沙箱也未启动成功，最终通过其已安装 Playwright 库及独立无头 Chrome 完成验收。
- 构建前 TypeScript、定向 ESLint 通过，独立审查修复 null 默认值、分数投影、零权重候选和 Ask 错误映射。索引/评测/Ask 合同追加回归 63/63 通过；最后的默认 metadata 兼容清理另有 runtime/Ask 23/23 回归通过。
- 隔离 `RAG_PUBLICATION_ISOLATED_APP=true pnpm exec next build` 退出码 0，完成编译、类型、114 个静态页面及 standalone 输出。日志位于线程存储 `ragflow-t09-next-build.log`。最后默认 metadata 清理与能力发现守卫复用在构建后补了定向测试；未运行完整 `pnpm build` 发布前后置脚本。
- 最终全仓 TypeScript 复验被并行 OIDC 工作阻塞：`security/request-context.ts:112` 引用尚未存在的 `./auth-runtime`，`security/oidc-client.ts:86` 的 FetchBody 与 RequestInit 不兼容。这些文件不属于本批改动，未撤销或修复；最新日志为线程存储 `ragflow-t09-final-types.log`。因此不能将前述构建前检查表述为当前整个共享工作树类型全绿。
- 测试台 GET 的可调参权限最终改为复用现有 `assertCapability(context, 'manage-runtime')`，与 POST 一致，不按角色名自行推断。角色为 admin 但统一守卫拒绝管理能力时同样隐藏调参控件；路由回归 8/8 通过，并完成独立复审。
- 扩展 UI 合同检查中有 2 项既有首页断言失败：`document-workspace-ui.test.mjs` 中主页 max-width/header actions 断言与用户已有 `src/app/page.tsx` 修改不符；本批未修改首页或放宽断言。不能据此宣称全仓测试门禁通过。

本批范围不包括统一发布的流式输出、重排、元数据过滤、完整知识库配置和持久检索记录；这些属于商用计划相应任务的后续范围。继续保持未验证策略不自动成为默认值。

## 2026-11-10 续批：预览到发布的前端闭环

沿用管理工作区和现有认证传输，统一发布入口现在先“生成分块预览”，用户检查后再“确认预览并发布”。支持文件和粘贴文本；每页最多展示 5 块，按需展开正文、标题链、页码与原文位置。来源、名称或导入方式改变会清除预览；操作中禁用输入，并以来源 revision 防止晚到预览覆盖新内容。

客户端首次读取文件后保留私有快照：请求 ID 在首个 await 前冻结，原始请求体与预览 hash 存于 WeakMap，确认时不会重读文件。预览不写 localStorage、不创建待确认发布记录；只有确认发布才先保存恢复身份再发送。已发送快照只能使用一次。明确的 `PUBLICATION_PREVIEW_CHANGED` 409 记录为失败并要求重新预览；其他 409、取消或断连仍保留 unknown，不能自动重发。

工作区全部 API 调用复用 `ragAuthFetch`，两次 POST 均使用新鲜 CSRF 会话令牌。独立审查发现并修复了原生 fetch 覆盖认证默认值，以及 await 期间调用方修改 record 导致请求身份错配的问题。未修改生产服务、提交、推送或制造人工金标。

依赖更新后，xlsx 0.20.3 不再导出包 metadata 子路径。准备引擎改用静态相对 JSON 导入读取真实版本，与已有 pdf-parse 兼容方式一致；未回退依赖版本，也未改锁文件。

验证：

- 客户端 16/16；客户端与发布准备定向 27/27 通过。
- 原 `test:documents` 同等 Node 命令最终 382 项：350 通过、32 个外部依赖集成跳过、0 失败。新增客户端套件已纳入该入口。日志：线程存储 `ragflow-t06-preview-documents.tap`。
- 本次全仓 TypeScript、定向 ESLint 与 diff 检查通过；此前 OIDC 缺失模块的类型阻塞已解除。没有把历史两项首页 UI 断言视为本批已修复，也未重跑最终商用全量门禁。
- 独立无头 Chrome + 模拟 API 通过：分页、预览不创建发布记录、来源编辑清除预览、两个 POST 的 CSRF、配置漂移必须重新预览、新 ID 发布受理、断连保留 unknown；390px 无横向溢出，pageErrors 为 0。截图与脚本位于线程存储 `ragflow-t06-preview-desktop.png`、`ragflow-t06-preview-mobile.png`、`ragflow-t06-preview-ui.cjs`。这是界面与传输合同验证，未发送真实文档或调用模型。
- 临时 Next 服务只监听 127.0.0.1:3091，使用独立输出目录及仅对子进程生效的无数据库配置；验收完成已停止。初次启动因本机 PostgreSQL 5432 未运行而失败，没有启动或更改真实数据库。
- `pnpm test:documents` 的包装入口触发自动依赖整理，因 Windows 无法删除 crc32 bin shim 而失败；使用现有脚本完全相同的 Node 参数完成回归，未以放宽断言或关闭测试取得通过。没有执行完整生产构建/发布脚本。

人工金标仍不可用，Recall@10/MRR、Docling/OCR 真实质量门禁保持待验收，默认检索及解析策略未切换。

## 2026-11-10 续批：P1 OpenAI 兼容问答首版

原研究 §10 的 P0 本地合同与预览闭环已经落地；人工质量验收仍待语料。按用户要求继续不依赖人工金标的项：T03 已具备绑定知识库的可撤销 API 凭据，本批实现 P1 `/v1/chat/completions` 的非流式单轮文本子集。自动增强仍依赖 T13 成本账本，元数据 schema/filter 仍依赖 T04 配置，不在本批抢先启用。

新增 Next POST `/api/v1/chat/completions`；无 basePath 的既有 rewrite 同时接受 `/rag-api/v1/chat/completions`。必须提供 OIDC 模式的 scoped API 凭据，且统一发布 active，才读取有界正文。凭据、主体、成员权限及 tenant/corpus 均沿用 T03 安全边界；转入原生 Ask 时只传授权、服务端作用域、请求标识和 JSON Accept，原生入口再次鉴权，保留撤销竞争与取消信号。没有复制 Cookie、会话分区或模型调参，也没有另写检索/模型执行器。

首版只接受服务别名 `rag`、一条 user 文本、可选 stream=false/n=1。多轮、工具、system/developer、内容数组、生成参数及未知字段显式拒绝，防止无声丢弃语义。响应投影为 chat.completion，不暴露内部 evidence、模型配置或引用定位信息；原生未保证 token 实测，usage 缺省。错误为稳定兼容结构，保留受支持状态并脱敏，正文 64 KiB/问题 8000 字符上限复用现有约束。协议参考与接入例子见 [运行手册](../runbooks/openai-compatible-chat.md)。

已验证：

- TDD 初始测试因实现缺失失败；实现及追加测试最终 11/11 通过，已新增 `test:openai-compat` 并纳入总测试入口。包括真实 session/knowledge-access 函数的有效/失效/过期/撤销/主体禁用/成员撤销/跨租户跨知识库；首、二次鉴权之间撤销阻止执行；执行中取消和错误脱敏。
- 复用现有 OpenAI SDK 6.39.1，通过临时 loopback HTTP 服务验证 completion 消费、stream 422、越权 404、撤销 401。认证存储与 native Ask 执行器为夹具，没有调用真实模型或新增依赖。
- 依赖的 session、knowledge-access、auth-entry、native Ask publication/lightweight entry、管理与 legacy 安全边界定向回归 123/123 通过；日志为线程存储 `ragflow-openai-security.tap`。
- 实际 Next 16.4.5 临时服务验证原生路径与 rag-api rewrite：匿名非法 JSON 均先返回兼容 401、no-store、服务端 request-id。服务仅监听 127.0.0.1:3091，使用独立输出及子进程环境，完成后已停止，没有连接真实数据库。
- 全仓 TypeScript、定向 ESLint 通过；TypeScript 与代码两路独立审查均通过。未以本批定向验收代替全仓生产构建或真实问答质量验收。

部署边界：现有 `deploy/songuu/patch-nginx.py` 公共 POST 白名单未开放该路径，且会覆盖 Authorization，故本批是本地可验收的应用接口候选，尚未对外上线。启用需要单独验收 OIDC/凭据透传网关，本批没有更改、部署网关或切换运行时配置。没有提交、推送、付费模型调用或制造人工金标；Recall@10/MRR 和 Docling/OCR 质量门禁继续待验收。

## 2026-11-10 续批：P1 PDF 坐标高亮与引用回读

推进原研究 §10 的 PDF 坐标引用项，避开共享工作区并行实施的 T04 配置文件。发现既有统一预览将 identityBytes 解码后按文本偏移切片，但 PDF identityBytes 是原始二进制；现改为受控读取已封印的不可变分块正文，独立校验正文、canonical metadata 与 descriptor 摘要，读取前后重查当前视图。新增迁移 0029 和应用角色 EXECUTE 增量，未开放底层表或 PUBLIC。

Docling 适配器保留 pages.size，页尺寸/页数进入预览 hash 和 chunk metadata；坐标按来源文本区间求交，支持两种原点转换。只有完整可信几何才展示首个可定位页的解析块高亮，无字符级精度承诺；无法定位或渲染时保留经过验证的文本。原文件摘要与引用 token 不变，未重写已有代际。

图片复用现有 pdf-parse/canvas 与有界渲染器，完全在内存完成，不下载资源、调用模型或给浏览器原始 PDF。独立复审发现固定宽度导致长页先分配画布再检查像素的问题，已修为按页比例限宽，并在 getScreenshot 前读取真实 PDF viewport 验证尺寸、页数和预计像素预算；补充了原生长页安全缩放与伪造元数据时截图调用为 0 的回归。文件上限 8 MiB、100 页、单页 1,474,560 像素、1 MiB 图像，两个在途渲染/16 MiB 输入。客户端只接受有界 raster data URL/归一化框，沿用现有授权传输和弹窗清理。

真实隔离 PostgreSQL 17 已完成 0001–0029 迁移与发布视图/分块集成：PUBLIC 无执行权，仅函数执行角色能读单块且不能 SELECT 底层表；跨 tenant/corpus、错误 revision/assetRevision/trust/index、停用与损坏内容拒绝。测试特意绕过不可变触发器模拟损坏，仅发生在临时库且立即恢复。容器使用随机回环端口、tmpfs、无业务卷，结束核对身份后移除。日志 `ragflow-pdf-pg.log`；首次 tmpfs 检查将合法空配置值误判为 false，修正为键存在检查后继续，遗留临时容器已核对并清理。

浏览器验收采用真实 Next 页面、独立 Chrome 和模拟 API：桌面及 390px 弹窗的高亮位置/缩放正确，弹窗自身无横向溢出；按需读取、Escape 移除图像、撤回响应后无图、pageErrors=0。原生 PDF 图片来自合成 PDF 的真实本地渲染。底层首页已有图表 canvas 在关弹窗后仍横向溢出，本批未修改首页。开发 StrictMode 会双挂载预览 effect，夹具记录 4 次仅含同一 opaque locator 的请求，无客户端来源/坐标参数。脚本及截图为线程存储 `ragflow-pdf-browser.cjs`、`ragflow-pdf-citation-desktop.png`、`ragflow-pdf-citation-mobile.png`、`ragflow-pdf-native-page.png`。临时 Next 服务在验收后停止。

运行约束、迁移步骤及 hash 兼容说明见 [PDF 引用运行手册](../runbooks/pdf-citation-preview.md)。新增 view.digest 字段会让 live eval 的索引修订变化，旧冻结记录需重新观察，不能自动接受；签名 locator 不含 view.digest，不受影响。本批不部署、不提交、不修改默认 parser/retrieval 开关；人工金标与真实 Docling/OCR 质量验收继续待办。

PDF 复审继续发现 maxImageSize 会静默丢弃超限扫描图，即使 stopAtErrors=true 也会成功返回缺图 PNG；已用实际 2000×2000 扫描 PDF 复现。隔离任务开启 warnings、使用能发出丢图警告的恢复模式，任何警告都拒绝页图，不对主进程 logger 做 hook。随后完整引用套件与独立复核均复现 worker_threads 的原生线程清理竞态：正常几何拒绝时 terminate 可能导致 0xC0000005。最终替换为独立 Node 子进程，无 shell，固定程序作为模块常量随 bundle；源字节与几何仅通过 advanced 二进制 IPC 传入，不拼入可执行代码。正常/明确失败都等 close，只有 exit=0 且完整结果才接受；取消只终止并回收本次子进程。原生异常与取消不会终止应用进程。沿用 admission、预检、页/图像预算，并设子进程 JS heap128/32 MiB。

最终验证：

- 原生/预检 8/8：合成文字逐像素框内、长页安全缩放、真实几何拒绝在 rasterStarted=false、1000×1000 灰扫描保留像素/2000×2000 超限扫描明确 incomplete、提前取消、已进入原生 raster 后取消并回收、子进程先发 PNG 再 exit42 仍拒绝。
- 完整引用入口等价 Node 执行 129/129 通过，日志 `ragflow-pdf-citations-process-final.tap`。此前线程清理崩溃的红例保留在 `ragflow-pdf-citations-final.tap`，不能视为通过证据。
- 文档发布入口 391 项：359 通过、32 项未启用外部依赖集成跳过、0 失败，日志 `ragflow-pdf-documents.tap`；新分块与解析器测试已随原入口执行。迁移脚本 15/15，日志 `ragflow-pdf-migrations.tap`；真实 PG 验收另见前述日志。
- 最新全仓 TypeScript exit0（本批中途并行 T04 的三处 BigInt 报错已解除）；定向 ESLint 无错误，ChatMessage 保留此前未使用参数的一条 warning。工作范围 diff 检查通过。
- esbuild packages:external 实际 bundle 后可从线程目录运行新渲染模块，子进程生成 960×1280 图片成功；没有额外 raw worker 文件。尚未执行本批完整生产 standalone build/postbuild；部署时仍须对真实产物和 cwd 下 pdf-parse 可解析性运行 smoke，不能以本地 bundle 代替发布门禁。
- TypeScript 后端与安全/代码独立复审最终通过，此前原生分配、扫描丢图与线程退出 HIGH 已关闭。无业务数据库迁移、生产网关更改、提交或推送。

## 2026-11-10 续批：P1 内置元数据召回前过滤

T04 服务端 schema/不可变修订已就绪，继续原研究 §10 的元数据项。首批接通 filename、file_type、uploaded_at、page_number，支持类型严格的 eq/in。默认条件和请求条件按 AND 求交，共用 32 条/32 KiB 预算；每个 in 最多 64 个值。缺失元数据不匹配，日期按同一时间点比较，不做类型转换；未知字段、身份/权限字段、非法日期与超限均拒绝。自定义字段的草稿 schema 保留，但入库与编辑校验未接通，激活与请求仍不启用。

Ask、document-search 与 eval 共用同一个过滤合同与执行链路。根据 PostgreSQL 签发的完整视图和描述符，在召回前缩小两个后端的 chunk-ID 白名单；不替换原始 issuedView、scope、trust、seal 或最终 freshness fence。双 chunk 页码测试证明页 2 的两个 provider 请求都不包含页 1，后端仍返回页 1 时整次失败，不做未过滤回退。无匹配不启动 Embedding/召回；依赖鉴权和能力检查仍按原路径进行。query 用户可追加条件，但请求空数组不能清除默认条件；legacy 明确 422。

默认过滤条件是查询配置：应用激活兼容判断只忽略 metadata.filter 变化，不改持久 v1 configDigest/indexFingerprint 算法或历史记录。新增 0031 迁移在数据库触发器中比较 ingestion、embedding、metadata 去掉 filter 与 lexicalProfile，保留 advisory lock/CAS、当前草稿约束、不能清空 active 和首次历史资料门禁；直接 SQL 仍不能激活索引输入变更。配置 HTTP indexChange 与实际兼容判断一致。未修改 0028 或并行 T05 的 0030/入库实现。

有效过滤写入独立 retrieval 评测因子，目标选项会复制并固定；仅向 Ask 发送请求增量，默认条件由相同服务再次解析，避免重复合并。冻结比较能识别过滤漂移，未声明 retrieval 为实验变量时不能比较收益。诊断仅增加过滤计数与摘要，不回显条件值。没有创建真实金标、自动冻结数据集或声称 Recall/MRR 改善。

复审发现新 schema 依赖会把 canonical-json 的 Node 工具带入浏览器评测面板，已拆为 browser-safe 的纯过滤合同，内置字段定义只有一份。服务端仍先做 canonical JSON、访问器/代理拒绝与预算检查。永久回归完整打包 RagEvaluationPanel，并检查没有 Node builtin imports；不能只靠服务端单测证明客户端可用。

验证与限制：

- TDD 红例包括未实现过滤、未过滤回退、过滤激活拒绝，修复后定向合同 67/67；入口与配置等组合测试均通过。
- 文档总入口等价 Node 命令最终 448 项：414 pass、34 skip、0 fail，日志 `ragflow-metadata-documents-final.tap`。首次并发运行含一项并行 T05 容量预检失败，保留在 `ragflow-metadata-documents.tap`；未修改该工作包，原断言单独 10/10 与总入口复跑通过。
- 知识库配置入口 103 pass、2 skip、0 fail，日志 `ragflow-metadata-config.tap`。评测完成入口最终 93/93，日志 `ragflow-metadata-eval-final.tap`；首次并发运行的真实 tsx 导入曾超时，保留原日志，在不改 20 秒预算和断言的情况下单独 3/3、总入口 93/93 通过。
- 新建 PostgreSQL 17、随机回环端口、tmpfs、无业务卷，应用 0001–0031 后真实应用/操作员角色与 HTTP/ACL/CAS/激活/fence 共 4/4、0 skip。默认过滤可激活，历史指纹保留，应用角色直接 SQL 变更索引输入仍返回 55000；临时容器已核对身份并移除。日志 `ragflow-metadata-pg-final.log`，脚本 `ragflow-metadata-pg.mjs`。早期只运行存储集成的 3 pass/1 skip 不代替最终真实 HTTP 证据。
- 全仓 TypeScript、定向 ESLint 和 diff 检查通过；中途并行 T05 expectedChunkHash 的类型阻塞后已解除。后端/TypeScript/SQL 及安全/代码独立复审最终通过，浏览器构建 HIGH 已关闭。
- 补充边界回归：原有请求安全校验 23/23；评测报告/界面合同与原生 Ask publication/lightweight 入口 29/29。日志 `ragflow-metadata-request-validation.log`、`ragflow-metadata-boundaries.tap`；字段定义去重后最终类型日志 `ragflow-metadata-types-verified.log` 为 exit0。
- 未运行本批完整生产 standalone build/postbuild，未重新测量真实 Milvus/ES 容量或检索质量；provider 过滤为现有查询接口的候选白名单合同回归。未执行生产迁移、发布、提交或推送。

接入、字段来源和迁移步骤见 [内置元数据过滤运行手册](../runbooks/metadata-filtering.md)。uploaded_at 明确使用当前不可变发布资产落库时间，不冒充异步上传受理时间。上线前须按原 gate 应用 0031；人工金标相关验收继续待办。

## 2026-11-10 续批：P2 只读检索 MCP

在人工金标缺失的约束下，继续原对比计划中可独立验证的只读检索 MCP。自动增强仍依赖 T13 成本/用量账本，自定义元数据须与 T06 入库协议衔接，本轮未扩大这些工作包。

新增 `/api/mcp`（沿用 `/rag-api/mcp` rewrite），仅接受现有 OIDC 知识库 API 凭据与统一发布 active。Origin 对照管理员配置验证；授权在读取正文之前，原生 document-search 在执行前再次认证相同凭据与成员权限。工具只有 search_documents(query,limit)，scope、策略、模型和过滤均不能从工具参数覆盖；limit 仅截取原生结果。默认元数据过滤、发布视图、撤回与索引代际合同继续复用原检索。没有新增回答生成链路、存储、迁移或生产依赖。

无会话 Streamable HTTP JSON 覆盖 initialize、notifications/initialized、ping、tools/list 和 tools/call，显式处理协议版本与工具/协议错误。公开投影限于有界文档证据，不返回模型配置、任意 metadata、provider 错误或诊断。每实例有界凭据速率/并发限制，全局16并发，正文64KiB、5秒读取截止；超时和取消主动取消 reader，并在 finally 释放 admission。无 OAuth 发现、SSE、跨请求取消注册表或跨实例配额。

验证及边界：

- TDD 首次因路由缺失失败，补全实现后运行真实协议用例。复审发现原生 trustLevel 枚举不匹配及慢正文取消后仍占槽，均补充红例并修复；最终保留 trusted/reviewed/external，拒绝 quarantined，真实 native presenter reviewed/external 兼容。
- MCP 与原生 document-search、已有 OpenAI 适配器、真实凭据解析/成员检查组合 **52/52、0 skip**。其中官方 SDK **1.32.2** 在隔离临时目录安装，经真实回环 HTTP 握手/发现/检索/非法参数/撤销验证；认证存储和检索执行器为夹具，没有调用真实向量库或模型。日志 `ragflow-mcp-boundaries.tap`。不改变项目依赖或锁文件。
- 完整文档入口 **479 项：444 pass、35 skip、0 fail**，日志 `ragflow-mcp-documents.tap`。该入口同时包含并行 T06 工作树新增测试，计数并非全部来自 MCP。
- 最新全仓 TypeScript exit0：`ragflow-mcp-types-verified.log`；定向 ESLint 无警告/错误：`ragflow-mcp-lint.log`。中途并行 DOCX/预处理编辑曾报类型错误，保留旧日志；由对应工作包更新后通过，本轮没有改动该实现。
- MCP 路由和原生检索依赖隔离 esbuild 打包成功，约512KiB；这不是完整生产 standalone build/postbuild 证据。API AST 清单91路由、159方法（MCP新增1路由7方法，其余方法鉴权后405）。
- 最终根入口等价命令 MCP **21/21、0 skip**，日志 `ragflow-mcp-final.tap`。后端/TypeScript 与安全独立复审均通过，两个 findings 已关闭；额外验证底层 cancel 不配合时仍按截止返回、释放锁。没有执行生产迁移、开放网关、部署、提交或推送。Recall/MRR、OCR质量与真实业务语料验收继续待人工金标。

接入及客户端样例见 [只读检索 MCP](../runbooks/readonly-retrieval-mcp.md)。现有 nginx 未开放路径且可能覆盖 Authorization，不能把本地 SDK 合同通过描述成生产可用。

## 2026-11-10 续批：真实 Docling sidecar 与合成 OCR 合同

补齐 P0 之前只有适配器/模板、尚未实际运行的 Docling 验收。固定官方 CPU 镜像 v1.32.0 的 linux/amd64 摘要 `sha256:56f12f30f672272a557beb191be6855ba76478e91bac94e8cdedd52d2c8d9da2`，本地实际 API 版本为 1.32.0；镜像展开约 7.6GB，已拉取并保留缓存。模型、RapidOCR ONNX 权重随该镜像固定，无运行时模型下载。

新增永久合成夹具 layout.pdf/scan.pdf 及 SHA-256 manifest。文本/表格 PDF 和纯栅格扫描 PDF 均经生成、渲染、视觉检查；扫描件文本层长度为零，不是用隐藏文本伪装 OCR。没有客户资料或人工质量金标。

新增 `scripts/docling-sidecar-smoke.mjs` 与 `pnpm test:docling-sidecar`。运行器验证官方 CPU 固定摘要及本地镜像身份，读取真实 Compose 模板的设置，在独立 internal 网络创建只读 sidecar 与固定 Node 客户端；两个容器无宿主挂载、无发布端口，客户端通过 stdin 接收固定测试 bundle 与合成夹具，在共享网络命名空间内做真实 HTTP 请求。资源限制、API 文件/页数/时间预算及 offline 设置均保留。应用环境、业务库和默认解析器没有调整。

实测发现此 Docker 的 internal 网络宿主发布端口绑定为空。最初两次运行在转换前因端口检查失败，原日志保留为 `docling-runtime-first.log`、`docling-runtime-second.log`；服务自身已成功加载模型启动。修订测试拓扑为内部 Node 客户端后首次真实转换 **6/6**（`docling-runtime-third.log`），补充独立重复解析与真实引用坐标检查后最终 **7/7、0 skip**（`docling-runtime-final.log`）。不通过开放 sidecar 外网来绕过该限制。

最终真实覆盖：文本/表格/页尺寸/bbox/source offsets；两次独立 HTTP 解析在五种 profile 下得到相同分块和 hash；引用坐标投影落在合成文件的已知标记区域；OCR 关闭时 DOCUMENT_OCR_REQUIRED，开启时真实 RapidOCR 读出标记且状态仅为 requested；损坏文件和预先取消均拒绝。损坏 PDF 的 sidecar wire HTTP 为 200，转换结果失败由适配器归一化为 DOCUMENT_SOURCE_INVALID（应用错误状态422），没有把 wire 200 当成成功文档。该证据不代替预览→异步准备→Embedding→发布的整体端到端验收，也不证明中文/复杂扫描质量。

Compose 模板同步改为镜像内置模型、只读 root 与 `/tmp` tmpfs、offline 模型加载、2MiB 文件和单文件请求限制。取消旧 RAG_DOCLING_MODELS_DIR 外部模型缓存挂载，使模型权重不再能脱离 image/parser revision 独立变化；移除 internal 网络下不可靠的宿主端口声明。消费应用及 ingestion worker 需显式加入 parser 网络，不能把此模板视为宿主 Next 的直接端口服务。本段取代早期模板中的缓存挂载/宿主5001说明，详见新手册。

验证与边界：

- 运行器身份/清理回归 **4/4**。复审发现日志读取失败会阻止清理，已改为 best-effort 日志和独立清理步骤，并补故障断言。仅清理确切 ID、UUID name/label、镜像身份和挂载条件均匹配的自身资源；测试后查询该标签，无容器/网络残留。
- 完整文档入口 **542 项：506 pass、36 skip、0 fail**，日志 `docling-documents-final.tap`；计数含并行 T06 工作树新增用例。普通入口未指定 endpoint 时真实 sidecar 明确 skip，该 skip 不替代上述单独7/7实测。
- 全仓 TypeScript exit0（`docling-types.log`），本轮 ESLint exit0（`docling-lint.log`）。后端/代码与安全独立复审均通过，清理 finding 已关闭。
- 未执行生产迁移、部署、常驻服务启用、提交或推送；没有放开知识库 `ocrEnabled=true` 激活或准备引擎的显式 OCR_UNSUPPORTED 门禁。人工金标相关 Recall/MRR、OCR质量与商业容量门禁仍待办。本轮没有运行完整生产 standalone build。

复现步骤、网络接入和已验证版本见 [Docling 隔离运行手册](../runbooks/docling-sidecar-validation.md)。

## 2026-11-10 续批：知识库显式 Docling OCR 与同 hash 准备

在真实 sidecar 合同通过后，接通知识库 `ingestion.parser=docling`、固定 parserRevision 和 `ocrEnabled=true` 的显式配置。此段更新上一批“产品 OCR 门禁仍关闭”的状态：当前仅冻结知识库的 Docling OCR 可执行，默认 false，builtin OCR 与 legacy Docling 全局开关路径继续拒绝。Docling 按配置中的 OCR 值执行，不再受 legacy PDF 全局开关等值约束；上传/预览请求中额外的 ocrEnabled、ingestion 参数不能覆盖冻结配置。

预览与实际异步 Worker 准备继续复用同一引擎。OCR true 增加新的准备 recipe 标签，进入 configurationDigest→chunkHash；即使识别文字相同，也不能使用关闭 OCR 时的旧预览确认。false 分支保留原有 hash 公式和默认 TXT 分块 ID。OCR 设置原本就在 ingestion 索引投影中，双向切换仍需重建；配置存储回归验证初次空库激活可执行，切换被拒绝后 active/CAS/草稿状态保持不变，没有弱化 SQL 激活边界。

OCR 输出仍以原始 PDF 字节决定文档内容版本，source offsets/页码/bbox 对应解析后的来源文本；每个启用的块在 canonical metadata 中持久化 ocrState=requested，并参与资产摘要。没有写 verified 或质量通过。普通 TXT 不会因 PDF 全局开关而伪称 OCR 已请求。新增 DOCUMENT_OCR_NO_TEXT（422、requested、非重试）区分“已请求 OCR 但仍没有可用文本”和“关闭 OCR 的扫描件需要 OCR”，避免反复建议启用已经启用的选项。

验证与限制：

- TDD 初始配置/准备/预览 3 项全部失败，接通后通过；OCR 空文本独立红例失败后修复。实际 prepareIngestionPublication hook 使用真实资产构建代码，仅 Embedding 为夹具；确认 canonical metadata 持久 OCR 状态、原件身份保留、旧 hash 在 embedDocuments 前拒绝。
- 真实固定 Docling v1.32.0：原生 Node HTTP 侧车合同 **7/7**，宿主准备测试 **8/8、0 skip**，日志 `docling-ocr-product-final.log`。宿主测试通过 docker exec 内固定 Python HTTP 桥传 multipart，目标固定为容器内回环地址；预览、准备、来源校验与不可变资产构建均为实际代码，Embedding 为夹具。验证无文本层的真实扫描夹具经预览→Worker 准备得到同 hash，关闭 OCR 明确拒绝，过期预览零 Embedding。无真实数据库交接、索引发布或付费调用，不冒充整个上传202到检索可见链路。
- 首次真实运行因 Docker Desktop Linux 管道不可用而在镜像读取阶段失败（`docling-ocr-real.log`），没有计入通过。启动本地 Docker 引擎后，首轮 7/7＋6/6（`docling-ocr-real-final.log`），最终新增边界后的上述7/7＋8/8通过；每轮按确切身份清理自己的测试容器/网络，最终标签查询无残留。
- 完整文档入口最终 **575 项：538 pass、37 skip、0 fail**（`docling-ocr-documents-final.tap`），计数包含共享工作树并行 T08a 的测试。配置入口 **105 项：103 pass、2 skip、0 fail**（`docling-ocr-config.tap`）。普通入口的环境跳过不代替单独真实运行证据。
- 最终全仓 TypeScript exit0（`docling-ocr-types-final.log`），本轮定向 ESLint exit0（`docling-ocr-lint-final.log`）。后端/代码与安全独立复审通过，无 HIGH/CRITICAL 阻断；最终真实运行后仅文档补充，没有额外生产逻辑变更。
- 无数据库迁移、业务知识库配置写入、生产部署、提交或推送；未执行本批完整 standalone build。中文/复杂扫描 OCR 准确率、Recall/MRR、商业容量仍待对应质量与容量验收，合成标记不能代替人工金标。

接入步骤、错误与配置重建边界见 [知识库 Docling OCR](../runbooks/docling-knowledge-ocr.md)。

## 2026-11-10 续批：P1 自定义文档元数据 API

补齐原来仅可保存草稿、不能执行的 metadata.fields。现有配置/预览/上传/异步准备/Ask/文档搜索/评测 API 接通 string、number、boolean、date 自定义字段及 required 校验。字段最多32个、值对象 canonical JSON 最多4KiB，身份和内置字段名不可声明；required 不接受缺失/null/空白字符串，false和0有效。API先行，没有新增管理界面编辑器或路由；T10仍负责界面。

JSON 兼容上传/预览使用 documentMetadata；raw字节上传使用 URI 编码 JSON 的 x-rag-document-metadata 头，头部另限12288字符。值在独立命名空间校验和复制，不混入 serverMetadata、身份或分块 metadata。准备 recipe 同时绑定 schema 与值，即使正文不变也无法用旧 hash 确认；空 schema/空值保留旧 hash。旧预览在实际 Embedding 前拒绝。

新增0032将文档值放入 ingestion_jobs.document_metadata。新增列受原通用不可变触发器约束，应用角色无该列 UPDATE 权限。非空值加入新输入摘要；空值保留v1摘要。幂等检查先于当前schema语义验证，重放按旧knowledge_json及旧值读取，新任务才按当前冻结schema验证，避免新增required字段使旧请求无法重放。缺字段/错误类型的未受理上传同事务回滚。

值仅保存一次到 manifest.source.documentMetadata，由manifestDigest/seal保护；原文件版本仍由身份字节决定，无需修改发布视图SQL。视图从已校验manifest读取并冻结值，篡改manifest但不更新权威摘要被拒。自定义过滤在reader/provider构造前按active schema检查，不能从请求中声明metadataFields；默认和增量仍AND。两路provider只收到已授权chunk-ID白名单，不拼接外部过滤表达式。缺失值永不匹配，显式null可匹配null；日期按时间点比较。

评测允许纯JSON形状的请求字段，然后按同一active schema验证，冻结有效默认条件与请求增量；只把增量传给Ask，防止默认条件重复。浏览器评测模块继续只引入纯合同，未把服务端canonical/crypto带入前端。配置fields变化保持物理重建门禁，仅filter变化仍沿用0031查询兼容规则。

验证与限制：

- TDD先建立尚不存在的元数据合同红例，再验证预览→实际Worker准备→manifest；新增类型/required/预算/访问器/Proxy/身份拒绝、同schema不同值hash、相同值变schema hash、manifest篡改/冻结、双后端确切pub:ID白名单、默认AND和HTTP非法过滤422回归。
- 复审发现两项MEDIUM：自定义日期null不能匹配，以及请求形状校验普通Error会使文档搜索返回500；均已修复，并补显式null/缺失和真实route422零provider断言。旧“custom metadata不可执行”测试更新为已声明字段可执行、错误类型与reserved拒绝，未删除负面验证。
- 新建tmpfs PostgreSQL17、随机回环端口、独立应用/操作员角色，应用0001–0033（0033来自并行T07）后真实测试 **2/2、0 skip**。覆盖schema激活、值持久、键顺序无关幂等、变值409、required回滚、应用42501/操作员55000双层不可变保护及未来schema下原快照重放。日志 `custom-metadata-pg-final.log`、临时运行脚本 `custom-metadata-pg.mjs`。首次误把应用列权限拒绝预期为触发器55000，失败记录保留为 `custom-metadata-pg.log`；随后分别严格验证实际42501与owner55000，没有放宽权限。测试容器已核对确切身份并移除。
- 完整文档入口 **596项：558 pass、38 skip、0 fail**（`custom-metadata-documents.tap`）；配置 **105项：103 pass、2 skip、0 fail**（`custom-metadata-config.tap`）。计数包含共享工作树并行生命周期任务新增测试。
- 评测完成入口最终 **94/94**（`custom-metadata-eval-final.tap`）。首次并发运行仅原有真实tsx导入子进程触发20秒超时，失败日志 `custom-metadata-eval.tap` 保留；不改预算和断言，隔离导入3/3、原完整入口重跑94/94通过。
- 最新全仓类型exit0（`custom-metadata-types-verified.log`），定向lint无错误；移除已不使用的metadata解构绑定后，该文件单独lint也无警告。后端/SQL与安全独立复审通过，两项MEDIUM均关闭；独立检查包含浏览器完整打包和评测因子。
- 本轮真实数据库证据不是完整HTTP→真实Embedding→索引发布/查询端到端测试，provider过滤使用既有接口夹具；未声称质量提升。未执行完整生产standalone build、业务库迁移、部署、提交或推送；0032需按原迁移gate应用后交付。人工金标相关验收继续待办。

协议、示例和状态边界见 [自定义文档元数据](../runbooks/custom-document-metadata.md)。

## 2026-11-10 续批：T10 自定义元数据上传与检索界面

按原研究计划继续完成不依赖人工金标的元数据界面。文档工作区按当前知识库字段定义显示 string/number/boolean/date 输入和必填标记，可选字段区分省略/值/null；检索工作区可构造内置和自定义字段的 eq/in/null 增量条件。保留既有控制台风格，未增加 schema 定义编辑器；定义和激活继续使用已有配置 API。检索始终保留服务端默认 AND 条件，只发送本次增量。

新增 query 授权的 GET documents/metadata-schema，只投影当前 scope、配置身份、字段和默认条件数量，不返回默认过滤值或模型配置，不接受 query 范围覆盖，no-store且失败关闭。共享 browser-safe 纯契约与服务端 canonical 包装一起验证类型、必填和4KiB值预算。字段读取失败阻断新提交，刷新取消旧读取、忽略晚响应并清空表单和预览；字段编辑同样使旧预览失效。

客户端在首次await前复制 schema/值/scope/revision，把它们与文件字节/hash放入原预览WeakMap；确认复用该快照，raw大文件使用相同头部。值不进入localStorage。共用预览HTTP在读取正文前检查修订；首次入队在旧请求重放围栏之后检查修订，避免配置更新破坏已受理请求的重放。不匹配返回明确409，不记作结果未知。未增加数据库迁移。

验证记录（日志位于本次 thread-storage）：

- TDD先建立表单、字段投影、客户端不可变元数据和预览修订红例；最后预览相关 **22/22**（metadata-ui-preview.tap），独立复审包含两个预览入口和纯契约 **27/27**；publication-client **28/28**。复核发现预览handler原来未检查该修订头，已补上正文不可读取断言和真实前置校验。
- 异步入库完整入口 **55项：52 pass、3 skip、0 fail**（metadata-ui-ingestion-final.tap）；知识库配置完整入口 **105项：103 pass、2 skip、0 fail**（metadata-ui-config-final.tap）。最终本轮代码lint无错误/警告（metadata-ui-lint-verified.log）。
- 随机回环端口、tmpfs PostgreSQL17、独立应用/操作员角色，应用0001–0034（0033/0034为并行T07），真实 **2/2、0 skip**（metadata-ui-pg-final.log）。验证过期修订新任务拒绝、未入队source回滚和未来schema下原请求继续重放。首次运行因0034 admissions外键使测试清理失败，已按确切tenant在删除request前清理测试admission，复跑通过；两个临时容器均已核对身份并销毁。
- Chrome使用最终真实React工作区组件与原CSS、mock Next Link及合成HTTP后端，覆盖必填/false/0/null、字段编辑/刷新清预览、修订变化、2MiB以上raw上传、字段值不进localStorage、eq/in/null增量和schema失败阻断。390px/1440px无横向溢出、pageErrors=[]（metadata-ui-react-browser-final.log及metadata-ui-*-mobile.png/desktop.png）。本机Next开发实例停在页面编译并120秒超时，故浏览器证据限于真实组件+夹具后端，不是Next整站端到端。两个本机测试服务已停止。
- 共享工作树首轮文档完整入口 **631项：593 pass、38 skip、0 fail**（metadata-ui-documents.tap）。最终入口期间并行T07接入了reader资源pin保护，最新 **640项：566 pass、7 fail、29 cancelled、38 skip**（metadata-ui-documents-final.tap）：publication-retrieval.test.mjs从PostgresPublicationResourceReferences.pin报PUBLICATION_REFERENCE_UNAVAILABLE，后续同文件异步例取消。没有移除保护或回退并行代码，最新全套不能算通过。
- 全仓tsc仍受并行T07阻塞（metadata-ui-types-verified.log）：生命周期capability导出/引用统计接口尚未接齐、资源/reenable路径BigInt target错误；本轮文件未出现类型错误。TS专项审查只给已读边界结论，未冒充全仓通过；code-reviewer与UI安全复审通过。

本批完成本地界面接入和定向验证；全仓类型、完整文档回归及实际Next整站验收仍待并行T07稳定后重跑。未做生产standalone build、业务库迁移、部署、提交或推送；人工金标相关质量验收保持待办。运行步骤见 [自定义文档元数据](../runbooks/custom-document-metadata.md)。

## 2026-11-10 续批：P1 自动关键词/问题增强离线实验

剩余 P1 自动增强依赖 T13 持久用量账本，先交付不依赖人工金标的离线实验，不启用在线 enrichment 配置。新增 chunk-enrichment 核心和 run-chunk-enrichment-experiment CLI，复用真实 builtin 准备及来源投影校验。TXT/MD最多2MiB、32块；单块输入8KiB、正文/输入合计64KiB，顺序调用、次数/输出/观察token/时间有界。未知用量或失败后停止，两个生成数为0时零调用。旧准备hash、原文、Embedding内容、ID和引用偏移不变。

候选严格JSON且有数量/长度/响应字节/控制字符/重复值门禁，关键词必须逐字存在于输入；问题单独保存为尚未人工验证的候选，不成为证据。source/recipe/candidate摘要绑定准备身份、提示词和模型标识；候选摘要不随计费观察变化。默认合成 fixture，不调用真实模型；configured须显式--execute，复用白名单和模型工厂，maxRetries=0。没有任意endpoint或secret命令参数。

报告逐次callUsage和完整/部分/未知总计，缺失及整数溢出保留null；费用/估价null，fixture数字标记synthetic，模型修订未验证。productionCapable、qualityEvaluated、ledgerRecorded恒false。模型构造前wx独占新输出，防止付费后才发现报告不能保存；写入及fsync失败不覆盖已经写出的用量，错误输出不回显原文、凭据或provider异常。

验证与限制：

- TDD从不存在模块/CLI的红例开始；新增绝对deadline红例复现了同步供应商阻塞后microtask早于timer，使晚响应被接受的问题。现接收结果后再核对截止及取消，保留返回用量、拒绝候选并停止。非合作供应商返回providerWorkMayContinue=true，未知费用不被清零。
- 独立TS复审发现末块用量未知/超预算仍可能complete和局部变量类型推断问题；已补单块/精确阈值/超限红例并修复。summary显式generationComplete、usageComplete、budgetExceeded、stoppedReason，complete要求用量齐全且未超预算。fsync故障用例验证不会用空失败记录覆盖费用事实。
- 实际模型工厂+Ollama SDK经过回环HTTP夹具，验证每次num_predict=128、supplier token观察12/5及调用数对应。只验证真实传输合同，响应为合成，不是实际LLM质量/时效验收。默认实际CLI产物 chunk-enrichment-synthetic-report.json 为2块/2次synthetic调用，记录40/20合成计数及null费用，报告不含完整原文。
- 定向 **15/15、0 skip**（chunk-enrichment-final.tap），两位独立reviewer复跑同一package入口均通过；已报问题全部关闭。新增experiment/test脚本，独立测试已接总test；全仓tsc退出0（chunk-enrichment-types-final.log），本轮lint退出0、无错误警告（chunk-enrichment-lint-final.log）。
- 最新文档完整入口 **659项：618 pass、41 skip、0 fail、0 cancelled**（chunk-enrichment-documents.tap）。包含并行T07继续完成的测试；上一批记录的T07变动导致的类型/文档回归阻塞在本次新检查中已解除。未重新声称Next整站浏览器或生产standalone build已通过。

本轮没有数据库迁移、业务库写入、Embedding/索引写入、部署、提交或推送。在线自动增强、T13预占/幂等账本、索引重建/boost和人工金标质量对照仍待办。详见 [离线实验运行手册](../runbooks/chunk-enrichment-experiment.md)。

## 2026-11-10 续批：T10 元数据 schema 与默认过滤管理

补齐 P1 元数据管理界面。文档页新增折叠设置面板，按现有 reindex 权限读取 draft 状态；403只读，无修改表单。支持字段名称/类型/required 和逐值eq/in默认过滤，保留null、空字符串、字符串null、false和0。仅使用既有config/draft GET/PUT和activate POST，没有新增API或迁移。保存用当前草稿（否则active）完整配置，只替换metadata，保留其他配置；scope与CAS version来自只读投影和不可变会话，提交前冻结正文。

保存成功仍未生效，不清原上传预览；默认过滤可在核对已保存草稿后激活。字段定义变化、未初始化、非metadata设置变更及本地未保存编辑均阻止局部激活，服务端重建/模型策略门禁保持不变。冲突保留输入并要求手动读取，不能重复提交。GET10秒/write15秒截止；断连、超时或异常成功响应保留unknown，head未前进就保持锁，观察到后续head才核对。未知锁为内存状态，不冒充持久操作账本。

本轮验证与修复：

- TDD从缺失client模块的红例开始。配置client覆盖scope/CAS、完整配置保留、继承草稿非metadata变更、首次await前复制、未签发session、null/空串往返、重建与初始化门禁、HTTP冲突及未知响应。
- 独立复审发现两项MEDIUM：legacy无active时undefined/null比较触发刷新循环；未知保存时外层schema刷新可卸载Editor并丢锁。均已补真实TSX生命周期回归并修复：空修订统一null；写请求真正调用fetcher时先锁父上传/字段刷新，保存确认不重挂载，激活确认才刷新schema；同head不清unknown，折叠面板不卸载；已知409单独needsRefresh保输入，不伪装unknown。
- `test:metadata-settings` 已接入总test，client6+TSX生命周期5+pure3共 **14/14、0 skip**（metadata-settings-final.tap）。包含未知保存和激活、同head保持与后续head恢复、只读及CAS冲突。两位独立reviewer复跑通过；deadline额外隔离探针确认原始10s/15s参数及write归unknown/不重发。
- 最终全仓类型退出0（metadata-settings-types-verified.log）、本轮lint0错误/警告（metadata-settings-lint-final.log）。原T04配置完整入口 **105项：103 pass、2 skip、0 fail**（metadata-settings-config.tap）；文档完整入口 **686项：643 pass、43 skip、0 fail、0 cancelled**（metadata-settings-documents.tap），含并行T08目录分页新增测试。
- 浏览器先用真实React组件夹具，再以真实 Next16.4.5 webpack `/documents` 完成同一旅程（metadata-settings-next-browser-final.log、metadata-settings-next.log）。API转发至真实createKnowledgeConfigHandler、使用内存仓储/授权夹具；断连后延迟执行原handler模拟late commit。验证nullable默认值与其他配置保留、草稿不active/不清preview、unknown save/activate锁父表单与刷新、同head不放锁、late head推进恢复、字段需重建、reserved拒绝零写入、legacy稳定、viewer无表单和非metadata草稿不激活。390px/1440px无横向溢出、pageErrors=[]，截图metadata-settings-*-desktop.png/mobile.png。Next StrictMode可初挂载读取1–2次，回归要求之后不增长，没有用放宽计数掩盖循环。
- 共享ManagementWorkspace及旧测试夹具同时接入T08分页；保留其最新实现并消除交叉修改带来的重复import/handler，没有回退分页。React稳定回调与sourceRevision预览失效继续通过，旧上传与新增分页测试通过。

本批不依赖人工金标；未执行真实OIDC/PG/索引全链路、生产standalone build、业务库迁移或部署，未提交/推送。字段schema实际激活仍需T08验证重建流程，初始化或完整模型/解析设置编辑不在本局部编辑器内；正式质量门禁保持待办。运行说明见 [自定义文档元数据](../runbooks/custom-document-metadata.md)。

## 2026-11-11 续批：P1 OpenAI兼容最终答案SSE交付

为已有兼容接口增加stream=true，JSON默认行为保留。原生Ask仍使用sync/JSON执行，完成最终answer后才创建SSE：assistant role、有界content增量、finish_reason=stop和单个DONE。由服务别名rag提供，不接受底层模型、额外生成参数或scope正文覆盖。原生执行器尚不保证完整token观察，stream_options（含include_usage）继续422，usage保持省略，不伪造零值。协议核对来自 [OpenAI官方流事件](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events)及[创建接口](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)。

SSE不转发native evidence、配置、trace或provider草稿；发送前在原有adapter/native两层鉴权之外，再验证query权限和相同tenant/corpus/actor。生成后撤销、身份/范围变化、mode关闭或坏答案都在建立成功流前返回脱敏JSON错误。原生服务错误保留对应HTTP状态及既有Retry-After规则。

新增chat-stream模块：answer UTF-8最多256KiB、每事件最多4096B、content最多512 UTF-16单元；拒非法代理对，切分不破坏emoji。JSON.stringify阻止正文换行/伪data注入。高水位0按需拉取，交付30秒时限兼具timer与每次pull绝对截止校验。取消/超时释放answer、timer和监听器并中断流，不伪造成功终止；已传出的内容不可收回。建流前取消仍HTTP499，开始传输后不能改写HTTP状态。

验收：

- TDD先建立stream解析和缺失模块红例，再复现路由未返回SSE、未在native完成后重查凭据的红例。正式`test:openai-compat` **22/22、0 skip、0 fail**（openai-sse-entry.tap，定向重复证据openai-sse-final.tap）。覆盖Unicode边界、伪DONE注入、身份一致性、错误JSON、字节上限、取消、慢消费者/绝对截止和mode变化。
- 已安装OpenAI SDK **6.39.1**（复用@langchain/openai依赖，无新增安装）经真实loopback HTTP逐块消费JSON/SSE及错误；桥接尊重write backpressure并把连接关闭传入Request AbortSignal。SDK在native生成期间取消，原生signal实际收到中止，未暴露取消后的答案。认证存储和native Ask为夹具，没有调用OpenAI或真实模型服务。
- 当前认证入口 **89项：86 pass、3环境skip、0 fail**（openai-sse-auth.tap）；原生publication runtime/entry **13/13**（openai-sse-native.tap）。全仓tsc退出0（openai-sse-types.log），本轮lint0错误/警告（openai-sse-lint.log）。两位独立reviewer各自22/22并通过类型/安全复审，无剩余发现。

本批是完成后的答案交付协议，首字时延仍由同步Ask决定，不把它记为T09逐token生成/流式首字优化或人工金标质量验收。没有新增路由、方法、数据库迁移、业务库写入、模型调用、网关开放、生产build或部署，未提交/推送。生产nginx仍不开放该端点；公开接入继续遵守既有发布gate。接口示例及取消边界见 [OpenAI兼容运行手册](../runbooks/openai-compatible-chat.md)。

## 2026-11-11 续批：P0 共享检索可选有界 rerank

继续执行不依赖人工金标的检索能力：`publication-search-runtime` 在原有授权检索、融合与父块去重后，按生效知识库配置调用现有 SiliconFlow/Cohere/Voyage 适配器。默认关闭，启用要求 provider/model 与服务端 `RERANK_PROVIDER`、`RERANK_MODEL` 完全一致且具备对应密钥。请求不能选择 URL、凭据或覆盖模型。`buildReranker` 仅增加向后兼容的可注入 env 参数，没有改变原有默认工厂调用。

新增可信 `rankingLimit` 与融合 `selectionLimit`，候选池最多 `min(50,max(topK,denseCandidateK,lexicalCandidateK))`，通道候选深度保持原配置，真正先扩池后重排再取 Top K。通过带实际 reader-pin 夹具的两文档检索测试验证，避免只对已截断 Top K 重新排列。去重仍发生在重排前；超过池上限或融合截断以外的候选不会进入 provider。

新模块 `publication-rerank.ts` 使用 opaque 位置 ID，只传问题和正文。上限50候选、32KiB/候选、256KiB总正文、8000B问题、一次调用与8秒截止，并继承共享30秒总预算。完整置换校验索引/ID/正文/有限分数；部分、重复、越界、篡改或provider错误都明确失败，无静默旧序回退。运行中取消会传递 signal；非合作与同步迟到结果均不能返回成功。调用前后复核原发布视图；不能撤回已经发送到provider的文本或保证远端停止计费。

`retrievalScore`/搜索API `score` 保留原语义，另写 `rerankScore`。按重排分降序、平分沿用融合序。Ask只在真实completed时生成lane的前后ID证明；检索页独立展示重排相关分，不再把融合分称为最终分。原有 observer 记录rerank调用次数与耗时；其token口径仍是generation，没有新增重排token/金额测量或T13持久账本。当前阈值仍只支持dense cosine。

复审修复一项实际观测遗漏：publication评测原先固定声明关闭rerank。云适配器当前没有可验证的不可变模型revision，本批使启用rerank的评测在读取view、调用模型或派发Ask前明确抛`rerank-identity-unavailable`，observe/invoke测试均确认0模型/0post/0view读取。不会伪造revision或把重排运行当作无重排基线。Ask/检索共享路径已接通，但三入口冻结评测门禁、Recall@10/MRR质量对照与rerank阈值仍未完成。

验收证据（线程存储目录）：

- TDD缺失模块红例保留在`publication-rerank-red.tap`；后续新增用量测试曾错误假定旧observer的token口径，已按其generation语义修正断言，没有改动全局计量实现。最终10套定向回归 **153项：152 pass、1环境skip、0 fail**，见`publication-rerank-final.tap`，涵盖三个旧provider/rerank适配层、真实候选池、Ask证明、取消/截止与评测保护。
- 最终`test:documents` **728项：684 pass、44环境skip、0 fail**，见`publication-rerank-documents-final.tap`；当前工作树包含并行T08目录工作，数量不单独归因于本批。配置回归 **106项：104 pass、2环境skip、0 fail**，见`publication-rerank-config.tap`；评测completion回归 **95/95**，见`publication-rerank-eval.tap`。
- 本批工作台运行测试 **8/8**，见`publication-rerank-ingestion-ui.tap`。额外旧`src/app/documents/document-workspace-ui.test.mjs`与它合跑时 **11 pass、3 fail**（`publication-rerank-ui.tap`）：旧源码正则要求目录route直接调用summary函数，以及首页旧Tailwind/注释位置。它们对应并行目录/首页布局的断言漂移；本批未修改这些逻辑或测试，不将该次检查写成全绿。
- 最终全仓tsc退出0（`publication-rerank-types-final.log`），本批文件lint0错误/警告（`publication-rerank-lint.log`）。TypeScript与代码/安全两位独立reviewer复验通过，评测身份问题已关闭；安全收尾独立 **43/43、0 skip**。

没有真实云模型调用、业务配置激活、数据库写入/迁移、依赖安装、生产开放/build/部署或提交推送。未把合成合同测试当成人工金标效果验收。配置与限制见[重排运行手册](../runbooks/publication-rerank.md)。

## 2026-11-11 续批：P0 重排阶段阈值

在上一批有界重排基础上，补齐 `policy.threshold.stage='rerank'`。单个阈值可以选择 dense 或 rerank，默认仍省略；没有新增多阈值数组或融合分阈值。dense 的 `[-1,1]` 准入保持不变，rerank 阈值接受模型相关的有限数值，不把它强行当作 cosine/概率。知识库解析要求对应 reranker 已启用，真正执行仍要求服务端 provider/model 准入与密钥；legacy/env/request 中的阈值不能启用重排。

候选检索、融合、父块去重阶段不会应用 rerank 阈值。provider 必须返回完整置换且全部索引、ID、正文和分数验证通过，然后按 `rerankScore >= threshold` 过滤，最后取 Top K。低于阈值的畸形行仍触发失败，不能借过滤掩盖；全过滤是成功空证据结果，Ask 保留 completed 重排证明、拒答且不调用生成模型。失败或不完整返回仍按原规则报错，不转换成成功空结果。

诊断新增阈值 stage/value/rejectedCount，剔除数只包含阈值拒绝，不计 Top K 裁剪。检索页只读显示阈值阶段、值和剔除数，dense 编辑输入只读取 dense 值，没有增加客户端启用 rerank 或任意模型参数。`minimumScore` 在调用前验证和快照，原有预算、取消、评分分离及发布视图前后校验不变。

类型复审发现评测 schema 仍限定 dense 阶段，导致扩展检索策略不能赋给评测配置；已将评测 JSON 合同同步为按 stage 的 union，并要求 rerank 阈值对应 enabled reranker。纯合成合同测试验证阈值纳入 retrieval 因子与配置 hash；表达能力不代表执行资格，publication 云重排评测仍在任何视图/模型/Ask 调用前拒绝未验证的模型 revision，未伪造不可变身份。

验收证据（线程存储目录）：

- 先建立两项失败阈值红例（`rerank-threshold-red.tap`），评测合同红例在`rerank-threshold-experiment-red.tap`。能力发现新增断言曾误期待policy错误码，实际更早被legacy知识库配置校验以`KNOWLEDGE_CONFIG_INVALID`/422拒绝；修正为验证该既有保护，未为此保留多余GET生产分支。旧失败日志不覆盖。
- 共享策略/实际reader-pin候选池/重排/配置定向 **142项：141 pass、1环境skip**（`rerank-threshold-shared.tap`）；类型修复后的 Ask/评测合同/云评测保护/检索入口 **47/47**（`rerank-threshold-entry-final.tap`）。包含高于1的模型阈值不会提前删dense、包含边界相等、坏行先校验、全部拒绝零生成、关闭rerank拒绝配置以及env/request不能启用模型。
- 最终文档回归 **734项：690 pass、44条件skip、0 fail**（`rerank-threshold-documents.tap`）；配置回归 **107项：105 pass、2条件skip、0 fail**（`rerank-threshold-config.tap`）；评测completion回归 **96/96**（`rerank-threshold-eval.tap`）；现有工作台运行测试 **8/8**（`rerank-threshold-ui.tap`）。计数包含共享工作树其他已落盘实现，不全部归于本批。
- 全仓tsc退出0（`rerank-threshold-types.log`），本批代码lint0错误/警告（`rerank-threshold-lint.log`）。两位独立reviewer最终通过：类型审查相关回归 **172 pass、1 skip**；代码/安全增量 **47/47、0 skip**，没有剩余审查发现。上一批额外旧UI源码断言的三项失败保留原记录，本轮未宣称修复或重跑它们。

本批只完成工程合同；模型阈值没有经过真实语料校准，Recall@10/MRR质量门禁与云重排冻结评测仍待对应数据/身份条件。没有真实provider调用、实际知识库激活、生产数据或网关变更、迁移、依赖安装、提交或推送。[重排手册](../runbooks/publication-rerank.md)与研究计划已同步。

## 2026-11-11 续批：P0 实际分阶段候选诊断

补齐检索测试台的阶段候选观察。新的 `rankConfiguredPublicationCandidateStages` 从实际排序数组返回dense门槛前、lexical及fusion记录，原ranking函数沿用同一实现并只取ranking，不重新检索或反推阶段结果。dense剔除、零权重与本阶段数量上限分别记录；共享执行器追加真实父块去重和重排记录，Ask在原context composer后追加预算未纳入/截断后保留记录。没有新增模型调用或改变排序、选择、阈值、发布时效与权限规则。

新增纯阶段投影合同：每阶段最多显示50行，totalCount/retainedCount依据完整数组计算，omittedCount明确记录未展示数量；completed/disabled/empty各自独立。只投影显式标量，不带正文、原metadata、provider body、scope或物理索引坐标。rerank只在完整输出校验后生成记录；context没有数值分数，使用null。无明确policy的旧路径不伪造阶段数据。

类型复审指出初版输出缺少documentVersion，已补齐。raw ranker没有版本权威，只能先给null；实际publication检索在原reader-pin/issued-view范围内，按doc/gen将显示行绑定到同一contentVersion，缺失、冲突及重复视图标识均失败。parent/rerank/context直接保留evidence版本，跨版本同doc/gen/chunk的测试不会混成同一选择对象。诊断行保留文档、版本、代际和片段，能够回到原有引用/发布合同核对。

新增只读React组件 `RetrievalCandidateStages` 并接入搜索成功结果。原生details/table展示实际阶段、六位有效数字、保留/剔除原因、完整计数与省略提示。数量限制统一称“数量上限剔除”，避免将扩大融合池上限误称为最终Top K。手机表格在内部滚动，支持键盘聚焦；展开没有fetch。新SSR组件测试加入既有`test:documents`，未增加依赖。

验收证据（线程存储目录）：

- 纯合同和组件缺失红例分别保留于`candidate-stages-red.tap`、`candidate-stages-ui-red.tap`。实现后组件fixture曾因esbuild处理CSS module缺少输出路径失败（`candidate-stages-ui.tap`）；修复测试构建配置后，版本/真实检索/Ask/React目标 **64项：63 pass、1条件skip**（`candidate-stages-version-ui.tap`）。没有把历史失败日志改写成通过。
- 最终`test:documents` **743项：699 pass、44条件skip、0 fail**（`candidate-stages-documents.tap`），包含新增阶段投影与React测试；评测completion回归 **96/96**（`candidate-stages-eval.tap`）；OpenAI兼容 JSON/SSE回归 **22/22**（`candidate-stages-openai.tap`），内部新增诊断没有进入兼容接口投影。
- 全仓tsc退出0（`candidate-stages-types-final.log`），本批代码lint0错误/警告（`candidate-stages-lint.log`）。两位独立reviewer均通过，版本输出遗漏已关闭；类型/核心独立 **101 pass、1 skip**，代码/安全增量 **40/40**，最后文案/CSS再确认无新增发现。
- 使用真实Chrome渲染实际组件、CSS与合成阶段fixture，桌面1440/手机390均body宽度等于视口，页面无横向溢出；手机table内容620px在320px内部region滚动，零pageerror、零网络请求。检查器在finally关闭浏览器；结果及截图为`candidate-stages-browser-results.json`、`candidate-stages-1440.png`、`candidate-stages-390.png`。这是组件布局和原生折叠行为验证，不冒充Next/OIDC/生产存储端到端验收。

本批未改变评测指标提取规则，也不将被50行展示上限省略的数组用于完整Recall/MRR统计；阶段诊断是工程可观察性证据，不是排序质量证明。人工金标、云重排不可变身份和既有生产发布gate仍保留。旧UI源码断言的三项失败仍沿用此前记录，本轮未改动或重跑。没有实际知识库激活、业务数据库写入/迁移、真实云模型调用、生产build/部署、提交或推送。研究计划与[阶段诊断手册](../runbooks/publication-candidate-stages.md)已更新。

## 2026-11-11 续批：P0 评测接入实际阶段观测

将上一批实际阶段记录接入 `live-ask-target`，修正旧代码把最终searchResults误记成初始candidates的行为。新增 `publication-stage-observation.ts`：最多六个有序阶段、50行/阶段，验证显式字段、状态、分数语义、计数、位置/去重、冻结document/version、当前样本scope/trust及generation一致性；冻结metadata提供代际时还比对该值，否则只声明格式/跨阶段一致和已有全局发布摘要绑定。

candidate指标只来自完整dense/lexical来源及完整fusion的retained顺序，位于父块去重/重排前；reranked只来自完整且completed的实际重排记录；context只来自完整且与packing相符的选择。省略或缺失不会从最终列表补齐，指标保持不可测，下游为null；明确未调用模型的empty/disabled不计为已重排，实际completed后全过滤则是已观察的空集合。新字段整体不存在时，旧响应不再推断初始候选；context保留实际packing来源，单lane完整且非空输入证明才可给旧全局重排顺序。

复审修复了三类观测一致性缺口，并保留红例：完整召回union必须对应fusion全体ID，防止融合凭空引入冻结语料中未召回的证据；所有completed rerank lane先逐条校验启用、唯一性、subset与冻结scope，不能通过增加第二条lane跳过验证或将一条lane当全局顺序；empty/disabled不能同时附带completed执行证明。部分记录的可见选择、完整计数、输入前缀与final/context的已知矛盾同样失败，不能用omittedCount掩盖。非法观测只返回固定原因的脱敏错误并停止后续派发，不持久化原始身份、正文或provider错误。

searchResults仍校验原文和文档身份，并作为最终列表核对依据，失去的是错误的初始候选指标别名。正式云重排评测的不可变模型revision门禁未放开；单元fixture中的synthetic模型身份只用于合同测试。新测试已纳入既有`test:rag-eval-completion`，没有修改检索/模型/回答执行逻辑或UI。

验收证据（线程存储目录）：

- 新模块缺失红例`eval-stage-observation-red.tap`；真实target观测回归红例`eval-stage-live-red.tap`，复现旧最终候选推断、错误省略测量和未验证版本；复审探针红例`eval-stage-review-red.tap`。最终目标 **22/22、0 skip**（`eval-stage-target-final.tap`），覆盖实际融合池与最终列表不同、unknown/null指标、来源union、多lane绕过、空执行矛盾、可见部分记录冲突、scope/版本漂移与halt。
- 最终完整评测completion脚本 **111/111、0 skip、0 fail**（`eval-stage-completion-final.tap`）。首轮同脚本为 **109 pass、2 fail**（`eval-stage-completion.tap`）：既有observer对12ms timer的精确下界断言，以及真实tsx运行时导入20秒超时。两组独立复验 **13/13**（`eval-stage-timing-recheck.tap`），随后完整脚本通过。未改这些时序测试、放宽deadline或掩盖首轮失败日志。
- 指标/runner/报告展示补充回归 **20/20**（`eval-stage-report.tap`），不可测仍经既有null通路展示，不把未知当零。全仓tsc退出0（`eval-stage-types-final.log`），本批文件lint0错误/警告（`eval-stage-lint.log`）；逐lane闭包导致的scope类型收窄遗漏已通过入口const捕获修复。
- 两位独立reviewer最终均 **22/22** 并关闭所有发现，类型/规范检查通过。没有真实语料金标质量验收或真实模型效果比较，fixture人工审核标记仅限原有合成测试隔离范围。

历史报告不重写，新旧候选指标不能当作同口径效果变化；仍受implementation hash及冻结实验合同约束。本批没有实际知识库激活、业务数据库写入/迁移、真实云模型调用、生产build/部署、提交或推送。旧UI源码断言的三项失败保留此前记录，本轮未改动或重跑。研究计划、阶段诊断手册与[阶段评测观测手册](../runbooks/publication-stage-evaluation.md)已同步。

## 2026-11-11 续批：P2 Confluence 只读观察与增量计划首片

在高优先项剩余质量/在线接入受人工金标、云模型身份和T13/T08条件约束时，推进不依赖这些条件的入站连接器首片。新增 `confluence-connector.ts` 与离线优先的 `plan-confluence-sync.mjs`，没有开放服务接口或连接T05。按Atlassian官方Cloud REST v2/OpenAPI核对单空间pages、depth/status/body-format、limit/cursor和Basic API token语义；只有当前凭据可见页面，不假定其为目标知识库用户的授权。

源配置固定为HTTPS单站点atlassian.net及精确space路径。只发GET、redirect:error；next只在校验origin/path/fixed query后抽opaque cursor重建，不跟任意URL。每批20页、每遍最多200页/20批，单响应4MiB/总16MiB/ADF256KiB，单HTTP8秒/总30秒；双遍完整观察规范摘要相等才返回，重复页、游标循环、错误space/status、HTTP/格式错误、超限和漂移都失败，没有部分成功计划或自动重试。

仅输出页面id/title/version、完整ADF JSON的hash/bytes，不渲染宏或保留正文，不输出账号明文/token/原始响应。相同版本的title/body变化也标记changed与unversionedChange，版本倒退或基线digest/source不同拒绝。plan区分added/changed/unchanged/noLongerVisible；后者不冒充已删除，观察文件不冒充已入库状态。permissionMapping恒unverified，dispatchAllowed、queueDispatched、checkpointAdvanced、productionCapable均为false。没有T05/生命周期写入、远端写操作或权限授权后门。

复审关闭两类实际问题：响应拒绝/超限时需在释放reader锁前cancel，且content-type/length拒绝与非合作fetch迟到body同样清理，失败时abort局部请求；CLI首次await后不能再读可变options/env，现已在输出预留前固定provider、execute-read许可、绝对路径及环境，fixture不能被异步改成configured。输出wx先预留、不覆盖用户文件；previous限1MiB且来源/摘要预检，失败回执observation/plan为null，写入已开始后不截断既有数据来伪造失败状态。

验收证据（线程存储目录）：

- 初始缺失模块红例`confluence-connector-red.tap`；异步provider/环境变异两项红例`confluence-connector-mutation-red.tap`，真实复现fixture变configured、scope/token被改。修复后模块+CLI **20/20、0 skip、0 fail**（`confluence-connector-final.tap`）。首次CLI子进程测试因Node既有MODULE_TYPELESS_PACKAGE_JSON warning不满足空stderr断言，测试运行环境已按既有方式处理warning；未修改项目module type或CLI错误处理，历史失败保留`confluence-connector-cli.tap`。
- 测试覆盖三种拒绝的body cancel/lock释放、mock时钟8秒非合作fetch与迟到响应cancel且不pull、请求取消、source/游标防越界、digest篡改、版本回退，以及同版本内容变化。真实loopback HTTP确认四次GET携带预期fake Basic认证、307不被跟随，没有访问真实Confluence。测试服务在finally关闭。
- 完整`test:documents`日志 **897项：846 pass、51条件skip、0 fail、0 cancel**（`confluence-connector-documents.tap`）；数量含并行T08新增用例，不全归于本批。当前新CLI测试已纳入该既有脚本，同时增加独立`test:confluence-connector`和`experiment:confluence-sync`入口，没有依赖安装。
- 两次实际默认fixture CLI生成`confluence-fixture-plan.json`与`confluence-fixture-repeat-plan.json`：首份2页/2added，后份同源2unchanged，均无dispatch/checkpoint推进。报告仅合成元数据和摘要，无真实账号数据；没有运行configured模式。
- 类型复审初版never箭头的收窄问题已修为明确函数声明；独立全仓tsc与本批lint通过。两位reviewer最终确认全部发现关闭，模块+CLI独立 **20/20**，代码/安全CLI权限快照增量 **7/7**。最终类型/规范日志分别为`confluence-connector-types-final.log`与`confluence-connector-lint-final.log`。

这是只读观察与计划，不是完整入站同步上线。后续仍需ADF转换/准备hash、源端ACL到知识库用户映射、真实actor/当前授权下的T05派发、持久来源映射与幂等恢复、受head/CAS约束的KB撤回，以及操作确认后的checkpoint。S3/WebDAV、真实Confluence验证和生产开放未完成。没有业务数据库/配置变更、迁移、发布/撤回、提交或推送；旧UI源码断言三项失败保留此前记录，本轮未改动或重跑。研究计划与[连接器运行手册](../runbooks/confluence-connector-observation.md)已同步。

## 2026-11-11 续批：Confluence ADF 离线转换与真实准备回执

继续推进不依赖人工金标的连接器下一片。新增 `confluence-content.ts`、`confluence-preparation.ts` 及离线 `prepare-confluence-page.mjs`，复用上片合成 fixture。观察器仍只输出摘要；新增校验入口将本地 API 页对象的空间/ID/title/version/body digest/bytes与完整 observation 精确匹配，再对独立解析的 ADF 进行转换，首次 await 前取得 owned 文本，调用方后续突变不改变准备内容。

`confluence-adf-text/v1` 仅支持常用正文子集：标题、段落、代码缩进/换行、列表、引用、分隔线和等列非合并表格，输出有明确结构符号的纯 UTF-8 TXT。未知语义节点/marks、宏、媒体、卡片、mention、合并单元格和超限都失败，无部分成功正文。视觉 marks 与链接目标省略会记入 omissions；展示属性、布局、语言等不在该文本 profile 的保留合同中。没有宏执行、媒体/链接抓取或 HTML 渲染。节点10000、深度16、列32及投影256KiB限制；空白/结构符号不能单独形成证据。按官方ADF结构、orderedList和tableCell文档核对，详见[运行手册](../runbooks/confluence-connector-observation.md#adf-正文离线准备)。

来源命名空间、页ID/title/version/原ADF摘要进入 binding，profile与binding写入准备文本头，再走真实 `preparePublicationDocument` 的 builtin TXT 解析、分块、hash链。源版本变化而可见文字相同时仍产生新 hash；观察中的其他页面变化不改变本页 projection/hash。测试逐chunk校验转换后正文的UTF-16 offset，包含中文与emoji。Docling配置拒绝，没有备用 provider、embedding调用或伪造KB/模型身份；本片 `knowledgeRevisionVerified=false`，不等价于线上知识库预览。

新命令默认 fixture，也接受成对的本地 observation/report 与原API单页JSON，均限制1MiB、UTF-8、常规文件；不提供远程读取或secret参数。路径和输入选择在首await前捕获；输出wx先预留，不覆盖既有文件。成功回执只保存真实 documentVersion/chunkHash/configurationDigest/sourceTextHash/chunkCount/OCR状态及来源摘要，不含正文/chunks；失败receipt=null，异常不携带正文或abort原因，已开始写入后的I/O失败不截断重写。没有新增服务端HTTP/UI入口或依赖。

验收证据（线程存储目录）：

- 转换缺失模块红例 `confluence-content-red.tap`、准备缺失模块红例 `confluence-preparation-red.tap`、离线CLI红例 `confluence-preparation-cli-red.tap` 均保留。初版转换测试中省略项排序断言及超出上游canonical深度的fixture已校正，代码保留正文缩进、拒绝仅符号内容；历史失败没有覆盖。
- 最终专项 **35/35、0 skip、0 fail**（`confluence-preparation-final.tap`）：包含原观察/计划20项，以及段落/表格/Unicode、unsupported/深度/node/展开预算、空正文/annotation、版本和无关页绑定、实际准备偏移/hash、输入突变、Docling/取消、离线默认/本地输入、失败及输出防覆盖。独立reviewer也确认35/35；代码/安全reviewer模块20/20、CLI增量11/11，均关闭发现。
- 完整 `test:documents` **945项：887 pass、58条件skip、0 fail、0 cancel**（`confluence-preparation-documents.tap`）；数量包含并行T08变更，不全归本批。新CLI测试已纳入该脚本，另有 `test:confluence-preparation` 与 `experiment:confluence-preparation` 入口。
- 实际默认fixture生成 `confluence-preparation-fixture-receipt.json`，completed/1chunk、真实hash齐全，knowledgeRevisionVerified/queueDispatched/checkpointAdvanced/productionCapable为false、permissionMapping=unverified。未读取真实Confluence账号或执行configured观察；既有Node module-type warning仍存在，未改全仓模块类型来掩盖。
- 全仓 tsc 退出0（`confluence-preparation-types.log`）。首轮本批lint有1项未使用变量警告（`confluence-preparation-lint.log`），已改用显式字段白名单构造回执，防止未来投影字段意外披露；最终lint退出0、无错误/警告（`confluence-preparation-lint-final.log`），微调后实际准备与CLI再验 **7/7、0 skip、0 fail**（`confluence-preparation-receipt-final.tap`）。

真实权限映射、actor/当前KB授权下的T05派发、持久来源映射与checkpoint、生命周期撤回，以及真实Confluence内容验证仍待后续。没有生产激活、业务数据库/迁移、发布/撤回、提交/推送或人工金标质量结论；旧UI源码断言三项失败沿用历史记录，本轮未修改或重跑。研究计划与连接器运行手册已同步。

## 2026-11-11 修复：回答正文复制检索分数及文末孤立引用

用户截图中的 `(score: 0.9998)` 来自生成上下文的证据头；模型复制后，ChatMessage只把编号转为授权引用按钮，其余回答原样显示。先完成只读排查，再按用户“继续”修复生成链。没有修改前端来隐藏原始回答，也没有改写历史消息。

上下文默认 `includeScores=false`；普通Milvus/内存路径显式关闭，规范Agent renderer、追加检索预算/快照保持相同无score格式，实际retrieval/rerank数值仍保留在evidence和诊断。普通prompt版本升v12，context digest随真实输入变化，避免旧缓存身份复用。源标题/页码与原文里的score事实保持原样。

新增 `assertGroundedAnswerPresentation`，接入普通Milvus、Agent返回、内存及统一发布Ask成功路径：有效正文引用紧跟score元数据拒绝；全部引用都仅在独立来源行拒绝，包括常见Markdown列表/标题/引用块。代码/链接按共享parser排除，真正有事实的引用列表放行。缺失/越界引用仍走原有诊断；不自动把文末编号移到某个事实旁，不宣称完成语义支持校验。错误固定为502/RAG_ANSWER_PRESENTATION_INVALID，不携带失败正文。

复审关闭了三处遗漏：Markdown列表前缀绕过；普通/内存错误被kernel包装后错误码降级；SSE provider草稿在完整校验前已经外发。现在provider仍按原预算/取消/计费通路流式消费，完整答案通过长度和展示校验后才发送answer_delta；失败格式或length终止没有草稿和成功result。状态进度保持推送，正文首显需等待生成完成。未增加重试模型调用或自动修补事实。

验证日志位于线程存储：

- `citation-presentation-red.tap`：初始22项19pass/3fail，复现缺失门禁及默认分数头。首轮164项57pass/107fail的 `citation-presentation-target.tap`，主要为Agent测试fixture显式旧score快照与v11旧预期，已迁移为本版规范合同；没有放宽canonical一致性。`citation-presentation-review-red.tap` 保留Markdown来源行和真实HTTP错误码红例。
- 最终定向 **164/164、0 skip**（`citation-presentation-target-verified.tap`），含完整scoped Agent、append、context预算、prompt、展示门禁及统一发布Ask。核心/缓存/Windows持久快照与评测target回归 **220/220、0 skip**（`citation-presentation-core-eval.tap`）。这些测试集合有重叠，不相加当作唯一数量。
- 新增真实Ask路由筛选 **3/3**（`citation-presentation-http-verified.tap`）：普通+Agent JSON固定502且不含失败正文、SSE失败0answer_delta/0result，length无草稿；成功在provider首块产生后等待完整校验才发正文，计费仍一次生成。首次成功SSE测试误等progress而真实事件为status，已停止该轮挂起进程并修正观察条件，未改产品deadline。
- 安全reviewer独立完整Ask路由 **117/117**（`answer-presentation-review-route-final.tap`），其门禁/context/prompt/publication **34/34**；TS reviewer独立定向 **56/56**、HTTP **3/3**。两位最终均无剩余发现。
- 全仓tsc退出0（`citation-presentation-types.log`），本批文件lint退出0且无警告（`citation-presentation-lint.log`）。独立全仓lint0 errors/56既有warnings，不把旧warning称为本批引入。新门禁测试已纳入既有 `test:rag-agentic`。

[引用展示手册](../runbooks/answer-citation-presentation.md)说明失败策略、SSE变化与历史消息边界。未运行真实模型效果比较、人工金标验证或浏览器真实问答；未执行部署、数据库写入/迁移、提交或推送。已有截图消息不会自动刷新，新请求才走修复后的生成规则。

## 2026-11-11 补验：真实浏览器问答与原文预览

按用户要求实际运行问答，使用现有 `http://localhost:3000`、真实Milvus/Elasticsearch语料、`llama3.1` 与 `qwen3-embedding:latest`。问题为“契丹在北魏时期的居地是否在今辽宁朝阳东北数百里范围内？”。未替换请求、模型或接口响应；Playwright通过页面正常输入和回车提交。agent-browser daemon及持久Node工具不可用后改用其已安装的Playwright/Chrome执行。

最终完成请求 traceId=`ask-1794396618932`，时间2026-11-11 19:30（上海时区）：SSE传输/终态均200，1次完整answer_delta，检索3个片段；citation status=available、number=[1]、invalid/unavailable均0。页面显示蓝色可点击编号，无复制的score元数据，也没有独立的“引用：[1]”尾注；点击首个编号打开“引用1原文”弹窗，来源为《重构契丹早期史.epub》，正文包含“契丹在北魏时期始终活动于今辽宁朝阳东北数百里范围内，地近高丽”等实际检索文本。浏览器pageerror为空，截图已人工查看。

线程存储证据：`citation-live-qa-result.json`（passed=true）、`citation-live-qa-final.log`、`citation-live-qa-answer.png`（完整页面）、`citation-live-qa-preview.png`（原文弹窗）。临时自动化为 `citation-live-qa.cjs`。此前自动化尝试保留日志：按钮名称受图标影响导致等待；第一次实际请求的CDP response.text未能读取已由页面消费/取消的SSE body；下一次真实回答含两处相同编号，严格单元素locator未选first而中断。最后改用真实fetch响应clone观测终态（原fetch原响应仍照常返回、不替换数据）及首个编号完成验证；没有把这些自动化错误当成产品问答失败或覆盖历史记录。

本轮同时发现两项现存情况，未混作引用显示验收：health仍报告PostgreSQL connected=true/schemaReady=false，Elasticsearch connected/indexReady=true，页头保留“错误”，但本轮实际问答与授权原文读取成功；最终模型回答一方面引用原文明示的居地范围，一方面又声称该范围不明确，存在重复和前后不一致。后者是未解决的生成质量问题，不能据本轮显示测试宣称答案质量通过；没有人工金标结论。未改源码、权限、数据库schema/语料或模型配置，未部署/提交/推送；真实问答自身的正常trace/用量记录属于本次授权执行。

## 2026-11-11 续批：受限判断题、完整原文与显式能力边界

针对上轮真实回答的前后矛盾，新增 `judgment-answer.ts`，接入普通 Milvus 和统一发布 Ask 的单个中文“是否／是不是”问句。比较、复合问句及其他问法保留原执行路径；比较检测复用原 `isComparisonQuestion`。Agent/内存路径本批未接入受限选择。普通生成缓存版本现为 `milvus-answer-prompt-v19`。

服务端对最终可见证据做一次线性分句，在首次await前建立原句ID→原文/原引用编号的私有映射。模型仅选 `verdict` 和最多2个 `sentences` ID，不能生成解释或抄写引文；原文parts完整保留，未确认的句首/尾段不获可选ID。返回文本由服务端固定组成“是／否＋完整原文＋[n]”。引用身份、版本、撤回、有效期等仍由原服务核验，不由模型指定。最多128个句子候选、240字符/句、64KiB文本/1000条证据；未知或重复ID、额外字段等以固定502错误拒绝，没有自由生成回退。

保守句界排除冒号、分号、软换行和ASCII句点，引号/括号内部不拆句；未确认的chunk开头和未终止尾句不可冒充完整句。复审曾复现换行裁掉否定词、冒号前否定、分号后时间限定、ASCII单引号内旧说被摘出等漏洞，均补红例后关闭。原文内部方括号/反引号仅在展示时转全角，防止伪造引用。最大重复文本旧实现约0.8–2.6秒的二次扫描改为线性扫描，独立探针约10–23ms；这不是通用性能SLA。

真实 llama3.1 仍不能稳定判断否定命题。本批最终保守限制已识别的否定/歧义问法：提示系统暂不能可靠核验，不调用判断模型、不作是／否结论，也不假称资料不存在。中间尝试的“从未”自动归一化/反转会误伤“从＋未成年人账户”等名词短语，已全部撤掉。数值仅做有限字面覆盖：保留完整符号与分组，不把千分位尾段、负值、未知或复合单位退化为其他数量；请求表达不支持时提示能力限制，原句没有所问数量时保守返回无法判断，不做单位换算。仅保证来源、句界和输出合同，不构成通用语义蕴含证明；否定语义仍未支持，不能宣称全部判断题质量通过。

可支持判断通常一次provider调用；能力限制、无可选完整句或数值缺失可零判断调用，统一发布 `modelUsage.llm` 记录真实invoke。复用既有模型/取消/deadline/完成原因/用量观察，结构化分支不发送provider自由草稿。未改语料、模型配置、数据库schema或生产发布状态。

验收证据均在本线程存储目录：

- 最终完整相关回归 **175/175、0 skip、0 fail**：`judgment-final-verified.tap`；全仓tsc退出0：`judgment-types-verified.log`；本批lint退出0且无警告：`judgment-lint-verified.log`。最后原子单位边界增量模块/发布回归 **32/32**：`judgment-atomic-unit-target.tap`；安全reviewer独立 **32/32**：`judgment-atomic-unit-review-final.tap`。两位reviewer已关闭发现。集合有重叠，不相加为唯一用例数。
- 新模块缺失、句界、单引号、复合问法和数量约束的红例保留 `judgment-answer-red.tap`、`judgment-answer-review-red.tap`、`judgment-answer-quote-red.tap`、`judgment-semantics-red.tap`。中间审批服务403导致未执行的检查不计通过，后续已正常完成最终检查，没有绕过审批。
- 中间真实失败保留：`answer-scope-live-1-result.json`（追加提示仍矛盾）、`answer-scope-v14-live-1-result.json`（漏引用/跨时期推断）、`answer-scope-v15-live-3-result.json`（改写引文被502拒绝）、`answer-scope-v16-negative-result.json` / `answer-scope-v16-unknown-result.json`（错误肯定）、`answer-scope-v18-negative-result.json`（逻辑例子仍不能保证否定判断）。不得将这些失败或被撤销的自动反转实现算作成功。

最终真实页面验证使用现有localhost:3000、真实Milvus/ES语料及 `llama3.1` / `qwen3-embedding:latest`，不替换请求或响应：

| 问法/路径 | 实际结果 | 证据与trace |
| --- | --- | --- |
| 北魏居地是否在朝阳东北数百里范围内 | 200；“是＋完整原文＋[1]”，无相同范围的缺失声明；两处编号均属来源1，原文弹窗成功，pageerror=0 | `answer-scope-v19-positive-result.json`；`ask-1794407173040` |
| 北魏时期是否从未在该范围活动 | 200；明确系统能力限制，不作是/否结论；不是“正确答否”，也不是资料不存在 | `answer-scope-v19-unsupported-result.json`；`ask-1794407186808` |
| 是否精确在朝阳东北250公里处 | 200；“现有资料无法判断”，不拿概略范围充当精确数量 | `answer-scope-v19-unknown-ready-result.json`；`ask-1794408678370` |

截图为各stem的 `-answer.png`，正向另有 `-answer-panel.png` 和 `-preview.png`。正向及能力提示样例执行于2026-11-11 22:25–22:26，精确值样例于22:50（上海时区）。模型冷加载、未获终态等中间等待失败保留独立日志，不计为模型质量通过；最后精确值样例在模型准备完成后正常提交并收到真实Ask终态。[运行手册](../runbooks/answer-citation-presentation.md)已同步。此批是工程约束与有限样例验收，不是人工金标、Recall/MRR或一般语义质量验收；历史消息未改写，未提交、推送、部署或执行数据库迁移。

## 2026-11-20 收尾：Confluence 全量离线批次清单

延续11月11–12日实现与验证，为 `confluence-preparation.ts` 增加 `prepareConfluenceBatch`，离线命令增加 `--all`。批量输入必须逐页匹配完整观察，缺页/重复/错误来源/不支持正文均失败；所有已验证正文在首次await前固定，再按数字页面ID串行调用真实 builtin TXT 准备。配置配方和实际 `configurationDigest` 跨页一致，调用方修改后续页面或参数不能改变已经开始的批次。原单页入口仍可用。

返回 `confluence-batch-preparation/v1`：有序的逐页准备回执、总页数/块数、来源/观察/配置摘要及规范JSON计算的 `manifestDigest`。不返回正文/chunks，任何失败都不返回部分manifest；CLI失败报告仍为 `receipt=null`，以wx创建文件、不覆盖。空观察明确返回0页/0块、配置摘要null，不表示删除确认。

批量预算为最多200页、规范ADF正文累计16 MiB、投影文本累计16 MiB、真实分块累计10000块及60秒总截止。CLI本地输入每份仍最多1 MiB，单页ADF/投影限制不变。截止验证采用模拟单调时钟跨await检查，不能称为真实等待60秒的计时器验收，也不承诺硬抢占同步CPU工作。三种资源限额用本地checksummed大样本和真实准备校准；这些本地观察不构成远端稳定观察或ACL证明。

验收证据在本线程存储：

- 初始红例 `confluence-batch-red.tap`：15项中7通过/8失败；初始实现 `confluence-batch-target.tap`：15/15。新增资源/截止/CLI模式变异后 `confluence-batch-boundaries.tap`：20/20；完整Confluence观察、转换、准备及CLI回归 `confluence-batch-suite-final.tap`：48/48，0 skip/0 fail。集合有重叠，不相加。
- 复审发现旧chunk压力样本接近60秒，最终改101个50000字符小页，并断言实际batch调用在截止前触发限额，避免把同码超时算为chunk预算通过。`confluence-batch-chunk-optimized.tap`：1/1、约21.9秒；最终全文档回归内该例约31.6秒。
- 首轮全量 `confluence-batch-documents-final.tap`：1026项、959通过/65条件跳过/2失败，分别为Windows临时目录rmdir EBUSY和预览90ms时序断言。未修改相关实现或放宽断言；两文件顺序复验 `confluence-batch-regression-recheck.tap`：23/23。降低测试文件并发至4后的 `confluence-batch-documents-verified.tap`：1026项、961通过/65条件跳过/0失败。跳过项没有计为环境集成通过。
- 全仓TypeScript退出0（`confluence-batch-types-final.log`），最终四个代码/测试文件ESLint退出0且无警告（`confluence-batch-lint-verified.log`）。两位reviewer独立模块/CLI均20/20，初版完整Confluence43/43；产品实现无剩余发现，压力测试建议已补强。
- 实际运行 `node scripts/prepare-confluence-page.mjs --all --output …/confluence-batch-fixture-receipt.json`：completed，2页/2块，`manifestDigest=sha256:1b33483384b0b5f1d7653c5301071bbed2593b8ec9b14e8f7e0e169f8dd84f51`。只使用内置合成fixture，不读取真实账号或网络；Node现有MODULE_TYPELESS_PACKAGE_JSON提示保留，没有为消除提示更改全仓模块类型。

[操作手册](../runbooks/confluence-connector-observation.md)及原研究路线图已同步。`knowledgeRevisionVerified=false`、`permissionMapping=unverified`、`queueDispatched=false`、`checkpointAdvanced=false`、`productionCapable=false` 始终保留；整批hash不是签名、发布权限或持久checkpoint。尚需真实actor/知识库配置、源权限映射、T05派发、来源→文档持久映射及幂等/生命周期提交后推进checkpoint；S3/WebDAV未由本片实现。没有人工金标或真实Confluence质量结论，未提交、推送、部署、执行数据库迁移或启用生产同步。

## 2026-11-20 续批：T06 无分隔符文本的等价准备快路径

在更高优先质量门禁仍待人工金标、在线增强仍待T13时，继续P0/T06的准备性能工程验证。安装的 `@langchain/textsplitters@1.0.1` 对无分隔符长文本先创建逐字符数组，再逐项await、合并及移动窗口；原准备路径还会分别执行来源对齐分块和legacy分块。新增 `separator-free-chunking.ts`，在两处共用受限的直接窗口计算；保留两条路径各自的验证，不为优化删除校验或合并身份逻辑。

快路径仅接受最后有字符回退、所有非空分隔符不匹配、无空白/代理码元的BMP文本，按原UTF-16长度与overlap产生相同片段。空白、分隔符命中、emoji、孤立代理及不支持配方仍走原库/原验证。依赖版本不为1.0.1时直接关闭优化，不能把未来库版本假定为等价。原有maxChunks、对齐、内容字节、来源映射、配置摘要及容量检查全部保留；未改知识库配置或配方版本。

验收证据位于线程存储：

- `preparation-fast-path-red.tap` 记录模块尚未实现的红例。首轮 `preparation-fast-path-target.tap` 为20通过/1失败：Unicode模式的代理码元正则未排除合法emoji，改为按UTF-16码元检查后关闭；另补孤立low surrogate、499位跨窗口边界和重叠区emoji回退例。`preparation-fast-path-target-verified.tap` 为21/21；最终新增样例亦纳入下述全文档回归。
- 差分直接调用安装的真实库，覆盖多种窗口大小、零/半窗口重叠、端点长度、中文和自定义分隔符、45组确定性样本。实际50000字符TXT准备测试禁止原逐字符split调用，仍得到111块和原 `chunkHash=sha256:727f20c00454266319d37c976c2ef4832632fcccb2ac9dae86048711f2a3723f`，原配置摘要保持不变。
- `preparation-fast-path-pipeline.tap`：共享管道/发布、安全、PDF可视与parser回归28/28，0 skip/0 fail。`preparation-fast-path-documents.tap`：全文档1030项、965通过/65条件跳过/0失败，测试文件并发4；跳过项不作为环境集成验收。测试集合有重叠，不相加为唯一数量。
- 全仓TypeScript退出0（`preparation-fast-path-types.log`），本批四文件ESLint退出0且无警告（`preparation-fast-path-lint.log`）。两位reviewer最终无剩余发现，独立helper+profile14/14、helper4/4及调用处23/23；复审同样确认Unicode问题已关闭，没有把修复前失败计为通过。

临时可重跑探针 `preparation-fast-path-benchmark.cjs` 在Node v25.5.0、同一源码上顺序运行：基线仅将helper替换为返回undefined，强制实际原库执行；优化组使用真实helper。每类2次预热、9次测量，启动/导入不计入计时。产物 `preparation-fast-path-baseline-verified.json` 和 `preparation-fast-path-optimized.json` 保留逐次耗时及身份摘要；四类的文档版本、chunk ID、内容、元数据（排除原有createdAt时间戳）和准备摘要完全一致。首次探针未排除createdAt而失败，外层日志仅记录BENCHMARK_FAILED；该日志保留，没有据此改产品时间戳或身份逻辑。

| 合成样本 | 原库中位耗时 | 优化后中位耗时 | 结论 |
| --- | --- | --- | --- |
| 50000字符ASCII，无分隔符 | 19.21ms | 5.64ms | 约3.4倍 |
| 50000字符中文，无分隔符 | 23.18ms | 7.36ms | 约3.1倍 |
| 含标点/换行的段落 | 6.48ms | 6.63ms | 原库回退，小样本波动 |
| 含emoji文本 | 25.36ms | 23.13ms | 原库回退，小样本波动 |

本批仅优化整个待分块片段符合条件的情形；带来源头/换行的Confluence正文不保证受益，不能将上表称为其批量性能改善。结果没有覆盖生产并发、峰值RSS、启动开销、50MiB原件、OCR或AC-14容量/时效，也没有人工金标质量结论。[准备手册](../runbooks/document-preparation.md)及研究路线图已同步；未提交、推送、部署、迁移数据库、启用新模型或生产配置。

## 2026-11-20 续批：Confluence 内容观察的增量离线准备

新增 `prepareConfluenceDelta(current, previous, payloads)` 和离线CLI `--delta --previous`，与原全量准备共用私有批量引擎。前后观察均通过原 `planConfluenceSync` 的schema、完整性、同来源及版本单调校验；仅added/changed进入真实builtin准备，调用方必须精确提供该修改集的REST页面对象数组。缺页、重复、混入未变化页或错误正文都拒绝整批。同版本标题/正文变化保持 `unversionedChange` 标记。

`confluence-delta-preparation/v1` 绑定旧/当前观察摘要和有序准备回执，额外列出新增ID、变更版本、未变化ID及不再可见候选；`pageCount`为实际准备页数、`observedPageCount`为当前观察总页数。没有修改或仅有不再可见候选时允许0页/0块，配置摘要为null。所有选中正文和两份观察的规范计划在首次await前固定，跨页配方/配置复核、200页/16MiB正文/16MiB投影/10000块/60秒预算沿用同一引擎。

清单恒为 `baselinePreparationVerified=false`、`unchangedDisposition=not-prepared-or-reused`，未变化页没有生成或复用旧准备结果。旧观察不记录已准备、已发布或旧配方身份，不能据此跳过索引重建；配方变化仍需全量准备或后续正式提交证明。`knowledgeRevisionVerified=false`、`permissionMapping=unverified` 及queue/checkpoint/production false保持；不再可见不授予撤回资格。

CLI要求显式previous，delta与all互斥，模式/所有绝对路径在首次文件IO前固定。旧观察也受1MiB/常规文件/UTF-8 JSON限制，可接受原observation或completed sync report；不接受准备manifest作为基线。参数非法时不创建输出，准备失败保持null回执，wx拒绝覆盖，输出写入/sync失败沿用原不可截断策略。fixture模式自行选择合成修改集，本地模式只读取给定文件，无真实源端读取入口。

验收证据在本线程存储：

- `confluence-delta-red.tap`：新增8项全部失败（入口/参数尚未实现）；`confluence-delta-target.tap`：8/8。随后增加程序化模式类型、previous超1MiB/非法UTF-8/JSON、失败null/脱敏边界，完整观察/转换/全量/增量/CLI回归 `confluence-delta-suite.tap` 为57/57、0 skip/0 fail。
- 全文档 `confluence-delta-documents.tap`：1039项、974通过/65条件跳过/0失败，测试文件并发4。跳过项不记为环境集成通过，测试集合有重叠、不合计唯一用例数。全仓TypeScript退出0（`confluence-delta-types.log`），本批四文件ESLint退出0且无警告（`confluence-delta-lint.log`）。两位reviewer独立首批新增测试各8/8，最后边界测试静态复核均无剩余发现。
- 实际CLI产物 `confluence-delta-v1-baseline.json`、`confluence-delta-v1-noop.json`：默认双页fixture前后相同，准备0页，未变化ID为1/2，配置摘要null，checkpoint false。
- `confluence-delta-v1-current.json`、`confluence-delta-v1-pages.json` 为明确合成的当前观察/REST对象；实际CLI `confluence-delta-v1-changes.json` 准备2页/2块：新增3、页2版本1→2、不再可见1。`manifestDigest=sha256:42073583b956dc1272e17a49230ce000debc6db3d8734fca59e9071c212636d1`；未验证基线和checkpoint false均保留。临时构造脚本 `confluence-delta-fixture-setup.mjs` 不访问网络或业务库。
- 实际 `--all` 产物 `confluence-delta-v1-full-compat.json` 与此前 `confluence-batch-fixture-receipt.json` 的整个receipt逐字段deepEqual，原manifest摘要 `sha256:1b33483384b0b5f1d7653c5301071bbed2593b8ec9b14e8f7e0e169f8dd84f51` 不变，未只比较页数或部分字段。既有Node MODULE_TYPELESS_PACKAGE_JSON提示保留。

执行中断后先核对已有日志和新建文件，确认57/57及no-op/本地输入已完成，再运行剩余实际CLI和全文档回归；未覆盖或重新创建已经存在的输出。[操作手册](../runbooks/confluence-connector-observation.md)与原研究路线图已同步。本批无需人工金标，但不提供真实Confluence权限或检索质量结论；持久来源映射、幂等/提交恢复、ACL、T05及生命周期提交后checkpoint仍未接通，S3/WebDAV未实现。未提交、推送、部署、迁移数据库或启用生产同步。

## 2026-11-20 续批：WebDAV 直系目录只读属性观察

继续P2入站连接器，新增 `webdav-connector.ts` 与 `plan-webdav-sync.mjs`。按RFC 4918核对固定PROPFIND/Depth1和207逐资源属性状态；只观察管理员配置的HTTPS目录及直系成员，两遍相同后生成metadata-only观察和变化计划。子目录仅列为collection，不递归，不跟随任何href，不下载文件或调用模型，尚未接入T05/ACL/发布生命周期。

文件要求成功返回resourcetype、强ETag与安全整数长度；collection只记录href/kind。XML使用exact `saxes@6.0.0`，严格命名空间、DTD/处理指令禁用、逐propstat检查；不完整响应、弱/缺ETag、未知资源类型、重复属性/资源、跨origin或跨目录/编码歧义路径均拒绝整份观察。规范路径编码前后均限512字节，避免生成自身无法再次校验的快照。预算为200成员+目录自身、单响应4MiB/总8MiB/4096流片段、4000 XML节点/8层/每节点直接文本4KiB，单请求8秒/总30秒，取消及同步晚响应使用原有单调截止模式并清理body/reader。

计划区分added、changed、unchangedMetadata、noLongerVisible，后者不当作删除；ETag是源服务opaque验证器，不是本地正文hash或可排序版本。`contentVerification=not-read`、`permissionMapping=unverified`、dispatch/queue/checkpoint/production false保持。source绑定目录、connector、reader、账号摘要及scope；source标签和完整性摘要不授予知识库用户权限或提交状态。

CLI默认固定合成fixture，真实配置需同时指定 `--provider configured --execute-read`，不接受URL或凭据参数，不自动读取env文件。mode/绝对文件路径/env快照在首次await前固定，旧基线最多1MiB且在远程请求前校验完整性和来源；wx/0600创建、fsync、失败null观察/计划和写入故障不截断策略沿用既有约定。新增测试/实验脚本，CLI纳入test:documents。通过正常pnpm离线add并禁生命周期脚本声明直接依赖；saxes已有锁定的传递包，本批锁文件仅增加3行importer声明，没有借此升级其他依赖。首次等待的本任务安装进程核验后终止，CI非交互离线重试成功，未绕过依赖策略。

本线程存储验收证据：

- `webdav-observation-red.tap`：模块缺失时1项失败；初始实现 `webdav-observation-target.tap`：8/8。`webdav-path-limit-red.tap` 自然复现编码扩张后未限长的1项失败，补规范路径预算后关闭。
- `webdav-observation-boundaries.tap` 保留15通过/1失败：分片夹具预取后自行close，已关闭流的取消回调断言不成立；改为保持未完成流以验证真实cancel，未因此变更产品逻辑。最终 `webdav-observation-final.tap`：模块+CLI17/17，0 skip/0 fail。含真实loopback HTTP的PROPFIND/Basic/Depth和302拒绝；DTD/实体、编码/namespace、弱ETag/缺失/重复、路径/层级、预算、迟到body清理、首await快照、无效/foreign基线/取消均有覆盖。截止测试模拟单调时钟栅栏，不称为实等8秒/30秒的定时器或生产吞吐验收。
- 复审补强坏基线测试：使用有效fixture配置并精确断言PREVIOUS_INVALID，同时验证0远程调用，防止因配置无效误通过。两位reviewer独立最终小套各17/17，最后测试增量静态确认无剩余问题。集合有重叠，不相加唯一用例数。
- 全仓TypeScript退出0（`webdav-types-final.log`），四文件ESLint退出0且无警告（`webdav-lint-verified.log`），已有格式/依赖运行时安全合同 `webdav-dependency-runtime.tap`：9/9。
- 首轮全文档 `webdav-documents-final.tap`：1118项、1050通过/67条件跳过/1失败，唯一失败为并行新增corpus-query-provider的SDK并发断言观测8>4。该文件单独 `webdav-unrelated-concurrency-recheck.tap`：5/5；未修改其代码或放宽断言。降低测试文件并发至2后的 `webdav-documents-verified.tap`：1118项、1051通过/67条件跳过/0失败。保留首轮证据，不据后续绿灯宣称已根治其并发时序风险；跳过项不记为环境验收。
- 实际默认CLI产物 `webdav-fixture-v1-first.json` / `webdav-fixture-v1-second.json`：首轮2 added；次轮0 added/0 changed、2 unchangedMetadata。两份observation逐字段deepEqual，digest=`sha256:6839b0951c024bc48f1e7c1c30725492f4496d76e47186db6f31483f13862c85`；元数据仍为contentVerification not-read、dispatchAllowed false、checkpoint false。

[WebDAV操作手册](../runbooks/webdav-connector-observation.md)与原路线图已同步。真实测试仅限本地HTTP夹具，不使用实际WebDAV账号或业务库，不构成服务端权限、正文完整性、人工金标、检索质量或生产容量验收。正文下载/T06准备、递归或其他服务器profile、持久来源映射/幂等恢复、ACL/T05及生命周期提交仍待后续；S3未实现。未提交、推送、部署、迁移数据库或启用生产同步。

## 2026-11-20 续批：WebDAV 单文本条件读取与真实准备

新增 `readWebDavObservedFile`、`webdav-preparation.ts` 及 `prepare-webdav-document.mjs`。输入观察/config/href在首次await前校验并固定，同source且只允许已观察的file；先拒绝collection、未观察路径、非TXT/Markdown及超过2MiB的源属性，再执行固定origin内一次GET。强If-Match、200及相同响应ETag、可选Content-Length与完整实际字节数均需匹配；UTF-8验证、原字节SHA和来源binding计算完成后，调用真实 `preparePublicationDocument` builtin路径。拒绝跳转、206/304、压缩、错误类型/字节数/编码，404/412只标记源变化，不触发删除或旧正文回退。

读取最多4096片/8秒，读取及准备总截止30秒，准备配方在首await前固定并于下载/准备后复核。原字节进入loader，不插入来源头、不调用Embedding或其他生成模型，不自动降级Docling/OCR。回执 `webdav-preparation/v1` 显式枚举源/观察/binding摘要、原字节摘要/长度、匹配事实及真实documentVersion/chunkHash/configurationDigest/sourceTextHash/块数/OCR状态，不输出正文、chunks或凭据。原字节与canonical文本摘要区分，其他目录成员变化不改变本文件binding/hash；同正文ETag变化只更新来源binding，不伪造新的正文版本。

CLI默认是42字节TXT合成fixture，不读取真实源凭据、不出网；配置模式必须显式configured+execute-read+observation+href，源环境/模式/绝对文件路径在首次IO前固定。观察文件最多1MiB、UTF-8常规JSON，可使用原对象或completed观察报告；原有wx/0600、fsync、失败null回执和写入开始后不截断策略保持。新增test/experiment入口，模块及CLI进入test:documents。`contentVerification=read-and-hashed`、etagMatched/byteLengthMatched仅表示本次字节及返回验证器匹配并计算了摘要，不能证明源端没有撒谎，也没有与原观察中不存在的正文hash比较；原属性观察保持not-read。

本线程存储证据：

- `webdav-preparation-red.tap` 为模块缺失的1项失败。初始实现 `webdav-preparation-target.tap` 为7通过/1失败，自然复现清理abort把原资源错误覆盖为WEBDAV_TIMEOUT；修复为先捕获原cancel/timeout事实再清理，并精确验证401/403/404/412/429等错误码。`webdav-preparation-target2.tap`：旧观察+准备20/20，0 skip/0 fail。
- 中断时核心实现已在工作区，CLI/复审/全量尚未完成；用户继续后补CLI，`webdav-preparation-cli-red.tap` 保留命令缺失的红例，`webdav-preparation-cli-target.tap` 为24/24。最后增加原字节BOM/CRLF、不同ETag/无关成员的binding、总体截止、fsync与部分写入故障回归；`webdav-preparation-suite.tap` 为完整WebDAV观察/规划/准备/两个CLI **32/32、0 skip/0 fail**。集合有重叠，不相加。
- 真实loopback HTTP验证一次GET的If-Match/Basic/路径及收到字节的SHA；状态/ETag/长度、非法UTF-8、无Content-Length的Markdown、首await后输入变异、取消后的迟到body和分片预算都有覆盖。deadline用模拟单调时钟验证栅栏，不作为真实等候8/30秒或CPU硬抢占证据。
- 全仓TypeScript退出0（`webdav-preparation-types.log`），本批五文件ESLint退出0且无警告（`webdav-preparation-lint.log`）。两位reviewer无剩余发现，独立相关27/27与24/24通过，未将其子集相加为完整新增用例数。
- 全文档 `webdav-text-documents.tap`：**1139项、1072通过/67条件跳过/0失败**，测试文件并发2。跳过项不作为环境集成通过；共享工作区其他检索任务新增测试纳入本次实际计数，未修改或回滚其源码。
- 实际 `node scripts/prepare-webdav-document.mjs --output …/webdav-text-v1-receipt.json`：completed，42字节/1块，sourceByteHash=`sha256:7fabd04a06d8da6f7a1f5b23f0830b7dc126d8163b340f64d36bb10a58f45200`，chunkHash=`sha256:5b4cba432f10daff2a76c6c2e16ef030ded5bd1e572cc82e89cc102a50ab226d`，etagMatched/byteLengthMatched true，queue/checkpoint/production false。
- 实际重跑属性观察产物 `webdav-preparation-observation-compat.json` 与前片 `webdav-fixture-v1-first.json` 的整个observation逐字段deepEqual，保持旧digest `sha256:6839b0951c024bc48f1e7c1c30725492f4496d76e47186db6f31483f13862c85`；未把单文件读取升级为整目录已核验。现有Node MODULE_TYPELESS_PACKAGE_JSON提示保留。

[WebDAV正文命令手册](../runbooks/webdav-connector-observation.md)和路线图已同步。该片只验证有界文本读取及真实准备合同，没有实际WebDAV账号、人工金标、检索质量或生产容量结论。知识库配置修订仍未核验，permissionMapping unverified、queue/checkpoint/production false保持；持久source→document身份、ACL、T05、其他格式/递归及提交恢复仍待后续。未提交、推送、部署、执行数据库迁移或开启生产同步。

## 2026-11-20 续批：WebDAV 整份观察的文本批量准备

新增 `prepareWebDavBatch` 并给已有正文命令增加 `--all`。批次根据完整观察选择全部file，在首次GET前通过共用的 `captureWebDavFileSelection` 验证同源、格式、单文件与累计长度，并固定整份观察、选中条目、源配置/凭据和fetch引用；原单文件读取也复用该验证。目录仅列为 `unreadCollectionHrefs`，不递归或静默省略不支持文件。随后串行复用真实单文件条件GET/T06准备，不增加第二条下载/切分实现。

批量预算为64个file、原件累计8MiB、实际块数10000、总截止60秒，每文件原有2MiB/4096片/8秒读取及30秒准备仍生效。任一文件失效、配置漂移、取消或超限不产生成功部分manifest；超过累计分块上限后不再请求后续文件。没有file时返回0文件/0块和 `contentVerification=no-files`，目录仍保持未读取。

`webdav-batch-preparation/v1` 只含有序逐文件回执、数量/字节数、来源/观察及准备设置摘要、未读目录和规范JSON manifestDigest。TXT/Markdown实际parser身份不同，故逐文件保留真实configurationDigest，顶层仅提供 `preparationRecipeDigest`，不伪造统一配置摘要。权限/知识库修订/queue/checkpoint/production声明保持未验证或false，整个批次不是远端原子快照或持久同步提交。

本线程存储证据：

- `webdav-batch-red.tap`：批量入口及参数缺失时筛选6项全部失败。实现后 `webdav-batch-target.tap`：两准备测试文件22/22。新增最大清单和配置模式覆盖后，`webdav-batch-suite.tap` 为40通过/1失败：测试自行重算的65file观察未按schema排序，正确被拒为INVALID_SNAPSHOT；修正夹具规范排序后再验证聚合限额，没有放宽产品schema或摘要校验。
- 最终完整观察/规划/单文件/批量/CLI回归 `webdav-batch-suite-verified.tap`：**41/41、0 skip/0 fail**。新增覆盖混合格式逐文件配方、所有文件预校验后才GET、首await后原始输入/凭据/fetch突变、后续源失效、取消、配置漂移、纯collection/no-files、声明长度/文件数/实际chunk累计预算及整个批次deadline。
- chunk压力样本使用32份240000字符真实TXT，总原件低于8MiB；实际单文件准备校准后精确断言在 `floor(10000 / 单文件块数)+1` 次GET失败，并断言早于60秒，避免同码超时或其他早停假绿。最大成员样本通过真实属性解析构造64个长文件名+136个长子目录，断言200成员、64次GET、136未读目录及canonical manifest低于256KiB。
- configured `--all` 成功使用有效fixture源配置；65file失败用有效同源快照，精确断言BATCH_LIMIT、0GET及null失败回执。程序化all类型、all/href互斥、首IO前模式捕获以及原wx/fsync故障合同继续覆盖。两位reviewer独立初始两文件各22/22，最后测试增量静态复核无剩余发现；集合有重叠，不相加唯一数量。
- 全仓TypeScript退出0（`webdav-batch-types.log`），最终五文件ESLint退出0且无警告（`webdav-batch-lint-verified.log`）。全文档 `webdav-batch-documents.tap`：**1175项、1103通过/72条件跳过/0失败**，测试文件并发2；共享工作区其他任务新增测试按实际输出计数，跳过项不记为环境验收。
- 实际 `node scripts/prepare-webdav-document.mjs --all --output …/webdav-batch-v1-receipt.json`：completed，1文件/42字节/1块、`/kb/sub/`未读，manifestDigest=`sha256:e4e45181bfc4d5fbe6ca1545c6f66ae3dddbfa0154bf894a81448420a374e451`，queue/checkpoint false。仅使用默认合成fixture，没有访问实际WebDAV账号。
- 实际原单文件命令产物 `webdav-batch-single-compat.json` 的整个receipt与前片 `webdav-text-v1-receipt.json` 逐字段deepEqual；新batch的 `files[0]` 又与其deepEqual，旧chunkHash `sha256:5b4cba432f10daff2a76c6c2e16ef030ded5bd1e572cc82e89cc102a50ab226d`保持。没有以只比块数或单个字段冒充完整兼容。

[批量准备手册](../runbooks/webdav-connector-observation.md)和原路线图已同步。没有人工金标、真实WebDAV服务质量、远端事务或生产容量结论；持久来源→文档身份、ACL/T05、增量提交/恢复、递归和其他格式仍待后续。未提交、推送、部署、执行数据库迁移或开启生产同步。

## 2026-11-20 续批：WebDAV PDF/DOCX 条件读取与批量准备

WebDAV单文件及整批准备扩展支持PDF、DOCX，沿用既有TXT/Markdown下载、强If-Match/响应ETag及完整字节数验证。format由已验证文件名确定，保留在执行选择器而非观察entry中；不改变旧观察schema或sourceBinding身份。请求Accept与响应MIME按格式匹配，二进制要求精确PDF/OOXML类型、不接受octet-stream或文本回退；原bytes直接进入真实T06解析，继续受原单文件及整批字节、分片、时间和chunk预算约束。

复用现有PDF解析器及DOCX/Mammoth、ZIP结构/解压资源校验，没有新增依赖或第二条解析路径。PDF页码、canonical偏移与documentVersion/chunkHash/configurationDigest均来自真实准备；DOCX的canonical文本身份可不同于原ZIP字节摘要。WebDAV不执行OCR：准备设置要求OCR且所选文件含PDF时，单文件及整批在任何GET前返回 `WEBDAV_PREPARATION_OCR_UNSUPPORTED`；关闭OCR时，扫描件通过真实T06返回 `WEBDAV_PREPARATION_OCR_REQUIRED`。后续扫描件失败不产生成功部分manifest，CLI失败回执仍为null。

本线程存储证据：

- `webdav-binary-red.tap` 保存实现前5项中的4失败/1通过；实现后22项中的1失败源于负向夹具错误地假设未被解析的额外ZIP路径必然拒绝，非已证明的产品漏洞。改为真实高压缩比DOCX，并在调用适配器前精确验证既有 `assertSafeZipArchive` 会拒绝，未放宽产品安全合同；`webdav-binary-target2.tap` 为22/22。
- 完整观察/规划/单文件/批量/两个CLI `webdav-binary-suite.tap`：**47/47、0 skip/0 fail**。覆盖真实PDF页码、真实DOCX中文段落/表格、原字节SHA、直接T06 hash及偏移对照、混合批次逐文件配方、扫描件typed失败、MIME错误/损坏PDF/高压缩比DOCX拒绝、真实loopback PDF GET，以及OCR开启时含更早TXT的混合批次0GET。configured CLI同时覆盖PDF成功和扫描失败/null回执。
- 既有原生解析与ZIP安全回归 `webdav-binary-parser-security.tap`：**6/6**。全仓TypeScript退出0（`webdav-binary-types.log`）；本批6文件ESLint退出0且无警告（`webdav-binary-lint.log`）。两位reviewer独立相关22/22及最后CLI/混合预检增量只读复核无剩余发现，重叠用例不累加。
- 实际程序化configured `--all` 演练使用注入的合成传输和真实准备器，`webdav-binary-v1-receipt.json`：completed，PDF593字节+DOCX847字节，2次GET、1440字节、2块；manifestDigest=`sha256:a29bd894095ab87a0640f7c39356935fc443b98f93c6c9aa0d7bd2a4dd1053e7`。日志 `webdav-binary-smoke-verified.log` 记录PDF not-needed、DOCX not-applicable，queue/checkpoint false。初版演练脚本的Windows动态import路径错误在导入时失败，修正为file URL后执行成功，没有放宽源端HTTPS或TLS要求。
- 实际原单文件与 `--all` 命令产物 `webdav-binary-text-compat.json`、`webdav-binary-batch-compat.json` 的整个receipt分别与旧 `webdav-text-v1-receipt.json`、`webdav-batch-v1-receipt.json` 逐字段deepEqual。sourceBinding/原字节/chunk配置和整批manifest保持兼容，不只比较块数。
- 全文档 `webdav-binary-documents.tap`：**1189项、1117通过/72条件跳过/0失败**，测试文件并发2、进程退出0。共享工作区其他任务新增测试以本次实际输出计数，跳过项不记为环境验收，未修改其他任务源码。

[文档准备手册](../runbooks/webdav-connector-observation.md)与原路线图已同步。本片没有访问实际WebDAV账号，没有人工金标、解析或检索质量、生产容量验收；知识库修订仍未核验，ACL映射、持久来源身份、T05提交与checkpoint恢复仍待后续。未提交、推送、部署、执行数据库迁移或开启生产同步。

## 2026-11-22 续批：WebDAV 属性变化集的增量准备

新增 `prepareWebDavDelta`，与原全批入口复用 `prepareWebDavSelection`。current/previous完整观察都需校验schema/摘要及同来源；previous缺失不会退回全量。只选择added和changed.after中的file，按href排序、整组选集预检后复用原强If-Match条件GET及真实T06准备；同ETag而长度改变也属于变化。空选择仍核验目标源配置。current/previous解析结果、来源/凭据、选集和fetch均在首次GET前固定，调用方随后修改输入不能改变后续读取。

新清单 `webdav-delta-preparation/v1` 保存baselineDigest及 `baselinePreparationVerified=false`，新增/变化/未变化href分类和当前不可见记录。未变化项明确 `unchangedDisposition=not-prepared-or-reused`，不读取或伪造旧chunk/hash；其格式、扫描状态或大小未由本轮验证，设置变化需显式全量重做。`contentVerification`仅为selected-files-read-and-hashed或no-selected-files，不升级整目录not-read事实。目录不递归，不可见不代表删除；queue/checkpoint/production false及知识库修订/权限未核验保持。

CLI新增互斥 `--delta --previous old.json`，不能与all/href混用。真实配置仍需configured+execute-read+current observation，fixture保持合成传输且不读取真实源环境。previous沿用1MiB UTF-8常规观察或completed观察报告输入，不能用旧准备回执替代；所有路径/模式/源环境在首次IO前捕获。原wx/0600/fsync及失败null回执保持。

本线程存储证据：

- 模块入口缺失时 `webdav-delta-red.tap` 为8/8失败；CLI参数及增量入口缺失时 `webdav-delta-cli-red.tap` 为筛选3/3失败；实现后 `webdav-delta-target.tap` 为19/19。另增加长度变化、空基线/full receipt深比及组合清单预算用例。
- `webdav-delta-manifest-red.tap` 明确复现两个各200长目录的合法观察合并时，canonical输出超过256KiB被归为通用BATCH_FAILED。修复仅围绕生成的可信base摘要计算，将规范输出预算失败归为BATCH_LIMIT，未放宽canonical profile或观察预算。该用例不执行任何GET；相同当前观察的全量0文件清单仍成功。
- 最终完整WebDAV观察/规划/单文件/整批/二进制/增量/CLI `webdav-delta-suite.tap`：**60/60、0 skip/0 fail**。新增覆盖选集精确性、稳定排序/manifest、逐文件真实回执、无变化不读取/不复用、基线完整性与同源/空选择配置、选择资源预检、首await后输入变异、后续412/取消/配方漂移、真实PDF及扫描分类、单调截止和清单上限。
- 全仓TypeScript退出0（`webdav-delta-types.log`），本批4文件ESLint退出0且无警告（`webdav-delta-lint.log`）。两位reviewer独立最终delta+完整CLI各21/21，静态复核旧full投影/资源/来源/权限边界无剩余发现；重叠子集不累加唯一用例数。
- 实际程序化configured delta使用合成两遍PROPFIND与注入的合成GET、真实T06准备，`webdav-delta-v1-receipt.json` completed：仅 `/kb/example.txt`（变化TXT42字节）、`/kb/native.pdf`（新增PDF593字节）两次GET，合计635字节/2块；未变化 `/kb/sub/` 不读，`/kb/gone.txt` 仅记录当前不可见。manifestDigest=`sha256:098f77be6c72e6d2cf7aa15d6af972d22af45a3dfac615c61d7e911fedf1fae5`，baselinePreparationVerified/queue/checkpoint false。`webdav-delta-smoke.log` 保存实际结果，没有访问实际WebDAV账号。
- 实际默认fixture命令以旧观察文件作previous，`webdav-delta-no-change.json`：0文件/0块/no-selected-files。实际原单文件与all命令产物 `webdav-delta-text-compat.json`、`webdav-delta-batch-compat.json` 的整个receipt分别与旧单文件、整批产物逐字段deepEqual；新增空基线delta.files与full.files又逐字段deepEqual，保留真实准备及来源身份。
- 全文档首跑 `webdav-delta-documents.tap`（并发2）：1205项、1132通过/72条件跳过/1失败。唯一失败为其他任务的向量缓存byte-capacity用例：使用真实时钟10ms TTL，当次用例耗时18.67ms，命中值已过期为undefined；该现象符合调度波动，未据此声称缓存实现有缺陷。独立重跑 `webdav-delta-cache-isolation.tap` 3/3通过，未修改该缓存或测试源码，首次结果保留。
- 同一完整文档集合以并发1复跑，`webdav-delta-documents-serial.tap`：**1205项、1133通过/72条件跳过/0失败**，进程退出0。保留前次短TTL用例的波动事实，不将条件跳过计作环境集成通过；共享工作区新增的其他任务测试按本次实际计数，未修改或回滚其源码。

[增量操作手册](../runbooks/webdav-connector-observation.md)与原路线图已同步。此片完成变化集的本地准备合同，没有人工金标、真实服务/生产容量或远端事务验收；持久source→document身份、ACL、T05提交及checkpoint恢复仍待后续，旧观察从未作为已提交基线自动推进。未提交、推送、部署、迁移数据库或启用生产同步。

## 2026-11-22 续批：S3 只读对象观察与变更计划

新增 `s3-connector.ts`、`plan-s3-sync.mjs` 和对应测试。沿原路线图P2补第三类入站源，限定AWS商业区域的普通无点bucket、固定非空prefix/region/expected bucket owner；使用真实官方SDK `ListObjectsV2`，不读取对象正文或版本历史。SDK `@aws-sdk/client-s3@3.1057.0` 已存在锁文件及本地缓存，本片经offline/ignore-scripts提升为精确直接依赖，只新增importer三行；既有saxes锁定版本复用，没有改动其他任务的依赖或安装脚本策略。

SDK负责SigV4与反序列化，自定义fetch handler在签名后再核验固定HTTPS host/GET根路径/精确列表query及owner头；禁redirect、retry和region回退。请求仅含Prefix、Delimiter=/、MaxKeys=20、EncodingType=url及opaque continuation token，不从响应跟随URL。响应在SDK解析前有界读取并验证UTF-8、标准S3 namespace、XML父子/叶节点/单例/必填及namespace-only属性；DTD/处理指令、未知元素、错误类型/压缩/长度、跨scope、重复key/token或矛盾分页失败。

两遍所建模属性完全相同才输出 `s3-observation/v1`：按key排序记录opaque ETag/size/lastModified和直系CommonPrefixes。key只URL解码一次并作为不透明S3 key保留，不把字面%2F、+或dot segment当下载地址处理。根prefix的零字节占位对象单列为prefixMarker，计划只标记prefixMarkerChanged，不伪装普通文档。每遍200直系成员+可选一个marker、最多20页；每页20项/512KiB/4096流片段，整个观察8MiB；SAX4000节点/8层/节点文本8KiB，单请求8秒/总30秒，含单调截止与取消/迟到body清理，不承诺同步CPU硬抢占。

`s3-sync-plan/v1` 验证完整旧观察及同source，比较added/changed/unchangedMetadata/noLongerVisible。ETag不是本地正文SHA，观察not-read；两遍同属性不证明原子快照或完整ACL视图，不可见不代表删除。来源绑定bucket/region/prefix/expected owner、reader、access key身份摘要及tenant/corpus，凭据不进入报告。权限未核验、dispatch/queue/checkpoint/production false保持。CLI默认合成fixture不读取源凭据环境，configured必须显式execute-read；mode/绝对路径/源环境首IO前捕获，previous限1MiB UTF-8常规观察或completed report，坏/跨来源previous在远端读取前拒绝。沿用wx/0600/fsync、失败null观察/计划及写入开始后不截断证据策略。

本线程存储证据：

- 模块缺失红例 `s3-observation-red.tap`、CLI缺失红例 `s3-observation-cli-red.tap` 均1个测试文件失败；首模块实现 `s3-observation-target.tap` 11/11。新wire编码例 `s3-query-wire-red.tap` 捕获URLSearchParams把签名空格变成+；改为与Smithy一致的RFC3986序列化，SDK仍负责生产签名。
- 复审发现SDK会宽松接受Name中的嵌套节点和根未知字段。`s3-xml-structure-red.tap` 明确复现；改为SAX父子白名单、scalar禁子、必填/单例及xmlns-only属性后关闭。测试允许常见StorageClass/ChecksumAlgorithm/ChecksumType，不无故扩展读取能力。
- 安全复审另发现SDK auto defaults可能在自定义fetch外探测IMDS。初探针把metadata-disabled设置为字符串false及沿用共享配置，造成假绿（`s3-sdk-defaults-red.tap`）；修正为缺失shared config文件、删除retry/execution/metadata-disabled变量后，`s3-sdk-defaults-red2.tap` 精确复现 **2次额外请求≠0**。所有原生http/https请求均在发出前拦截抛错，没有访问IMDS或AWS。修复显式固定 `defaultsMode=standard`、`retryMode=standard`；最终探针再拦截全局fetch，`s3-sdk-defaults-verified.tap` 为1/1、0额外请求，不能用初始假绿或fetch spy冒充离线证明。
- 最终模块+CLI `s3-observation-suite-final2.tap`：**20/20、0 skip/0 fail**。覆盖固定SDK签名请求/owner、opaque token、URL解码一次、marker、baseline源完整性、HTTP不重试/不跳转、XML及真实字节/片段/累计预算、成员/页数、单调deadline、输入快照、取消迟到body、实际loopback HTTP、CLI首次/unchanged和坏基线0读、fsync/partial-write失败证据及auto defaults网络tripwire。
- 签名测试用Node HMAC仅在测试内从实际wire URL query、SignedHeaders、日期/region/s3作用域重算canonical request和签名，与SDK值一致；包括空格、+、%、引号/星号/括号/叹号/~及opaque continuation token。真实loopback记录签名头、owner、固定GET路径/查询和两次完整扫描；它们不代替真实AWS服务端验签或账号接入。
- 仓库现有依赖安全套件 `s3-observation-dependency-security.tap`：**9/9**；此前锁文件供给链检查通过1046项，离线依赖提升完成。两位reviewer独立20/20及最终网络tripwire增量确认无剩余发现；同一集合不相加。最终4文件ESLint退出0无警告（`s3-observation-lint-final.log`）。
- 实际默认CLI `s3-fixture-v1-first.json` completed：一个对象+一个子prefix，plan.added=2；以其为previous的 `s3-fixture-v1-second.json` completed：added/changed/noLongerVisible=0，unchangedMetadata=2。两份完整observation逐字段deepEqual，digest=`sha256:42b8a7aaa9d6652f12e0aaf0b52c99ef7556dda7317a893ec28d1e6b684266f1`，not-read及queue/checkpoint/dispatch false保持。未读取真实账号；SDK模块类型提示保留。
- 固定SDK模式后的实际命令产物 `s3-fixture-v1-final.json` 再与首份完整observation逐字段deepEqual，digest保持。全仓TypeScript最终退出0（`s3-observation-types-final.log`）。全文档首跑 `s3-observation-documents.tap` 为1224项/1152通过/72条件跳过/0失败，但它在SDK默认模式修复前，不作为最终代码的替代验收；修复后 `s3-observation-documents-final.tap` 为 **1225项、1153通过/72条件跳过/0失败**，测试并发1、进程退出0。共享工作区其他任务测试按实际输出计数，跳过不作环境集成通过，未修改其代码。

[S3操作手册](../runbooks/s3-connector-observation.md)与原路线图已同步。本片只证明签名列表观察及受限变更计划工程合同，没有人工金标、真实AWS账号/服务验收、正文完整性或生产容量结论；S3正文准备、持久来源身份、ACL/T05及生命周期提交/恢复仍待后续。未提交、推送、部署、执行数据库迁移或启用生产同步。

## 2026-11-22 续批：S3 单对象条件读取与真实 T06 准备

新增 `captureS3ObjectSelection`、`readS3ObservedObject`、`s3-preparation.ts` 及 `prepare-s3-document.mjs`。完整观察需通过schema/digest且与配置同source，只允许已观察直系object；prefix、marker、未知/跨来源key、真实dot路径段、非TXT/Markdown/PDF/DOCX及超过2MiB源在GET前拒绝。key已在观察中解码，读取不再decode；SDK签名path必须等于完整key逐段RFC3986编码，保持字面%2F及特殊字符，防止URL规范化改变目标。

只执行一次GetObject，精确If-Match/ExpectedBucketOwner/host/path及GetObject query，禁Range/版本/其他条件/ChecksumMode/payer扩张，不重试、HEAD或旧正文回退。SDK build阶段加入identity encoding再签名；200、完全相同响应ETag、完整实际长度等于观察size、可选Content-Length一致、无压缩/partial/delete marker及严格MIME/UTF-8后才接受。404/412只记录源变化，不判删除。读取2MiB/4096片/8秒；先完整有界读原bytes，再以有界Node Readable交SDK反序列化，finally销毁内部stream/client，取消后的迟到body仍清理。

将列表及正文SDK配置抽入 `s3-read-client.ts`，保留standard defaults/retry、显式凭据/region/endpoint、maxAttempts1等前片安全控制；显式WHEN_REQUIRED且不请求ChecksumMode，避免环境默认值增加读取条件或权限要求，不宣称服务器checksum验证。原始bytes本地SHA后直接进入真实T06，builtin/30秒总截止/配方前后复核保持；PDF要求OCR时GET前UNSUPPORTED，扫描件通过真实解析返回OCR_REQUIRED，无Docling/OCR/Embedding或文本回退。

`s3-preparation/v1` 显式列出key、filename、ETag、原字节长度/SHA、源/观察/sourceBinding摘要和真实documentVersion/chunkHash/configurationDigest/sourceTextHash/块数/OCR状态，CLI不输出body/chunks/secret。binding绑定source+单对象观察属性+原字节SHA，其他成员变化不改变该对象binding；同正文ETag变化仍改变binding。LastModified是原观察值，未宣称GET头匹配；没有VersionId固定旧版本承诺，也没有与观察中不存在的旧SHA比较。原prefix观察仍not-read，知识库修订/权限未核验及queue/checkpoint/production false保持。

CLI默认42字节合成TXT与合成列表/GetObject，真实builtin准备但无外部网络/源env读取；configured必须显式execute-read、完整观察文件和key。模式/源环境/绝对路径/fetch首IO前固定；观察支持原对象或completed report，限1MiB UTF-8常规文件。沿用wx/0600/fsync、防覆盖、失败receipt=null及写入开始后不截断证据。

本线程存储证据：

- 模块缺失 `s3-preparation-red.tap`、CLI缺失 `s3-preparation-cli-red.tap` 均为1个测试文件失败。首模块+旧观察/CLI `s3-preparation-target.tap` 为28通过/1失败：304夹具错误地给Response附带body，构造器先拒绝，不能断言不存在body已cancel。修正为合法bodyless 304且验证明确拒绝，不放宽产品行为；`s3-preparation-target2.tap` 为29/29。
- 最终完整S3观察/正文准备/两个CLI `s3-preparation-suite-verified.tap`：**36/36、0 skip/0 fail**。包含SDK实际wire path/query/If-Match/owner的独立Node HMAC重算、literal%2F/特殊字符、真实PDF页码/偏移及DOCX/native T06 hash、扫描和损坏/unsafe ZIP、精准HTTP状态/元数据/原字节、无Content-Length Markdown、输入快照、配方漂移、晚取消/分片/单调deadline、来源binding及真实loopback一次GET。
- unsafe DOCX先通过 `assertSafeZipArchive` 断言高压缩比预算拒绝，再验适配器固定失败码，避免其他解析失败造成负例假绿。CLI覆盖actual subprocess fixture、configured一GET与env变异、坏输入0GET、412/null及fsync/partial失败、native PDF成功和scan OCR_REQUIRED/null。
- 新鲜子进程同时拦http/https request/get和全局fetch，在auto defaults、缺失shared config、任意SDK endpoint及环境checksum WHEN_SUPPORTED下，完整fixture仍成功、0隐式网络；旧列表tripwire同步保持通过。两位reviewer分别独立模块+旧CLI29/29、新CLI7/7并最终增量核对无剩余发现，不重复累加为独立测试数量。
- 全仓类型初次 `s3-preparation-types.log` 报格式字段推宽为string的TS7053；改为显式text/pdf/docx字面量联合，最终 `s3-preparation-types-verified.log` 退出0。六文件最终ESLint退出0且无警告（`s3-preparation-lint-verified.log`）。
- 全文档 `s3-preparation-documents.tap`：**1242项、1169通过/73条件跳过/0失败**，并发1、进程退出0。共享工作区其他任务新增测试按实际输出计数，跳过不算环境验收，未修改其源码。
- 实际默认CLI产物 `s3-document-text-v1-receipt.json` completed：42字节/1块，sourceByteHash=`sha256:c1f2906896efd95a8476d44fff6929d7c1fe394ba9483e3f7b3bb7cf2c12e6af`，chunkHash=`sha256:df2b380fdcc7677d198836d038e0fcdacd33cc161e120a0a861aaf292151b8d2`。程序化configured PDF演练使用合成观察/注入GET与真实T06，`s3-document-pdf-v1-receipt.json` completed：593字节/1块/1GET、OCR not-needed，sourceByteHash=`sha256:c6217c49da4a558be989851d1bdf3e338215128b2af938847c7eea8d44075ee0`，chunkHash=`sha256:fa585aaa12f2abd486371f25dcf805fd6514bf553da7669118898c96ffe95af3`；没有访问真实AWS账号。
- 实际旧观察命令产物 `s3-document-observation-compat.json` 与前片 `s3-fixture-v1-first.json` 的整个observation逐字段deepEqual，旧digest=`sha256:42b8a7aaa9d6652f12e0aaf0b52c99ef7556dda7317a893ec28d1e6b684266f1`保持，共享SDK抽取未改变原列表事实。

[单对象操作手册](../runbooks/s3-connector-observation.md)与原路线图已同步。没有人工金标、真实AWS服务端验签或检索质量/生产容量验收；批量/增量正文准备、持久来源→文档身份、ACL/T05及生命周期提交/恢复仍待后续。未提交、推送、部署、执行数据库迁移或启用生产同步。

## 2026-11-22 续批：S3 整份观察的批量准备

新增 `prepareS3Batch` 和 `--all`，在首次GET前通过共用 `captureS3ObjectSelections` 验证并固定完整对象选集、源配置/凭据、整份观察和格式。原single入口改为该选择器的单元素投影，保留原entry/filename/format与hash输入。只选完整观察中的全部object，不递归子prefix、不读取根marker，也不静默跳过不支持文件；空选集仍验证same-source和builtin设置。

预算为64对象、累计原件8MiB、实际分块10000、总60秒，保留单对象2MiB/4096片/8秒读取及30秒准备。所有格式/单体与聚合长度、PDF OCR执行策略在任何GET前预检，之后按key顺序串行复用真实If-Match GetObject/T06。每个异步步骤前后核验准备设置；超实际chunk配额后不再GET后续对象。源变化/扫描需OCR/配置漂移/取消/超限不返回成功部分清单，已发生的GET不被伪装为未发生，但没有持久发布状态需要回滚。

新 `s3-batch-preparation/v1` 保存有序objects真实回执、objectCount/sourceBytes/chunkCount、源/观察摘要、preparationRecipeDigest和manifestDigest。逐对象保留实际configurationDigest，不伪造统一配置；顶层recipe只绑定进程设置，不是KB修订。observedEntryCount不含root marker，unreadPrefixKeys和unreadPrefixMarkerKey明确表示未读；零对象为no-objects，有对象成功准备为objects-read-and-hashed，不升级原属性观察not-read或声称远端事务。知识库修订/权限未核验及queue/checkpoint/production false保持。

CLI all与key互斥，布尔类型严验；默认fixture仍为42字节TXT+子prefix。configured沿用显式读取、完整观察及首IO前mode/env/path/fetch捕获，失败typed null回执、wx/0600/fsync和写入开始后不重写策略保持。single与all均在SDK auto/checksum环境的新鲜子进程中拦原生HTTP及全局fetch，0隐式请求；不新增SDK或解析依赖。

本线程存储证据：

- `s3-batch-red.tap`：初始9项模块均因批量入口/完整选择器缺失失败。`s3-batch-cli-red.tap`：新增all模式及扩展网络tripwire的3项筛选均失败。首轮实现 `s3-batch-target.tap`：batch+完整prepare CLI **18/18**。
- 最终完整S3观察/单对象/批量/两个CLI `s3-batch-suite.tap`：**48/48、0 skip/0 fail**。包括混合TXT/Markdown/真实PDF/DOCX的逐对象完整receipt与single对照、全组选集/同源/大小/聚合字节/OCR0GET预验、首await后原始source/credentials/metadata/fetch突变、后续412/scan/取消/配方漂移、空集与prefix/marker不读取、duplicate key、monotonic deadline及canonical预算。
- chunk压力样本为32份240000字符TXT，实际源字节低于8MiB；先真实准备单对象校准块数，再精确验证 `floor(10000/单对象块数)+1` 次GET后BATCH_LIMIT且早于60秒，防止同码超时或无关早停假绿。
- 真实多页属性解析构造64长key对象+136长子prefix及一个根marker，验证200直系成员、64次GET、136未读prefix与未读marker，普通字符manifest低于256KiB。另用大量JSON需转义引号构造仍合法且canonical观察小于256KiB的200成员，完成64次GET后最终manifest超限，精确返回BATCH_LIMIT、不输出成功部分清单，未放宽canonical profile。
- configured all成功以有效同源观察执行1GET；65object有效排序/重算digest观察精确BATCH_LIMIT/0GET/null回执；后续第二对象412精确验证2GET和失败null，无private body泄露。模式在首IO固定及程序化all类型错误有独立断言，原参数负例仍拒绝delta/任意source/secret。两位reviewer独立相关18/18和28/28及最终增量静态核对无剩余发现，集合有重叠，不累加。
- 全仓TypeScript退出0（`s3-batch-types.log`），本批5文件ESLint退出0且无警告（`s3-batch-lint.log`）。
- 实际默认 `--all` CLI产物 `s3-batch-fixture-v1-receipt.json` completed：1对象/42字节/1块，未读kb/sub/，marker null；manifestDigest=`sha256:b506f2c0dd0f9bad6d62bc13b910c4e189cbd9c6a72c2e0b6992d35994c40392`。实际原single命令产物 `s3-batch-single-compat.json` 的整个receipt，以及新默认batch.objects[0]，均与前片 `s3-document-text-v1-receipt.json` 逐字段deepEqual，旧原字节/来源binding/T06 hash保持兼容。
- 实际程序化configured all使用合成两遍列表与注入GET、真实T06，`s3-batch-mixed-v1-receipt.json` completed：TXT42字节+PDF593字节=635字节/2对象/2块，仅GET kb/example.txt及kb/native.pdf，kb/sub/和kb/根marker明确unread；manifestDigest=`sha256:ed3ef9af88860c4e90347466537405be13087a930a58b3f809a22b28669ade51`。`s3-batch-smoke.log` 保存逐对象原SHA核对和完整旧receipt兼容结果，queue/checkpoint false，未访问实际AWS账号。
- 全文档 `s3-batch-documents.tap`：**1285项、1212通过/73条件跳过/0失败**，并发1、进程退出0。共享工作区其他任务新增测试以本次实际输出计数，跳过项不记为环境集成验收，未修改其源码。

[批量准备手册](../runbooks/s3-connector-observation.md)与原路线图已同步。没有人工金标、真实AWS/服务端验签、检索质量或生产容量验收；增量准备、持久来源身份、ACL/T05及生命周期提交恢复仍待后续，观察不作为已提交基线。未提交、推送、部署、执行数据库迁移或开启生产同步。

## 2026-11-24 续批：S3 同源观察增量准备

新增 `prepareS3Delta` 与 `--delta --previous`，复用完整观察校验和 `planS3Sync`，仅选择新增/属性变化object。previous必须完整、摘要有效、同source；缺失、null、准备回执或损坏/异源观察不回退全量。CLI delta/previous成对且与all/key互斥，mode/path/env/fetch在首IO固定，模块在首GET前固定两份观察及选集/source/凭据。full与delta复用同一准备执行器，保留原single和full输出。

`s3-delta-preparation/v1` 绑定source/current/baseline摘要与实际T06回执。addedKeys/changedKeys/unchangedMetadataKeys保留包括子prefix的完整属性分类，noLongerVisible仅是当前不可见；根marker独立记录变化且不GET。未变对象不校验格式/大小、不读、不复用；配方变化不自动重建未变对象，需要时显式all。baselinePreparationVerified false及unchangedDisposition not-prepared-or-reused避免把观察当成已准备/提交基线。contentVerification仅为selected-objects-read-and-hashed或no-selected-objects，原观察not-read及权限/KB修订未验证、queue/checkpoint/production false保持。

共享原有64对象/8MiB/10000实际块/60秒及逐对象限制、选中格式/累计长度/OCR首GET前预检、配方漂移和取消检查。空选集仍核验完整同源观察与builtin配方。合并两份合法观察可能超过canonical 256KiB，明确BATCH_LIMIT且不输出成功部分manifest，不放宽预算。wx/0600/fsync、失败null及写入开始后不重写证据保持。

本线程存储证据：

- `s3-delta-red.tap`：缺少增量模块入口时11/11失败；`s3-delta-cli-red.tap`：缺少delta参数支持时3/3失败。实现后 `s3-delta-target.tap`：模块+完整准备CLI **23/23**。
- 完整S3观察/单个/全量/增量与两个CLI `s3-delta-suite.tap`：**62/62、0 skip/0 fail**。新增11模块用例覆盖added/changed准确读取、仅size/lastModified变化也选择、完整metadata分类、两份输入/source/credentials/fetch突变、未变HTML/大件/scan零GET、选中格式/聚合预算/OCR0GET预验、后续412无部分成功、取消/配方漂移、真实native PDF、单调截止及双观察合并canonical超限。
- CLI新增3用例覆盖参数配对/类型/互斥，actual subprocess零变化delta、首IO模式/路径固定、configured精确1GET、无效基线0GET和412失败null。新鲜子进程同时拦http/https request/get和全局fetch，在SDK auto defaults/endpoint override/checksum环境下实际完成single/all/delta且0隐式请求。
- 全仓TypeScript与本批4文件ESLint均退出0（`s3-delta-types.log`、`s3-delta-lint.log`）。
- 两位reviewer分别独立完成模块+CLI **23/23**，并核验基线拒绝、来源/输入快照、shared预算、manifest边界及SDK零隐式网络合同，无剩余发现；重复测试不累加为独立用例数量。
- 全文档 `s3-delta-documents.tap`：**1304项、1231通过/73条件跳过/0失败**，并发1、进程退出0。共享工作区其他任务新增用例按实际输出计数；条件跳过不算真实环境集成验收，未修改其源码。
- `s3-delta-smoke.log`：实际程序化configured CLI使用合成两遍列表及注入GET、真实T06，只GET变化kb/example.txt和新增kb/native.pdf，**2对象/635字节/2块**。属性未变kb/same.txt、kb/sub/、当前不可见kb/gone.txt及kb/根marker不读，markerChanged false；原字节SHA逐项核对。`s3-delta-mixed-v1-receipt.json` manifestDigest=`sha256:aafc1786744766f432b992d519f6a79463c1af2718137b1cad5340bc4ee94abd`。
- 实际默认fixture delta与先前完整观察比较，`s3-delta-fixture-v1-receipt.json` 为0对象/0字节/0块、no-selected-objects，manifestDigest=`sha256:9478c7192dc410d603b905ca072897de5c420fd0abd3aa42aea5036a2975bdb2`。实际原single与all产物 `s3-delta-single-compat.json`、`s3-delta-batch-compat.json` 的**整个receipt**分别与前片single、full逐字段deepEqual，旧hash/manifest均保持。

[增量准备手册](../runbooks/s3-connector-observation.md)与原路线图已同步。当前证据限本地工程合同与合成数据，没有人工金标、真实AWS账号/服务端验签、检索质量或生产容量验收。持久来源身份、ACL/T05及生命周期提交恢复仍待后续。此S3增量批次未提交、推送、部署、执行数据库迁移或开启生产同步；此前0038恢复及已运行的本地服务不在本批修改范围。

## 2026-11-25 续批：三类连接器的稳定来源文档身份清单

新增 `createConnectorDocumentIdentities` 和仅文件输入的 `plan-connector-identities.mjs`，作为持久来源映射/T05接入的前置合同。三类连接器仅导出现有完整观察校验器；原观察、计划和准备格式保持。模块先canonical编码并复制有界普通JSON，拒绝Proxy/getter，再复用原schema/摘要/范围校验。

`sourceIdentityDigest` 绑定provider、tenant/corpus、connectorId、origin与远端命名空间；Confluence加入spaceId，WebDAV加入collectionPath，S3加入bucket/region/prefix/expected owner。`logicalDocumentId=connector:<SHA>` 再绑定各自pageId/href/原始key。正文属性、标题/版本、reader/principal变化保持逻辑ID；完整 `observedSourceDigest`、逐项 `observedMetadataDigest` 与整份 `observationDigest` 分别保留当前来源、属性和观察证据。原同源增量检查仍拒绝读取身份变化，不据逻辑ID假定跨账号资源或权限相同。

新 `connector-document-identities/v1` 清单只列sourceKey和摘要，排除容器与根marker，支持空观察；不输出title/body/principal或凭据。S3 key不做URL解码、路径折叠或Unicode归一化。清单为mappingStatus unbound、persistenceVerified false及content not-read，其他知识库修订/权限/派发/checkpoint/production标志保持未验证或false。当前T05仍要求upload:<UUID>，逻辑来源业务键尚未绑定实际数据库文档。

CLI接受原观察或相同类型completed sync报告，固定输入/输出绝对路径后才进行IO；1MiB常规文件/严格UTF8读取和canonical 256KiB限制，wx/0600/fsync与失败null、不覆写partial证据保持。没有源端读取、环境文件加载、凭据获取或新增数据库能力。

本线程存储证据：

- 模块缺失 `connector-identities-red.tap`、CLI缺失 `connector-identities-cli-red.tap` 各为1个测试文件失败。首模块9/9，模块+CLI15/15；加入S3 namespace及伪造授权状态负例后，新合同16/16。
- 最终新合同与三类既有观察/计划CLI `connector-identities-suite.tap`：**73/73、0 skip/0 fail**。覆盖内容及读取身份变化稳定、scope/connector/远端namespace隔离、特殊S3 key、200长key、容器/marker排除、空观察、重复/损坏/伪造已授权状态、getter/proxy不执行、raw与completed报告、options首IO后变异、取消/防覆盖和partial/fsync失败。
- 新鲜子进程在模块导入前拦截http/https request/get、global fetch及AWS秘密凭据/Confluence token/WebDAV密码属性读取，实际完成S3身份CLI且0调用。输入只有已有观察；没有读取真实源账号。
- 全仓TypeScript和本批7文件ESLint退出0（`connector-identities-types.log`、`connector-identities-lint.log`）；两位reviewer分别独立新合同16/16并确认无剩余发现，重复集合不累加。
- 全文档 `connector-identities-documents.tap`：**1320项、1247通过/73条件跳过/0失败**，并发1、进程退出0；条件跳过不算真实环境集成验收，未更改共享工作区其他任务的源码。
- `connector-identities-smoke.log`：实际执行三类既有默认观察CLI及身份CLI，Confluence 2页、WebDAV 1文件、S3 1对象。再更改合成正文属性及reader/principal，三类全部逻辑ID逐项一致，来源/属性证据摘要及manifest改变，queue/checkpoint false。新S3整份observation与此前`s3-fixture-v1-first.json`逐字段deepEqual。
- 合成基线清单：`connector-identities-confluence-v1.json` manifest=`sha256:de0bc81b094f2461c630a99ca108181c69a7ffda26c5b2a4d29fceefc7d56d59`；WebDAV=`sha256:ad5da07e00776c63a36ac4432d24f39609f843e154e6804f956b04112146a053`；S3=`sha256:309b83d2015a05e70e9bd6951a9f4c505888057221288c09c71f71a6ce67f674`。各自v2文件保留属性/读取身份变化后的清单供完整性核对。

[身份清单手册](../runbooks/connector-document-identities.md)与原路线图已同步。下一步仍是持久来源→实际文档绑定、当前actor/知识库配置/ACL、T05幂等交接及未知提交恢复；本轮不把身份清单当作提交记录。没有人工金标、真实账号、检索质量或生产容量验收；未提交、推送、执行数据库迁移或启用生产同步。

## 2026-11-25 续批：连接器与已接受 T05 任务的绑定预检

新增 `prepareConnectorIngestionBinding` 与 PostgreSQL 依赖组合工厂。核验当前服务端actor/ingest权限及scope后才查询任务，核对任务actor/access mode/凭据/request UUID/upload文档ID/状态、实际原件SHA与长度、S3/WebDAV观察长度及当前知识库配置身份，最后按任务原提交角色再次鉴权。字段、原件、服务端上下文和任务快照在相应异步依赖前固定。

输出是待持久化的candidate，transactionRecheckRequired true、sourceAclMapping unverified及持久化/派发/checkpoint/production false。它只证明caller bytes与已接受upload相同，不证明远端条件读取或Confluence ADF投影绑定。当前配置/任务读取不是事务锁；正式持久绑定和T05派发仍需事务内重新校验、CAS与未知提交恢复。未新增表、迁移、HTTP接口或实际写入映射。

本线程存储证据：

- `connector-binding-red.tap` 为模块缺失时的测试文件失败；首批7/7通过。补三类观察、凭据/mode/configDigest/fingerprint/job.role及资源输入回归后，`connector-binding-verified.tap` **59/59、0跳过/0失败**（含既有身份、授权、上传和Worker合同）。
- 静态审查发现重复读取sourceBytes getter可绕过容量准入，已改为data descriptor固定字段、拒Proxy/accessor及TypedArray原生length/buffer/offset读取；新增getter/Proxy触发0次、伪造byteLength不执行的回归。类型审查发现fail箭头函数未收窄null/undefined，已改为never返回的function声明。
- 最终全仓TypeScript与定向ESLint尝试未执行：自动审批服务返回403 Forbidden，明确表示审批检查未能完成，并非判定命令不安全。没有通过其他执行路径绕过；这两项仍待服务恢复后补跑。未将较早版本的检查当作最终通过证据。

[操作手册](../runbooks/connector-document-identities.md)已补入绑定预检。证据限依赖注入工程合同；未对真实数据库执行本轮预检或持久绑定，没有人工金标/源账号/生产容量验收。未提交、推送或修改现有迁移。

## 2026-11-30 续批：绑定预检最终检查与真实 PostgreSQL 验收

自动审批恢复后，先核对当前落盘版本，保留其他任务对错误分类、Proxy和信号处理的后续改进。`connector-binding-resume-suite.tap` 为 **63/63、0失败/跳过**；此前未完成的全仓TypeScript和两文件ESLint均退出0（`connector-binding-resume-types.log`、`connector-binding-resume-lint.log`），关闭11月25日遗留的检查阻塞。

新增 `scripts/tests/connector-binding.integration.test.mjs`，复用已有临时无卷PG夹具，仅使用其随机scope、回环随机端口和内存凭据。真实应用角色核验current_user后调用实际任务store及预检工厂；接受/重复提交返回同任务，重复预检候选完全一致，任务整行及任务/原件/发布队列计数不变。实际撤销成员资格后拒绝，恢复后候选一致；取消任务、外部actor、原件字节不符和活动配置漂移均明确拒绝。

首尝试因Docker引擎未启动而未进入数据库阶段，启动本地Desktop后完成测试。早期两轮配置漂移夹具分别违反候选TopK关联约束和提示词执行白名单，均被产品校验正确拒绝；最终使用contextTokenBudget的合法变更，在写入前显式核验可执行性和索引兼容性，并确认新配置摘要改变，没有放宽schema或执行门禁。

- `connector-binding-pg-final.tap`：**1/1真实PG集成通过、0跳过/失败**，进程退出0。该单项包含全部实库断言，不与63项单元/合同重复累加。
- `.codex-tmp/t08-provider-dispatch-drill-fb890b43311f60d8.json`：profile=`connector-binding-pg/v1`、status=passed，9项verified全true；providerCalls/modelCalls均0。检查确认临时容器不存在，临时postgres.env已删除。
- 新集成文件最终ESLint退出0（`connector-binding-pg-final-lint.log`）；两位reviewer确认隔离、受限角色、实际SQL调用和清理范围无阻断。默认未显式启用时不启动容器。

`test:connector-binding` 已包含默认跳过的实库用例，新增 `test:connector-binding:postgres` 专用入口；[手册](../runbooks/connector-document-identities.md)已同步。当前仍只交付绑定预检候选，没有持久映射写入或T05派发；没有真实源端ACL/人工金标/生产容量结论。本轮未连接主数据库、修改旧迁移、提交或推送。
