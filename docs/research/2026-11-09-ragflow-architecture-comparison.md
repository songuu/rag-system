---
title: "RAGFlow 与 rag-system 架构对比"
type: research
status: draft
date: 2026-11-09
tags: [research, ragflow, comparison, rag, architecture, commercial-readiness]
aliases: ["RAGFlow vs rag-system", "RAGFlow 对比"]
baseline_commit: 1f799dfb711cb778dc73d16eb3377325eeee8176
related:
  - "[[2026-11-09-rag-commercial-readiness]] - 商用化计划 revision 2（本文 §8 映射其任务）"
  - "[[2026-05-25-platform-capability-matrix]] - Dify/Coze 对照（部分 gap 已过时，见 §1.3）"
  - "[[2026-07-15-rag-trends-next-options]] - Evaluation-Gated Control Plane"
sources_consulted:
  - "本仓库：1f799df + 当前工作树，代码与文档只读核对"
  - "RAGFlow：ragflow.io、github.com/infiniflow/ragflow（README、deepdoc/README、官方文档、release notes），截至 2026 上半年的已知内容"
online_verification: "blocked（见 §1.2）"
confidence_levels:
  - "H = 本仓库：已核对到 file:line；RAGFlow：多个版本 README/官方文档中持续出现的核心能力"
  - "M = RAGFlow 在 2025 下半年至 2026 上半年新增的能力或可配置细节，可能已随版本变化"
  - "L = 推断或记忆不确定，必须在线复核后才能对外引用"
---

# RAGFlow 与 rag-system 架构对比

> 本项目侧的事实来自代码只读核对。RAGFlow 侧受本次会话的网络限制，未能在线复核（见 §1.2）。对外引用任何 RAGFlow 细节前，先按 §12 的清单核实。

## 0. 结论速览

1. **定位不同。** RAGFlow 是以深度文档理解为核心的通用 RAG 引擎，同时提供低代码 Agent 平台。它由 Python 后端和 React 控制台组成，通过 Docker 一体交付，目标是让用户上传资料后即可使用。本项目在 TypeScript/Next.js 单体中实现，由 RAG 控制面、多策略实验平台和场景应用组成，重点是 scope 冻结、发布一致性、证据合同和评测门禁。知识库、配置、身份、API 等产品化能力还在商用计划中。
2. **RAGFlow 明显领先的 6 项：**
   - 复杂文档解析：OCR、版面识别、表格结构识别，以及可选的 MinerU、Docling、VLM 解析器。
   - 模板化切分，并支持切分结果可视化和人工干预。
   - 知识库产品化：多知识库、按库配置、检索测试、团队共享。
   - 开放集成：HTTP API、SDK、OpenAI 兼容接口、网页嵌入。
   - 低代码 Agent 及工具/MCP 生态。
   - 覆盖更多模型厂商，并提供数据源连接器。
3. **本项目领先或有差异化的 5 项：**
   - 发布一致性控制面：PostgreSQL 为权威，配合 Outbox、CAS、seal 和代际。
   - 证据引用合同：引用编号绑定最终交付给模型的快照，引用预览由服务端重新授权。
   - 真实链路评测：人工审核的 V2 数据集、分阶段指标、配置漂移即失败、用量计量。
   - 版本化、可溯源的 Neo4j 原生图谱（Entity/Claim/Passage）。
   - 严格的安全边界与测试纪律：scope 不由模型或请求决定，确定性能力路由，独立的安全测试套件。
4. **商用阶段最关键的差距**（商用计划均已有对应任务，RAGFlow 可作为成熟形态的对照）：
   - 解析质量；
   - 切分策略与预览；
   - 知识库配置与检索测试；
   - 中文词法检索质量（本文新增的建议）；
   - 统一发布路径缺少 rerank、流式输出和阈值；
   - 身份与知识库 ACL；
   - 异步入库与大文件支持。
5. **建议：**
   - 不迁移到 RAGFlow，也不把它作为主检索后端，而是借鉴其产品层设计，在现有控制面上实现。
   - 对扫描件和表格密集文档，优先接入专用解析服务（Docling 或 MinerU 的内网 sidecar）作为 parser 插件。
   - 只有在需要 RAGFlow 的切分模板生态、且资源允许时，才评估以 sidecar 方式调用 RAGFlow（§9）。

## 1. 对比口径

### 1.1 范围

| 对象 | 范围 | 不包含 |
| --- | --- | --- |
| rag-system | `1f799df` + 当前工作树（含未提交的商用化计划），代码与文档只读核对 | 生产部署的实际开关、网关与外围服务状态 |
| RAGFlow | 开源版 `infiniflow/ragflow`（Apache-2.0） | 云服务、商业版差异，2026 下半年的新版本 |

两者没有在同一语料、同一模型上做过质量对比。本文的“领先/落后”是基于能力与架构的工程判断，不是基准测试结论，也不给出任何质量数字。

### 1.2 本次会话的取证限制

- WebFetch 无法校验 `ragflow.io`、`github.com`、`raw.githubusercontent.com` 等域名。
- WebSearch、curl、context7 被 auto-mode 安全检查拒绝。
- 因此 RAGFlow 部分依据截至 2026 上半年的已知公开资料，每条标注 [H]/[M]/[L]。本项目部分标注代码路径；引自商用计划第 2 节的位置，已由该计划于 2026-11-09 在 `1f799df` 上核对。

### 1.3 相较 2026-05-25 对照表的变化

[[2026-05-25-platform-capability-matrix]] 中有三项 gap 已部分落地，引用时需更新：

- **rerank**：canonical 路径已有可选重排（SiliconFlow/Cohere/Voyage）。
- **评测**：已有完整的数据集、实验契约、分阶段指标和 live 入口。
- **cost tracking**：已有 provider 用量观测，但仍没有持久账本和配额。

## 2. 定位与总体形态

| 维度 | RAGFlow | rag-system（本项目） |
| --- | --- | --- |
| 一句话定位 | 基于深度文档理解的开源 RAG 引擎，融合 Agent 能力，为 LLM 提供上下文层 [H] | Next.js 单体内的 RAG 控制面 + 多策略实验平台 + 场景应用（MiroFish、MAIC、提示词优化台） |
| 价值主张 | “Quality in, quality out”：解析质量决定答案上限 [H] | 可验证：scope、版本、证据、评测门禁都可以复核 |
| 目标用户 | 需要快速搭建知识库问答/Agent 的企业与个人 | 当前为单工作区内部使用；商用首版目标为单工作区、多用户、多知识库 |
| 技术栈 | Python 后端（API Server + Task Executor）、React/TypeScript 前端 [H] | TypeScript 全栈：Next.js 16.2.6、React 19.2.6、LangChain 1.5.10、LangGraph 1.4.13、zod 4（`package.json`） |
| 状态与存储 | MySQL 存元数据，MinIO 存原文件，Redis/Valkey 作队列与缓存；Doc Engine 默认 Elasticsearch，可选 Infinity/OpenSearch [H] | PostgreSQL 17 为权威状态，Milvus 2.5.10 存向量，Elasticsearch 9.5.3 做 BM25，Neo4j 5.26 Community 存图谱；MinIO+etcd 只服务 Milvus（`docker-compose.local.yml:84-172`） |
| 后台计算 | Task Executor 消费 Redis 队列，完成解析、切分、Embedding、图谱和 RAPTOR [H] | `graph-control-worker`、`search-index-worker` 两个 Node worker；统一发布的解析/切分/Embedding 仍在请求内同步执行（商用计划 §2） |
| 界面形态 | 完整控制台：知识库、Chat、Search、Agent、文件、模型、团队 [H/M] | 问答首页、文档管理/搜索、评测/可观测，以及十余个实验页（`src/components/HomeHeader.tsx:28-51`） |
| 集成方式 | HTTP API、Python SDK、OpenAI 兼容接口、网页嵌入、MCP Server [M] | 内部 Next.js API Route；没有公开版本化 API、SDK 或 API Key |
| 许可 | Apache-2.0 [H] | 私有仓库 |
| 交付与部署 | Docker Compose 多 profile、Helm [M]；最低 4 核 CPU、16 GB 内存、50 GB 磁盘 [H] | 本地 `pnpm dev` 一键启动；生产为 standalone 构建 + pm2 + nginx 网关 + GitHub Actions（`deploy/songuu/`） |

## 3. 架构总览

### 3.1 RAGFlow（依据公开架构描述抽象）

```mermaid
flowchart LR
    U["Web 控制台 / HTTP API / Python SDK"] --> API["API Server（Python）"]
    API --> DB[("MySQL：用户 / 知识库 / 文档元数据")]
    API --> OBJ[("MinIO：原文件")]
    API --> Q[("Redis：任务队列 / 缓存")]
    Q --> TE["Task Executor"]
    TE --> P1["DeepDoc：OCR / 版面识别 / 表格结构识别"]
    TE --> P2["可选解析器：MinerU / Docling / VLM"]
    P1 --> CK["模板切分 + 自动关键词 / 问题"]
    P2 --> CK
    CK --> EB["Embedding"]
    CK --> EN["GraphRAG / RAPTOR 增强"]
    EB --> DE[("Doc Engine：ES / Infinity / OpenSearch<br/>向量 + 全文 + 元数据 + 图谱块同库")]
    EN --> DE
    API --> QA["查询分析：分词 / 词权重 / 同义词<br/>多轮改写 / 跨语言 / 关键词抽取"]
    QA --> RC["多路召回：全文 + 向量"]
    DE --> RC
    RC --> RS["加权融合 / 可选 Rerank / 相似度阈值"]
    RS --> GEN["LLM 生成 + 引用插入"]
    API --> AG["Agent 运行时：画布组件 / 工具 / MCP / 代码沙箱"]
    AG --> RC
```

架构要点：

- **单 Doc Engine 承载全部检索数据。** 向量、全文 token、元数据和图谱块写入同一索引 [H/M]，过滤与召回天然一致，但检索能力受限于所选引擎。
- **入库全部异步。** API 只负责落盘和建任务，重计算全部在 Task Executor 中完成 [H]。
- **“模板”是一级概念。** 解析器与切分器按文档类型选择，而不是统一切分 [H]。

### 3.2 rag-system（当前代码）

```mermaid
flowchart TB
    subgraph IN["入库"]
        UP["上传：/api/upload 10MB<br/>统一发布 2MB Base64"] --> PR["document-parser：13 种扩展名<br/>pdf-parse / LiteParse（可选 OCR）"]
        PR --> SP["递归字符切分 500/50<br/>source-aligned 字符偏移"]
        SP --> CX["Contextual Retrieval v2（默认 off）"]
        CX --> EM["Embedding：Ollama / SiliconFlow / OpenAI / custom"]
        EM --> MV[("Milvus：scoped dense")]
        SP --> PG[("PostgreSQL：发布控制 / Outbox / 原文 / Trace")]
        PG -->|Outbox| EW["search-index-worker"]
        EW --> ES[("Elasticsearch：BM25（cjk），不存向量")]
        PG -->|自动构建| GW["graph-control-worker"]
        GW --> NEO[("Neo4j：版本化 Graph Snapshot")]
    end
    subgraph ASK["问答 POST /api/ask"]
        RQ["request-context：tenant / corpus / role / capability"] --> RT["conversation-router：日期 / 算术 / 模型直答"]
        RT --> KN["RagKernel + policy"]
        KN --> PL["retrieval-plan + lane-executor"]
        PL --> L1["dense lane"]
        PL --> L2["BM25 lane"]
        PL --> L3["Graph lane 1–2 跳（默认 off）"]
        PL --> L4["PDF visual lane（默认 off）"]
        L1 --> FU["应用层 RRF / ES 故障降级 dense"]
        L2 --> FU
        FU --> RR["可选 rerank（5s 上限）"]
        RR --> CC["context-composer：校验 / 去重 / 4000 token / 编号"]
        L3 --> CC
        L4 --> CC
        CC --> AG["createAgent：snapshot / bounded ≤2 次补搜"]
        AG --> CI["引用诊断 + 重授权预览 + cache identity"]
    end
    MV -.-> L1
    ES -.-> L2
    NEO -.-> L3
```

当前有两条问答路径。商用计划把统一发布路径定为主入口，两者差异如下（统一发布列据商用计划 §2）：

| 项 | 普通（canonical）路径 | 统一发布路径（商用主入口） |
| --- | --- | --- |
| 召回 | dense 必选；ES 由 `RAG_ELASTICSEARCH_MODE`（off/shadow/active）控制，未配置不启用；Graph、PDF visual、ordered context 按开关 | 固定 hybrid；不使用 `similarityThreshold`（`src/app/api/ask/publication-runtime.ts:31,37`） |
| Rerank | 可选 lane，5 秒上限，失败时保留原排序 | 无（`docs/architecture/rag-evaluation.md`“支持范围”） |
| Agent | `createAgent` snapshot（默认）/ bounded | 不接入；请求中的 Agentic 等选项被静默忽略（计划改为返回 422） |
| 输出 | 草稿流式 | 整体 JSON（`publication-runtime.ts:63`） |
| 视图规模 | — | 上限 128 文档 / 4096 分块（`src/lib/documents/publication-view.ts:62,65`） |
| 评测入口 | scoped agent eval（fixture 检索） | live eval 调用真实 Ask |

## 4. 能力对照总表

“判断”列只描述能力形态，不代表效果。

### 4.1 文档解析

| 能力 | RAGFlow | rag-system | 判断 |
| --- | --- | --- | --- |
| 支持格式 | Word、PPT、Excel、TXT、Markdown、HTML、PDF、图片、扫描件、结构化数据、网页、邮件 [H/M]；音频需配置 ASR 模型 [M] | `.txt .md .markdown .pdf .xlsx .xls .csv .docx .doc .json .epub .mobi`（`src/lib/document-parser.ts:11-24`）；不支持 PPTX、HTML、图片、邮件（PPTX 解析只用于 MAIC 课堂）。`.doc` 与 `.docx` 共用 mammoth 分支（`:321-322`），旧版二进制 `.doc` 能否解析未验证 | RAGFlow 领先 |
| 扫描件 OCR | DeepDoc 内置 OCR [H] | 默认 pdf-parse 没有 OCR；可设 `PDF_PARSE_PROVIDER=liteparse` 加 `PDF_PARSE_OCR_ENABLED` 启用 LiteParse OCR（`src/lib/pdf-parser.ts:3,48-58`），LiteParse 默认最多解析 1000 页（`:26`） | RAGFlow 领先 |
| 版面分析 | 识别 10 类版面元素：正文、标题、图、图注、表、表注、页眉、页脚、参考文献、公式 [H] | 无；LiteParse 文本项按阅读顺序重组（`pdf-parser.ts:143`），页间用 `\n\f\n` 分隔 | RAGFlow 领先 |
| 表格结构识别 | TSR 识别行、列、列头、投影行头、跨行/列单元格，表格转为 HTML 或自然语言句子 [H] | 无表格结构识别；Excel 经 xlsx 转为文本；DOCX 用 `mammoth.extractRawText`，表格与标题结构丢失（`document-parser.ts:226-238`） | RAGFlow 领先 |
| 图片/图表理解 | 可用多模态模型理解 PDF/DOCX 内的图片 [M]；Picture 模板 [M] | 查询时的 PDF 视觉通道：渲染页面图片、识别视觉意图、调用 VLM 分析；默认 `RAG_PDF_VISUAL_MODE=off`，单次分析超时 30 秒、并发 1（`src/lib/rag/multimodal/pdf-modality-router.ts:10-14,64-69`）；统一发布路径不接入 | RAGFlow 领先；本项目有查询时视觉回答的雏形 |
| 外部解析器 | PDF 可选 MinerU、Docling，或用 VLM 作解析器 [M] | 两个内置 provider，没有解析器插件接口 | RAGFlow 领先 |
| 解析结果定位 | chunk 保留页码与坐标，可在原 PDF 上高亮 [M] | chunk 保留源文字符偏移（`src/lib/source-aligned-chunking.ts`）和 PDF 页文本数组，没有坐标 | RAGFlow 领先 |

### 4.2 切分与知识增强

| 能力 | RAGFlow | rag-system | 判断 |
| --- | --- | --- | --- |
| 切分策略 | 十余种模板：General、Q&A、Resume、Manual、Table、Paper、Book、Laws、Presentation、Picture、One、Tag、Email、Audio 等 [H/M]；新版 Ingestion Pipeline 可编排“解析器 → 切分器 → 转换器 → 索引” [M] | 单一 `RecursiveCharacterTextSplitter`，分隔符含中英文句读（`src/lib/document-pipeline.ts:804-807`） | RAGFlow 领先 |
| 切分参数 | 按知识库配置 chunk token 数、分隔符、版面识别、Excel 转 HTML 等 [H] | `chunkSize` 100–4000，`chunkOverlap ≤ chunkSize/2`，默认 500/50（`document-pipeline.ts:256-257,782-791`）；统一发布硬编码 500/50（`publication-upload.ts`，商用计划 §2） | RAGFlow 领先 |
| 预览与人工干预 | 切分结果可视化；可编辑、启停单个 chunk，补充关键词和问题 [H] | 没有 chunk 编辑或启停界面；“预览与入库同引擎”列为 T06 | RAGFlow 领先 |
| 父子/层级切分 | 按标题层级切分 [M]；子 chunk 检索的具体形态 [L] | 无；T06 计划作为显式模式 | RAGFlow 领先（细节待复核） |
| 自动关键词/问题 | 每个 chunk 由 LLM 生成 N 个关键词或问题，参与检索加权 [H] | 无 | RAGFlow 领先 |
| 上下文增强 | 未见与 Contextual Retrieval 等价的内置项 [L] | Contextual Retrieval v2：LLM 为每个 chunk 生成上下文前缀，默认 off（`document-pipeline.ts:212-218,260-263,1305`） | 本项目独有 |
| RAPTOR 摘要树 | 知识库级开关：递归聚类加 LLM 摘要，摘要作为额外 chunk 入索引 [H] | 无 | RAGFlow 领先 |
| 标签与元数据 | Tag 标签集自动打标；文档级元数据，对话中按元数据过滤 [M] | 统一发布记录来源元数据（迁移 `0026_publication_source_metadata.sql`）；无用户自定义元数据 schema 和过滤（T04） | RAGFlow 领先 |

### 4.3 索引与检索

| 能力 | RAGFlow | rag-system | 判断 |
| --- | --- | --- | --- |
| 向量存储 | 存在 Doc Engine 的向量字段中；可选 Infinity，支持 dense、sparse、tensor 混合检索 [H] | Milvus/Zilliz scoped dense；ES 启用时 Milvus 原生 BM25 让位，避免词法信号重复计权（`docs/architecture/agentic-rag-current.md`） | 取舍不同 |
| 全文与中文分词 | 自研中文分词（`rag_tokenizer`，细粒度切词）+ 词权重 + 同义词，构造加权全文查询 [M] | ES `cjk` analyzer（双字 bigram）；在 `content` 和 `source^0.2` 上做 `multi_match best_fields`（`src/lib/elasticsearch/lexical-index.ts:50-54,119-122`）；无同义词和词权重 | RAGFlow 领先 |
| 融合 | 关键词相似度与向量相似度加权，默认向量权重 0.3（关键词 0.7）[M] | 应用层 RRF `milvus-elasticsearch-rrf/v1`，状态分为 dense-only/shadow/fused/degraded（`src/lib/rag/retrieval/milvus-elasticsearch-fusion.ts:5,10`）；权重不可配 | 取舍不同：RAGFlow 可调，RRF 不依赖分数校准但不可调 |
| Rerank | 可选 rerank 模型；选中后用 rerank 分替代向量分参与加权 [M]；支持厂商多 | SiliconFlow（默认 `BAAI/bge-reranker-v2-m3`）、Cohere、Voyage（`src/lib/rag/retrieval/rerank-providers.ts:46,55-69,201-237`）；5 秒上限，失败保留原排序；**统一发布路径不重排** | 覆盖面 RAGFlow 领先，本项目的降级语义更严谨 |
| 阈值与 TopK | 相似度阈值（默认 0.2 [M]）、Top N、Top K 候选、向量权重，在对话和检索测试中均可调 [H/M] | canonical 路径可设 topK；统一发布不使用阈值，固定 4000 token 上下文 | RAGFlow 领先 |
| 元数据过滤 | 对话中按元数据自动或手动过滤 [M] | 只有服务端 scope 过滤（tenant/corpus/trust），没有业务元数据过滤 | RAGFlow 领先 |
| 查询理解 | 多轮问题优化、LLM 关键词抽取、跨语言查询 [M] | 查询扩展、对话扩展、意图蒸馏只在实验页；知识库检索当前不使用会话历史（`docs/architecture/conversation-routing.md`） | RAGFlow 产品化领先 |
| 检索测试 | 知识库“检索测试”页：调阈值、权重、rerank、图谱，查看命中 chunk 与分数 [H] | 有 `/document-search` 页和 `retrievalDetails` 诊断（rerank 是否实际执行、ES 是否降级），但没有可调参的检索测试台（T10） | UI 方面 RAGFlow 领先，诊断粒度本项目领先 |
| 语义缓存 | 未见内置 [L] | `SemanticCache` 相似度阈值 0.95（`src/lib/semantic-cache.ts:50`）；cache identity 绑定证据、模式、模型和提示词 | 本项目独有 |

### 4.4 生成与引用

| 能力 | RAGFlow | rag-system | 判断 |
| --- | --- | --- | --- |
| 引用生成 | 生成后按“句子—chunk”混合相似度插入引用标记；新版本也在提示词中要求模型标注 ID [M] | 编号绑定最后一次真正交给模型的 context pack；bounded 模式用结构化决策 `{action, query, answer, evidenceNumbers}`，必须显式选择来源 | 取舍不同（§5.4） |
| 引用校验 | 以相似度阈值作为隐式校验；不做蕴含判断 [L] | `reference-only` 编号校验，结果为 valid/missing/invalid，并明确声明不代表语义支持；引用缺失时仍返回成功答案（`src/lib/rag/citations/document-citations.ts:33`，T11） | 双方都没有语义校验；本项目对边界的说明更透明 |
| 原文预览 | 悬浮展示 chunk，可在 PDF 原文高亮定位 [M] | 服务端重新授权的引用预览 `src/app/api/ask/citations/preview/route.ts`；没有 PDF 坐标高亮 | 体验 RAGFlow 领先，授权本项目更严 |
| 无依据处理 | 可配置“空回复”：无召回时返回固定文案 [H] | 无 context 时受控拒答；abstention policy 分 shadow/active；结构化 abstain 动作 | 本项目更细 |
| 流式输出 | 支持 [H] | 普通路径为草稿流式；统一发布路径为整体 JSON（T09、AC-15） | 统一路径 RAGFlow 领先 |

### 4.5 知识图谱

| 能力 | RAGFlow | rag-system | 判断 |
| --- | --- | --- | --- |
| 构建方法 | 知识库级 GraphRAG，分 Light（LightRAG 风格）和 General（GraphRAG 风格）；可配置实体类型、实体消解和社区报告 [M] | `src/lib/entity-extraction.ts`：抽取 → gleaning → 实体消解 → 社区发现 → 摘要（`:7-8,265`）；也可导入 MiroFish ontology/graph-builder 产物；向量化成功后自动入队构建，进入 `validated` 后需显式激活 | 方法同源，相当 |
| 存储 | 图以特殊 chunk 存入 Doc Engine，不使用图数据库 [M] | Neo4j 原生；`GraphPointer`、`GraphSnapshot`、`DocumentVersion`、`Passage`、`Entity`、`Claim`、`Community` 带唯一约束，另有 Entity 全文索引（`src/lib/neo4j/schema.ts:17-61`） | 取舍不同：本项目查询能力强，运维更重 |
| 问答使用 | 对话中开启“使用知识图谱”后，把实体、关系、社区报告和 N 跳路径拼入上下文 [M] | Graph lane 以 dense 种子在固定图谱、单文档身份内扩展 1–2 跳，返回原文 Evidence；只有规则识别的 global/multi-hop 问题才触发，默认 off；shadow 结果在生成前移除（`docs/architecture/2026-10-22-neo4j-general-usage.md` §2） | RAGFlow 开箱更易用 |
| 覆盖范围 | 知识库级聚合 [M] | 每个 tenant/corpus 只有一个活动指针，当前构建产物只含一个文档；社区检索按关键词 `CONTAINS` 匹配已有摘要（`src/lib/knowledge-graph/neo4j-query-port.ts:49-55`） | RAGFlow 领先 |
| 溯源与版本 | 未见图版本化发布 [L] | graphVersion、Claim → Passage 来源、PostgreSQL 发布指针与 Outbox 投影 | 本项目领先 |

### 4.6 Agent 与编排

| 能力 | RAGFlow | rag-system | 判断 |
| --- | --- | --- | --- |
| 编排形态 | 可视化画布，提供 Begin、Agent、Retrieval、Message、Categorize、Switch、Iteration、等待用户输入、代码、HTTP 等组件和模板；支持多 Agent [M] | 无可视化编辑器；`createAgent` scoped retrieval agent；`@xyflow/react` 只用于 LangSmith trace 图（`src/components/LangSmithReactFlowGraph.tsx`） | 通用性 RAGFlow 领先；商用计划把画布列为非目标 |
| 工具与 MCP | 内置检索、网页搜索、Wikipedia/PubMed/arXiv、SQL 执行、邮件等工具；可接入 MCP Server，自身也可作为 MCP Server [M] | 只有 `read_scoped_rag_context`、`search_scoped_rag_context` 两个只读工具；全仓没有 MCP 依赖 | RAGFlow 领先 |
| 代码执行 | Python/JS 代码组件，运行在 gVisor 沙箱 [M] | 无；算术用有限语法解析器（`src/lib/rag/local-calculator.ts`） | RAGFlow 领先 |
| Deep Research / Text2SQL | 内置联网 Deep Research 推理和 Text2SQL 模板 [M] | 有 Reasoning RAG 实验页；无 Text2SQL | RAGFlow 领先 |
| Agent 安全边界 | 画布配置哪些工具，模型就可调用哪些工具 | scope 在模型运行前冻结；模型不能提供 tenant、corpus、filter、URL；工具调用次数、时间和证据预算都有硬上限 | 本项目领先 |
| 能力路由 | 用画布的 Categorize/Switch 组件配置 | `conversation-router/v1` 确定性直答日期、时区、算术和当前模型，不调用模型或向量库 | 本项目更轻量、可控 |
| Durable 执行 | 未见幂等、租约、重放合同 [L] | Durable Ask：idempotency、checkpoint、lease、replay（`src/lib/rag/core/durable-ask-workflow.ts`） | 本项目领先 |

### 4.7 数据、平台与运维

| 能力 | RAGFlow | rag-system | 判断 |
| --- | --- | --- | --- |
| 数据源 | 本地上传；同步 Confluence、S3、Notion、Discord、Google Drive 等 [M] | 只能上传；`sync:notion` 是把技术博客 Markdown 推送到 Notion 的出站脚本（`NOTION_SYNC.md`），不是入库连接器 | RAGFlow 领先 |
| 入库任务 | Redis 队列 + Task Executor，支持进度、取消、重新解析 [H] | 前半段在请求内同步完成，单进程准备槽，整体限时 30 秒（`publication-upload.ts`，T05）；后半段走 PostgreSQL 发布队列，有恢复机制 | 前半段 RAGFlow 领先，后半段本项目更严谨 |
| 文档生命周期 | 启用/停用、删除、重新解析 [H] | 发布控制有 CAS、seal、grant journal、recovery worker；但统一发布模式下删除和启停返回 503（`src/app/api/documents/route.ts:63-64,74`，T07） | 取舍不同 |
| 多知识库 | 多知识库，一次对话可选多个库（要求使用同一 Embedding 模型）[M]；有 chunk 后不能更换 Embedding 模型 [M]；知识库级 page rank 加权 [M] | 只有一个固定 corpus（`src/lib/security/request-context.ts:158-160,179-181`）；多知识库在 T03/T04 | RAGFlow 领先 |
| 身份与团队 | 注册登录、团队邀请、知识库“仅自己/团队”可见 [H]；OAuth/OIDC [M] | 角色分 owner/admin/member/viewer，配有 capability 矩阵（`request-context.ts:4,80`）；单租户共享 Token，角色默认 owner（`:244`）；公开模式下匿名访客即 owner（T00） | RAGFlow 领先 |
| 模型厂商 | 数十家云端与本地厂商；模型类型覆盖 chat、embedding、rerank、img2txt、ASR、TTS；在控制台填写 Key [H/M] | LLM：ollama、openai、azure、custom、openrouter、lemonade（`src/lib/model-config.ts:43`）；Embedding：ollama、siliconflow、openai、custom（`src/lib/embedding-config.ts:134`）；Rerank 3 家；以环境变量为主 | RAGFlow 领先 |
| 模型容量治理 | 未见本地模型并发治理 [L] | 新启动的 Ollama 限单模型、单执行槽；provider admission 队列满时返回 503（`src/lib/models/provider-admission.ts`） | 本项目有 |
| 开放 API | REST（数据集、文档、chunk、检索、对话、会话、Agent）、Python SDK、OpenAI 兼容接口、嵌入组件 [M] | 没有公开 API 合同、SDK 或 API Key | RAGFlow 领先 |
| 可观测 | 对话日志；Langfuse 集成 [M] | LangSmith（只发不含正文的 root，含正文的 child span 不外发）、PostgreSQL trace store、Trace-Trie、`retrievalDetails` 分阶段诊断 | 本项目更细 |
| 评测 | 检索测试页（人工观察）；未见数据集级离线评测 [L] | V2 人工审核数据集、实验契约冻结、分阶段 Recall/MRR/nDCG、确定性事实核对、可选评审模型及校准、反馈回归、`/rag-evaluation` 页面 | 本项目领先 |
| 用量与配额 | 未见配额和费用账本 [L] | provider 用量观测区分 provider/partial/unavailable；没有持久账本和工作区配额（T13） | 双方都缺商用级配额 |
| 部署 | Compose 多 profile（ES/Infinity/OpenSearch、CPU/GPU）、Helm [M]；要求 Docker ≥ 24.0.0、Compose ≥ v2.26.1，ES 需 `vm.max_map_count ≥ 262144` [H]；官方镜像以 x86 为主 [M] | `pnpm dev` 自动拉起 6 个依赖，执行迁移并启动 2 个 worker；生产为 standalone + pm2 + nginx；无 K8s/Helm | 标准化 RAGFlow 领先 |
| 备份恢复 | 依赖各组件自身的备份手段 [L] | 没有一致性备份/恢复脚本（T14a） | 双方都需自建 |

### 4.8 分层汇总

| 层 | 判断 | 一句话 |
| --- | --- | --- |
| 文档解析 | RAGFlow 明显领先 | DeepDoc + 外部解析器，对比本项目以文本层抽取为主 |
| 切分与增强 | RAGFlow 领先 | 模板、可视化、自动增强，对比单一递归切分；本项目独有 Contextual Retrieval 和 source offsets |
| 索引与检索 | 互有长短 | RAGFlow 中文词法和可调参数强；本项目 scope 化、降级语义和诊断强 |
| 生成与引用 | 互有长短 | RAGFlow 体验好；本项目合同严谨 |
| 知识图谱 | 互有长短 | RAGFlow 知识库级、开箱即用；本项目版本化、可溯源 |
| Agent 与编排 | 通用性 RAGFlow 领先 | 本项目刻意收窄为受限检索 Agent |
| 平台与产品化 | RAGFlow 明显领先 | 多知识库、身份、API、连接器、模型厂商 |
| 一致性、评测与治理 | 本项目明显领先 | 发布控制面 + 评测门禁 |

## 5. 关键差异深挖

### 5.1 文档解析：差距最大，对商用影响也最大

RAGFlow 的前提是，解析错误会一路传导到召回和引用，后面的环节无法弥补。DeepDoc 先做 OCR，再识别版面元素（区分正文、标题、表格、页眉页脚），然后用 TSR 还原表格结构，最后按模板组装 chunk。页眉页脚等噪声块在组装时可以丢弃，表格转为 HTML 或“列名: 值”形式的句子 [H/M]。

本项目目前主要抽取文本层：

- 扫描件默认没有 OCR。
- 双栏、页眉页脚、脚注会混入正文。
- DOCX 表格被 `extractRawText` 拉平，标题层级也随之丢失。

这会降低召回与引用质量。商用计划 AC-14 已把“扫描件 OCR 时效单独报告”列为一档，说明计划已识别出这条差距，但 T06 尚未定义解析器的扩展方式。

建议在 T06 中引入**解析器插件接口**，让解析结果以“版面块”而不是纯文本输出，切分基于块进行。示意：

```ts
// 解析结果按版面块输出：切分器据此做标题层级/表格行切分，引用据页码与坐标高亮
type DocumentBlockType = 'title' | 'text' | 'table' | 'figure' | 'list' | 'equation' | 'header' | 'footer';

interface DocumentBlock {
  readonly blockType: DocumentBlockType;
  readonly text: string;
  readonly tableHtml?: string;                 // 保留表格结构，供 table-row 切分
  readonly pageNumber?: number;
  readonly boundingBox?: readonly [number, number, number, number];
  readonly headingPath: readonly string[];     // 所属标题链，供 heading 切分与上下文前缀
  readonly sourceStartOffset: number;          // 相对规范化全文，维持 source-aligned 不变式
  readonly sourceEndOffset: number;
}

interface ParsedDocumentV2 {
  readonly parserId: 'pdf-parse' | 'liteparse' | 'docling' | 'mineru';
  readonly parserVersion: string;              // 进入配置指纹：变更即触发新代际（AC-07）
  readonly contentHash: string;
  readonly blocks: readonly DocumentBlock[];
}

interface DocumentParserPort {
  parse(input: { fileName: string; bytes: Uint8Array; signal: AbortSignal }): Promise<ParsedDocumentV2>;
}
```

实现顺序：

1. 现有 pdf-parse 和 LiteParse 包装成 `text` 块，作为快速路径，行为不变。
2. 新增一个外部版面解析器 sidecar（§9 方案 B）。
3. 页眉页脚默认不入索引。
4. `parserId@parserVersion` 写入知识库配置修订和发布身份。

### 5.2 切分：模板与单一递归切分

RAGFlow 的“模板”本质上是“按文档类型选定的结构识别规则 + 合并策略” [H/M]，例如：

- Q&A：一问一答为一个 chunk；
- Table：每行一个 chunk，并带上列头；
- Manual、Laws、Book：按标题层级切分；
- Paper：按章节切分，摘要单独成块；
- Presentation：一页一块；
- One：整篇一块。

本项目只有递归字符切分。它的优势是保留了源文字符偏移，引用能回读到原文区间，这一点必须保留。建议把切分模式做成知识库级的 `chunkProfile`：

| profile | 适用资料 | 依赖 |
| --- | --- | --- |
| `general` | 通用文本，等同现状 | 无 |
| `heading` | 手册、制度、法规、书籍 | 版面块的 `headingPath` |
| `table-row` | 表格、清单、价目表 | `tableHtml` 或 xlsx 行 |
| `page` | 幻灯片、扫描件 | 页码 |
| `qa` | FAQ | 问答对识别规则 |
| `one` | 短文档、合同条款卡片 | 无 |
| `parent-child` | 长文档，以小块召回、大块供上下文 | 父子 offsets（T06 已列） |

按商用计划 §4，chunkMode 创建后不能原地切换，需要新建知识库或全量重建。RAGFlow 也有类似约束：有 chunk 后不能更换 Embedding 模型 [M]。T06 的验收“预览与最终分块同 hash”可直接沿用。

### 5.3 检索：可调加权与 RRF；中文分词

**融合方式。** RAGFlow 的综合分可理解为“关键词相似度 × (1 − w) + 向量相似度（或 rerank 分）× w”，w 默认 0.3，再用相似度阈值（默认 0.2）过滤 [M]。这种方式的优点是可调、直观，代价是分数尺度需要校准，跨模型时阈值可能失效。本项目使用 RRF，只依赖排名，对分数校准不敏感，但不能调权重，RRF 分也没有绝对阈值意义。商用计划 AC-04 已明确“不把 RRF 分数当 cosine 分数”，T04 也已列出 `fusion（rrf，或 weighted 的 semanticWeight/keywordWeight）`。建议两种都支持，阈值只作用于有明确语义的评分阶段（dense cosine 或 rerank 分）。

**中文词法检索是被低估的差距。** RAGFlow 的关键词侧包括：

- 细粒度中文分词；
- 词权重；
- 同义词扩展；
- 对关键词和问题字段加权 [M]。

本项目用 ES `cjk` analyzer，按双字 bigram 切分。它的中文召回尚可，但会产生大量无意义的二元组，精度偏低，也没有同义词和词权重。建议在 T09 中增加中文分析子字段，并利用 §5.2 的增强字段：

```json
{
  "content": {
    "type": "text",
    "analyzer": "cjk",
    "fields": {
      "zh": { "type": "text", "analyzer": "smartcn" }
    }
  },
  "keywords":  { "type": "text", "analyzer": "smartcn" },
  "questions": { "type": "text", "analyzer": "smartcn" }
}
```

查询时 `multi_match` 的字段改为 `["content", "content.zh^1.2", "keywords^2", "questions^1.5", "source^0.2"]`，具体权重由 T12a 基线调参决定。分析器的选择与约束：

- `analysis-smartcn` 是 Elastic 官方插件，随 ES 版本发布，是最稳妥的默认选项。
- IK 分词在中文业务词上通常更好，但需确认是否有匹配 ES 9.5.3 的版本 [L]。
- 改 mapping 需要新建索引代际，并遵循 AC-07。

**检索测试台。** RAGFlow 的检索测试页是知识库产品的核心调试工具 [H]。本项目的 `retrievalDetails` 诊断其实更细（能区分 rerank 是否实际执行、ES 是否降级），只是没有可调参的界面。T10 的检索调试应复用 T09 的执行服务，展示 dense、lexical、融合、rerank、context 各阶段的候选和分数，保证三个入口执行一致（T09 的验收要求）。

### 5.4 引用：后置相似度插入与编号合同

| 维度 | RAGFlow 后置插入 [M] | 本项目编号合同 |
| --- | --- | --- |
| 做法 | 生成后对每句与候选 chunk 计算混合相似度，超过阈值即插入引用 | 模型基于编号上下文作答；结构化模式必须显式给出 `evidenceNumbers` |
| 优点 | 模型不必遵循格式，用户总能看到引用 | 编号与实际交付的证据一一对应，可审计 |
| 风险 | 相似度高不等于句子受该来源支持，可能“贴错”引用 | 依赖模型遵循格式；引用缺失时当前仍返回成功（T11 待修） |

**不建议照搬后置插入。** AC-09 明确要求“不伪造或机械追加引用”，相似度插入属于机械追加。可借鉴的做法是把“句子—证据相似度”用作评测与诊断信号，发现“编号有效但内容无关”的引用。这类引用正是编号校验 `reference-only` 识别不出来的。PDF 坐标高亮这一体验值得借鉴，它依赖 §5.1 解析结果中的 `boundingBox`。

### 5.5 图谱：内嵌 Doc Engine 与 Neo4j 原生

RAGFlow 把图存进 Doc Engine，复用同一套过滤和召回，运维最轻，开一个开关就能按知识库使用 [M]。代价是没有图查询语言，难以做有方向、有类型的路径推理和版本化溯源 [L]。

本项目的 Neo4j 方案在溯源上更强：graphVersion 加上 Claim → Passage，并有发布指针和 Outbox 投影。但当前“可用性”偏弱：活动图只有单文档，默认 off，只在规则识别的问题上触发。`2026-10-22-neo4j-general-usage.md` 的 U0–U5 路线方向正确。从 RAGFlow 可以借鉴三点：

- 知识库级聚合（对应 U3）。
- 在对话层提供显式的“使用知识图谱”开关，并在回答中说明是否实际采用了图谱。
- 可配置的实体类型。

图谱构建会消耗大量 LLM 调用（抽取、gleaning、社区摘要都要调用模型）。T13 的用量账本应把构建成本计入工作区预算。

### 5.6 Agent：通用平台与受限内核

RAGFlow 是通用低代码 Agent 平台，本项目则是 RAG 专用的受限 Agent。商用计划把“通用低代码工作流平台”列为首版非目标，这个判断与本对比一致。本项目的核心价值在证据可信，画布会显著扩大攻击面和验收面，例如代码沙箱、任意 HTTP 调用和工具注入。如果后续需要接入外部生态，成本最低的路径是**先把只读、受 scope 约束的检索暴露为 MCP Server**，而不是建设画布。

### 5.7 控制面与评测：本项目的护城河

RAGFlow 解决“好用”，本项目解决“可证明”：

- **发布一致性**：PostgreSQL 为权威，跨 Milvus、ES、Neo4j 用 Outbox 可靠投影，配合 CAS、seal 和代际。已撤回的资料不会因回滚或旧索引恢复而重新可见（商用计划“安全边界”）。
- **评测**：配置漂移即失败；分阶段指标缺少观测时保留 `null`，不伪造；用量区分实测、部分、估算和缺失；必须人工审核后才能冻结数据集。

RAGFlow 用户通常要借助外部工具评测 [L]。这部分应继续投入（T12a/T12），并把“解析器 / chunkProfile / 分析器切换”纳入同一评测矩阵。§5.1–§5.3 的每项改进，都要用 T12a 基线证明收益，再作为默认值。

### 5.8 部署与资源

RAGFlow 单独部署就要求 16 GB 以上内存 [H]，内置 MySQL、Redis、MinIO、ES 一整套组件。本项目已有 PostgreSQL、Milvus（含 etcd、MinIO）、ES、Neo4j，加上 Ollama，栈同样很重。如果再并行部署一套 RAGFlow，资源和运维面大约翻倍，组件存在重复（两套 ES、两套对象存储），文档生命周期也要在两套系统之间对账。这是 §9 不推荐方案 C、D 的主要原因。

## 6. 设计取舍对照

| 取舍 | RAGFlow 的选择 | 本项目的选择 | 各自代价 |
| --- | --- | --- | --- |
| 存储 | 单 Doc Engine 同库存放所有检索数据 | 多引擎各司其职，PostgreSQL 为权威 | RAGFlow 受限于单引擎能力；本项目一致性复杂（26 个迁移、大量 `publication-*` 模块） |
| 语言生态 | Python，便于复用 OCR/版面/CV 模型 | TypeScript 单体，前后端一体 | 本项目做重型解析需要外部服务 |
| 产品策略 | 先易用，提供丰富开关 | 先证明，用合同和门禁控制 | RAGFlow 开关多、组合验证难；本项目上线慢、可配置项少 |
| 引用 | 后置相似度插入 | 编号绑定交付快照 | 见 §5.4 |
| 图谱 | 存于 Doc Engine，按知识库使用 | Neo4j 原生，版本化 | 见 §5.5 |
| Agent | 通用画布 + 工具 + 沙箱 | 受限检索 Agent | 见 §5.6 |
| 租户模型 | 每个用户一个 tenant，团队共享 [M] | tenant/corpus scope，服务端决定 | 本项目尚未实现多用户 |

## 7. 本项目应保持而非向 RAGFlow 看齐的部分

1. scope 和 trust 在模型运行前冻结，工具不能开启其他 lane 或改变过滤条件。
2. 引用编号绑定最终交付快照，引用预览由服务端重新授权。
3. Outbox 投影、CAS 发布和撤回墓碑语义（T07/T08 推进中）。
4. 评测“缺观测即 `null`、漂移即失败”的纪律。
5. 确定性能力路由：日期、算术等直答不调用模型。
6. 安全测试套件 `test:rag-security`，以及 zip-safety、safe-external-url、错误与日志脱敏。

## 8. 对商用化计划 revision 2 的映射

下表只为细化已有任务提供参照，不修改计划中的 AC 与任务顺序。

| 计划任务 | RAGFlow 可参照的成熟形态 | 建议补充 |
| --- | --- | --- |
| T04 知识库配置 | 按库设置解析方法、chunk 模板、token 数、分隔符、自动关键词/问题、RAPTOR/图谱开关；Embedding 模型锁定 [H/M] | 配置 schema 增加 `parserId`、`chunkProfile`、`enrichment{keywords, questions}`；Embedding 模型在首次发布后锁定 |
| T05 异步入库 | Redis 队列 + Task Executor，支持进度、取消、重新解析 [H] | 沿用 PostgreSQL 租约队列，增加按页进度；“重新解析”定义为生成新 revision，而不是原地覆盖 |
| T06 解析切分与预览 | DeepDoc、模板、外部解析器、chunk 可视化 [H/M] | §5.1 解析器插件接口 + §5.2 chunkProfile；先接 Docling 或 MinerU 之一；表格行切分；预览与入库同 hash |
| T09 统一检索执行 | 加权融合、用 rerank 分替代向量分、阈值、Top N/Top K、元数据过滤 [M] | §5.3 中文分析子字段与增强字段 boost；fusion 支持 weighted；阈值按阶段生效 |
| T10 知识库控制台 | 检索测试页；chunk 列表、编辑、启停 [H] | 检索测试复用 T09 执行服务，展示各阶段分数；chunk 启停走发布墓碑语义，不直接改索引 |
| T11 证据与拒答 | 引用悬浮、PDF 高亮；“空回复”文案 [H/M] | 保持编号合同；PDF 高亮依赖 T06 的 `boundingBox`；“空回复”作为 abstain 文案配置；相似度对齐只用于诊断 |
| T03 用户与知识库授权 | 团队、知识库可见性、API Key [H/M] | API Key 按知识库 scope 授权；不照搬“每个用户一个 tenant”的模型 |
| T13 用量与配额 | 未见对应能力 [L] | 自研；把 OCR、解析、自动关键词/问题、图谱构建、RAPTOR 的模型成本计入账本 |
| T12/T12a 质量门禁 | 未见数据集级评测 [L] | 本项目优势；把解析器、chunkProfile、分析器纳入评测矩阵 |
| 首版非目标 | Agent 画布、MCP、数据源连接器 [M] | 继续作为非目标；后续优先做只读检索 MCP Server |

## 9. 集成路线评估

| 方案 | 做法 | 收益 | 成本 / 风险 | 结论 |
| --- | --- | --- | --- | --- |
| A：只借鉴 | 在现有架构内实现 chunkProfile、检索测试、中文分析器等 | 控制面、评测、引用合同完整保留 | 解析能力仍需外部组件或自研 | 默认路线 |
| B：专用解析 sidecar | 把 Docling（PDF/DOCX/PPTX/HTML/图片，含版面与表格）或 MinerU（PDF 转 Markdown/JSON，含版面、表格、公式、OCR）部署为内网 HTTP 服务，接入 §5.1 的 parser 插件 | 直接补齐 OCR、版面、表格；比 RAGFlow 轻得多；可按文件类型路由 | 新增 Python 服务及 CPU/GPU 资源；结果必须绑定 `documentVersion + contentHash + parserId@version`；需用 T12a 评测；许可：Docling 为 MIT [M]，MinerU 为 AGPL-3.0 [M]，商用前需法务确认 | **推荐，纳入 T06** |
| C：RAGFlow 作解析/切分服务 | 经 RAGFlow HTTP API 上传、解析，读取 chunk 及位置，再走本项目的 Embedding 与发布流程 | 一次获得 DeepDoc 与全部模板 | 多出一整套 MySQL/Redis/MinIO/ES（≥ 16 GB 内存）；两套文档生命周期需要对账；API 结构随版本变化；安全面扩大（需关闭注册、只走内网、独立凭据） | 只在需要其模板生态、且资源允许时评估 |
| D：迁移到 RAGFlow | 用 RAGFlow 替换现有 RAG 内核 | 产品面一步到位 | 丢失发布一致性、scope 冻结、证据合同和评测门禁；TS → Python 换栈；MiroFish/MAIC 集成需重做；租户模型与商用计划不同 | 不推荐 |

方案 B 的选型建议：

1. 先用 T12a 语料中的扫描 PDF、表格 PDF、DOCX 表格、双栏论文各取样本，对比 Docling 与 MinerU 的解析质量、耗时和资源占用。
2. 两者效果接近时优先选 Docling，许可更友好。
3. 中文扫描件明显更好时再考虑 MinerU，并先完成许可评估。
4. sidecar 只开放内网，禁止出网；设置文件大小、页数和超时上限。解析出的文本作为不可信数据进入后续流程（防提示词注入）。

## 10. 建议路线图

| 优先级 | 事项 | 落点 | 验收依据 |
| --- | --- | --- | --- |
| P0 | 解析器插件接口 + 一个版面解析 sidecar + 基于块的 chunkProfile（general/heading/table-row/page/one） | T06 | 代表样本在 T12a 上的 Recall@10 与引用可回读不劣化；预览与入库同 hash；AC-03、AC-05、AC-09、AC-14 |
| P0 | ES 中文分析子字段 + weighted 融合选项 + 分阶段阈值 | T09 | 中文子集的 Recall@10/MRR 对照 `cjk` 基线；AC-04、AC-07 |
| P0 | 可调参的检索测试台（复用 T09 执行服务） | T10 | 三个入口执行一致；AC-03、AC-04 |
| P1 | 自动关键词/问题增强（成本计入 T13） | T06/T09 之后 | 对照无增强基线；记录入库 token 成本 |
| P1 | 元数据 schema 与过滤 | T04/T09 | metadataFilter 只能引用已定义字段（计划 §4） |
| P1 | PDF 坐标高亮引用 | T11（依赖 T06 的 bbox） | 引用定位与原文一致；撤回后不可预览 |
| P1 | OpenAI 兼容 `/v1/chat/completions` + 按知识库授权的 API Key | T03 之后 | AC-01、AC-02 权限矩阵 |
| P2 | RAPTOR 或社区摘要，用于全局归纳题（与 Neo4j U4 二选一，先评测） | 独立任务 | 同语料对比主题覆盖、事实支持与成本 |
| P2 | 入站连接器（S3/WebDAV/Confluence），复用 T05 任务队列 | 独立任务 | 增量同步、撤回传播、权限映射 |
| P2 | 只读检索 MCP Server | 独立任务 | scope 由凭据决定，不由工具参数决定 |
| 不做 | 低代码 Agent 画布、代码沙箱、Text2SQL | — | 暂无需求，且与首版非目标冲突 |

## 11. 风险与注意事项

- **资料时效。** 本文 RAGFlow 部分基于 2026 上半年的资料，标为 M/L 的项可能已变化。在线复核前，不要把这些内容写进对外材料或决策记录。
- **许可。** RAGFlow 为 Apache-2.0，借鉴设计与集成都友好。MinerU 的 AGPL-3.0 [M] 和 Docling 的 MIT [M] 在采用前需再次核实。
- **资源。** 版面解析与 OCR 可能需要 GPU，或会显著拉长入库时间；AC-14 要求扫描件 OCR 时效单独报告，sidecar 的容量要计入部署 profile（T01）。
- **安全。** 外部解析服务和任何 RAGFlow sidecar 都扩大了攻击面。RAGFlow 历史版本曾披露远程代码执行、不安全反序列化类安全问题 [L，需按公告核实编号与修复版本]。只开放内网、使用独立凭据并做资源限制；解析结果按不可信数据处理。
- **一致性。** 解析器、切分 profile 或分析器的任何变化都会改变检索结果，必须进入配置指纹，以新代际构建、验证后切换（AC-07），不能原地改写。
- **评测纪律。** 每项替换都要附 T12a 基线对比，不凭单个样例主观判断（商用计划 §6 第 7 条）。

## 12. 需在线复核清单（RAGFlow）

1. 最新版本号、发布日期与 release notes（截至 2026-11）。
2. 许可是否仍为 Apache-2.0，是否存在企业版功能分层。
3. Ingestion Pipeline 的组件清单，以及它是否已成为默认入库方式。
4. 数据源连接器的当前清单与同步语义（增量、删除传播）。
5. MinerU、Docling、VLM 解析选项的配置与部署方式。
6. 检索默认值：向量相似度权重、相似度阈值、Top N/Top K、rerank 的计分方式。
7. 引用生成机制：相似度插入、提示词 ID，或两者并用。
8. GraphRAG 的存储与检索实现，以及 Light/General 方法的差异与成本提示。
9. Agent 组件、MCP 客户端与服务端、代码沙箱的当前形态。
10. Memory、Search 应用、嵌入组件、OAuth/OIDC 的支持情况。
11. 部署要求、镜像变体、ARM 支持、Helm Chart。
12. 是否新增内置评测或观测集成（例如 Langfuse）。
13. 历史安全公告的编号与修复版本。
14. 社区规模（Star、贡献者、发布频率）。

## 13. 参考

外部资料（需在线复核）：

- [RAGFlow 官网](https://ragflow.io/)
- [RAGFlow 文档](https://ragflow.io/docs/dev/)
- [RAGFlow GitHub](https://github.com/infiniflow/ragflow)、[DeepDoc 说明](https://github.com/infiniflow/ragflow/blob/main/deepdoc/README.md)
- [Infinity](https://github.com/infiniflow/infinity)
- [MinerU](https://github.com/opendatalab/MinerU)、[Docling](https://github.com/docling-project/docling)
- [Elasticsearch smartcn 分析插件](https://www.elastic.co/guide/en/elasticsearch/plugins/current/analysis-smartcn.html)

本仓库：

- [RAG 商用化实施计划 revision 2](../plans/2026-11-09-rag-commercial-readiness.md)
- [商用计划代码核对](../solutions/2026-11-09-rag-commercial-plan-code-verification.md)
- [当前 Agentic RAG 架构](../architecture/agentic-rag-current.md)
- [Neo4j 知识图谱通用问答方案](../architecture/2026-10-22-neo4j-general-usage.md)
- [RAG 评测](../architecture/rag-evaluation.md)
- [问答入口能力路由](../architecture/conversation-routing.md)
- [Dify/Coze/rag-system 能力对照（2026-05-25）](2026-05-25-platform-capability-matrix.md)
