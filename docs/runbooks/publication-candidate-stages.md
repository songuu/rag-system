# 检索测试台：实际分阶段候选

统一发布模式下、使用明确检索 policy 的请求，会在现有搜索响应 `diagnostics.candidateStages` 中附加实际阶段记录。Ask 的对应位置为 `retrievalDetails.diagnostics.candidateStages`。没有新增接口、检索开关、模型调用或数据库写入；排序结果和权限边界保持原合同。

检索测试成功后，结果下方显示“分阶段候选”。展开各阶段可检查文档、版本、发布代际、片段、分数及本阶段保留/剔除原因。展开折叠区不会重新查询。手机表格在自身区域横向滚动，也支持键盘聚焦。

## 阶段与分数

| 阶段 | 实际观察点 | 分数含义 |
| --- | --- | --- |
| `dense` | 按 cosine 排序、dense 阈值准入前；标记低于门槛的候选 | 原始 cosine |
| `lexical` | 实际用于融合的关键词候选顺序，多文档沿用全局词法结果 | 原始 BM25 |
| `fusion` | 实际排序数组及本阶段数量上限选择 | cosine、BM25、RRF 或 weighted，按所选策略明确标记 |
| `parent-dedup` | 真实父块去重前后 | 沿用检索分；剔除项标为重复父块 |
| `rerank` | provider 完整响应验证后、模型阈值过滤及最终 Top K | 模型相关分，不是概率 |
| `context` | 仅 Ask：真实 context composer 的预算选择与正文截断 | `score=null`，没有虚构上下文数值分数 |

各阶段独立计数，不能相加当作唯一片段数。融合池上限可能大于最终 Top K，界面统一称“数量上限剔除”，不把扩大候选池的上限误称为最终回答数量。dense 阈值不删除独立 lexical 命中；rerank 阈值只在模型评分后生效，细节见[重排手册](publication-rerank.md)。

`context` 不在检索测试中执行，也不会为了显示它而调用生成模型。Ask 返回该阶段，并区分完整保留、截断后保留、因上下文预算未纳入。被截断的条目仍使用同一原始文档版本身份。

## 记录边界

每个阶段包含：

```text
stage / status / scoreKind
totalCount / retainedCount / omittedCount
candidates[]: position, documentId, documentVersion, generation,
              chunkId, score, decision
```

- `status` 区分 `completed`、`disabled`、`empty`。未启用与无候选不会被显示成完成了模型评分；实际 provider 失败仍是请求错误，不伪造阶段成功结果。
- 每阶段最多投影前 50 行；完整候选数、完整保留数和未展示数分别记录。`omittedCount>0` 时，表格不是完整候选集合，不能据此计算完整阶段 Recall/MRR。
- 行顺序来自实际阶段数组；`position` 是该阶段观察列表的位置。dense 门槛前的位置不冒充准入后的 rank。
- `decision` 包括 `retained`、`threshold`、`top-k`、`zero-weight`、`parent-duplicate`、`context-budget`、`context-truncated`。截断后保留计入 retainedCount；Top K/数量限制与阈值剔除分开记录。
- 分数显示六位有效数字，小数极小时保留科学计数法；JSON 保留实际数值。不同阶段分数尺度不可直接相互比较。
- 输出仅有显式标量，不包含候选正文、原始 metadata、provider body、scope、模型凭据或物理索引坐标。记录仍只来自当前授权发布视图；排序器本身没有版本权威，实际检索会按同一 issued view 的文档/代际补齐并验证版本，缺失或冲突即失败。
- 旧的无明确 policy 路径不伪造阶段记录；界面在没有该字段时保持原结果展示。此诊断不替代已有上下文 packing、引用回读和发布时效校验。

## 验证范围

单元与集成夹具覆盖实际排序数组、dense 阈值、词法顺序、零权重与数量限制、父块去重、完整重排校验后的阈值、跨版本标识、授权视图版本绑定，以及 Ask 的真实预算截断。新增 React SSR 测试纳入 `test:documents`，验证只读展示、身份文本转义、分数含义和省略提示。

本地 Chrome 在 1440/390 宽度下验证实际组件及其 CSS：页面不横向溢出，手机内部表格可滚动，展开无网络请求和页面异常。这是组件 fixture 验证，不冒充完整 Next 应用、OIDC、生产存储或模型端到端验收。

实际阶段记录已接入[评测观测校验](publication-stage-evaluation.md)：只有完整、身份和上下游均一致的记录才提取相应指标；省略或缺失保持不可测，不从最终结果回填。旧响应没有实际候选记录时，候选阶段指标保持未知。

未执行人工金标 Recall@10/MRR 或阈值质量校准，也不把有省略的展示数组当作完整评测候选。云重排的不可变模型身份门禁保持，未因此开放正式重排评测或生产网关。
