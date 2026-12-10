---
type: implementation-evidence
status: completed-local-slice
created: 2026-11-30
scope: T09c-local-entry-stream-conformance
implementation_complete: true
verification_complete: true
production_activated: false
physical_deletion_authorized: false
---

# T09c 三入口与流终态验收记录

按[本片合同](../plans/2026-11-30-rag-entry-stream-conformance.md)补充真实入口之间的组合测试。T09b验收源码1659项、`2309720e…`作为实施前基线，未检测到额外源码变化；历史T09b文档原件保存在 `.codex-tmp/t09c-before/accepted-t09b-documents.json`。

已证明的缺陷：SSE客户端校验header/accepted/delta身份，但会接受另一个请求ID的终态。行为红测10项中9通过、1失败，日志 `.codex-tmp/t09c-terminal-identity-red.log`。最小修复在客户端返回权威终态前拒绝明确冲突的requestId，保留旧版省略该字段的兼容性；既有请求执行协议与客户端组合21/21通过，见 `.codex-tmp/t09c-terminal-identity-green.log`。

Ask/SSE组合测试保留实际route、prepared-request、发布执行器、配置解析、请求执行器、provider observer和客户端解析；身份、存储、检索authority、模型与轻量generation port使用本地夹具。首轮断流夹具在实际检索开始前取消，随后等待未发生的进入信号，造成测试悬挂；已用明确进入同步修复，历史日志保留，不将其归为产品缺陷。

安全复审另发现取消收口缺口：多个SSE事件已处于同一网络块时，onProgress/onAnswerDelta同步取消仍可能接收其后的成功终态；终态值已计算、但异步reader.cancel清理未完成时取消，也可能交付已计算结果。两项行为红测分别12项/11通过/1失败、13项/12通过/1失败，日志 `.codex-tmp/t09c-buffered-cancellation-red.log`、`.codex-tmp/t09c-cleanup-cancellation-red.log`。修复在每帧、终态交付前以及清理/releaseLock后检查signal，原预算及旧响应兼容保持。当前页面另有最终signal检查，本轮不声称已发生UI保存或资料泄漏。

最终三入口测试8/8、流组合13/13；统一13文件定向回归258项中257通过、1个既有ES/Milvus隔离服务测试环境跳过，零失败/取消，日志 `.codex-tmp/t09c-closed-combination-accepted.log`。过滤用例明确要求返回指定两块，并核对三个入口各有dense/lexical实际调用；512-token用例实际触发截断和预算排除，eval的servedSpan与截断正文一致。普通重排使用真实Cohere适配器和完全拦截的固定fetch，eval使用真实可信端口与实际Ask POST/搜索/检索/回执链。

最终五文件与T09b仅五处源码不同，完整1661项摘要 `2587252d2640a56529dd3f81500f2e6c336706863d035f834fda2c4714457230`。代码/TypeScript/安全复审均绑定 `.codex-tmp/t09c-review-source-closed.json`，未关闭finding为0；初始安全报告及此前候选清单保留，不将修复前报告冒充最终复审。

第一轮完整门禁 `.codex-tmp/t09c-final-*` 在原provider-admission本地HTTP测试遇到一次`fetch failed`而退出1：已执行2135项/2052通过/82跳过/1失败，源码前后一致；后续四项未执行，不计作通过。对该原用例进行20次只读、有界、带底层错误采集的隔离复现均通过，未修改产品或测试源码，未证实原连接失败根因。原失败与 `.codex-tmp/t09c-loopback-diagnostic.json` 全部保留，诊断不替代完整门禁。

相同源码的完整五项以新前缀 `.codex-tmp/t09c-final-rerun-*` 全部通过：完整4491项/4364通过/127环境跳过/零失败与取消，类型/lint/build/postbuild退出0；耗时依次225.066、45.012、40.018、135.044、10.003秒。helper原字节、函数、并发和预算不变，严格依赖校验为error。新增两组组合测试和此前未纳入完整链的客户端/请求执行协议测试均已实际执行，较T09b新增44项通过覆盖。

严格审计确认48迁移、133追踪清单、64操作员模块，privateReferences/privateOperatorReferences/standaloneRaw均为0。原失败轮、成功重跑的前后源码及最终审计后清单完全一致，next-env原字节保持。最终五文件SHA与三类最终复审全部匹配，无未关闭问题。本地T09c完成，见[完成凭据](../../.codex-tmp/t09c-final-confirmation.json)。原连接失败根因仍未知，未将隔离诊断或后续通过冒称已定位修复该连接问题。

T09b的完成凭据和四份原文档字节保留；总计划和T09父计划现更新至本轮状态，对应原件在 `.codex-tmp/t09c-before/accepted-t09b-documents/`，可用原T09b凭据的SHA复核。下一项[T10a配置控制台](../plans/2026-11-30-rag-knowledge-console.md)已进入实施准备，代码待续。

本片仅验证默认document布局的本地执行协议。存储、SDK响应、模型库存、生成、引用发行及部分authority/调度端口使用夹具；不代表真实云端revision、原生数据库/索引、完整SDK部署、真实生成deadline或人工质量/负载SLO验收。T09三片本地执行一致性完成，真实模型/质量轨与商用放行仍待办；未提交、推送、迁移、激活生产或物理删除。
