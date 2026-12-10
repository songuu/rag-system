# 已发布文档的可选重排

Ask 与检索测试共用 `publication-search-runtime`，在授权发布视图内完成检索、融合、父块去重后，可调用现有 SiliconFlow、Cohere 或 Voyage 适配器重排。默认 `retrieval.rerank.enabled=false`，本批没有修改任何实际知识库或调用真实云模型。

## 配置与准入

保留现有完整知识库草稿的其他字段，只修改查询策略，例如：

```json
{
  "retrieval": {
    "strategy": "hybrid",
    "topK": 3,
    "policy": {
      "denseCandidateK": 20,
      "lexicalCandidateK": 20,
      "lexicalProfile": "cjk",
      "fusion": { "mode": "rrf", "rankConstant": 60 }
    },
    "rerank": { "enabled": true, "provider": "cohere", "model": "your-admitted-model" }
  }
}
```

此片段不是完整配置；沿用 T04 的草稿修订/CAS/激活接口，不直接修改数据库。查询重排不改变索引 fingerprint；解析、元数据字段或分词 profile 等其他变化仍遵守各自重建规则。

服务端必须显式设置与生效配置一致的 `RERANK_PROVIDER` 和 `RERANK_MODEL`，并提供对应的 `SILICONFLOW_API_KEY`、`COHERE_API_KEY` 或 `VOYAGE_API_KEY`。URL 继续由已有适配器及服务端环境决定，浏览器、Ask 请求或检索参数不能传入 URL、密钥或覆盖重排模型。启用却缺少准入或密钥时，检索明确失败；不要先激活再补环境。

## 执行边界

- 融合池大小为 `min(50, max(topK, denseCandidateK, lexicalCandidateK))`。每个通道仍按各自 candidateK 检索；重排只看到进入此有界融合池且通过父块去重的候选。最终结果再取 Top K。
- query 最多 8000 UTF-8 字节；每候选正文最多 32 KiB，总正文最多 256 KiB。超限明确拒绝，不静默截断正文或部分候选。
- 每次最多一次 provider 调用，8 秒截止且受共享检索的 30 秒总预算和请求取消约束。同步迟到结果也不能越过绝对截止；非合作 provider 可能在调用方结束后继续远端工作，取消不代表已撤销费用。
- provider 只收到问题及候选正文，不收到租户、文档版本、scope、发布配置或资产定位。使用内部位置 ID，避免跨文档重复 chunk ID 混淆。
- 返回必须是完整候选置换，索引、内部 ID、正文和有限分数均验证。缺项、重复、越界、正文变化、异常或超时都失败关闭，HTTP 层返回既有脱敏 `PUBLICATION_READ_UNAVAILABLE` / 503，不自动恢复旧排序。外部请求取消沿用既有取消路径。
- 调用前后核对原始发布视图。撤回或版本变化后丢弃结果；这不能撤回已经发送给 provider 的正文。

## 分数与观察

`retrievalScore` 和检索 API 的 `score` 保留原 cosine/BM25/RRF/weighted 含义。`rerankScore` 是 provider 的模型相关分数，不是概率，也不替代原检索分数。按重排分降序，平分保留融合顺序。

`policy.threshold` 可以省略，也可选择一个明确阶段；本合同只配置一个阈值：

```json
{ "threshold": { "stage": "rerank", "value": 0.8 } }
```

- `stage: "dense"` 只控制 dense cosine 准入，范围为 `[-1,1]`，仍保留独立 lexical 命中，行为与旧配置一致。
- `stage: "rerank"` 需要同一生效配置中启用且通过服务端准入的 reranker。它不在召回、融合或父块去重时过滤；provider 返回全量候选并完成全部校验后，保留 `rerankScore >= value` 的候选，再取 Top K。低于阈值的坏行也必须验证，不能靠过滤掩盖。
- 重排分数由 provider/model 定义，阈值接受有限数值，不强行限制为 cosine 的区间，也没有通用推荐默认值。示例 `0.8` 仅说明语法，未通过质量校准。更换模型需重新选择并验证阈值，配置摘要会绑定相应模型与阈值。
- 关闭 rerank 却声明 rerank 阈值的知识库草稿/环境配置会被拒绝；请求参数中的阈值不能开启重排。RRF、weighted、BM25 或其他融合分阈值仍不受支持。
- 完整重排后全部低于阈值会返回成功的空证据结果，Ask 沿用无资料拒答且不调用生成模型。provider 失败、返回不完整或超时仍是明确错误，不是成功空结果。

共享诊断记录 provider/model、实际候选数、最终返回数及重排前后 ID；启用重排阈值时还记录 `threshold.stage/value/rejectedCount`。`rejectedCount` 仅统计阈值拒绝数，不包含 Top K 裁剪。只有成功完成时 Ask 才写入 completed lane 的 reranking 证明；空候选不调用模型。检索测试页分别显示检索分、重排相关分，以及阈值阶段、值和剔除数，重排阈值不会显示成 cosine。

[分阶段候选表](publication-candidate-stages.md) 进一步显示实际重排候选的分数、文档版本与阈值/数量限制决策；每阶段最多展示50项，完整计数与省略数分开记录。该只读投影不增加 provider 调用，也不替代完整候选的正式质量评测。

现有 observer 记录真实 rerank 调用次数和耗时。其 token 统计沿用既有 generation 观察口径；本批没有新增 rerank token/金额统计或 T13 持久账本，不应将生成 token 当作包含重排费用的总账。

## 评测限制与本地验证

当前三个云适配器仅提供 provider/model 名称，缺少可验证的不可变模型 revision。因此正式 publication 评测适配器对启用重排的配置，在读取视图、调用模型或派发 Ask 前明确抛出 `rerank-identity-unavailable`。不会把实际启用重排的运行记录成关闭重排的对照组。评测 JSON 合同可表达 dense/rerank 阈值并将其纳入 retrieval 因子与配置 hash，且要求 rerank 阶段对应启用的模型；这不赋予执行资格。验证 provider 身份后的评测接入仍待后续任务；不声称三入口评测门禁已完成。

本地测试使用合成授权视图、原有 provider 适配器与受控 fetch 响应，验证真实候选池扩展、完整置换、双分数、视图变化、取消/超时、observer 以及评测前置阻断。没有真实语料金标，未执行 Recall@10/MRR 质量验收或真实云模型效果对比。没有新增依赖、迁移或生产开放操作。
