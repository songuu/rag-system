---
title: "LLM Wiki 与不分块 RAG：评估记录"
type: architecture-evaluation
status: completed
revision: 2
date: "2026-11-25"
implementation_authorized: false
production_quality_measured: false
baseline_commit: 27d49490c70febc80543364d3e7b07b574561fed
baseline_scope: "HEAD + 本次研究时的现有 dirty working tree"
decision: "[[2026-11-25-llm-wiki-eval]]（docs/solutions 下同名决策报告）"
tags: [research, rag, llm-wiki, chunkless, architecture]
---

# LLM Wiki 与不分块 RAG：评估记录

## 范围和身份

用户请求研究 Karpathy LLM Wiki 接入本项目，以及 RAG 不做分块的可能性。当前项目定位为有租户/知识库权限、版本化发布、可追溯引用和质量评测的知识问答系统。研究对象是知识组织与检索方式，不是 Tech Persistence 开发工具链。

revision 2 按用户补充收敛：保持紧凑导航，建立文件/派生内容进出机制，由实际对话渐进挖掘。新增文件不默认触发全库语义扫描和多页综合；完整登记及必要正文发现手段仍需保证冷门来源可达。

采用 sibling-eval-protocol 的原始资料核对、路径验证、候选评估和三方审查。该技能的 MR/DET/LT/OBS 是原所属工具链的约束，本研究把它们作为迁移观察维度，不用“已有外部数据库”否决当前 RAG。按用户仓库指令，不执行 Compound、不写学习记忆、不提交、不推送、不配置或激活外部服务。

## 已完成的研究步骤

- 核对 Karpathy 原始 gist；区分模式、现成产品与评论区第三方实现。
- 对照 PageIndex 当前 README、requirements、经典 PDF 树索引和 Markdown 树索引源码；核对 LongRAG、GraphRAG、Lost in the Middle 原始论文。
- 实跑 rg 并读取本仓库配置、解析/准备、资产、embedding、发布查询、Evidence、上下文、引用、权限、撤回、图谱和 RagEval。
- 对现有 one / parent-child 路线执行本地纯单元测试，15/15 通过；未调用模型或数据库。
- revision 1 分别委托 product-lens、coherence、feasibility 三个只读审查者核对代码，复审通过并修正两处源码行号。
- revision 2 补读 scoped agent/append evidence、semantic cache/cache identity、publication lifecycle；增加按需读取、容量受限派生缓存、版本/权限失效及冷热/动态成本评测；三方复审通过。

## 候选与落点

详细评分和证据见[决策报告](../solutions/2026-11-25-llm-wiki-eval.md)。所有下列落点均是后续建议，不是本次已实施内容。

| ID | 候选 | 初步决定 | 复用落点 / 需要增加的能力 |
| --- | --- | --- | --- |
| C1 | 短文整篇、one 模式 | P2 对照基线 | `src/lib/documents/chunking-profile.ts`；仍需要 embedding |
| C2 | 紧凑导航与对话驱动源文件阅读 | P1 独立实验 | 复用原件/权限；新增 reader、按需导航及有预算派生缓存；接入已发布 Ask authority |
| C3 | 原文证据 lineage 与来源撤回传播 | P1，C2 前置边界 | 复用 source map/引用/生命周期；新增语义依赖关系，不能复用物理资源 pin 冒充 |
| C4 | 派生层结构检查、压缩与容量/失效规则 | P1，C2 前置边界 | hash、链接、引用目标、scope、revision/容量检查用代码；昂贵语义挖掘按需求触发 |
| C5 | 源文件目录树与章节阅读 | P1 | 复用 layout parser 与页/章节范围；PageIndex 仅作模式参考，不立即引入 Python 服务 |
| C6 | 问答结果回写 Wiki | backlog | 审核后形成衍生页；不把模型答案升级为原始事实，不允许评测题回写污染 |
| C7 | 删除当前所有 chunk/向量协议 | 当前不采用 | 只有 C2 质量/成本/撤回等验证通过，再评估资产、引用、eval 协议迁移 |

候选共 7 项：借鉴 6 项（P1 4、P2 1、backlog 1），当前不采用 1 项；cross-ref 0。

## 反向挑战与实际修正

初始倾向是“引用依赖 chunk，因此 Wiki 只能加在现有分块检索前”。审查指出这把用户要探索的去固定分块价值缩成了检索增强。代码证实 `RagEvidence` 不强制 chunk 字段，one 模式也已支持完整短文。

因此做一次实质修正：**保留受限 Wiki-only / 零固定向量块作为独立实验组**，不把 hybrid 作为唯一结论。当前拒绝的是“立即全库移除 chunk 协议”和“无预算一次读取全部资料”；保留其用户价值，落到 C2 与 C5。完整去除持久化 chunk 仍需资产、来源与评估协议演进。

revision 2 再收敛为“紧凑导航 + 渐进源文件阅读”，源 reader 提升到 P1，one 降为 P2 对照。对话优先复用阅读路径，跨会话综合选择性准入，不随会话数量无界追加共享 Wiki。

## 证据与验证口径

已运行：

```text
node --test src/lib/documents/chunking-profile.test.mjs src/lib/documents/parent-evidence.test.mjs
15 passed, 0 failed
```

出现既有 MODULE_TYPELESS_PACKAGE_JSON 提示。测试证明现有单块与父子块边界，不证明 Wiki 已实现、实际 embedding 容量、业务质量或性能。未运行完整测试、真实模型/数据库、长文基准或生产部署检查；纯研究和文档变更不触发实现验收。

revision 2 不重复执行上述测试，不把上一轮结果当新机制已验收。

默认 Windows 沙箱多次报 `helper_unknown_error: setup refresh had errors`；只读检查改用获准的沙箱外命令后成功，不再是当前研究阻塞。现有未提交改动完整保留。

## 最终审查

| 角色 | 状态 | 核对重点 |
| --- | --- | --- |
| product-lens | revision 1 / 2 pass | 紧凑导航、按需挖掘、冷门来源可达与派生层边界 |
| coherence | revision 1 / 2 pass | 进入/变化/退出、源与派生层、冷热及动态评测的一致性 |
| feasibility | revision 1 / 2 pass | 实际补搜/缓存接口、权威失效边界、落点与未实现能力 |

结论报告为研究建议；即使审查通过，也不授权后续实施或生产激活。
