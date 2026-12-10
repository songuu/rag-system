---
type: implementation-evidence
status: completed-local-slice
created: 2026-11-26
scope: T09a-explicit-publication-options
implementation_complete: true
verification_complete: true
production_activated: false
physical_deletion_authorized: false
---

# T09 统一授权检索执行记录

2026-11-26：T09a本地完整验收通过。最终源码1657项、`2c802439…`，完整4396项/4269通过/127环境跳过、零失败/取消；类型、lint、build及postbuild-tsc全部退出0。源前后及审计后均一致，next-env原字节保留。严格产物核对48迁移、133NFT、64操作模块，private/operator/raw均为0。70项定向回归通过，代码/TypeScript/安全复审已绑定六个最终文件且无未关闭问题。见[最终确认](../../.codex-tmp/t09a-final-confirmation.json)。

当前验收限于T09a及必要的切分热点修复；T09b可信重排身份与T09c三入口组合验收未完成。没有把旧T08的PG/SDK/正式备份证明冒充本轮新验收，没有调用外部模型或授权生产激活、物理删除、提交/推送。

前置 T08-5b 已独立完成[本地完整验收](2026-11-20-rag-corpus-backup-v2.md)，其冻结源码与最终凭据保留。本片按[T09实施计划](../plans/2026-11-26-rag-unified-retrieval-execution.md)推进。初始修改 Ask 发布执行器及其测试；定位完整回归失败后另修复四个切分相关文件。当前六文件版本已完成同版完整门禁与产物审计，T09a本地退出门禁关闭；整个T09仍待T09b/c。

修复没有 active 配置时显式 Agentic/adaptive、非零旧阈值/重试参数被接受后忽略的问题，统一返回422，发生在召回和生成前。显式 `enableReranking` 必须与本次服务端配置一致：已开启可接受 true，已关闭可接受 false；fallback 不执行重排，true 明确拒绝。省略参数继续采用服务端配置，不把规范化默认值误当成显式覆盖。原配置冻结、revision 前置条件、权限、模型预算与发布版本校验保持。

实际行为红测31项中25通过/6失败；修后31/31零跳过。独立代码、TypeScript及安全复核通过；反向重排用例的旧 `input.raw` 引用问题已改为经真实 validator 重建，并按新 SHA 再次复核、31/31通过。最终源码 SHA：runtime `e2a55a15fa7689209b09835d68a502f33e3103d3ad0301fb97c9d095ea1563a1`，test `cf1d59134d8cc77356928fea02230c92ac07f9d548ff0cb3ce161f1676ba85b6`。对应审查在 `.codex-tmp/t09a-{code,typescript,security}-review-final.json`。

第一版源码清单1657项、摘要 `637e5dae0fe9d7bb7a1002923085203fa312ce0756b27ce65f7f64ace9556b10`；与T08冻结清单逐项对照仅上述两个归属文件不同，见 `.codex-tmp/t09a-source-scope-check.json`。首轮完整回归开始于反向用例 raw 引用修复之前，第二、三轮使用此摘要。测试 runner 复用未改动的原完整五项函数，仅使用新的输出前缀，严格依赖校验保持 error，不覆盖 T08 证据。

优化前的三轮完整回归均未通过，以下失败均保留，不能折算为成功：

- 第一轮 `.codex-tmp/t09a-final-*`：29项/28通过/1失败，块增强 hermetic CLI 子进程在原30000ms限额处失败；同一脚本与测试未修改，随后独立6/6通过。
- 第二轮 `.codex-tmp/t09a-stable-final-*`：443项/434通过/1失败/8环境跳过，真实 Turbopack 合成编译达到原60000ms限额；随后独立1/1通过，实际编译10859.5739ms。源码前后一致。
- 第三轮 `.codex-tmp/t09a-candidate-final-*`：1836项/1753通过/1失败/82环境跳过，原 Confluence 101页×50000字符的总块配额测试未能先于60000ms期限失败。源码前后一致。后续仅调整新建自有测试父进程及其子进程的CPU亲和性进行受控诊断，18项/17通过/1失败；该假设未解决问题，不能据此认定资源竞争是唯一根因，更不能宣称完整验收通过。

上述失败后继续定位 Confluence 实际准备路径，按下节最小修复完成新源码验收。T09b 仍需可信重排版本身份，当前 eval 的缺证据拒绝保护保持；已存在的 SSE 进度与权威终态校验复用，不提前开放未验证草稿。未调用外部模型，未提交、推送或修改生产。

## 已定位的字符合并热点与修复

普通Node与node:test的三页小样本分别123ms/2693ms，真实分块每页两次、每次149958次长度函数；异步追踪与GC的采样占比高。101页投影本身355ms。以上是诊断，不能替代正式吞吐或SLO；两核调度实验未解决失败，最终门禁保持原默认并发，未采纳调度调整。

没有删除任一次分块：第一遍仍承担configurationDigest、Unicode/source/UTF8/count检查，legacy第二遍仍承担原对齐与持久ID。新增的 `PublicationTextSplitter` 继承原库，仅对精确1.0.1、已证明默认未改的长度函数、空合并分隔符、合法size/overlap及全部单UTF16码元片段，按原窗口推进后trim同步合并；递归分隔符选择仍由原库执行。任何不满足条件的输入回退原merge。两个构造点使用该类，其余身份、对齐、预算保持。

原行为红测5项/4通过/1失败，随后首个green中14/15通过，唯一失败为完整JSON包含易变createdAt；旧三个实现模块已按原字节通过load hook重新执行，稳定对照仅排除此字段，全部稳定ID、内容、offset、metadata仍固定比较，原raw pin明确不能跨run比较。块哈希、配置摘要、documentVersion与113块数始终相等。

复审发现的两个P2均已按真实红测修复：动态lengthFunction自身getter/继承getter/Proxy导致二次读取误认默认（10项/7通过/3失败），以及继承descriptor.value把另一个accessor误认为data（11项/10通过/1失败）。构造器现在只对普通、非Proxy、无accessor与metric属性的选项启用快速路径，并用自身descriptor属性判定，不重复读取metric。旧审查报告保留，最新关闭报告为 `.codex-tmp/t09-chunk-merge-{code,typescript,security}-review-closed.json`。

最终定向70/70零跳过通过，包含原Confluence101页配额、原生库差分、空白/Unicode/重叠/custom metric与Ask行为。新冻结清单1657项，摘要 `2c80243929ffab0fa71999fd126223b20bea052c9378ec79b4a0a8da34569962`；与已验收T08快照仅六个归属文件不同，见 `.codex-tmp/t09a-merge-source-scope-check.json`。原完整五项以 `.codex-tmp/t09a-merge-final-*` 新前缀全部通过，全部预算、断言、并发及原helper字节保持。
