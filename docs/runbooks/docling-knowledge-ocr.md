# 按知识库显式启用 Docling OCR

Docling OCR 已接入统一发布的知识库配置、分块预览和异步 Worker 准备。默认仍为 `ocrEnabled=false`，本轮没有写入业务知识库或修改部署环境配置。启用仅对 Docling 有效；builtin PDF OCR 与 legacy Docling 的全局开关路径仍显式拒绝。

## 配置与生效边界

先按 [sidecar 手册](docling-sidecar-validation.md)准备固定摘要、内置模型的离线 Docling 服务。预览进程和 ingestion worker 均须能访问相同 RAG_DOCLING_URL，并配置相同的 RAG_DOCLING_REVISION。实际验证版本及摘要见该手册。

通过现有知识库管理接口读取完整配置，保留其他字段，将 ingestion 中以下三项保存为新草稿；这是配置片段，不能作为完整配置请求直接提交：

```json
{
  "parser": "docling",
  "parserRevision": "sha256:56f12f30f672272a557beb191be6855ba76478e91bac94e8cdedd52d2c8d9da2",
  "ocrEnabled": true
}
```

保存/激活继续使用原有管理权限、浏览器 CSRF、CAS 与服务端可用性检查。Docling 的 OCR 值来自冻结的知识库配置，不需要修改旧的 PDF_PARSE_OCR_ENABLED；上传、预览或问答请求不能通过额外 ocrEnabled/ingestion 参数覆盖配置。首次在空知识库激活可执行；已有 active 配置的启用或关闭都会改变索引指纹，必须走重建流程。不能直接修改数据库指针或把它当作仅查询过滤变更。

异步任务保留受理时的完整配置及摘要。旧任务的配置检查、当前授权与最终交接 fence 均保留；OCR 设置不能在准备途中被新草稿替换。worker 和预览都使用 preparePublicationDocument，将同一个布尔值发送给 sidecar 的 do_ocr。

## Hash 与来源状态

OCR 启用会进入新的准备 recipe 摘要。即使 OCR 和数字文本提取返回相同正文，配置摘要与 chunkHash 仍不同；关闭 OCR 的历史准备摘要和默认 TXT 分块 ID 保持原合同。预览确认继续提交 expectedChunkHash；旧值会在实际 Embedding 调用前被拒绝。

原文件内容版本仍由原始 PDF 字节决定。OCR 结果有独立的源文本摘要、页尺寸、块坐标和来源偏移；每个启用 OCR 的分块 metadata 记录 `ocrState=requested`，进入不可变资产的 canonical metadata 与摘要。该状态只表示请求执行 OCR，不代表准确率、人工审核或 verified。普通 TXT 不会因 PDF 全局开关而被标记为已请求 OCR。

## 错误

| 情况 | 应用错误 | 状态 |
| --- | --- | --- |
| 扫描 PDF 未启用 OCR，缺少可用文本 | DOCUMENT_OCR_REQUIRED，422 | required |
| 已请求 OCR，但 sidecar 成功转换仍没有可用文本 | DOCUMENT_OCR_NO_TEXT，422，不自动重试 | requested |
| builtin PDF 或 legacy Docling 尝试从旧全局开关启用 | DOCUMENT_OCR_UNSUPPORTED，422 | unsupported |
| sidecar 连接失败、服务异常或超时 | DOCUMENT_PARSER_UNAVAILABLE，503 | 使用既有有界重试策略 |
| OCR/解析结果与确认的预览不一致 | PUBLICATION_PREVIEW_CHANGED | Embedding 调用前拒绝；异步任务永久失败 |

表中 HTTP 状态用于同步预览/准备错误；异步任务在 job.errorCode 记录相应错误，不会把已经返回的上传202改写成422或409。同步确认入口的旧预览拒绝为409。部分转换、损坏来源、错误坐标及其他无法验证的输出仍失败，不回退为另一种解析器，也不发布空文档。具体错误返回继续经过现有脱敏边界。

## 验收方法与限制

`pnpm test:documents` 覆盖配置启停、hash、来源状态、实际 Worker 资产构建、旧预览拒绝、请求参数拒绝及 OCR 空结果错误；真实侧车用例未提供运行环境时明确跳过。

`pnpm test:docling-sidecar` 保留原隔离 Node 原生 HTTP 的文本/表格/坐标/OCR 测试，并增加宿主侧真实准备测试。由于 sidecar 无宿主端口，后者仅用 docker exec 内的固定 Python HTTP 转发桥传递 multipart，目标固定为容器内 127.0.0.1:5001；预览、准备、来源校验和资产构建使用实际代码，Embedding 使用夹具。运行前核对确切容器 ID、UUID 标签、固定镜像、只读根文件系统和无宿主端口；不连接业务数据库、真实 Embedding 服务或业务语料。

真实扫描件验证了预览、实际 prepareIngestionPublication、持久元数据和原件身份相同；不是上传202→真实租约/数据库交接→真实 Embedding→索引发布的全链路验收。本轮没有运行完整生产 standalone build、生产迁移或部署。真实中文/复杂扫描的准确率、Recall/MRR 和商业容量仍等待对应语料与验收；合成标记不能代替人工金标。
