---
type: implementation-plan
status: in-progress
created: 2026-11-26
scope: T09-unified-retrieval-execution
---

# T09 统一授权检索执行

前置 T08-5b 已完成同版本地完整验收，见[验收报告](../reports/2026-11-20-rag-corpus-backup-v2.md)。本任务遵循[商业实施计划 revision 30](2026-11-09-rag-commercial-readiness.md)，不改变生产布局、不执行迁移或物理删除。

代码核对确认：共享搜索执行器已有 dense/lexical 预算、融合、元数据前过滤、可选重排、阶段阈值、深冻结配置和上下文预算。Ask 外层已有 SSE 进度与权威终态，发布路径禁用未验证草稿；不另建流协议。未知请求字段仍由现有白名单拒绝。

1. **T09a：明确拒绝未执行的请求选项（L3，本地完整验收完成）**。修复没有 active 配置时 Agentic/adaptive、非零旧阈值与重试被忽略的行为；显式重排选择必须与同次服务端配置一致，启用配置可接受 true，关闭配置可接受 false，省略字段保持服务端权威。冲突返回稳定422，发生在召回和生成前；默认值不能被误当成用户显式覆盖。唯一源码归属为 `src/app/api/ask/publication-runtime.ts` 及其测试。
2. **T09b：eval 的可信重排身份（本地完整验收完成）**。进程内可信端口、部署观察与当次实际响应回执已接通eval；默认云适配器缺失可信revision仍明确拒绝，缺失或漂移继续失败关闭。期望revision、调用者声明或endpoint/model哈希不能充当已观察模型版本。仅本地夹具通过不能声明真实云端身份验收，见[冻结合同](2026-11-30-rag-trusted-rerank-identity.md)与[验收记录](../reports/2026-11-30-rag-trusted-rerank-identity.md)。
3. **T09c：三入口与流终态组合验收（本地完整验收完成）**。核对Ask/search/eval的同一配置、阶段分数、预算、重排失败、过滤、配置激活竞态与SSE取消/中断/终态一致性，修复终态ID混线与buffer/cleanup取消收口。见[合同](2026-11-30-rag-entry-stream-conformance.md)和[验收记录](../reports/2026-11-30-rag-entry-stream-conformance.md)。本地固定模型只证明协议，真实质量对照仍须使用T12a人工审核语料，不能以模拟样本充当金标。

当前片先建立实际行为红测，再作最小修复；代码、TypeScript及安全复核后运行定向协议组合、完整测试、类型、lint、build及postbuild类型检查。逐片记录源码摘要与真实结果；未完成 T09b/c 时不把整个 T09 标记完成。保留用户脏文件，不提交、推送或写生产。

2026-11-26 当前结果：T09a及必要的局部字符合并优化完成，1657项/2c802439同版完整4396项中4269通过/127环境跳过、零失败，类型/lint/build/postbuild与严格产物核对全部通过，70项定向回归及独立代码/TS/安全复审闭环。见[验收记录](../reports/2026-11-26-rag-unified-retrieval-execution.md)与[完成凭据](../../.codex-tmp/t09a-final-confirmation.json)。下一片为T09b可信重排身份；T09整体继续in-progress，生产/质量SLO不据此放行。

2026-11-30 接续结果：T09b本地可信重排身份完成，同一1659项/2309720e源码完整4447项中4320通过、127环境跳过、零失败/取消，类型/lint/build/postbuild与严格产物核对全部通过；99项定向测试、最终九文件三类复审及源码一致性闭环。见[完成凭据](../../.codex-tmp/t09b-final-confirmation.json)。下一片T09c核对真实Ask/search/eval入口与SSE取消/终态组合；默认云端缺少可信身份仍拒绝，不把本地端口夹具计作真实云端、整套Ask SDK或质量验收。T09整体继续in-progress。

2026-11-30 T09c接续完成：1661项/2587252d同版完整4491项中4364通过、127环境跳过、零失败/取消，五项门禁、严格产物、源码一致性与三类最终复审全部通过；258项定向中257通过、1个原生服务环境跳过。首轮一次本地fetch失败、二十次未复现诊断和所有取消红测均保留，见[完成凭据](../../.codex-tmp/t09c-final-confirmation.json)。T09a/b/c本地执行一致性已完成，接续[T10a配置控制台](2026-11-30-rag-knowledge-console.md)实施准备；真实云端身份、T12a人工质量和正式SLO仍未验收，T09不据此作商用放行。
