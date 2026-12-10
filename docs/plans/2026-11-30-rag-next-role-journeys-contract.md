---
type: frozen-local-contract
status: completed-local-slice
created: 2026-11-30
scope: T10c2-next-role-journeys
implementation_complete: true
verification_complete: true
---

# T10c2 真实Next与角色旅程验收合同

前置T10c1的1715项源码摘要`49eeb4eeac540d4773f81a6694e5cfcede59d19b1c778e3f223010d4ac82b4a3`及141项完成证据在开工时读回一致，原文档已保存预像。本片L3，验证真实Next生产页面、角色边界和凭据撤销；不新增认证协议、业务权限、生产迁移或物理删除。

## 真实与隔离边界

- 前端使用实际生产standalone Next入口及当前构建的JS/CSS，真实documents、document-search和auth页面。独立回环网关只转发允许的页面/RSC和静态资源，不替换Link、路由器或React组件。记录实际RSC响应、真实Link点击、跨页window哨兵保持与刷新/后退证据，不能以普通anchor或手造HTML冒充Next导航。
- Next子进程仅接收显式环境白名单，监听127.0.0.1随机端口。启动前确认standalone目录没有.env文件；不读取项目.env.local，不转发业务API到Next默认后端。业务/auth请求在隔离网关由实际HTTP handler处理，未知API拒绝。所有浏览器外部origin阻断，模型只允许本地固定库存读取，无推理/复制/外部服务调用。
- 使用已存在的postgres:17-bookworm镜像，--pull=never，新建带本片随机label、仅回环随机端口、tmpfs数据目录的独立容器。随机rag_auth_test数据库和独立应用角色，连接后核对实际数据库身份，运行当前49迁移；不复用旧容器、DSN、凭据文件或生产数据库。AuthStore、ACL、会话、API凭据和知识库配置使用实际PG存储，操作授权使用原HTTP及安全模块。
- 目录、解析/预览内容、入库队列执行、生命周期后端发布以及检索结果可以使用明确标注的合成服务。复用真实config/auth/lifecycle HTTP handler，不能以合成202或控制按钮把真实解析、向量召回、重新发布、人工质量或清理完成标为通过。业务状态与原生PG身份/配置证明分开记录。
- 测试控制只限带独立nonce的回环端点，原始会话/API token、容器口令和DSN不进入日志、截图、公共stats或完成收据。临时密钥文件限制ACL，清理时先核对自有路径、容器ID与label；最终删除密钥文件、关闭Next/网关/Chrome/PG连接并移除自有容器。

## 行为与角色

1. 两账号两库显式选择，真实Link在文档与搜索之间携带scope；直达、刷新、后退、无权指定库、换号/撤权时旧数据和迟到返回不能进入新scope。未确认写入按原UUID/head核对，导航不得重发变更。
2. 以实际RagCapability为准：viewer只有query；member可query/ingest/delete-document；admin/owner增加reindex，OIDC的manage-runtime还要求systemAdministrator。不存在manage-knowledge能力。配置草稿、初始化、激活和修订使用reindex；普通admin不能借标签取得运行管理。
3. viewer在文档、配置、任务与生命周期页没有业务变更控件，直接HTTP业务写入拒绝且不调用业务服务。个人账号页沿既有规则允许viewer创建/撤销自己的只读凭据，不得扩大账号或知识库授权。member可入库及生命周期操作，配置变更拒绝；admin可配置闭环。跨库、预期主体错误、Cookie缺CSRF、API凭据权限高于当前成员权、凭据降权/撤销、成员撤权和账号禁用都由真实HTTP/PG读回证明，不能只看UI隐藏。
4. 串联初始化→草稿保存→激活→搜索配置身份、预览/受理→任务详情→取消核对、撤回→重新启用→只读proof。未知回执保留原身份，禁止自动重发，未发布不显示已完成。组合旅程允许合法任务/未知意图缓存，但调试快照不新增查询/片段/凭据持久化。

## 文件归属与退出门禁

主任务负责Next host模块及其测试、真实Chrome旅程、必要产品修复、脚本接线和文档。独立owner分别负责原生PG夹具模块/守卫测试、组合业务网关夹具；共享树不得回退他人改动。具体文件SHA在组合稳定后冻结。

先建立行为红测或明确拒绝断言，再最小实现；有实际产品问题才改产品源码。定向测试、真实Next/PG/Chrome组合、三类复审、同一源码原完整五门禁及当前全部50迁移严格产物审计后才关闭本地切片。保留全部失败日志和T10c1证据原字节。T10c及整体T10是否完成须另按父计划退出条件核对；真实模型/人工质量、负载SLO、原生索引发布与生产放行不因本片通过自动完成。

## 外归属0050基线修订

用户已确认连接器任务完成并允许冻结当前基线。新增`0050_connector_binding_versions.sql`及连接器store/测试属于该任务；本片仅适配验收夹具和证据，不认领其功能实现，也不执行生产迁移。原49迁移逐SHA保持；当前隔离PG必须运行冻结的全部50迁移并验证规范化ledger与原始SQL身份，源/standalone也逐文件匹配全部50项，缺失、修改或额外迁移仍拒绝。

原49合同与计划字节另存`.codex-tmp/t10c2-before-migration50-contract/`。39ed版本的端口修复静态复审不代表新增外归属源码已完成验收；最终须绑定适配后的新摘要，重新完成原生PG、原完整五门禁和全新Chrome旅程，保留v5端口失败及原生HTTP补充清理证据。

## T10c2 最终本地验收

4817项/4690通过/127跳过/0失败/0取消；1724项源码摘要`2e768f1eb43d2ca14bfe688ee0dc87fb45bd52b8cb15769d3f6cc880bf125738`稳定，11项归属源码及1项原始许可经三类复审。40项模块守卫、原生PG6组、真实Next/Chrome10组、70次RSC、原完整五门禁和50迁移严格产物审计通过。详见[报告](../reports/2026-11-30-rag-next-role-journeys.md)。目录/解析/队列/召回/索引发布为合成服务；原生PG只证明认证、ACL、凭据与知识库配置。整体T10、人工质量、正式负载及生产放行不随本片自动完成。
