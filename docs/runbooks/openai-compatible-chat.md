# OpenAI 兼容问答接口（首版）

本接口将兼容格式转为现有 Ask 请求，使用服务端默认问答策略。协议字段对照 [OpenAI Chat Completions 官方参考](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)。仅实现下述子集；原有 Ask 的检索、发布可见性和授权规则仍生效。

## 启用条件与路径

- 应用须配置 `RAG_ACCESS_MODE=oidc`、有效的 OIDC/认证存储，以及 `RAG_UNIFIED_PUBLICATION_MODE=active`。本次实现不修改这些开关。
- 调用方使用现有认证工作区签发的 `rga_...` API 凭据。每个凭据绑定一个工作区和知识库，不能超过主体当前的成员权限；过期、撤销、主体禁用与成员授权撤回会在请求时重查。
- Next 原生路径为 `POST /api/v1/chat/completions`。无 basePath 的现有 Next 配置还提供 `/rag-api/v1/chat/completions` rewrite；这时 SDK `baseURL` 可设为 `http://127.0.0.1:3000/rag-api/v1`。配置 basePath 或反向代理后须按实际映射设置。
- **现有生产 nginx 不开放此端点**：`deploy/songuu/patch-nginx.py` 的公共 POST 白名单不含该路径，并会覆盖 Authorization。本轮未调整或发布网关。对外启用前须单独验收 OIDC 模式、客户端凭据透传、限流与下游 scope；不能直接复用共享令牌网关宣称可用。

## 支持的请求

```json
{
  "model": "rag",
  "messages": [{ "role": "user", "content": "知识库如何发布？" }],
  "stream": false,
  "n": 1
}
```

`model` 必须为服务别名 `rag`，不接受底层厂商模型名，也不切换全局模型。`messages` 必须恰好一条 user 消息，content 为 1–8000 字符的非空字符串；消息只能包含 role 与 content。JSON 正文上限为 64 KiB。

`stream` 和 `n` 可省略，默认分别为 false 和1。stream 可为 true/false，n只能为1。多轮、system/developer/assistant 消息、内容数组、工具、生成参数、stream_options（包括include_usage）以及其他字段均显式返回422，不会静默丢弃。尚未提供 `/models`。

作用域来自已验证凭据。可省略 `x-rag-workspace-id` 与 `x-rag-corpus-id`；提供时必须与凭据范围一致。正文不能选择 tenant/corpus。浏览器 Cookie 不能替代 API 凭据；Authorization 验证失败不会降级到会话。

## SDK 示例

在调用方工程安装 OpenAI SDK 后：

```javascript
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: process.env.RAG_COMPAT_BASE_URL,
  apiKey: process.env.RAG_API_KEY,
});

const completion = await client.chat.completions.create({
  model: 'rag',
  messages: [{ role: 'user', content: '知识库如何发布？' }],
});
console.log(completion.choices[0].message.content);
```

消费最终答案的 SSE：

```javascript
const stream = await client.chat.completions.create({
  model: 'rag',
  messages: [{ role: 'user', content: '知识库如何发布？' }],
  stream: true,
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta.content ?? '');
}
```

本仓库验收复用了 `@langchain/openai` 已安装的 OpenAI SDK 6.39.1，没有新增依赖、连接 OpenAI 服务或使用真实模型凭据。

## 响应与错误

成功返回 `chat.completion`，包含 id、created、model=`rag` 及一条 assistant choice。正文是原有 Ask 的最终回答；原始 evidence、模型配置、内部引用定位信息不会复制到兼容响应。原生执行器未保证可用的 token 计数，因此 usage 字段缺省，不填造零值。

stream=true 时响应为 text/event-stream：先发assistant role，再发有界content增量，最后finish_reason=stop和单个`data: [DONE]`。所有JSON事件使用相同id/created/model，object为chat.completion.chunk，且不包含usage。字段形状依据 [OpenAI官方流事件参考](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events)；[创建接口参考](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)中include_usage所需的完整统计尚未接通，因此该选项仍明确拒绝。

本批SSE在原生Ask同步执行完成后才开始发送，首字时延仍由原生执行决定。原生请求保持executionMode=sync与JSON响应，最终answer通过适配层输出；本批没有实现T09逐token生成或心跳。发送首个事件前，再次验证同一API凭据的query权限，并核对tenant/corpus/actor与初次范围一致，撤销或变化仍返回JSON错误。流开始后的已传内容无法收回，这不是持续逐字重授权保证。

SSE最终answer最多256KiB（UTF-8），单事件最多4096字节，content段最多512个UTF-16单元，避免拆开emoji代理对；非法代理对或超限答案在建流前返回脱敏502。JSON.stringify转义正文中的换行和伪data帧，不能注入额外事件。高水位0按消费拉取，交付时限30秒；取消/超时清除缓冲答案、计时器与监听器，不补发成功结束标记。建流前取消仍为HTTP499，建流后的取消/超时会中断传输，HTTP状态不能改写。消费者应处理迭代错误和不完整流。

错误统一为 `{ "error": { "message": "...", "type": "...", "param": null, "code": "..." } }`。受支持参数的契约错误可在 param 中指出字段。缺失/失效凭据 401，越权或不可用资源 404，格式错误 400，正文超限 413，不支持参数 422；未知模型别名 404。原生 403/409/429/503/504 保留状态，未识别异常或损坏响应映射为脱敏 502。取消传播为 499。所有响应使用 no-store 并附服务端生成的 x-request-id；合法的短期 Retry-After 仅在 429/503 透传。

## 本地验收范围

`pnpm test:openai-compat` 已纳入总测试入口。专门测试验证参数拒绝、鉴权先于正文、真实凭据解析与成员检查、越权、生成后撤销/范围变化、错误保留JSON、Unicode与SSE注入、字节预算、交付截止和取消。已安装SDK6.39.1通过真实loopback HTTP分段消费，SDK在native生成期取消会传到原生Request信号。此处认证存储与native Ask执行器为夹具；这不代表真实检索/模型、生产网关或质量金标验收通过。人工金标不可用不影响本接口合同验证。
