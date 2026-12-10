---
type: implementation-contract
status: completed-local-slice
created: 2026-11-30
scope: T09c-entry-stream-conformance
implementation_complete: true
verification_complete: true
---

# T09c 三入口与流终态组合验收

依据[T09计划](2026-11-26-rag-unified-retrieval-execution.md)接续已验收的[T09b](../reports/2026-11-30-rag-trusted-rerank-identity.md)。实施前1659项源码与T09b完全一致，摘要 `2309720efad243d540021f3d0ef9a92c050b63f644437d80b4fb0d9af53c2a73`；原件清单为 `.codex-tmp/t09c-source-before.json`。本片风险L3，先补组合行为测试，出现失败时再作最小修复。

## 验收边界

1. 保留实际Ask POST、发布回答执行器、document-search POST、publication-search-runtime、publication-eval-runtime与live target的接合关系。测试只在外部数据库、索引、模型和身份库存端口使用统一夹具，不以手工回答JSON或手调重排函数代替这些入口。核对同一active配置身份、策略、候选/上下文预算、metadata前过滤和各阶段分数。
2. 分别验证关闭重排与可信端口开启重排；重排失败、身份漂移、错误nonce、取消不得回退或重试，不得在失败后进入生成。empty与阈值全拒绝区分真实模型调用事实。默认云适配器无可信revision时继续拒绝。
3. 每请求使用冻结配置。请求中配置激活不反向改写已捕获快照；新请求与revision前置条件使用新版本，eval在执行前后检查冻结身份，拒绝漂移。当前资料view与权限仍须最终复核，错误不得携带正文或凭据。
4. 保留实际Ask路由、发布执行器、请求执行器、provider observer与客户端SSE读取函数。发布模式不发送未校验answer_delta；成功只发一个权威result，失败只发error。请求取消、reader.cancel、传输中断后不能出现被接受的成功终态，也不能启动后续模型操作；迟到结果不能产生第二终态。
5. 不改变原检索、重排、生成、输入或响应预算，不放宽权限、摘要和数据验证。原T09a/b门禁及历史失败证据保留，补充测试进入既有全量脚本。

本地夹具用于执行协议和入口一致性验收，不能替代真实云端版本、原生数据库/索引部署验收、人工金标、语义质量或正式负载SLO。T12a没有审核语料时保持待办；不使用模型自评或模拟数据宣布质量达标。

## 文件归属和退出条件

- 三入口组合测试：`src/lib/documents/publication-entry-combination.test.mjs`。
- Ask/SSE组合测试：`src/lib/documents/publication-stream-combination.test.mjs`。
- 客户端终态身份最小修复及其既有测试：`src/lib/rag/ask-progress-client.ts`、`ask-progress-client.test.mjs`。原协议测试只在latency脚本运行，本片在`package.json`既有eval完整链追加request-execution/client两文件，其他脚本和依赖不变。
- root负责实际失败的最小生产修复、组合运行、复审、完整门禁和文档；两个测试owner不改生产源码或彼此文件。共享工作区保留其他改动。

定向组合通过后，进行代码、TypeScript和安全复审；对同一源码运行原完整test、tsc、lint、build、postbuild-tsc，核对产物和验收前后清单。跳过项如实记录，不计作已执行的环境验收。通过后才将T09c本地片标为完成，并按总计划进入T10；不自动写生产、执行迁移、物理删除、提交或推送。

2026-11-30 本地完整验收完成：1661项源码摘要 `2587252d2640a56529dd3f81500f2e6c336706863d035f834fda2c4714457230`，完整4491项中4364通过、127环境跳过、零失败/取消，类型/lint/build/postbuild全部退出0，严格产物及前后源码一致性核对通过。三类最终复审无未关闭问题。原本地HTTP连接失败、二十次诊断和各取消红测保留；详见[验收记录](../reports/2026-11-30-rag-entry-stream-conformance.md)及[完成凭据](../../.codex-tmp/t09c-final-confirmation.json)。接续[T10a知识库配置控制台](2026-11-30-rag-knowledge-console.md)，本地代码尚未实施。
