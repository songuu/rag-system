---
type: implementation-plan
status: in-progress
created: 2026-11-30
scope: T10-knowledge-console
implementation_complete: false
verification_complete: false
---

# T10 知识库控制台

前置[T09c本地完整验收](../reports/2026-11-30-rag-entry-stream-conformance.md)已通过。按[总计划revision 36](2026-11-09-rag-commercial-readiness.md)先实施T10a，保留现有文档/检索工作区、分页、上传预览和元数据编辑，不另建控制台。原`KnowledgeMetadataSettings`在无active/draft时明确要求完整配置初始化；T10a已补齐该入口及有效配置展示。

## T10a 当前授权库的配置闭环

1. 在现有文档工作区加入`KnowledgeBaseSettings`，显示当前授权库身份、active/draft修订和head版本。复用已有认证请求和config/revisions/draft/import-legacy/activate路由；不从浏览器自造tenant或绕过库授权。无管理权限时提供明确状态，服务端继续作最终授权。
2. 提供显式初始化或legacy草稿导入、读取、保存、激活。保存只改草稿；激活成功后刷新有效配置并使旧上传预览/检索状态失效。复用已有metadata-settings-client的CAS、未知写入结果核对及请求取消机制，先提炼可共享部分，避免复制第二套变更协议。
3. 首片编辑服务端已可执行的检索/回答参数，完整schema验证并保留其他配置。清楚展示候选、最终上下文、重排和阶段阈值的关系；不显示T09明确拒绝的能力。Embedding、parser、切分或metadata schema变化需要重建时显示阻塞原因，保留服务端409，不绕过验证或自动激活。
4. 使用请求代次与AbortSignal防止旧读取覆盖新库/新版本；409冲突要求读回后重新编辑，未知提交锁住再次写入并按幂等结果核对。不能因关闭面板或网络异常盲目重发保存/激活。

预期文件：新增`src/components/documents/KnowledgeBaseSettings.tsx`及局部样式/测试，复用`metadata-settings-client.ts`并接入`DocumentManagementWorkspace.tsx`。实施时再核对实际模块边界及本地React/Next指引；不预先改API、迁移或索引协议。

## 后续切片与验收

- T10b：复用已有目录/会话能力补授权库切换、入库任务进度与失败恢复、撤回/清理状态，先核对既有服务端能力，不能把停用显示为物理删除成功。
- T10c：检索调试记录与完整角色用户旅程；统一模式隐藏无效参数，配置更新后页面和实际执行身份一致。

T10a先建立客户端状态/冲突/未知提交的行为测试，再实现最小UI；运行角色可见性、配置初始化→保存→激活→刷新预览的浏览器旅程，随后做代码/TypeScript/安全复审和同版本完整门禁。真实模型、人工质量、生产迁移与放行不在本片内。

T10a本地实现、八项Chrome夹具旅程、三类最终复审、同版本完整五项门禁及独立产物审计均已通过，见[本片合同](2026-11-30-rag-knowledge-settings-contract.md)和[验收记录](../reports/2026-11-30-rag-knowledge-settings-console.md)。4545项/4418通过/127跳过/0失败，1674项源码稳定。服务端初始化只读观察已准备身份，不能借reindex权限创建模型alias；无alias时保留明确阻塞。T10整体与后续工作区旅程尚未完成。接续[T10b授权库与任务操作准备](2026-11-30-rag-knowledge-console-operations.md)，先隔离跨库请求和本地任务状态，再实现取消与生命周期操作；未将后续代码标为完成。

T10b1授权选库、账号/库请求与缓存隔离、未知写入围栏及生效搜索参数一致性已完成本地完整验收，见[报告](../reports/2026-11-30-rag-knowledge-workspace-isolation.md)。4608项/4481通过/127跳过/0失败，1684项源码稳定，12项Chrome、三类v4复审、原五门禁与产物审计通过。T10b2任务详情/取消也已完成本地完整验收（4654项/4527通过/127跳过/0失败、9组Chrome、三类v2复审与原五门禁），见[报告](../reports/2026-11-30-rag-ingestion-task-console.md)。[T10b3生命周期](2026-11-30-rag-document-lifecycle-console.md)已通过96项定向与9组Chrome，等待并行连接器稳定后的同源码完整门禁，尚未结项，T10c完整角色旅程仍待办，整体T10的implementation/verification标志继续为false。

T10b3已完成本地完整验收：4720项/4593通过/127跳过/0失败，三类v5/Chrome9/同源原五门禁/49迁移产物审计通过。T10b本地范围完成，[T10c检索调试与角色旅程](2026-11-30-rag-retrieval-debug-and-role-journeys.md)进入准备，整体T10 implementation/verification继续false。

T10c1已完成只读本次调试快照与取消本地验收：4776项/4649通过/127跳过/0失败、1715项同源、69定向、6组Chrome、三类v2、原五门禁及49迁移严格审计通过，见[报告](../reports/2026-11-30-rag-search-debug-snapshot.md)。T10c2真实Next/RSC与完整角色旅程进入准备，整体T10继续未完成。

T10c2真实Next与角色旅程完成本地验收：4817项/4690通过/127跳过/0失败/0取消，1724项同源、真实Chrome10组/70次RSC、原生PG6组、三类复审、原五门禁及50迁移产物审计通过，见[报告](../reports/2026-11-30-rag-next-role-journeys.md)。T10c本地范围完成。整体T10仍需逐项核对父计划中的失败重试/检索记录等能力：当前只提供已有任务恢复及本次内存快照，不把不支持的操作或持久历史标为已实现。该核对之后才进入T11；真实索引服务、质量、负载与生产放行独立验收。
