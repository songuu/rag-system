# 文档解析、切分与预览（T06）

本手册描述统一发布流程。上传 202 仅表示原件和任务已持久化；预览成功与 Worker 准备完成均不等于已发布或可检索。

## 配置及执行

通过知识库配置草稿配置 `ingestion.preprocessing`、`ingestion.chunking`，使用现有 CAS 激活接口。只有显式无 active 配置时才使用 legacy 服务端设置；读取配置失败不回退。改变预处理、切分参数或父子配方属于索引输入变化，现有资料仍要求验证重建，T06 没有绕过 T08 的激活限制。

以下是配置中的片段，须合并到完整草稿，不能当完整配置直接提交：

```json
{
  "preprocessing": { "normalizeWhitespace": true, "removeUrls": true, "removeEmails": true },
  "chunking": {
    "mode": "parent-child", "sizeChars": 500, "overlapChars": 50,
    "separators": ["\n\n", "\n", "。", " ", ""],
    "parentChild": { "childSizeChars": 100, "childOverlapChars": 10 }
  }
}
```

- 模式包括 general、heading、table-row、page、one、parent-child。heading/page 以真实解析结构划界；TXT 不虚构标题或页码，DOCX 不推断物理页码。one 仍受单块字节预算限制。
- sizeChars 是父块/普通块的 UTF-16 字符预算，范围 100–4000；overlapChars 不超过一半。子块 16–父块大小，重叠不超过子块一半。没有 child 配方的旧 parent-child 草稿可读取，不能激活。
- 分隔符唯一、最多 32 个、每个最多 256 字符；始终补末尾空字符串作为字符级兜底。代理对边界可延长一个 UTF-16 单元，避免切断 emoji。
- 清洗先于切分，URL/email 替换成空格；空白规范化保留换行、段落、分页。标题、表头以及 title/author/url/subject/description/keywords/sheets 文字元数据同步清洗。父子模式仅用子文本做 Embedding，ES/回答/引用正文为父块；同父命中只保留排序第一条，不保证补足 topK。

## 预览与来源定位

`POST /api/knowledge-bases/{corpusId}/preview` 与兼容的 `/api/documents/publications/preview` 共用 handler。需要 ingest 权限，Cookie 写入需要 Origin/CSRF；路径、查询和授权知识库不能冲突。鉴权与配置检查在读取正文之前。正文空闲上限 5 秒，正文读取和解析共享 30 秒总预算；响应 no-store。预览不调用嵌入模型，不写库、不写索引。

同步预览上限 2MiB，较大的原件仍通过 T05 raw 异步接收（50MiB）处理。两者共享 `preparePublicationDocument`；提交 expectedChunkHash 可在 Worker 中拒绝与所见预览不同的准备结果。该哈希绑定正文、Embedding 文本、配方、页/标题/区域及父子范围，不绑定临时身份或 createdAt。

- sourceTextHash 为未清洗的 canonical parsed text 摘要；processedTextHash 为清洗后摘要。它们与原文件二进制摘要不混用。
- PDF 文档版本使用原 PDF 字节；内置非 PDF 沿用原 canonical 文本身份；Docling 使用原上传字节。清洗不改变该身份。
- startOffset/endOffset 始终是原 canonical 文本的 UTF-16 范围。启用清洗时，sourceMap 使用数值映射将清洗文本投影回原文，并携带双摘要、长度、配方摘要；metadata 不携带原文副本。
- 发布准备对每块重新验证原文与映射。客户端做有界结构校验；PDF 引用选区先验证不可变块及 map 绑定，再投影。坏映射保留已验证文本，关闭页图，不猜测高亮。
- 原件、来源文件名、作用域和版本标识属于身份数据，保留。文本清洗不是全局 PII 脱敏；有权限的原件页图仍可能包含被正文清洗掉的字符。

## 格式、OCR 与限制

已使用实际 TXT、Markdown、JSON、DOCX、XLSX、CSV、文本 PDF 和扫描件 fixture 验证。PDF 保留空页顺序；Excel/CSV 保留 sheet、行、表头。超出行/列/文本/块预算明确失败，不静默截断。标题最多 4096 UTF-16 字符、32 层。

扫描 PDF 没有可用文字返回 422 DOCUMENT_OCR_REQUIRED、ocrState=required。统一流程未启用 OCR；请求未受控 OCR 返回 DOCUMENT_OCR_UNSUPPORTED。Docling 默认 do_ocr=false；not-requested 或 requested 不是已完成 OCR 的证明。本轮未运行真实 Docling 服务或 OCR 质量验收。

常见错误：DOCUMENT_SOURCE_INVALID、DOCUMENT_BUDGET_EXCEEDED、SOURCE_PREPROCESSING_EMPTY/BUDGET、SOURCE_PROJECTION_INVALID 为永久失败；DOCUMENT_PARSER_UNAVAILABLE 为可重试。取消/超时返回固定公共消息，不返回解析器原始错误内容。

主要预算：canonical 文本 200 万 UTF-16 字符、1000 块、单块 65000 UTF-8 字节；全局映射 65536 段、每块 4096 段；PDF 1000 页；表格 50 sheets/250000 cells/每 sheet 至多 10000 行，另受总文本与解析块预算约束。Docling 原件 2MiB、响应 8MiB、网络 30 秒，不因异步接收扩大到 50MiB。最终向量 8MiB、chunk payload 总 12MiB，并逐块遵循 canonical serializer 的 256KiB 预算，均在嵌入调用前预检。

语义检索后端没有父契约元数据时，仅为排序中重复正文按受信发布视图回读不可变块；顺序至多 50 次，逐次授权/摘要校验并在末尾复核视图。此路径存在额外数据库读取，不作为容量达标证据，由 T08 布局工作继续优化。

## 无分隔符文本的兼容快路径

2026-11-20 为普通分块和来源对齐分块共用 `separator-free-chunking.ts`。当安装的 `@langchain/textsplitters` 恰为1.0.1、文本不包含空白或任何代理码元、所有非空分隔符均不匹配且最后一个分隔符为字符回退时，直接按同样的 UTF-16 长度和 overlap 切窗。这样避免先把长文本拆成逐字符数组，再逐项await/合并；默认准备仍经过原有来源、块数、内容字节和容量验证。

分隔符匹配、空白、emoji/孤立代理码元或不支持的配方都由原库处理；依赖版本改变时自动关闭该快路径，升级后需重新核验等价性。原文对齐、ID、配置指纹及chunk hash保持兼容，不增加新的知识库开关，不要求为本次等价优化重建索引。

本机合成小样本的顺序对照使用真实 `preparePublicationDocument`，每类2次预热、9次测量，导入与启动不计入耗时；基线在同一源码中让helper返回undefined以强制原库。四类样本的文档版本、chunk ID、内容、元数据（仅排除非身份时间戳createdAt）及准备摘要一致。

| 样本 | 原库中位耗时 | 快路径中位耗时 |
| --- | --- | --- |
| 50000字符无分隔符ASCII | 19.21ms | 5.64ms |
| 50000字符无分隔符中文 | 23.18ms | 7.36ms |
| 带标点和换行的段落（原库回退） | 6.48ms | 6.63ms |
| 含emoji文本（原库回退） | 25.36ms | 23.13ms |

结果受JIT、GC及系统负载影响，不是生产SLA、OCR耗时、峰值内存或50MiB入库容量验收。没有变更分隔符语义、解析器或人工金标质量结论。差分测试直接对照安装版本，覆盖窗口端点、零/半窗口重叠、中文、自定义分隔符、空白和跨边界代理对；固定准备hash回归验证实际调用路径。

## 本地验证

`pnpm test:documents` 包含引擎、HTTP 和知识库 preview route；`pnpm test:ingestion`、`pnpm test:knowledge-config`、`pnpm test:rag-citations` 覆盖集成边界。完整仓库仍需 pnpm test、tsc、lint、build/postbuild。需要真实 PostgreSQL 的测试只允许显式隔离 loopback 测试数据库及 mutation flag；全局 claim 队列测试必须各用独立数据库。
