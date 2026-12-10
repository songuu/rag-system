# 安全检索记录部署

记录只保存固定执行摘要，不保存查询、查询哈希、文档或候选 ID、片段、模型输出、请求正文或凭据；它不替代完整审计日志。T10d2a 首片只接入 search；T10d2b 的显式 v2 扩展同步发布 Ask 和本地进程内 live eval 的实际样本。

当前二进制需要先完成 0054 增量迁移，再使用现有受限 app metadata 数据库角色切换 profile。0053 及之前迁移不变。旧二进制的能力探针要求旧 schema，不承诺与新 schema 滚动兼容；迁移切换期间记录可能不可用，记录故障不得影响原检索。三入口实例同时配置：

```dotenv
RAG_ACCESS_MODE=oidc
RAG_UNIFIED_PUBLICATION_MODE=active
RAG_RETRIEVAL_RECORDS_PROFILE=retrieval-records/v2
```

保留规则固定为 168 小时、每主体每库 1000 条、每条安全投影最多 16KiB。profile 缺失、旧 token/local-dev 模式或数据库能力不满足时返回“记录暂不可用”，不降级到内存历史。provider/query-reader 凭据不获得记录表权限。

继续配置 `search-records/v1` 时只产生 search 新记录，可读取升级后自己的三入口历史。Ask 仅接纳完成真实授权的同步发布 RAG；direct/chat、legacy/durable 和探测不记为知识库执行。成功数量是实际交给答案上下文的证据数；空上下文为 0，失败为 null。SSE 草稿和状态不落库，外层终态或断流只封存一次；取消不证明外部模型已停止。

eval 仅覆盖已存在的本地进程内 live target。runner 在执行前创建服务器 UUID，各样本经实际授权和配置匹配后共用该运行身份，每个样本使用独立 executionId。报告标签、客户端 header/body 和独立 HTTPS producer 无法取得 eval 权威；后置评测失败也不改写已经封存的 Ask 事实。本地 CLI 没有 Next request context，由私有样本宿主在 dispatch 前安排安全后台任务；数据库写预算在终态之后开始，禁止因记录失败重发模型。

搜索响应的 `x-rag-retrieval-record-state: scheduled` 只表示已安排 Next `after` 回调，不能证明事务已经提交。`x-rag-retrieval-execution-id` 是服务器生成的 UUID；客户端 requestId 不用于覆盖或去重。元数据写入独立总预算 500ms，列表 1000ms，连接至多 100ms，不延长搜索等待或重发检索。宿主未执行 after、超时或提交回执丢失时可能没有可观察记录；界面可只读刷新核对，不能因此重发搜索。部署适配器必须支持 Next `after` 生命周期。

只读列表 `/api/knowledge-bases/{corpusId}/retrieval-records` 默认 20、最大 100 条。查询及写入均重查当前身份、知识库权限及 API credential 最小角色；所有角色只查自己的记录。viewer 仍仅有 query 能力。

清理使用独立 LOGIN 角色，要求无角色继承/管理权限、无其他业务表权限；只授予记录表 `SELECT(execution_id,expires_at)` 与 `DELETE`。先由数据库管理员创建专用最小角色，然后预览授权：

```powershell
node scripts/retrieval-record-cleaner-grants.mjs --role rag_record_cleaner
```

正式授权需管理员单独提供 `RAG_RETRIEVAL_RECORD_CLEANER_OPERATOR_DATABASE_URL` 并显式追加 `--execute`；该命令不会创建角色，也不使用 app DSN 兜底。DSN 不得带 `ssl*` 参数，TLS 策略仅由 `POSTGRES_SSL_MODE` 决定。

实际清理使用另一个受保护的 `RAG_RETRIEVAL_RECORD_CLEANER_DATABASE_URL`，指向上述 cleaner 角色。保持显式 profile 和正确 TLS 配置后运行：

```powershell
node scripts/cleanup-retrieval-records.mjs --batch-size 100
node scripts/cleanup-retrieval-records.mjs --batch-size 100 --execute
```

第一条只预览；第二条只执行一批，最大 1000。清理只删除已过期的记录元数据，读取不等待清理就会隐藏过期项。不会删除语料、索引、入库任务或模型日志。此工作不建立自动清理计划；运维按部署容量安排运行。摘要计数 `getRetrievalRecordRuntimeCounters()` 仅含固定维度，禁止以用户或查询内容作为指标标签。
