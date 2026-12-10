# 内置元数据过滤（首批）

统一发布路径支持四个内置字段的召回前过滤。本手册说明内置字段；后续已接通的自定义 schema、上传值与过滤见 [自定义文档元数据](custom-document-metadata.md)。Ask、检索测试及评测共用同一过滤合同和执行服务，不改变 tenant/corpus/trust 授权，也不以召回后丢弃候选代替前置过滤。

## 请求与字段

`POST /rag-api/ask`：

```json
{
  "question": "报销规则是什么？",
  "metadataFilter": [
    { "field": "filename", "operator": "eq", "value": "报销.pdf" },
    { "field": "page_number", "operator": "in", "value": [1, 2] }
  ]
}
```

`POST /rag-api/document-search` 使用同一个 `metadataFilter`，将 question 改为 query。调用者仍需已有 query 权限与当前知识库访问权；这些请求条件仅进一步缩小当前授权范围，不要求实例管理权限。仅统一发布 active 模式可用，legacy 明确返回 422。OpenAI 兼容首版仍不接受额外请求参数，但会沿用知识库的默认过滤条件。

| 字段 | 类型 | 真实来源与比较方式 |
| --- | --- | --- |
| filename | string | 已发布清单的 originalName，精确区分大小写 |
| file_type | string | 已发布清单的 sourceKind，例如 pdf、docx、text；不按用户输入重新猜测扩展名 |
| uploaded_at | date | 当前不可变发布源的 createdAt，即原文件发布资产落库时间；不是文件内部创建时间或异步上传受理时间 |
| page_number | number | 清单描述符的 page，按实际保存的页码精确比较，不推测缺失页码 |

每个条件支持 eq 或 in。同一请求的所有条件按 AND 求交；in 的值集合内部按 OR 比较。不进行字符串/数字转换，不支持范围、正则、点路径或任意后端表达式。缺失字段不匹配，包括与 null 比较。日期按同一时间点比较，带时区的等价时间可匹配；只写日期表示 UTC 零时，不表示整日范围。

默认条件和请求条件合计最多 32 条，每个 in 最多 64 个值；字符串最多 512 个 UTF-16 码元，数字必须有限且整数须安全。过滤结构有 32 KiB UTF-8 JSON 预算，原请求正文仍服从已有上限。未知字段、错误类型、无效日期及超限返回 422。tenant_id、corpus_id、actor_id、trust 等不属于此过滤命名空间。

## 默认条件与配置激活

管理员通过已有知识库配置 draft/activate API 设置 `configuration.metadata.filter`，沿用 reindex 能力、CSRF、CAS 版本与审计。请求中的条件总是附加到默认条件；`metadataFilter: []` 不能清除默认条件。只有授权管理员提交并激活新配置修订才能修改默认条件。

仅变更默认过滤条件可直接激活，不要求物理重建。应用与数据库都比较 ingestion、embedding、metadata.fields 和 lexicalProfile；其中任何索引输入变化仍要求验证重建。旧 v1 configDigest/indexFingerprint 算法及不可变历史不重写；indexFingerprint 的存储值仍可能随过滤配置变化，但激活兼容判断明确只忽略 query-only filter，HTTP indexChange 与实际激活一致。

自定义 metadata.fields 后续已接通受验证的 API 入库及过滤链路，按 [自定义文档元数据](custom-document-metadata.md) 先应用0032并提供声明类型的值；字段 schema 改动仍要求重建。管理界面的自定义编辑入口留在 T10，未新增。

## 执行与评测

过滤先根据 PostgreSQL 签发的完整视图和描述符计算分块子集，再同时缩小 Milvus 与 Elasticsearch 的既有 chunk-ID 白名单。原始视图、物理索引 seal、scope 和信任级别不替换；后端返回不在子集内的候选时整次失败，不回退到未过滤查询。无匹配时不生成查询向量或执行召回；依赖鉴权/能力检查仍按原路径进行。

非空过滤会在检索诊断中增加 metadataFilterCount 与 metadataFilterDigest，不直接回显条件值。评测 runtime 可接收同名 options.metadataFilter，复制参数并记录有效条件为独立 retrieval 因子，只把请求增量发送给 Ask，避免默认条件被重复合并。冻结比较会拒绝未声明的过滤漂移；更改过滤不能被隐藏成相同检索设置。此处不生成或冻结人工金标，也不宣称 Recall/MRR 收益。

浏览器侧字段校验为独立纯模块；服务端额外执行 canonical JSON、代理/访问器拒绝和预算检查。完整评测面板的浏览器打包回归防止误引入 Node 专用模块。

## 迁移与部署

新增 `0031_knowledge_filter_activation.sql` 调整现有数据库 head 触发器的索引兼容比较，保留锁、CAS、只允许当前草稿激活和首次历史资料门禁。迁移不修改 0028、旧修订或现有发布代际，也不新增表访问或 PUBLIC 权限。部署需按原备份/迁移 gate 应用新迁移后交付应用；否则数据库旧触发器会拒绝默认过滤修订激活。

本批只在新建回环/tmpfs PostgreSQL 验收，没有迁移业务库、切换默认解析器/检索器或发布生产服务。未实施任务的迁移编号须按落地目录最大版本顺延，不覆盖已存在的 0031。
