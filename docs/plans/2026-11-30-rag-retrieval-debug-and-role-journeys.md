---
type: implementation-plan
status: completed-local-slice
created: 2026-11-30
scope: T10c-retrieval-debug-and-role-journeys
implementation_complete: true
verification_complete: true
---

# T10c 检索调试与完整角色旅程

前置[T10b3完整本地验收](../reports/2026-11-30-rag-document-lifecycle-console.md)已通过。T10c1和T10c2均已完成本地实现与完整验收；真实Next导航、角色及原生PG认证/配置由T10c2独立证明。

先核对现有document-search响应的requestId、knowledgeConfig身份与diagnostics/candidateStages，以及当前界面已展示的候选、融合、阈值和失败信息。服务端配置继续权威；不新增无实际后端支持的开关，不把控制面状态或合成数据当后端实时核验。

1. T10c1：在现有搜索工作区建立有界、只读的本次调试快照。绑定当前账号/库、请求代次及有效配置修订；未知字段显示未知，不填假0。请求失败、取消、换库、换号、权限变化和迟到响应不能串入另一请求。先用真实React与当前HTTP契约测试，不默认持久化查询正文、文档片段或鉴权信息。
2. T10c2：补完整角色旅程，覆盖viewer/member/admin以及API凭据降权、权限撤销、Cookie CSRF、两账号两库、配置初始化/草稿/激活、任务恢复、撤回/重新启用和检索参数一致性。现有esbuild+anchor夹具不证明真实Next RSC导航；需要实际Next页面导航与刷新验证，隔离服务及数据库条件开工时明确冻结，缺失条件单列而不以合成旅程替代。
3. 未知写入仍只核对原UUID，清理证明仍只读。复用现有scope transport和状态owner，不创建第二套认证或伪造任务重试。保留T10b确认过的所有边界。
4. 风险L3。实际文件归属和具体完成条件开工冻结；三类复审、同源码原完整五门禁、当前全部迁移严格产物审计后才关闭本地片段。原生服务、真实模型/人工质量、正式负载和生产放行仍分别验收。

连接器0049已占用；本片无新迁移，T13编号由其开工时重新冻结。未授权物理删除、生产部署或外部模型调用。

## T10c1 已通过本地完整验收

本次只读快照、配置一致性、取消与过期响应隔离已完成，4776项/4649通过/127跳过/0失败；1715项同源、69项定向、6组Chrome、三类v2及原完整五门禁和49迁移审计通过。详见[报告](../reports/2026-11-30-rag-search-debug-snapshot.md)。T10c整体implementation/verification仍为false，接续[T10c2真实Next与完整角色旅程](2026-11-30-rag-next-role-journeys.md)准备。

## T10c2 最终本地验收

4817项/4690通过/127跳过/0失败/0取消；1724项源码摘要`2e768f1eb43d2ca14bfe688ee0dc87fb45bd52b8cb15769d3f6cc880bf125738`稳定，11项归属源码及1项原始许可经三类复审。40项模块守卫、原生PG6组、真实Next/Chrome10组、70次RSC、原完整五门禁和50迁移严格产物审计通过。详见[报告](../reports/2026-11-30-rag-next-role-journeys.md)。目录/解析/队列/召回/索引发布为合成服务；原生PG只证明认证、ACL、凭据与知识库配置。整体T10、人工质量、正式负载及生产放行不随本片自动完成。
