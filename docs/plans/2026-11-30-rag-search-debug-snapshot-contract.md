---
type: frozen-local-contract
status: completed-local-slice
created: 2026-11-30
scope: T10c1-search-debug-snapshot
implementation_complete: true
verification_complete: true
---

# T10c1 本次搜索调试快照

按[T10c计划](2026-11-30-rag-retrieval-debug-and-role-journeys.md)先实施只读调试快照。前置T10b3的1706项源码、摘要`8693bcc8012ef577a2fd6954cfcd8179bcc81b59d1da3bbe85b64d87f59b0c2e`与开工完全相同，180项历史证据读回匹配。风险L3，复用现有搜索页与issued scope transport，无迁移、生产凭据或外部模型。

## 行为约束

- 只保留当前页面一次请求的安全标量：账号/库上下文、本地请求代次、服务端请求ID、开始/结束时间、状态、期望/实际配置身份、实际策略、结果数、服务端耗时、候选计数、融合/阈值和最多6个阶段汇总。
- 不保存查询正文、文档片段、候选文档/块ID、凭据、响应原文或任意额外字段。快照不写浏览器存储，不新增历史列表、导出或调参接口。现有证据结果区继续按原权限显示。
- 缺失或非法可选诊断显示未知；显式0保留。缺失elapsedMs不能填0。请求ID沿服务端现有安全字符合同，不假造服务端UUID；本地sequence另列。数值与枚举严格验证，不接受数组经String转换伪装枚举。
- 有已知metadata配置时，GET能力与POST结果必须匹配source/revision/configDigest/indexFingerprint；不匹配时不接纳结果。固定/兼容实例没有完整身份时明确未知，不伪造principal或配置证明。失败/取消/超时无响应时，不把“尚未观察”写成已证明配置不匹配。
- 请求参数和metadata头在首次await前快照。私有一次性票据绑定客户端与上下文，不重复发送；保留服务端active配置权威，不补发冲突的topK/strategy/retrieval。
- 单次POST整体30秒、响应最多1MiB，调用者更短AbortSignal优先；包括非合作fetch/body的等待有界。错误只用安全代码与固定消息，原始error.message不得显示。
- 搜索开始立即清除上一次结果和快照；同步防重复提交。查询进行中可显式取消，先推进代次再中止、清空结果并显示取消终态。旧返回、卸载、配置刷新、换库/换号/权限变化不能覆盖新请求。普通切库仍受现有loading owner保护，显式取消后释放；T10b未知写入保护保持独立。
- UI只展示真实阶段事实，不从状态或计数推断三库健康、概率、模型质量或实时后端核验。检索阈值沿现有语义：dense为cosine，rerank为模型相关分。

## 实现与验收

纯状态模块、一次性HTTP客户端、只读React面板由三个独立文件owner实现；主任务负责搜索工作区、现有真实React集成、测试链、专用HTTP/Chrome夹具及文档。所有人保留共享树和无关改动，不提交或推送。

先写核心失败测试，覆盖unknown/0、非法枚举、配置身份、不可变票据、重复提交、正文限界、失败/取消/超时、刷新与跨scope迟到、隐私字段不保留。真实React及本地HTTP/Chrome完成本片旅程，再做三类复审、同源码原完整五门禁与49迁移严格产物审计；历史审计器保留，全部已接受迁移逐SHA冻结。

T10c2的真实Next RSC导航、完整角色/凭据降权旅程与原生服务仍待独立实施，不用本片esbuild浏览器夹具替代。T10c及整体T10在本片结束后仍保持未完成；真实模型/人工质量、负载SLO和生产放行不在通过声明内。

## 最终本地验收

4776项/4649通过/127跳过/0失败，0取消；1715项源码与13项归属SHA稳定，三类v2复审无未关闭发现，原完整五门禁、6组Chrome及严格49迁移产物审计通过。详见[验收报告](../reports/2026-11-30-rag-search-debug-snapshot.md)。T10c1本地完成，T10c2、整体T10及生产验收仍未完成。
