---
type: implementation-contract
status: completed-local-slice
created: 2026-11-30
scope: T09b-trusted-rerank-identity
implementation_complete: true
verification_complete: true
---

# T09b 可信重排身份

前置[T09a](../reports/2026-11-26-rag-unified-retrieval-execution.md)已完成本地验收。本片落实[T09计划](2026-11-26-rag-unified-retrieval-execution.md)第二项，以本地固定响应服务验收，不调用外部模型、不配置生产凭据、不激活生产。

当前三种云适配器只返回排名与分数，没有可信模型revision或deployment证据。本片交付通用服务端端口和eval接入；没有实现可信端口的现有云适配器继续拒绝重排eval。模型名、期望pin、endpoint哈希、请求/响应JSON自报均不能单独作为实际版本证明。

## 冻结接口

新增 `src/lib/documents/publication-rerank-identity.ts` 及对应测试，维护模块私有/跨Next分块共享的进程内registry。`RerankDeployment` 为opaque句柄，普通对象、复制或JSON反序列化不能冒充。端口仅由服务端代码注入，不增加HTTP/CLI的revision、端口或函数参数。

```ts
interface RerankIdentity {
  profile: 'publication-rerank-identity/v1';
  provider: 'siliconflow' | 'cohere' | 'voyage';
  model: string;
  revision: string; // sha256:<64 hex>，可信端口观察的模型内容版本
  deploymentDigest: string; // sha256:<64 hex>，可信端口观察的部署身份
}
interface VerifiedRerankPort {
  observe(signal: AbortSignal): Promise<unknown>;
  rerank(request: {
    query: string; documents: readonly {id: string; content: string}[]; topN: number;
    invocationId: string; requestDigest: string; signal: AbortSignal;
  }): Promise<unknown>;
  // response: {identity: RerankIdentity, invocationId, requestDigest,
  //            ranking: {index: number, score: number}[]}
}
createRerankDeployment(pin: unknown, port: VerifiedRerankPort): RerankDeployment;
observeRerankDeployment(handle: RerankDeployment, signal: AbortSignal): Promise<RerankIdentity>;
withVerifiedRerankExecution<T extends Response>(handle: RerankDeployment,
  binding: {query: string; tenantId: string; corpusId: string;
    knowledgeConfig: {source: 'active'; revision: string; configDigest: string; indexFingerprint: string};
    viewDigest: string}, operation: () => Promise<T>,
  options?: {signal?: AbortSignal; timeoutMs?: number}): Promise<T>;
resolveVerifiedPublicationReranker(config: {enabled: boolean; provider?: string; model?: string}): RerankerProvider | undefined;
recordVerifiedRerankEmpty(provider: RerankerProvider, query: string): void;
readVerifiedRerankExecution(response: Response): VerifiedRerankExecution | undefined;
withVerifiedRerankObservation<T extends Response>(operation: () => Promise<T>): Promise<T>;
```

`VerifiedRerankExecution`只含已验证identity、`queryDigest`、tenantId/corpusId、冻结knowledgeConfig、viewDigest、status(completed/empty)、actualInvocation(boolean)、candidateCount、invocationId和requestDigest；不含正文、向量、endpoint或凭据。读取函数只认同一个Response的私有WeakMap记录。

## 验收与边界

- 创建句柄本身不做IO，也不把pin当观察。观察端口与真实调用响应身份必须分别匹配pin；每次实际调用前后重新观察，模型/部署漂移、缺字段、错误nonce/digest或排名非完整排列均拒绝，不回退、不重试。
- 请求摘要绑定query字节摘要、topN及有序id/正文摘要；nonce由模块生成，响应必须对应当前nonce与摘要。正文不进入receipt或错误信息。
- 保留原50候选、单文档32768B、合计262144B、query8000B及8000ms重排预算；单次真实重排的前观察/调用/后观察共用该预算。可缩短不可延长。取消、超时及迟到结果不能签发receipt或继续后续端口调用。
- AsyncLocalStorage隔离每次Ask；最多一个实际调用或一个显式empty记录。子任务在scope结束后不再有权限，历史记录、复制Response、伪造diagnostics均不能计入结果。empty必须由真实发布重排函数确认并实际观察部署，明确未调用；threshold全拒绝仍保留已执行证明。
- eval只在收到opaque deployment且实际观察成功时输出enabled rerank manifest（额外deploymentDigest绑定部署）。冻结后漂移在POST前拒绝；实际POST必须在scope内走原重排函数并生成匹配Response回执。响应question、knowledgeConfig与发布view均须匹配。live target继续检查回执与冻结配置，不采信JSON自报。
- 无重排的旧配置/哈希/默认行为保持；schema拒绝enabled=true却revision=none。T09a原门禁和原失败日志保留；本片重新进行定向、代码/TS/安全复审、完整test/tsc/lint/build/postbuild与产物/源码一致性检查。
- 真实云端可信identity adapter、人工质量与生产放行不因本地夹具通过而完成。T09c三入口/流终态随后实施。

2026-11-30 复审收敛：live target每次invoke由第七函数建立私有ALS observation token，execution创建时捕获，只有同一次token内签发的同Response才能被该轮计入；观察结束撤销token，晚起子任务不能开新调用。禁止对已有receipt的Response重复签发。仅匹配query/config或使用时间/全局计数不足以防并发重放。返回的观察metadata与内部冻结比较事实分离。

有界响应副本沿用既有live target的16MiB限制。初稿实现的2MiB被独立合法边界例（原262144B正文经JSON转义及Ask双正文形成2342172B，超过2MiB）证实过窄，现恢复原应用上限；原8s、50候选及输入字节限制均保持，不截断。真实HTTP本地固定服务只模拟该端口，不代表三家云端已提供可信revision。

文件归属：identity worker仅新增identity模块与测试；root负责publication-rerank接入、eval runtime/schema/live target及其测试和文档。共享工作区不覆盖他人修改，不提交/推送，不改变其他Sprint指针。

2026-11-30 本地实现与完整验收完成：同一1659项源码、摘要 `2309720efad243d540021f3d0ef9a92c050b63f644437d80b4fb0d9af53c2a73`，全量4447项中4320通过、127环境跳过、零失败/取消；类型、lint、build、postbuild类型检查、严格产物与源码一致性核对全部通过。99项定向测试和最终九文件的代码/TypeScript/安全复审通过。详见[验收记录](../reports/2026-11-30-rag-trusted-rerank-identity.md)与[完成凭据](../../.codex-tmp/t09b-final-confirmation.json)。T09c三入口与流终态组合、真实云端身份适配和商用质量/负载仍待办，T09整体继续进行。
