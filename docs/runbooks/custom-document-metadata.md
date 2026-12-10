# 自定义文档元数据：schema、入库与过滤

本功能接通知识库配置、预览、异步上传/准备和统一检索 API，以及文档上传、检索测试和元数据管理界面。默认知识库仍为空 schema，既有上传与准备 hash 保持原合同。本轮没有修改业务知识库或生产数据库；管理界面复用现有配置 API，不增加激活或重建后门。

## 界面操作

文档页底部可展开“知识库元数据设置”。读取草稿要求现有 reindex 能力（知识库 admin/owner），只有 query 权限时只显示管理员提示，无修改表单。编辑器显示生效修订、草稿修订与当前版本，支持添加/移除字段、四种类型和必填规则；默认过滤支持 eq/in，各候选值可独立选择填写值或显式 null，空字符串与字符串“null”均可无损保留。

“保存元数据草稿”以当前草稿（无草稿时为 active）为基础，只替换 metadata，保留其他配置。请求携带已读取的 expectedVersion 和冻结授权 scope，写入继续使用现有 CSRF/权限/CAS。保存成功不改变生效配置，也不清除原有上传预览；版本冲突会保留本地输入、禁止重复保存，须显式读取最新状态。读取最新状态会替换未保存编辑，界面有提示。

“激活已保存草稿”只处理已有 active、没有本地未保存编辑、字段定义未变且不包含其他设置变更的草稿。字段定义变化需要重建，只能保存草稿；不会通过关闭字段校验绕过服务端门禁。已有草稿中的模型、解析或其他设置变更会保留，但不能在本局部编辑器中一并激活；没有 active 的知识库仍须先在完整配置流程中初始化。严格条件最终由现有 T04 后端再次检查。

配置写入期间，上传和外层“刷新字段”暂时锁定，避免 schema 刷新卸载正在操作的编辑器。已确认草稿保存会解除锁；激活尝试先清除旧上传预览，确认后重读字段，需重新预览。断连、写入截止、异常成功响应都保留“结果未知”，不自动重发；GET仍返回相同 head 时继续保持锁，观察到后续 head 才核对状态并解除。折叠设置面板不丢弃该状态。读取有10秒截止，写入有15秒截止；写入超时不当作确定失败。

该锁为本页内存状态，不是持久操作账本；重载浏览器不能证明上次操作未生效。若 head 长时间未前进，应继续核对服务端状态，不把同版本读取当作失败证明。编辑配置与未知状态均不新增 localStorage 记录。

文档工作区在统一发布模式下，按当前授权知识库的 schema 显示自定义字段、类型和必填标识。可选字段区分“不填写”“填写值”和“显式空值 null”；布尔值使用 true/false 选择，数字不把空白强转为0，日期需填写 YYYY-MM-DD 或带时区的时间。最多4KiB的值预算与服务端一致。

点击生成预览时，文件字节、字段值、tenant/corpus 与配置修订在首次异步读取前复制，确认发布复用同一快照。修改来源、字段值或点击“刷新字段”会清除预览；刷新同时清空填写值，须重新填写并预览。超过2MiB的文件直接异步入库，同样携带原始元数据与修订。字段值只在内存中保留，不进入 localStorage 的请求状态记录。预览和首次入队发现配置修订变化都返回409；旧请求重放仍读取原任务快照。

检索测试界面支持四个内置字段与当前 schema 中的自定义字段，按类型生成 eq/in/null 条件；in 每行一个值，最多64个。所有条件 AND，界面显示服务端默认条件的数量，只发送本次追加的条件，不能移除默认条件。字段定义读取失败时，新上传或检索关闭并显示刷新入口；legacy 部署不显示自定义字段表单。

新增 `GET /api/documents/metadata-schema`（浏览器兼容路径 `/rag-api/documents/metadata-schema`）要求 query 能力，范围只来自当前授权上下文，不接受 query 参数。active 统一发布返回 scope、配置摘要/修订、字段定义与默认条件数量；不返回默认过滤值、模型配置或凭据。非统一发布返回 enabled=false；读取失败关闭503，响应 no-store。上传与检索将此投影中的 scope 和修订带回既有入口，仍由服务端重新授权。

## 启用与字段

先在隔离环境验证并按既有迁移 gate 应用 `0032_ingestion_document_metadata.sql`，再按现有知识库管理权限、CSRF、CAS 保存/激活 schema。字段定义是索引输入，已有 active 配置增删字段、改类型或 required 都须重建，不能按默认过滤的查询变更路径绕过该检查。空知识库可首次激活。示例为完整配置中 metadata 部分，保留其他配置字段：

```json
{
  "fields": [
    { "name": "department", "type": "string", "required": true },
    { "name": "priority", "type": "number", "required": false },
    { "name": "approved", "type": "boolean", "required": false },
    { "name": "effective_date", "type": "date", "required": false }
  ],
  "filter": [{ "field": "department", "operator": "eq", "value": "engineering" }]
}
```

最多32个自定义字段，名称为小写字母开头的 `[a-z][a-z0-9_]*`、最长64字符。四个内置字段及 tenant/corpus/actor/document/trust/role、凭据等身份名称不能声明或写入。自定义值有独立 documentMetadata 命名空间，不合并进身份、分块 metadata 或 provider 表达式。

值为 string/number/boolean/date 标量；数字必须有限且整数不能超过安全整数范围，布尔不接受字符串强转，字符串最多512字符且不含控制字符。date 使用严格日历日期或带时区的时间戳。required 要求键存在且非 null，字符串还须非空白；false 和0是有效值。optional 可省略或显式 null。属性对象最多32个键、canonical JSON UTF-8 最多4096字节；嵌套对象、数组、未声明键、访问器和代理对象均拒绝。

## 上传与预览

JSON 兼容上传及新旧预览接口增加 documentMetadata，其余字段仍按原协议提交。以下为请求示例，contentBase64 对应合成 TXT 字节 `source`：

```json
{
  "requestId": "7c4c948a-c77d-4bb1-a702-27949fc7bf99",
  "filename": "source.txt",
  "contentType": "text/plain",
  "contentBase64": "c291cmNl",
  "documentMetadata": { "department": "engineering", "priority": 0, "approved": false }
}
```

先向 `/api/knowledge-bases/{corpusId}/preview` 或兼容的 `/api/documents/publications/preview` 预览；确认后向现有 `/api/documents/publications` 上传并携带 expectedChunkHash。没有改变认证、知识库选择或角色规则。

50MiB 原始字节上传使用已有 x-rag-request-id、x-rag-filename，再增加 `x-rag-document-metadata: encodeURIComponent(JSON.stringify(values))`。头部长度最多12288字符；它与 JSON 的 documentMetadata 使用相同的命名、值及4KiB预算。不把元数据当作文件字节解析。

新任务按当前冻结 schema 检查 required/类型，错误为 DOCUMENT_METADATA_INVALID、422；未成功受理的来源和任务在同一事务回滚。幂等输入绑定元数据值：同 scope/requestId、相同文件与值（对象键顺序可不同）返回同一任务；修改值返回409。重放使用原任务的 knowledge_json 和 document_metadata，不按新 schema 重新解释旧任务；新任务才使用当前配置。元数据在消费文件流前复制，异步期间不能由调用方修改引用。

预览与 Worker 的准备 hash 同时包含自定义 schema 和值；即使正文不变，改值或改 schema 也不能沿用旧 expectedChunkHash。旧预览在实际 Embedding 调用前拒绝。所有值为空且 schema 为空时不改变旧 hash。

## 不可变来源与检索

自定义值只保存一次，位于 `manifest.source.documentMetadata`，由 manifestDigest 与发布 seal 绑定；不复制到每个块、向量或关键词索引中。原文件内容版本仍由原始身份字节决定。任务列在应用角色下没有 UPDATE 权限，操作员也受通用不可变触发器保护。

Ask、document-search、评测的请求 metadataFilter 可引用已定义的字段。例如：

```json
{
  "query": "发布流程",
  "metadataFilter": [{ "field": "approved", "operator": "eq", "value": false }]
}
```

默认过滤与请求过滤始终 AND，传空数组不能移除默认条件。请求先检查 JSON 形状，再在构造 provider 前按服务端 active schema 校验字段与值；客户端不能通过 metadataFields 等额外参数声明字段。低层检索从已校验 manifest 读取值，只裁剪当前授权视图中的 chunk-ID 白名单，然后调用两路 provider，不拼接 SQL、Milvus 或 Elasticsearch 表达式。

支持 eq/in，in 最多64个同类型值，合并后最多32个条件及32KiB过滤预算。日期按时间点比较：日值表示 UTC 00:00，不是整天区间。显式存在的 null 可匹配 null；缺失键始终不匹配，包括 null。legacy 路径不支持此过滤。评测冻结有效默认条件与请求增量，Ask 仅接收请求增量；schema/配置变化由知识库身份一起检测。

## 验证范围

自动回归覆盖类型/必填/预算/身份拒绝、JSON与raw头、预览和实际 Worker 资产构建、准备hash、manifest篡改、冻结view、两后端白名单、默认AND、HTTP非法过滤422、浏览器纯模块及评测因子。新增字段投影鉴权/脱敏、预览在读取正文前拒绝过期修订、首个await前快照、原始上传头与schema不可用阻断测试。真实隔离 PostgreSQL 应用当前全部迁移后，以不同应用/操作员角色验证受理、幂等、冲突、回滚、不可变列、过期修订新请求回滚和旧 schema 重放；临时容器已清理。

上一批真实 React 组件与原 CSS 的 Chrome 夹具验证了上传表单、预览失效、配置变更、2MiB以上raw上传及typed过滤。当时 Next开发编译超时，只保留组件证据。本批补充了真实 Next16.4.5 webpack `/documents` 页面浏览器旅程：转发至真实配置 HTTP handler、使用内存仓储/授权夹具，验证草稿与active分离、空值/空串/false往返、其他设置保留、未知保存/激活锁、同head保持/后续head恢复、legacy无循环、只读权限和重建门禁。390px与1440px无横向溢出、pageErrors=[]。这不等于真实OIDC/PostgreSQL/索引全链路验收，也未执行生产build或部署。

该真实数据库证据不代替完整 HTTP→真实 Embedding→索引发布/查询的全链路测试。provider 过滤使用现有接口夹具验证，未声称真实检索质量改善；人工金标相关 Recall/MRR 保留待办。本轮未运行完整生产 standalone build、生产迁移、部署、提交或推送。
