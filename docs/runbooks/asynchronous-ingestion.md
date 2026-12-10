# 异步文档入库

T05 将接收与准备分开：Web 接收原件并持久化任务后返回 202；独立 ingestion Worker 解析、切分和 Embedding，再原子交给既有发布队列。`prepared` 只表示完成准备，实际可检索仍以发布结果和当前授权为准。

## 启动

先按正常迁移流程审查并应用 `0030_ingestion_jobs.sql`，重新授予应用角色权限。Web 与 ingestion Worker 使用相同的解析器、模型和知识库配置，以及受限的应用数据库身份；ingestion Worker 不需要 Elasticsearch/Milvus 管理员或 trusted publisher 身份。

Web 接收仍要求 `RAG_UNIFIED_PUBLICATION_MODE=active` 和 `RAG_UNIFIED_PUBLICATION_ACCEPT_REQUESTS=true`。Worker 另外要求 `RAG_INGESTION_WORKER_ENABLED=true`，默认只处理一次：

```powershell
$env:RAG_INGESTION_WORKER_ENABLED = 'true'
pnpm ingestion:worker:local --once
pnpm ingestion:worker:local --watch
```

`ingestion:worker:local` 读取现有 `.env.local`；已有环境变量的独立进程使用 `pnpm ingestion:worker --watch`。不要把环境文件复制到浏览器、日志或发布静态资源。当前命令从源码服务运行，不随 Web standalone 自动启动；独立进程编排与健康检查由后续 T14 承接。

既有 publisher 需要单独运行并完成其权限及后端配置。不要给 ingestion Worker 增加直接发布、seal 或后端管理权限来绕过它。启动前会检查 schema 与 queue 应用权限；未知领取或交接结果会使当前 Worker 命令退出，供操作员核对。

## 接口

`POST /api/documents/publications` 接收原始文件 body。浏览器使用现有 CSRF 传输封装直接发送 File/Blob，API 凭据使用既有 scoped 认证。元数据为：

| Header | 含义 |
| --- | --- |
| `x-rag-request-id` | 调用方预先保存的 UUID；服务端规范化为小写 |
| `x-rag-filename` | `encodeURIComponent(filename)`，支持中文文件名 |
| `Content-Type` | 原文件 MIME，未知时为 `application/octet-stream` |
| `x-rag-expected-chunk-hash` | 可选，已确认的小文件预览 hash |

原始 JSON 文件也采用这些 header 区分文件 body 与旧 JSON envelope。旧 `{requestId,filename,contentType,contentBase64,expectedChunkHash?}` 仍兼容，但只接受 2MiB 内的文件，且同样转为异步准备。

原文件最大 50MiB，服务端实际累计字节并校验可选 Content-Length，不信任客户端声明的大小。空文件、提前 EOF 和长度不符不会创建任务；超限返回 413。读取总预算为 120 秒、单次空闲 15 秒；持久化采用最多 200 个 256KiB 块。接收事务在流结束后才获取短配置锁，确认 COMMIT 后返回：

```json
{"success":true,"status":"accepted","requestId":"0cf8563a-d5cd-48ed-b8b5-073ad9fbc83d","documentId":"upload:0cf8563a-d5cd-48ed-b8b5-073ad9fbc83d","ingestionState":"queued","replayed":false}
```

幂等范围为知识库与请求 UUID。原件摘要、文件元数据、预览前提及提交身份绑定相同才返回原任务；有差异返回 409，不修改原任务。成功重放保留原配置快照，不因配置变化建立第二份任务。历史发布请求仍可按原 ID 查询；无法证明相同输入时不会把旧请求重新发布。

使用原接口 `GET /api/documents/publications?requestId=...&documentId=...` 轮询：

| ingestionState | 语义 |
| --- | --- |
| `queued` | 等待准备或有界退避重试 |
| `running` | 某个有效租约正在准备 |
| `prepared` | 已交给发布队列；此时不能声明已发布 |
| `failed` | 永久失败或最多 3 次尝试耗尽；响应仅含安全错误码 |
| `cancelled` | 交接前取消，旧租约无法继续交接 |

只有发布状态同时满足 `currentlyActive=true` 与 `attemptState=published` 才显示已发布。没有观测到记录时返回 unknown，不能据此断言从未提交成功。

交接前取消使用 `POST /api/documents/publications?action=cancel`，严格 JSON `{ "requestId": "..." }`。仍需当前 ingest 权限及 Cookie CSRF；暂停接收新件时也可取消。交接后返回 `409 INGESTION_NOT_CANCELLABLE`，后续撤回属于 T07。取消浏览器请求仅代表停止等待，不代表后台任务已取消。

遇到 `503 INGESTION_UNKNOWN`、断网或发送后超时，继续查询原请求 ID；不要自动生成新 ID 重发。接收和交接的 COMMIT 响应丢失都可能已经成功。Worker 不会把这类情况标成确定失败或直接重新领取；进程中断由租约到期恢复。

## 操作边界

- 小文件仍可同步预览并确认；超过 2MiB 的文件明确走异步入库，不伪造预览结果。
- 50MiB 是原文件接收能力。既有解析、1000 分块、8MiB 向量和 12MiB chunk payload 预算继续有效；可预判的容量超限会在 Embedding 前拒绝，其他失败记录到任务。
- Worker 每进程串行处理一份准备，使用数据库时钟、token 与递增代数 fencing。租约过期、取消、主体停用、成员撤权、API 凭据失效、配置变化或模型策略不再允许时，不继续有效交接。
- 已接受任务不依赖原浏览器会话的寿命；退出登录不会删除任务。任务始终保留提交身份并重新检查当前权限。
- 原件及任务保留在数据库。失败/取消后的保留与物理清理由后续生命周期策略处理，本轮没有自动删除生产资料。
- 后半段发布资产暂保留其兼容的 bytea 副本，上限同步扩为 50MiB；通用 legacy BlobStore 未重写。
- 当前没有正式质量、并发、RSS、10MB PDF 时效或全库导入 SLA 测量；这些不由 202、单元测试或 mock 模型结果代替。
