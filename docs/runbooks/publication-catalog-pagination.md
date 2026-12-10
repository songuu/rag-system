# 文档管理目录分页（T08-1）

适用统一发布active模式、schema0037。`GET /api/documents`不再加载完整检索view或chunk白名单；只读取当前授权知识库的有界canonical/head/seal摘要，不调用模型或索引服务。

## API

- `pageSize`默认50，范围1–200。按不可变asset UUID升序，以服务端返回的cursor续页；不使用页码OFFSET。
- 首次请求`GET /api/documents?pageSize=50`；有下一页时，以原pageSize发送`GET /api/documents?pageSize=50&cursor=<page.nextCursor>`。
- 响应保留documents/summary/requestId，新增page:{pageSize,hasMore,nextCursor}与summaryScope:'page'。summary仅代表当前页，不是全库总量。未知块数为null，相关合计亦为null；UI显示“未知”。
- cursor绑定服务端scope、trust、pageSize和includeInactive模式，不能改变条件后复用。它只表示续页位置，不授予访问权限；每页重新认证。更换条件或知识库后从首页重新读取。
- 默认只返回当前可见已发布文档。includeInactive=true要求现有ingest能力，增加保留的停用或deleting资产；deleted和未授权trust始终排除。此参数不允许普通viewer查看停用资料。
- 单个可选corpusId仍由既有安全上下文校验。重复、未知、空参数、非法limit/cursor均拒绝；不能用query覆盖tenant、actor或trust。
- 响应private/no-store。会话或API凭据在翻页之间失效时，下一请求按现有401/403/404权限契约失败；不得保留或复用过期授权缓存。

legacy off模式保留原目录合同，page:null、summaryScope:'catalog'；它明确拒绝不支持的cursor、includeInactive或非默认pageSize。无有效统一发布配置时失败关闭。

## 管理界面

上一页/下一页替换当前页，最多保存游标历史，不累加整库文档。名称和类型筛选明确限定当前页，全库搜索仍使用独立检索入口。刷新读取当前页；失败或当前请求取消后清空敏感资料并可回首页重试。请求epoch与abort分别保护页面归属和响应提交，旧成功/失败不能覆盖更新的页面；卸载后不写状态。

目录是live列表，不是强一致导出。并发新增/删除会改变集合；不可变UUID位置避免OFFSET漂移，但不会补回已经越过的新增资料。需要严格导出时应另用snapshot job。

## 数据与权限

SQL只投影name/type/byteSize/chunkCount/trust/head/lifecycle/status等白名单字段，不读取raw metadata正文、manifests、原件、embedding或chunk表。块数来自已有摘要，缺失时保持unknown，不为目录临时扫描内容。ready表示持久封印投影，不是本次provider在线回读。

应用角色仅新增rag_read_publication_catalog_page的EXEC。私有身份guard不可直接执行，asset id/tenant/corpus不可更新；schema/readiness、完整迁移产物和角色授权一起升级。0037是追加迁移，上线沿用现有operator与G2/G3门禁。

目录能分页1000文档不等于检索已经支持该规模：旧query的128文档/4096块安全限制保留。共享8分片、根切换、候选点查和流式备份v2由后续T08协议交付。
