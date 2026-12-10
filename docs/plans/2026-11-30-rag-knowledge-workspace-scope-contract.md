---
type: implementation-contract
status: completed-local-slice
created: 2026-11-30
scope: T10b1-authorized-workspace-isolation
implementation_complete: true
verification_complete: true
---

# T10b1 授权选库与状态隔离

按[T10b计划](2026-11-30-rag-knowledge-console-operations.md)实施，前置T10a完整验收源码1674项/88a9ab1c完全一致。本片只接授权选库、请求与本地任务隔离；任务取消、生命周期操作及实际模型质量仍由后片承接。

新浏览器目录只读取现有session授权列表，以issued不可变对象产生选库身份。资源请求绑定原principal/tenant/corpus；写请求使用同一已核对账号的CSRF，不再叠加会自动换取其他账号token的通用传输。共享认证函数增加可选expected-principal一致性检查；该头是请求前提，不授予权限，不改变原授权查询。请求前后重新核对会话和当前库授权；写后失败属于原scope未知结果，禁止自动重发。非OIDC模式只使用服务端metadata投影的固定scope，不猜测环境身份，任务缓存仅内存。

文档与搜索page增加共同客户端shell，未选定授权库前不挂载受保护工作区。按账号与库身份重挂载，切换清除旧目录、游标、上传源、预览、过滤和搜索结果；OIDC仅对URL声明且授权匹配的初始scope使用文档/查询参数。非OIDC固定实例首次挂载保留旧的无scope文档/查询链接兼容性，不声称用户级隔离；若链接声明scope则必须匹配服务端固定投影，失败后恢复不重新使用旧初始参数。导航及文档搜索链接携带已知scope。普通切库在未保存配置、上传源、未知写入（包括上传）、上传或文档变更期间阻塞；实际账号或授权变化清除受保护界面，旧请求不会重发或释放新scope锁。

复用publication-client的原子、单调任务记录协议，以Storage view将逻辑键映射到principal/tenant/corpus的v3独立命名空间；不读取、迁移或删除旧无归属v1/v2记录。两用户、两库、同requestId必须独立枚举、更新、隐藏和接收storage事件。持久化失败不得继续上传。配置面板显式注入新fetcher，并按owner聚合dirty/unknown阻塞；保留T10a临时null schema及旧scope围栏。

归属：scope worker负责新knowledge-workspace-client与共享session校验及测试；storage worker负责新publication-storage及测试；panel worker负责三个配置面板及其现有测试；root负责shell/context、两个工作区、schema hook、导航/page、组合与浏览器测试、package入口和文档。各方保存原文，不覆盖他人文件。没有新迁移、依赖或生产变更。

先真实失败测试，再最小实现。窄测试覆盖伪造/可变目录、跨origin与scope冲突、账号TOCTOU、写后未知、缓存隔离、双面板dirty、切库与迟到响应；以真实React及本地HTTP/Chrome覆盖文档/搜索/配置/预览。三类复审后运行同版本原test/tsc/lint/build/postbuild和严格产物审计；真实数据库与模型验收不以本地夹具替代。整体T10仍未完成。

2026-11-30本片本地退出门禁全部通过：4608项/4481通过/127跳过/0失败，1684项源码稳定，12项严格Chrome、三类v4复审及48迁移/133清单产物审计通过。见[报告](../reports/2026-11-30-rag-knowledge-workspace-isolation.md)与[完成凭据](../../.codex-tmp/t10b1-final-confirmation.json)。接续T10b2实施准备，未将原生服务或整体T10标为完成。
