# 发布检索：实际阶段评测观测

`live-ask-target` 现在读取 Ask 返回的 `retrievalDetails.diagnostics.candidateStages`，不再将最终 `searchResults` 当作初始候选池。该变更只修正评测观测；没有改变检索、重排、回答生成或模型执行资格。

## 指标来源与未知状态

| 阶段指标 | 必须具备的观测 | 提取内容 |
| --- | --- | --- |
| `candidates` | dense、lexical 来源均完整或明确禁用，且 fusion 完整 | 融合池中 `retained` 的顺序，位于父块去重/重排之前 |
| `reranked` | 完整的 `rerank` 记录，状态为 completed，且冻结配置启用重排 | 模型阈值与最终数量选择后的 `retained` 顺序 |
| `context` | 完整的 context 记录，与实际 packing 证明一致 | 完整保留与截断后保留的证据顺序 |

“完整”要求 `omittedCount=0`，且计数、行数、位置与决策一致。禁用的召回通道是已知的空来源；dense、lexical 不能同时声明禁用。缺失或有省略的来源不能用于证明完整候选池。

缺失、禁用或省略的对应指标保持 `undefined`，下游现有阶段指标函数将其记为 `null` / 不可测；不会用最终结果补齐，也不会改成零。`rerank.status=empty` 表示没有输入候选、未调用模型，不产生“已重排”指标；实际 completed 后全部低于阈值则是已观测的空重排集合。空集合的指标仍由既有公式和金标决定。

新阶段字段整体不存在的旧响应采取兼容策略：初始候选指标未知；context 沿用已验证的 packing/交付证据；只有总共一个 lane、完成证明完整且输入非空时，才可采用旧 reranking proof 的全局顺序。多 lane 不能将其中一条 lane 冒充全局排序。新字段已存在但某阶段缺失时，不再退回旧来源为该阶段补数。

## 一致性检查

- 最多六个有序且不重复的阶段，每阶段最多50行；字段、状态、scoreKind、decision、位置、唯一 ID、完整/保留/省略数量均验证。
- 所有显示行必须属于冻结语料中的同一 documentId/documentVersion，并符合当前样本的 tenant、corpus、trust scope。没有把“在整个数据集中存在”等同于“当前 scope 可用”。
- generation 必须是正整数文本且跨阶段一致；冻结 metadata 若提供 publicationGeneration，还须与它相同。若冻结数据未提供该字段，不声称独立验证了每文档代际；既有全局 publicationViewDigest 与运行前后冻结配置校验仍保留。
- 完整 dense/lexical 的保留集合必须与 fusion 的全体候选对应，防止 fusion 凭空新增或丢失召回项。父块输入/输出数量、fusion 前缀、rerank 输入集合及 final/context 证明也须一致。
- 即使有省略，可见行与最终结果/packing 的已知矛盾仍会失败；省略不能隐藏已知错误。未展示的行不会被推断或从其他列表复制。
- 每条 completed rerank lane 都先验证配置启用、前后 ID 的唯一性/子集关系和冻结 scope，再决定能否形成全局指标。增加第二条 lane 不会绕过验证。明确 empty/disabled 的阶段不能同时附带 completed 执行证明。
- `searchResults` 仍验证原文和身份，并用于核对最终选择；它失去的是“初始候选”这个错误的指标别名。

不合法观测产生固定原因的脱敏错误，不包含原始身份、正文、provider body 或凭据，并停止该 target 的后续派发。记录不充分是不可测，记录矛盾是失败，两者不混为一类。

## 验证与使用限制

新测试已纳入 `test:rag-eval-completion`。测试使用明确的合成语料、模拟 Ask 响应与 fixture-only 模型身份，覆盖真实阶段与最终列表不同、省略后的 null 指标、召回集合伪造、多 lane 绕过、空执行矛盾、版本/scope漂移和失败后的停止；不是人工金标质量验收。

旧报告不重写。新运行的 implementation hash 会反映代码变更，仍按既有冻结实验合同比较；不能将以前推断出的候选指标与当前实测/不可测结果直接当作同口径效果变化。

当前云重排适配器的不可变模型 revision 门禁保持：正式 publication 评测对启用云重排仍在视图/模型/Ask 调用前明确拒绝。合同测试中可表达的合成模型身份不授予执行资格。没有真实金标时，不据此声称 Recall@10/MRR 或阈值质量达标。
