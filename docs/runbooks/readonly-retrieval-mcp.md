# 只读检索 MCP 接入

本地候选接口为 `POST /api/mcp`；未配置 basePath 时，现有 Next rewrite 同时支持 `/rag-api/mcp`；配置 RAG_BASE_PATH 时须使用该前缀下的原生 `/api/mcp` 路径。只提供 `search_documents`，复用 document-search 的统一发布检索，不调用回答生成器。人工金标不影响协议和授权验收；本接口不代表检索质量有提升。

## 启用条件

- `RAG_ACCESS_MODE=oidc`、有效的 OIDC 配置及 `RAG_UNIFIED_PUBLICATION_MODE=active`。
- 使用现有管理流程颁发的知识库 API 凭据：`Authorization: Bearer rga_…`。凭据绑定租户、知识库及角色；浏览器 Cookie 不能代替 API 凭据。
- 保留 `RAG_AUTH_PUBLIC_URL`。若请求携带 Origin，必须与该配置的 origin 严格一致；不能用请求 Host、转发头或客户端 URL 自行授权。缺少 Origin 的桌面客户端仍须验证凭据。

这是使用预颁发凭据的有限 MCP 接入，不实现 MCP OAuth 授权发现、动态客户端注册或新授权服务器。客户端须支持自定义 Authorization 请求头。密钥只配置在可信客户端的秘密存储，不放入工具参数、URL、仓库或浏览器前端。

当前生产 nginx 白名单没有开放本路径，且原有网关可能覆盖 Authorization。**本轮没有修改网关或上线。** 对外使用前须在既有发布 gate 中核对认证头传递、TLS、路径白名单、共享限流及日志脱敏。不能仅增加白名单就认定 OIDC API 凭据可用。

## 工具与返回值

```json
{
  "name": "search_documents",
  "arguments": { "query": "知识库如何发布？", "limit": 5 }
}
```

query 去首尾空白后为 1–2000 字符；limit 为 1–20 的整数，缺省 10。limit 只截取原生检索已返回的结果，不覆盖知识库的 topK、召回策略、模型或候选预算，因此结果数量可以更少。其他参数明确拒绝，包括 tenantId、corpusId、role、filter、metadataFilter、strategy、topK 及模型参数。活动配置中的默认元数据过滤仍由原生检索执行。

支持自定义头的官方 TypeScript SDK 可按以下方式连接已启用的本地实例：

```ts
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const client = new Client({ name: 'rag-reader', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(
  new URL('http://127.0.0.1:3000/rag-api/mcp'),
  { requestInit: { headers: { Authorization: `Bearer ${process.env.RAG_API_KEY}` } } },
));
try {
  const result = await client.callTool({
    name: 'search_documents', arguments: { query: '知识库如何发布？', limit: 5 },
  });
  // Pass excerpts only to a client authorized to read this knowledge base.
  console.log(result.content);
} finally {
  await client.close();
}
```

返回 content 中的 JSON 文本包含 results/count；每条结果只含 chunkId、documentId、title、snippet、score、trustLevel，以及可选 page。标题最多 512 字符、片段最多 1000 字符、最多 20 条。保留原生 trusted/reviewed/external 语义；quarantined 不可读。配置、provider 诊断、任意 metadata 和原件不会复制到工具上下文。工具描述提醒客户端将片段视作文档数据。

每次 HTTP 请求校验当前凭据和成员资格，实际检索前再次进入原生 document-search 授权边界。客户端不能通过握手取得长期授权缓存，也不能通过工具参数扩大范围。源文档撤回、代际一致性、默认过滤和检索超时继续由现有统一检索合同保障。

## 传输与限制

使用无会话的 Streamable HTTP JSON 响应，支持协议版本 2025-03-26、2025-06-18、2025-11-25。initialize 协商版本并声明 tools；随后客户端发送 notifications/initialized。tools/list 返回单个工具，ping 返回空对象。协议版本请求头缺省按 2025-03-26 处理；该版本不输出 structuredContent，较新版本同时提供 JSON 文本与 structuredContent。

POST 请求须包含 `Content-Type: application/json` 和 `Accept: application/json, text/event-stream`。无 SSE、会话 ID、分页、资源、提示词、后台任务或服务端主动请求；GET/DELETE 等方法在授权和 Origin 校验后返回 405。通知返回 202 空正文；未知通知不执行检索。跨请求 notifications/cancelled 无操作注册表，客户端应使用有限请求超时；当前 HTTP 请求取消会中止读取、向原生检索传递 signal，并丢弃取消后的结果。

正文上限 64KiB，读取总截止 5 秒；超限 413、超时 408、取消 499，读取器会主动取消并释放。每实例每凭据 60 次 POST/分钟、最多 2 个并发，全实例最多 16 个并发，凭据限流表最多 1024 条；达到限额返回 429 与 Retry-After: 60。该保护不是跨实例配额账本，未替代 T13。

认证失败使用 HTTP 401/403/404；模式不可用 503；未知方法/工具及协议错误使用 JSON-RPC error。参数校验、检索失败及损坏的原生返回使用 `isError: true`，不返回内部异常或 provider 错误。所有响应 no-store，并附服务端生成的 x-request-id。

设计依据：[MCP 传输规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)、[生命周期](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)、[工具与错误模型](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)。

## 验证

`pnpm test:mcp` 已接入根测试入口。普通运行不要求额外 SDK 依赖；官方 SDK HTTP 测试仅在显式提供 MCP_SDK_TEST_ROOT 时运行，其余路由/合同/慢正文/限流用例均运行。可在独立目录安装官方 SDK 后执行：

```powershell
npm install --prefix C:/tmp/rag-mcp-sdk --ignore-scripts --no-audit --no-fund --package-lock=false @modelcontextprotocol/sdk@1.32.2
$env:MCP_SDK_TEST_ROOT = 'C:/tmp/rag-mcp-sdk'
pnpm test:mcp
```

本轮在隔离临时目录安装官方 SDK 1.32.2，经真实回环 HTTP 验证握手、发现、检索、参数拒绝及撤销；认证存储和 native 检索执行器为夹具。另用真实 native 证据 presenter 覆盖 reviewed/external 格式。没有新增生产依赖或修改锁文件；没有宣称真实向量服务、生产网关、OAuth 客户端自动接入或人工金标验收通过。
