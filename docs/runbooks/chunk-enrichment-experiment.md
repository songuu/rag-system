# 自动关键词与问题增强：离线实验

本批落实 RAGFlow 对照计划的 P1 自动增强实验基础：使用真实 builtin 分块生成关键词/问题候选，与无增强基线绑定到同一原文身份，记录每次模型调用的 token 观察。当前不接在线知识库配置、入库 Worker、Embedding、索引或持久用量账本。报告恒为 `productionCapable=false`、`qualityEvaluated=false`、`ledgerRecorded=false`，不能作为上线或质量门禁。

## 运行

默认使用仓库合成 TXT 和确定性 fixture client，不调用真实模型：

```sh
node scripts/run-chunk-enrichment-experiment.mjs --output ./enrichment-fixture.json
```

也可用 `pnpm experiment:chunk-enrichment --output ./enrichment-fixture.json`。输出目录需存在，文件必须新建；已有文件一律拒绝，不覆盖或续写。

显式使用已批准的运行时模型配置：

```sh
node --env-file=.env.local scripts/run-chunk-enrichment-experiment.mjs --input ./source.txt --provider configured --execute --output ./enrichment-provider.json
```

configured 模式只接受已有环境配置和模型白名单，复用 TextModelClient/模型工厂；不提供任意 endpoint、API key 或 prompt 参数。未提供 `--execute` 就拒绝。模型请求固定 temperature=0、maxRetries=0，并下传输出 token 上限及超时。实际 SDK 合同目前通过 Ollama 回环 HTTP 夹具验证；其他厂商沿用现有工厂，但本批未实测其增强调用。

输入只支持 TXT/MD/Markdown，原始文件最多2MiB，复用 `preparePublicationDocument`、默认 builtin 准备设置和来源投影校验。环境选用 Docling 时拒绝，不自动启动外部解析/OCR。它不读取业务 active 配置或授权 scope；离线 hash 仅用于本次实验，不能代替在线预览确认或发布权限。

## 预算与失败

| 参数 | 默认 | 允许范围 |
| --- | --- | --- |
| `--keywords` | 5 | 0–8 |
| `--questions` | 3 | 0–5 |
| `--max-calls` | 8 | 1–32 |
| `--max-output-tokens` | 512 | 1–1024 |
| `--max-observed-tokens` | 100000 | 1–1000000 |
| `--call-timeout-ms` | 10000 | 1–30000 |
| `--timeout-ms` | 30000 | 1–120000 |

一次最多32块；单块模型输入最多8000 UTF-8字节，正文与输入合计最多64KiB。全部来源先校验并复制，再顺序调用。一次失败、未知用量、取消、截止或预算耗尽就停止后续调用，没有隐式重试或格式修复。两个生成数都为0时不调用模型，报告标记 disabled。

max-observed-tokens 是按返回观察值停止后续调用的阈值，当前调用可能已消耗超过该值。报告记录 budgetExceeded 并失败退出；这不是 T13 的预占或跨实例费用保证。请求只使用本进程现有 provider admission，不提供持久配额。

除 timer 外，接收结果后再次检查绝对截止和取消状态，防止同步阻塞让晚响应越过计时器。供应商不配合取消时，报告 `providerWorkMayContinue=true`，用量保持未知，不再调用下一块。报告不证明远端计算已经停止。

## 候选与用量事实

每块保留原 chunk ID、索引、原文偏移，记录正文/模型输入 hash；原内容、Embedding 内容和引用映射都不修改。source 记录真实准备的 documentVersion、configurationDigest、chunkHash。实验源绑定和候选摘要采用仓库 canonical JSON SHA-256 profile；contentHash/inputTextHash 是对应字符串的 canonical JSON 摘要。

模型仅看到 JSON 包装的不可信片段，系统提示固定版本，无工具调用入口。输出必须是只有 keywords/questions 两个数组的 JSON，限制数量、长度、控制字符、重复值和16KiB响应预算；不接受截断、未知停止原因、额外身份字段或 Markdown。关键词必须在模型输入中逐字出现。生成问题是否能由原文支持仍待人工评估，不能当作引用证据。

报告每块含空的 baseline 关键词/问题及 candidate；它只是后续受控索引对照的输入，没有执行检索或计算 Recall/MRR。candidateDigest 排除计费观察，避免相同候选因供应商计数变化而改变身份。

callUsage 保存每次返回的输入/输出 token 数；失败或缺失保持 null。总计只有全部观察齐全且安全整数求和未溢出时才有完整值；另保留已观察小计。usage.calls 表示 TextModelClient 调用尝试，不等于供应商已计费次数。默认 fixture 的数字明确标记 synthetic；configured 仅在两侧观察齐全时标记 provider，其他为 partial/unavailable。费用和估价均为 null，未配置单价，也未记入账本。

summary 分别记录 generationComplete、usageComplete、budgetExceeded 和 stoppedReason。即使最后一块候选生成成功，只要用量未知或超预算，complete 仍为 false，CLI 退出1。没有调用时计数为0且 measurement=not-called。模型修订尚未从服务端验证，modelRevisionVerified 恒为 false；不能将实验当作冻结模型的正式基线。

模型构造前以 wx 独占输出文件，写入后 fsync；写入/同步失败不以另一份报告覆盖已有用量，命令失败退出。实验的失败产物、最终摘要和错误码不回显原文、provider 异常或凭据；模型工厂仍使用既有运维日志。报告本身包含派生词/问题，按来源资料的权限保存。

## 验证与后续门禁

`pnpm test:chunk-enrichment` 已接入总 test。覆盖真实准备不变、不可变快照、严格候选、未知用量、末块超预算、整数溢出、取消/同步晚响应、非合作供应商、wx不覆盖、fsync故障及实际模型工厂/Ollama HTTP 合同。HTTP 使用合成供应商响应，不是实际模型质量或性能测试。

生产接入仍需：T13 持久预占/核销与幂等账本；显式知识库 enrichment 配置及索引指纹/重建门禁；不可变候选入库和双索引投影；查询 boost 的受控对照；经授权人工金标的 Recall/MRR、支持性与成本评测。本批不改变线上默认行为。
