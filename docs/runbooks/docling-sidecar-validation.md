# Docling sidecar 的隔离运行与合成验收

本轮补齐 RAGFlow 对比计划 P0 的真实 sidecar 验收。使用公开官方 CPU 镜像内置模型和两份仓库合成 PDF，不需要业务语料或人工金标。运行器不启动业务应用，不连接 PostgreSQL、Milvus、Elasticsearch、付费模型或真实文档；不会修改现有解析器设置。

## 已验证版本与模型身份

- Docling Serve API 版本：1.32.0，linux/amd64 CPU。
- 镜像：`quay.io/docling-project/docling-serve-cpu@sha256:56f12f30f672272a557beb191be6855ba76478e91bac94e8cdedd52d2c8d9da2`。
- 独立 Node 测试客户端：`node@sha256:be23f54a88d34e8824c741b19b91064094f92c1c97b194144bfc8b50d67258e2`，本地镜像 Node 24。应用工作树的类型/回归检查仍使用宿主 Node 22.22.0。
- 模型位于镜像的 `/opt/app-root/src/.cache/docling/models`。本轮实际日志确认 RapidOCR 使用镜像内 ONNX 模型，版面/表格模型从相同 artifacts 目录加载，运行时没有下载模型。

CPU 镜像本地展开约 7.6 GB；拉取是首次准备步骤，不能混入转换时延。记录这些身份用于复现，不代表完成生产镜像安全评审或批准上线。

官方参考：[CPU 镜像和 v1 API](https://github.com/docling-project/docling-serve/tree/v1.32.0)、[固定版本模型目录与加载方式](https://github.com/docling-project/docling-serve/blob/v1.32.0/docs/models.md)、[固定版本 Containerfile](https://github.com/docling-project/docling-serve/blob/v1.32.0/Containerfile)。

## 复现命令

要求 Docker 可用、工作区现有 Node/esbuild 依赖已安装；不需要新增 Python 依赖。先显式拉取镜像，再运行：

```powershell
$env:RAG_DOCLING_IMAGE = 'quay.io/docling-project/docling-serve-cpu@sha256:56f12f30f672272a557beb191be6855ba76478e91bac94e8cdedd52d2c8d9da2'
docker pull $env:RAG_DOCLING_IMAGE
docker pull node@sha256:be23f54a88d34e8824c741b19b91064094f92c1c97b194144bfc8b50d67258e2
pnpm test:docling-sidecar
```

运行器拒绝浮动 tag、其他镜像仓库和没有本地 RepoDigests 身份的镜像，不自动拉取镜像。它读取并校验 `docker-compose.docling.yml` 解析后的环境和资源设置，然后创建带随机 UUID 标签的专属 internal 网络、sidecar 和 Node 客户端。

当前 Docker 环境中，internal 网络的宿主端口发布得到空绑定。运行器因此使用 Node 客户端共享 sidecar 的网络命名空间，通过容器内 `127.0.0.1:5001` 做真实 HTTP 请求。两个容器均无宿主挂载、无发布端口，根文件系统只读；夹具和打包后的测试代码通过 stdin 传给客户端，仅写入其 `/tmp`。这不依赖从宿主绕过 internal 网络。

sidecar 限制为 8GiB、2 CPU、256 PID、单 worker、单次一个文件、2MiB 文件上限、1000 页和 30 秒文档超时，关闭远程服务/模型下载；客户端另限 512MiB、1 CPU、64 PID。启动最多等待 180 秒，测试另有截止。清理仅按本次确切 ID、随机名称/标签、镜像身份和挂载条件核验后执行，客户端先于 sidecar 删除，再核验网络为空后移除。读取诊断日志失败不会阻止清理；身份异常会明确失败，不能使用全局 prune。

## 验收覆盖与界限

`src/lib/documents/fixtures/docling-smoke/manifest.json` 记录两份合成夹具的 SHA-256：

- layout.pdf：单页文本、标题、三行两列表格、已知坐标处的标记文本；已渲染人工检查布局。
- scan.pdf：单页纯栅格图，PDF 文本层长度为零；OCR 标记为 SCANNED ALPHA 7319。生成时检查过栅格清晰度，不含客户资料。

真实 sidecar 验收 7/7（含父测试），覆盖：

1. 文本、表格、页尺寸、bbox 与规范化 source offsets 可回读。
2. 两次独立 HTTP 解析，在 general/heading/table-row/page/one 五种模式下得到相同配置、分块与 hash。
3. 原生引用坐标投影落在合成 PDF 标记的已知页面区域，坐标无越界；精度仍为块级。
4. 扫描件关闭 OCR 时明确 DOCUMENT_OCR_REQUIRED；打开 OCR 后真实读取标记，并保持 ocrState=requested。
5. 损坏 PDF 明确拒绝，预先取消的请求不产生成功文档。

单独接入已运行的回环 sidecar，可设置 RAG_DOCLING_TEST_ENDPOINT 与 RAG_DOCLING_TEST_REVISION 后运行 `node --test src/lib/documents/docling-sidecar.integration.test.mjs`。普通 `pnpm test:documents` 未设置 endpoint 时会明确跳过真实 sidecar 测试，但始终运行运行器的身份和清理单测；跳过不能作为真实运行通过的证据。

首轮 sidecar 合同不是预览/异步入库/发布/Embedding 的全链路验收，也不包含真实扫描件、中文 OCR、复杂跨页表格、检索 Recall/MRR、质量对照或商业容量测试。后续已补齐 [知识库显式 Docling OCR](docling-knowledge-ocr.md)，其预览与实际 Worker 准备有真实扫描夹具验证；默认仍关闭，builtin 和 legacy 全局开关路径仍不支持，真实 Embedding、数据库交接及索引发布不在该测试内。

## 部署模板变化

`docker-compose.docling.yml` 不再使用 RAG_DOCLING_MODELS_DIR 挂载外部 `.cache`。模型必须预装在固定摘要的镜像中；修改模型须构建新的镜像和 parser revision，使权重与解析器身份一起固定。模板改为只读 root、`/tmp` tmpfs、离线模型加载、明确文件/请求数量上限，并移除 internal 网络下不可靠的宿主端口声明。

部署时，应用的预览进程与异步 ingestion worker 必须显式加入同一个 parser 网络，并设置 `RAG_DOCLING_URL=http://docling:5001`、匹配的 RAG_DOCLING_REVISION；知识库冻结配置还须通过既有激活、重建与发布 gate。主应用通常还需要原有 default 网络，不应把模型服务或数据库迁移凭据注入 sidecar。宿主直接运行的 Next 服务不能假定可访问此 internal-only 模板；应另行设计受控连接方式。本轮没有变更业务应用的网络或环境，也没有常驻运行 sidecar。
