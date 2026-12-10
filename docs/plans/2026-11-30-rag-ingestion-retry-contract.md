---
type: frozen-local-contract
status: implementing
created: 2026-11-30
scope: T10d1a-ingestion-retry-pg-http
implementation_complete: false
verification_complete: false
---

# T10d1a 安全失败恢复受理合同

沿[T10d计划](2026-11-30-rag-ingestion-retry-and-records.md)只实现服务端PG/HTTP闭环。前置T10c2收据保持原字节，保存拟修改文档预像；开工源码1724项/`2e768f1eb43d2ca14bfe688ee0dc87fb45bd52b8cb15769d3f6cc880bf125738`无漂移。当前50迁移保持，开工尾号核对后本片使用`0051_ingestion_manual_retries.sql`，不改旧SQL。

## 固定语义

- 新外部UUID受理关联child、新upload和`upload:<retryRequestId>`文档身份；旧failed终态、attempts、lease及取消身份不变。每parent唯一child，恢复链最多3个手工child，旧worker最多3次自动尝试不放宽。复制只逐块读取≤256KiB，原件≤50MiB/200块；验证连续index、bytes及重算SHA，不整文件Buffer、不伪造failed任务lease。
- POST `?action=retry`只接受`{parentRequestId,retryRequestId}`；GET同action及两个UUID核对。UUID标准化，重复query字段/未知字段拒绝，JSON≤1KiB。源/config摘要由锁内parent派生，摘要不包含每次变化的role/credential。tenant/corpus/actor/accessMode只来自实际授权context。
- 只允许当前主体恢复自己同库/同accessMode的failed任务。viewer/跨库/主体、无CSRF、撤权/禁用、intake暂停不能写入；新job记录本次服务器context，不复制旧权限或凭据。GET先授权parent，只有关联未观察到才`not_observed`；它不证明提交永远不会到达，不解除unknown围栏。
- 复用SQL独占config锁→parent行→当前授权锁次序；严格匹配parent冻结source/revision/configDigest/indexFingerprint与当前配置，检查当前模型准入。拒绝活动lease、已交接或任意已有发布状态、0049/0050连接器绑定、源缺失/损坏与链深度超限。不为failed parent创建head。发布队列检查使用内部`job.id`，另查原documentId的request/head/attempt/intents。
- 普通app不能直接读取publication私有表；以固定search_path、PUBLIC撤权及仅EXECUTE授权的窄SECURITY DEFINER布尔函数做blocker检查，定义/权限列入capability守卫。新关联回执不可UPDATE/DELETE，跨scope FK与唯一约束由数据库强制。
- 新原件/job/link一个事务持久化后才202。保持原15s statement、5s lock及150s idle超时；复制另加120s总deadline并逐块/提交前检查AbortSignal。已知取消/拒绝回滚；COMMIT不确定返回新retry UUID的unknown，只读原关联，不自动重发或换ID。当前凭据/权限每次重验，旧child凭据与receipt不被重放改写。

## 接口与退出门禁

共享DTO由`ingestion-retry.ts`定义：`acceptRetry(context+parentRequestId+retryRequestId+knowledge+signal)`返回parent/retry/root IDs、depth、child job及replayed；`getRetry(context+两个IDs)`返回同一关联或null。HTTP只返回安全控制面字段，不泄露原件、metadata正文、角色/凭据、内部SQL或cause。授权错误保留原401/403，缺失/外主体404，资格/输入冲突409，服务不可用/unknown503。配置错误沿既有KnowledgeConfigError状态。

先写纯协议/存储/HTTP失败测试，再最小实现。原生验收仅新建自有回环/tmpfs PG、真实restricted LOGIN、当前全部51迁移；验证双连接并发、权限/配置竞争、原件损坏/复制取消与回滚、丢ACK和重放、旧cancel隔离、worker只交接child一次、源与回执不可改。最大原件做有界内存/锁预算观测，不等同正式容量SLO。

三类复审及SQL专项审查绑定最终SHA；同源码原完整五门禁、当前全部迁移逐SHA严格产物审计及历史313项证据可重建后才完成D1a，再进入D1b界面。本片不开放按钮、不实现检索历史、不改变T09流协议，也不执行生产迁移、物理删除、外部模型、提交或推送。固定响应只验证协议，T12/T14质量与负载继续独立。
