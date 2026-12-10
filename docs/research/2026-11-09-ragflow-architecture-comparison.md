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
| P0 | 解析器插件接口 + 一个版面解析 sidecar + 基于块的 chunkProfile（general/heading/table-row/page/one） | T06；[真实 Docling 合成合同验收](../runbooks/docling-sidecar-validation.md)、[知识库显式 OCR](../runbooks/docling-knowledge-ocr.md) 本地通过；2026-11-20 [无分隔符文本准备快路径](../runbooks/document-preparation.md) 完成等价与性能对照，质量门禁仍待金标 | 代表样本在 T12a 上的 Recall@10 与引用可回读不劣化；预览与入库同 hash；小样本性能不代替AC-14容量验收；AC-03、AC-05、AC-09、AC-14 |
| P0 | ES 中文分析子字段 + weighted 融合选项 + 分阶段阈值 | T09；2026-11-11 [可选有界 rerank](../runbooks/publication-rerank.md) 接入共享 Ask/检索执行器，默认关闭；dense/rerank 阶段阈值本地合同通过，云重排评测待不可变模型身份 | 中文子集的 Recall@10/MRR 对照 `cjk` 基线仍待人工金标；AC-04、AC-07 |
| P0 | 可调参的检索测试台（复用 T09 执行服务） | T10；2026-11-11 [实际阶段候选](../runbooks/publication-candidate-stages.md) 展示及[评测观测校验](../runbooks/publication-stage-evaluation.md) 本地通过，省略/缺失不回填指标；未验证重排 revision 的评测明确阻断 | 工程阶段记录及完整性已验，三个入口质量门禁尚未整体完成；AC-03、AC-04 |
| P1 | 自动关键词/问题增强（成本计入 T13） | T06/T09 之后；2026-11-10 [离线实验](../runbooks/chunk-enrichment-experiment.md) 已接通真实分块、有界候选与逐次用量观察；在线接入仍待T13 | 对照无增强基线；记录入库 token 成本；未将合成样本当作质量验收 |
| P1 | 元数据 schema 与过滤 | T04/T09/T10；2026-11-10 [自定义文档元数据](../runbooks/custom-document-metadata.md) API、上传/检索界面及管理员schema/默认过滤编辑器本地接通；草稿/激活沿用T04，字段变化仍待重建 | metadataFilter 只能引用已定义字段（计划 §4）；快照绑定scope/修订；未知配置写入按head核对，不自动重发 |
| P1 | PDF 坐标高亮引用 | T11（依赖 T06 的 bbox）；2026-11-10 [页图与坐标预览](../runbooks/pdf-citation-preview.md) 本地实现和合成合同已验，未作真实语料金标质量结论 | 引用定位与原文一致；撤回后不可预览 |
| P1 | OpenAI 兼容 `/v1/chat/completions` + 按知识库授权的 API Key | T03之后；2026-11-11 [有限兼容接口](../runbooks/openai-compatible-chat.md) 支持JSON和原生最终答案的SSE交付；正式网关仍待发布gate | AC-01、AC-02；生成后再鉴权、SDK流消费/取消、无虚构usage；T09逐token执行未由本批替代 |
| P2 | RAPTOR 或社区摘要，用于全局归纳题（与 Neo4j U4 二选一，先评测） | 独立任务；2026-12-08 已落地 [raptor-summary-tree.ts](../../src/lib/rag/retrieval/raptor-summary-tree.ts)、[global-summary-comparison.ts](../../src/lib/rag/eval/global-summary-comparison.ts) 与实验脚本 `scripts/run-raptor-vs-community-experiment.mjs`（含撤回过滤与用量观测） | 同语料合成对照验证 13/13 通过、零陈旧泄漏；人工金标仍为 `humanGoldVerified=false`，正式采用须结合 T12a/T13 |
| P2 | 入站连接器（S3/WebDAV/Confluence），复用 T05 任务队列 | 独立任务；[Confluence 观察及离线准备](../runbooks/confluence-connector-observation.md)、[WebDAV 单个/整批/增量文档准备](../runbooks/webdav-connector-observation.md) 本地合同通过；2026-11-24补齐 [S3 观察及单个/整批/增量条件准备](../runbooks/s3-connector-observation.md)；2026-11-25补 [稳定来源文档身份清单](../runbooks/connector-document-identities.md)；2026-11-30补齐授权预检、首次持久绑定及T05原子接收；2026-12-01补齐发布前版本历史/CAS替换及旧任务取消（隔离PG实测）；已接通正式撤回与新版本T05接收的单事务交接（0052，隔离SQL发布实测）；S3与WebDAV条件GET/当前T06/T05首次接收桥接本地实测通过；Confluence当前页版本/ADF核对及文本投影/T06/T05首次接收也已隔离PG验收；三来源条件读取后发布前CAS替换已接通并隔离PG验证；显式正式撤回旧发布与新T05原子接收桥接也已三源隔离PG验收；三源首次接收到默认Worker准备/正式队列交接已回环HTTP+隔离PG验收（固定向量，未发布）；普通替换及embedding期间替换的旧Worker围栏也已三源实测；显式正式撤回后的默认Worker回滚/UNKNOWN交接也已三源验证（旧版SQL合成发布）；领取后begin的当前授权/配置/撤回队列及逻辑幂等门禁已三源实测；三源有效发布租约/资产暂存回读及缺后端身份拒发、旧入口绕过拒绝已验；暂存读取失效、failed同operation不可复活和final publish当前授权/配置重检已验；Milvus/ES缺seal逐项拒绝及双合成seal的原生SQL发布/引用/重放已验；生产intent预留/确认丢失核对与queued-staging-published队列状态SQL关联已验，发布后正式撤回的inactive/引用拒读/UNKNOWN核对也已验证；显式reenable真实adapter接受/UNKNOWN核对、新代际不得复用seal与接受不active已验；新代合成SQL重新发布/实时启用与旧引用边界已验（非完整runtime）；真实源同步、权限传播与完整provider发布尚未整体接通 | Confluence修改集与WebDAV条件GET/真实T06 hash、选择预校验/来源快照/累计资源边界已验；WebDAV支持TXT/Markdown/PDF/DOCX及增量；S3支持固定bucket/prefix的签名观察、单个/整批/同源差集If-Match GET与真实T06准备，共用选择/来源/累计预算预验、prefix/marker不读；三类来源的逻辑身份绑定scope/connector/远端命名空间，内容与读取身份变化保持逻辑ID，状态仍unbound；增量只准备新增/属性变化对象，旧观察不作为已提交基线；扫描PDF不执行OCR，未变化内容不复用；均不递归，不把不再可见当删除、不推进checkpoint；完整同步与权限映射仍待后续 |
| P2 | 只读检索 MCP Server | 独立任务；2026-11-10 本地有限实现与协议验收完成，生产开放待既有发布 gate | scope 由凭据决定，不由工具参数决定；见 [接入手册](../runbooks/readonly-retrieval-mcp.md) |
| 不做 | 低代码 Agent 画布、代码沙箱、Text2SQL | — | 暂无需求，且与首版非目标冲突 |

2026-11-11 问答展示补充：[受限判断与引用输出](../runbooks/answer-citation-presentation.md) 已有真实页面样例及工程回归。正向判断可输出完整原文依据；已识别否定/歧义问法明确限制当前能力，未把保守提示当作答否或语义质量通过。该补充不替代本表中的人工金标、Recall/MRR、授权映射或生产发布门禁。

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

## 14. 2026-11-30 连接器首次持久绑定验收

在既有来源身份清单之后，完成已接受上传任务的只读授权预检及首次持久绑定，见[运行手册](../runbooks/connector-document-identities.md)。新迁移0049保存来源逻辑ID与实际upload文档ID的关联收据；事务重新检查当前授权、任务归属、原件SHA/长度及活动配置。相同绑定幂等重放，不同绑定明确冲突；本批不替换映射，不派发或发布任务，不推进checkpoint。

真实隔离PostgreSQL验收通过（1/1，0跳过）：受限应用角色默认无新表权限，显式SELECT/INSERT后验证首次写入、重试、双独立连接并发只生成一条收据、冲突拒绝、禁止UPDATE、缺失/null字段拒绝、成员撤销、任务取消、配置漂移，以及COMMIT确认丢失后按原UUID核对。报告：`.codex-tmp/t08-provider-dispatch-drill-632b398fd7e221f6.json`；49个迁移只应用于临时无持久卷夹具，provider/model调用均为0，容器和临时凭据已清理。旧0001–0048保持不变，未迁移业务库。

定向回归66通过、1个实库默认跳过；迁移器18/18通过；文档入库回归1343通过、73个显式环境门禁跳过、0失败。最终TypeScript、定向ESLint及后端/安全复审通过。收据固定`sourceAclMapping=unverified`，仅确认调用方字节匹配已接受上传；本结果不代替真实源端ACL/条件读取、完整同步、人工金标质量或生产发布验收。下一步仍需设计来源版本变化时的绑定替换及T05实际交接。

## 15. 2026-11-30 连接器原件与T05任务原子接收

新增可信服务端`acceptAndBind`，复用已有T05存储，使原件、排队任务和首次映射在同一事务提交。沿用活动配置修订、当前授权、统一发布接收开关和受限数据库LOGIN能力门禁，不新增HTTP入口、迁移或自动来源抓取。版本替换仍拒绝覆盖旧映射，后续需独立设计历史/CAS及撤回。

隔离PG实际1/1通过，0跳过；报告`.codex-tmp/t08-provider-dispatch-drill-9697c9717f34c06f.json`。验证并发幂等、冲突及插入后故障的原件/任务/收据整体回滚、取消/暂停、未知提交按原UUID核对，并以真实T05租约领取和读源接口读回一致字节。生产能力检查要求受限角色真实LOGIN，owner及owner SET ROLE均拒绝。provider/model调用为0，未执行Worker准备或发布；临时容器/凭据清理完成，业务库未迁移或写入。

定向工程回归68通过、1个实库默认跳过；文档入库回归1345通过、73个环境门禁跳过、0失败；TypeScript、定向ESLint及后端/安全复审通过。该补充只验证来源原件进入T05的事务合同，未验证真实源ACL/条件读取、完整同步、版本替换、checkpoint或人工金标质量。

## 16. 2026-12-01 发布前版本历史与CAS替换

新增0050，保留0049锚点和收据原文，并回填版本1；版本历史和接收head通过同scope/逻辑来源/request/digest/revision的复合外键绑定。`acceptReplacement`要求旧UUID、收据摘要和revision均匹配，原子取消旧queued/running任务、接收新原件与T05任务、追加历史并更新head。failed/cancelled旧任务保持终态，其他actor或凭据不能接管。该head只表示接收版本，不是检索发布指针。

旧任务prepared或已观察到发布队列记录时，明确返回`CONNECTOR_MAPPING_WITHDRAWAL_REQUIRED`并整体拒绝。发布后版本替换仍需对接正式撤回，未以普通任务取消替代。沿用现有接收开关、授权和配置门禁；新表权限手动配置，历史无UPDATE/DELETE接口，保留历史会限制上传任务删除。未迁移业务库，未修改0001–0049。

真实隔离PG 1/1通过、0跳过，报告`.codex-tmp/t08-provider-dispatch-drill-8e0d9428fdb835ed.json`。包括第二临时数据库的0049存量升级、原账本checksum保持和二次0迁移，版本v1–v4历史、并发CAS一成一败、旧租约heartbeat/handoff失效、head更新后故障/取消/暂停整体回滚、未知提交按原UUID核对、跨actor拒绝及合成prepared头阻断。provider/model调用均为0，容器及临时凭据已清理；不代替真实发布/撤回、源ACL或人工金标质量验收。

定向回归70通过、1个实库默认跳过，迁移器19/19通过；文档入库回归1381通过、73个环境门禁跳过、0失败；TypeScript、定向ESLint及后端/安全最终复审通过。后续继续接入已进入发布流程的旧版本撤回及其替换门禁。

## 17. 2026-12-01 正式撤回与新版本原子接收

`acceptReplacementWithWithdrawal`显式接受来源绑定CAS及独立的发布生命周期revision/新撤回UUID，复用正式revoke协议撤回旧文档、取消旧发布队列，再接收新T05任务并记录历史。撤回后任何失败或取消均由同一最外层事务回滚；提交确认丢失按新上传原UUID及原撤回身份核对。旧撤回UUID已消费时不能开启新替换，防止后来重新发布的旧文档误用旧收据。普通发布前替换接口的阻断保持。

新增0052为历史记录撤回证据，以复合FK精确绑定旧scope/doc/actor/revision/revoke收据，不新增私表权限、不改既有撤回函数。当前scope排他配置锁串行化普通撤回与替换；双连接用`pg_blocking_pids`和未获advisory锁验证阻塞，再确认旧revision冲突。原锁序疑虑经核对0028实现排除，未将串行化测试当作旧死锁复现。

真实隔离PG 1/1通过、0跳过，报告`.codex-tmp/t08-provider-dispatch-drill-53cc228c31030058.json`，应用52迁移；真实协议+合成SQL封存验证旧发布退出视图、旧引用/暂存lease失效、队列取消、失败可见性回滚、历史证明及未知提交重放，以及owner夹具恢复重新发布后拒旧收据。provider/model调用为0，保留原件/发布资产，无物理删除；容器和凭据已清理。业务库未迁移，0001–0051未由本项修改。

定向71通过、1个实库默认跳过；迁移器19/19；文档回归1390通过、73个环境门禁跳过、0失败；TypeScript、定向ESLint和最终复审通过。新版本只进入T05，准备/发布前可能存在检索空档；不宣称新版本已发布，也不代替真实provider、HTTP重新启用、真实源条件/ACL或人工金标质量验收。

## 18. 2026-12-01 S3条件读取、当前T06与T05首次接收

新增可信服务端S3单文档桥接，复用已观察对象的签名If-Match读取、响应ETag/字节和格式校验，再按当前知识库配置及Worker metadata执行真实T06准备，原子接收原件、任务与绑定。授权在读取前、读取后、准备后检查；写事务再次核对活动修订和完整knowledgeIdentity摘要。可选expectedChunkHash持久化至现有T05，由Worker准备时复核。无新迁移或HTTP入口，不加载源环境凭据、不接受外部离线回执替代GET。

真实隔离PG 1/1通过、0跳过，报告`.codex-tmp/t08-provider-dispatch-drill-b2ac2ca07c3c6001.json`。显式以本机builtin revision初始化测试知识库，其他夹具默认不变；6次合成源GET验证首次/幂等、412或读取中撤权零写、配置摘要围栏、未知提交核对；timer和单调绝对截止双重校验，事务写入后过期也整笔回滚。由真实T05 claim/readSource读回原件，再以任务配置和Worker metadata重算T06，hash与保存的预览hash相等。未调用真实AWS/模型/检索后端或执行Worker embedding/发布，临时容器和凭据已清理，业务库未写入。

最终定向77通过、1个实库默认跳过；文档入库1396通过、73个环境门禁跳过、0失败；全仓TypeScript、定向ESLint及最终复审通过。附带修复共享文档页能力空值和快照归属render-ref问题，保留跨scope隔离；桥接/预算/两份工作区行为定向39/39通过。本批只接首次接收，不自动覆盖已有来源head或推进checkpoint；WebDAV/Confluence桥接、真实源权限与完整发布验收仍按后续门禁推进。来源读证据不替代源ACL授权，publication/production状态保持false。

## 19. 2026-12-01 WebDAV条件读取与T05首次接收

新增可信服务端WebDAV桥接，选择唯一已观察规范href，沿用原Basic/If-Match/ETag及字节预算读取。集合、缺失或不安全href拒绝，凭据在首次等待前固定。提取`conditional-source-ingestion`共用三次授权、当前T06及Worker metadata、配置摘要和分块hash、单调截止和T05事务接收；S3旧API/schema/错误前缀保持，避免两套授权和预算逻辑分叉。

真实隔离PG 1/1通过、0跳过，报告`.codex-tmp/t08-provider-dispatch-drill-e60ba8c4495582e2.json`。6次合成WebDAV条件GET验证首次/幂等、412零写、读取中撤权零写、UNKNOWN按原UUID核对；真实claim/readSource回读后重算T06 hash匹配已存预览hash，输出不含用户名、密码或Basic串。原S3 6次条件GET、配置及单调预算回滚同时通过。未调用真实源/模型/检索后端、未执行Worker embedding或发布，容器及凭据清理完成。

最终定向82通过、1个实库默认跳过；两类源单元10/10通过；文档入库1401通过、73个环境门禁跳过、0失败；TypeScript、定向ESLint及后端/安全最终复审通过。无新迁移、HTTP入口或业务库写入；仍只首次接收，不自动替换或推进checkpoint。Confluence条件/ADF投影桥接、真实源权限传播和完整发布验收继续按后续门禁推进。

## 20. 2026-12-01 Confluence条件读取与ADF投影桥接

已接通可信服务端单页桥接：首次等待前固定配置、凭据、观察与所选pageId，读取当前页而非历史版本回退，核对space/current状态、ID、版本、标题及完整规范ADF摘要和长度。复用严格`confluence-adf-text/v1`投影；T05保存带来源/版本绑定头的生成文本，原始ADF不保留。回执明确generated-adf-projection、originalBodyRetained=false、版本/正文匹配与原ADF/投影摘要，不虚构ETag证明。具体合同见[运行手册](../runbooks/connector-document-identities.md)。

沿用共用三次授权、当前知识库T06及Worker metadata、配置摘要/分块hash、timer及单调截止、原子首次接收与UNKNOWN核对。严格ADF节点白名单，不执行宏/媒体URL。新增单页读取的提前失败、超限、取消及非配合fetch迟到响应清理，已按独立复审反馈补reader释放与迟到body取消回归。

真实隔离PG 1/1通过、0跳过，报告`.codex-tmp/t08-provider-dispatch-drill-2b5fad0dd7c5dde4.json`。8次注入Confluence GET验证首次/重放、版本及同版本正文变化零写、不支持ADF零写、读取中撤权零写、UNKNOWN原UUID核对；真实claim/readSource回读生成投影，任务配置及Worker metadata重算T06 hash与持久预览相同。S3/WebDAV各6次GET同时回归，52个迁移仅应用临时库，容器及凭据已清理。真实源/模型/检索后端RPC为0，未执行Worker embedding或发布，未新增迁移、HTTP入口或业务库写入。

定向90通过、1个实库默认跳过；三类来源独立单元18/18通过；文档入库1411通过、73个环境门禁跳过、0失败；最终TypeScript、定向ESLint及后端/安全复审通过。当前页一致性只代表读取时核对，不是远端与本地COMMIT的跨系统事务，也不是源ACL授权。首次接收不自动覆盖来源head或推进checkpoint，真实源权限传播、完整发布及人工金标质量验收仍保留后续门禁。

## 21. 2026-12-01 三来源条件读取与发布前CAS替换

新增S3/WebDAV/Confluence可信服务端替换入口，共用原条件读取、当前T06准备、授权及配置/hash/绝对截止围栏，将已验证源内容交给既有`acceptReplacement`。严格五字段输入包含显式旧requestId、绑定摘要和绑定修订，复用存储层同一前驱验证器并在首次await前固定；首次接收仍严格原四字段，不从额外expected/withdrawal猜测操作，也不自动选择旧head。

旧任务取消、新原件/T05任务、历史与head的CAS切换在同一事务；旧运行lease不能再heartbeat/handoff，新任务仍须Worker按任务配置/metadata重算T06及校验hash。回执新增operation=replace-before-publication，未将新T05接收当作准备或发布完成。prepared或已有发布队列观察的旧任务继续要求正式撤回；本入口不接withdrawal、不调用撤回协议或推进checkpoint。Confluence入队仍是有版本绑定的生成投影，原ADF不保留。合同见[运行手册](../runbooks/connector-document-identities.md)。

真实隔离PG 1/1、0跳过，报告`.codex-tmp/t08-provider-dispatch-drill-357a2b76829089fa.json`。三来源各13次注入GET覆盖条件失败/读取中撤权零写、head更新后故障/取消/单调过期整体回滚、v2切换及幂等、陈旧CAS拒绝、旧lease失效、双独立受限LOGIN同前驱CAS单胜、v4 UNKNOWN原UUID核对与重放；实际claim/readSource及Worker metadata/任务配置重算T06 hash匹配。prepared阻断为明确SQL合成状态，不代替provider发布验收。原首次接收S3/WebDAV各6次、Confluence8次同时回归；52迁移仅临时无卷库，provider/model调用为0，容器与凭据清理完成。

定向108通过、1个实库默认跳过；三来源首次/替换独立单元36/36；完整文档回归1429通过、73个环境门禁跳过、0失败；TypeScript、定向ESLint及后端/安全复审通过。无新增迁移、HTTP入口或业务库写入，不依赖人工金标。条件读取到正式撤回的桥接、真实源ACL传播和完整provider发布仍待后续；属性相同或本轮不可见不自动证明可复用、可删除或可推进已提交同步基线。

## 22. 2026-12-01 三来源条件读取与正式撤回替换桥接

S3/WebDAV/Confluence新增独立`WithWithdrawal`可信服务端入口。输入严格六字段：原四字段、旧绑定CAS及独立撤回UUID/旧发布revision；复用原存储验证器在首次await前固定。共享流程用显式first/replace/withdraw三分支，旧首次/普通替换入口仍拒绝撤回参数；只有新入口能调用已有`acceptReplacementWithWithdrawal`，不降级或自动选择撤回身份。

新内容先通过条件读取、当前T06及三次授权，再在同一事务正式revoke旧发布、取消旧队列、接收新原件/T05并切换来源绑定head/历史。保留原授权/配置摘要/hash/绝对截止围栏，提交前任何失败均恢复旧可见性。回执operation=replace-with-withdrawal并携带原正式撤回证明，资产不物理删除；新版本仍只进入T05，可能存在检索空档，未宣称准备/发布完成。Confluence保持生成投影而非原ADF，所有来源ACL/checkpoint/production边界不变。合同见[运行手册](../runbooks/connector-document-identities.md)。

真实隔离PG 1/1、0跳过，报告`.codex-tmp/t08-provider-dispatch-drill-9fe8cc68dccf5ea8.json`。三来源各17次注入GET覆盖条件/读取中撤权/错误两类CAS/跨actor拒绝；head更新后故障/取消/单调过期/暂停均恢复旧view/head/队列且总计不变；双独立受限LOGIN仅一个撤回替换提交，精确增加一份撤回证明及一条T05。成功后旧view/chunk失效、队列取消；原六字段重放、错误撤回身份拒绝；下一实际来源版本UNKNOWN按原UUID核对与重放，真实claim/readSource和Worker metadata/任务配置重算T06 hash一致。跨文档复用旧撤回UUID按既有WITHDRAWAL_REQUIRED拒绝，旧发布继续可见，三代资产保留。

发布为明确SQL合成封存配合真实原生revoke，provider/model调用为0，非真实后端发布质量结论。52迁移只应用临时无卷库，无新迁移、HTTP入口、业务库写入或原协议/约束变更；所有成功及失败夹具容器和凭据均清理。定向126通过、1个实库默认跳过，三模式独立单元54/54；完整文档回归1447通过、73个环境门禁跳过、0失败；TypeScript、定向ESLint及后端/安全复审通过。真实源ACL、完整provider/Worker发布与持久同步checkpoint仍需后续闭环，不把本地合成工程验收当作人工金标质量通过。

## 23. 2026-12-01 三来源首次接收到默认Worker与正式队列

新增[默认Worker隔离验收](../runbooks/connector-worker-handoff.md)，直接运行`runIngestionOnce`，不替换prepare/enqueue、授权或配置解析。S3/WebDAV/Confluence首次接收的真实T05任务经原件回读、当前T06、生产embedding适配器、immutable asset及同事务prepared/原生队列交接；独立回环HTTP协议夹具提供固定向量及不可变模型身份，无真实模型运算。共享SQL夹具只新增显式embeddingSettings供初次激活配置使用，原缺省配方不变。

隔离PG 1/1、0跳过，报告`.codex-tmp/t08-provider-dispatch-drill-c07caae0b8a1d8d7.json`，profile=connector-worker-pg/v1。9个任务prepared、9份队列资产由测试侧owner作为发布方claim核对原件/identity digest、768D向量、模型revision、chunk知识库身份、完整准入快照与actor；实际Worker为受限LOGIN，私表及publisher claim权限拒绝。验证过期preview hash在embedding前拒绝、模型digest/维度失败、embedding期间撤权与配置漂移拒绝、原生enqueue后故障整体回滚及到期恢复、handoff COMMIT确认丢失后按原UUID核对且不重新准备，以及idle不产生来源或embedding HTTP调用（仍执行PG claim查询）。源文档合成GET为7/6/6次，回环HTTP tags/version各60次、embed19次，unexpected=0。

新文档均无active publication且不可检索，未运行Milvus/ES staging、seal/publish或模型质量评测。52迁移只用于临时无卷库，成功/失败容器和凭据已清理，无业务库写入或生产Worker/embedding/队列协议修改。原三模式绑定PG兼容复验也1/1通过，报告`.codex-tmp/t08-provider-dispatch-drill-e42cc6d46e68c689.json`。定向128通过、2个显式实库默认跳过，回环HTTP单元2/2；完整文档回归1449通过、74个环境门禁跳过、0失败；TypeScript、定向ESLint及后端/安全复审通过。完整provider发布、来源ACL和持久同步checkpoint仍待后续；固定向量不代替人工金标或Recall/MRR质量门禁。

## 24. 2026-12-01 普通版本替换后的默认Worker与运行中围栏

扩展[默认Worker隔离验收](../runbooks/connector-worker-handoff.md)：三来源旧任务真实claim后，条件读取新版本并CAS替换；旧lease不能heartbeat/handoff，新版本由默认prepare/enqueue完成真实队列交接和发布方资产claim核对。对默认Worker已完成prepared的任务，普通替换仍明确WITHDRAWAL_REQUIRED，未创建新任务或新增队列。

另在旧任务实际embedding HTTP期间执行来源CAS替换，旧Worker必须返回lease-lost且无旧队列记录；新任务随后默认准备，只新增一份队列资产。回环回调仅安排时序，未替代Worker准备、交接、授权或配置。新观察/ETag/页版本/ADF及摘要均真实更新，逻辑来源不变。

真实PG 1/1、0跳过，报告`.codex-tmp/t08-provider-dispatch-drill-f5a986f59e059268.json`，15个prepared及15份claimed资产；所选源GET12/11/11次、回环tags/version各87次、embed28次，unexpected=0。容器及凭据清理完成。定向回归128通过、2个显式实库默认跳过，定向ESLint通过；本轮仅修改测试和文档，不重复宣称上一阶段全量/类型检查为本轮重跑结果。无生产Worker或协议改动、业务库写入及新文档provider发布，固定向量不构成人工金标质量验收；正式撤回后的默认Worker联调、真实源ACL与持久checkpoint仍待后续。

## 25. 2026-12-01 正式撤回替换后的默认Worker

三来源显式WithWithdrawal后实际运行默认Worker，验证已提交撤回与后续准备交接是两个事务：新Worker原生enqueue后故障回滚时，旧发布仍保持撤回；重新准备及handoff实际COMMIT后丢失确认，按原UUID核对新prepared/队列，attempts=2且只新增一份队列资产，不重复撤回或恢复旧版。

旧版本先由真实Worker准备，再通过明确SQL合成封存/发布夹具建立可见性。撤回前chunk原文可读，撤回后必须因具体视图变化错误拒读；两次Worker执行后旧队列继续cancelled、旧引用失效、撤回计数/证明不变，旧asset保留。新输出仅prepared/claimed，没有实际provider发布。合同见[Worker手册](../runbooks/connector-worker-handoff.md)。

最终隔离PG报告`.codex-tmp/t08-provider-dispatch-drill-f05fbd2f5da50960.json`，1/1、0跳过，18个prepared及18份claimed资产；源GET13/12/12、回环tags/version各105、embed34、unexpected=0。容器/凭据已清理，定向回归128通过、2个实库默认跳过，ESLint及复审通过。本轮只修改测试/文档，未写业务库或修改生产协议；固定向量及旧SQL合成发布不代替真实模型、后端发布或人工金标质量门禁。真实源ACL与持久checkpoint仍待后续。

## 26. 2026-12-01 领取后发布begin准入围栏

三来源默认Worker准备并claim后，调用生产beginPublicationClaim/原生SQL，验证claim不代替开始发布时的当前授权、配置和生命周期。撤成员以42501及明确submitter错误拒绝，恢复后begin只新增一个attempt；同operation/collection重放candidate及逻辑状态快照相同，不声称无物理UPDATE。已撤回旧队列的claim以P0001/admission unavailable拒绝；实际激活新配置后，三旧配置操作均以P0001/configuration changed拒绝重放。失败前后heads/admissions快照及attempt/assets计数不变。

报告`.codex-tmp/t08-provider-dispatch-drill-27861d174242bf86.json`，PG 1/1、0跳过，21个prepared/claimed资产，源GET14/13/13、回环tags/version各114、embed37、unexpected=0；临时容器/凭据已清理。定向128通过、2个实库默认跳过，ESLint及复审通过，仅测试/文档改动。owner仅作夹具侧原生发布控制调用，不冒充完整publisher角色或运行时验收；begin只建控制面意图，未创建真实后端资源、封存或发布。详见[Worker手册](../runbooks/connector-worker-handoff.md)，真实provider、来源ACL及checkpoint仍待后续，不需要也不替代人工金标。

## 27. 2026-12-01 发布租约、资产暂存与直接发布拒绝

三来源有效begin后，调用生产claim/renew与asset stage/readStaged核对完整资产。错误token及abandon后的旧租约均以明确attempt conflict拒绝，快照含完整attempt状态/token/expiry及heads/admissions/assets不变；有效暂存及同资产重放不增加asset。有效租约/资产齐备但无后端身份时，生命周期发布入口必须以明确ES identity unavailable拒绝；旧native publish入口也因要求生命周期专用发布而拒绝，暂存新文档未active、不可检索。

报告`.codex-tmp/t08-provider-dispatch-drill-c185d3a669293f71.json`，真实PG 1/1、0跳过，累计21份prepared/claimed资产，其中三份暂存验收；源GET14/13/13、回环tags/version各114、embed37、unexpected=0。容器/凭据清理完成，定向128通过、2个实库默认跳过，ESLint及复审通过。仅测试/文档改动，无生产协议或业务库写入；只验证实际首先触达的ES身份门禁，不将其扩大为所有seal门禁独立通过。owner夹具调用不代表完整publisher运行时/角色、真实模型或provider创建/封存/发布；后续边界见[Worker手册](../runbooks/connector-worker-handoff.md)。

## 28. 2026-12-01 暂存读取失效与最终发布重检

三来源暂存资产的错误token及abandon后租约均不能回读；failed同operation不能通过begin复活、原租约不能续租或暂存。有效staging后撤成员，最终publish精确拒绝当前submitter；恢复成员后同attempt能再次到达缺ES身份门禁。另为三来源各建立独立有效live staging尝试，实际激活新配置后最终publish精确因configuration changed拒绝，完整快照不变，不以原先无效租约充当配置负例。

报告`.codex-tmp/t08-provider-dispatch-drill-1ac4fb72dcdc3f3c.json`，PG 1/1、0跳过，累计24个prepared/claimed资产，源GET15/14/14、回环tags/version各123、embed40、unexpected=0；容器/凭据清理完成。定向128通过、2个实库默认跳过，ESLint及复审通过。本轮仅测试/文档改动，不写业务库或改生产协议，未执行真实模型或后端创建/封存/发布；完整publisher运行时、来源ACL和持久checkpoint仍待后续，见[Worker手册](../runbooks/connector-worker-handoff.md)。

## 29. 2026-12-01 逐项seal门禁与生命周期SQL发布

三来源新增实际Worker/claim/begin/claim/stage资产：先用owner夹具补匹配ES身份，原生publish精确拒绝缺Milvus seal；录合成Milvus seal后精确拒绝缺ES seal，失败快照不变。再录匹配ES seal，实际生命周期SQL发布成功，核回执、head/attempt、publication view原文及幂等重放。证明只针对SQL合同，未执行真实后端封存验证器或覆盖全部seal变体。

未建立完整operation intent关联时，queue.result按0020合同仍false/null，不由SQL发布回执虚构运行时状态；正向SQL状态由head/attempt/view核对。此差异不是生产状态接口修复，也不代表完整publisher/journal或产品发布闭环。报告`.codex-tmp/t08-provider-dispatch-drill-5335c57ce7bc5bc9.json`，PG 1/1、0跳过，27份prepared/claimed，三份新增SQL发布；源GET16/15/15、回环tags/version各132、embed43、unexpected=0，成功/失败容器及凭据均清理。定向128通过、2个实库默认跳过，ESLint及复审通过，仅测试/文档改动，无业务库写入或真实模型/provider资源操作。边界见[Worker手册](../runbooks/connector-worker-handoff.md)。

## 30. 2026-12-01 Operation intent与队列状态关联

三来源按生产顺序在begin前通过PostgresPublicationIntentStore预留原operation及完整身份，不直接写intent表。Worker角色prepare拒绝；owner真实提交后确认丢失，原ID read/list核对、同输入重放保持快照；同operation换collection与跨corpus读取以明确身份错误拒绝。Intent-only不冒充发布，not_observed不当作可回收终态；原生queue/intent状态从queued到staging、合成SQL发布后published/active，generation/headRevision与回执相符，发布/intent重放保持状态。无intent对照仍null，不修改原生产状态合同。

报告`.codex-tmp/t08-provider-dispatch-drill-6ef710cf9c809547.json`，PG 1/1、0跳过，27份prepared/claimed资产，源GET16/15/15、回环tags/version各132、embed43、unexpected=0，容器/凭据清理完成。定向128通过、2个实库默认跳过，ESLint及复审通过，仅测试/文档改动。此阶段只贯通原生intent/队列结果SQL，非完整trusted publisher服务、真实backend/grant生命周期或HTTP/UI发布轮询；来源ACL和checkpoint仍待后续，见[Worker手册](../runbooks/connector-worker-handoff.md)。

## 31. 2026-12-01 Intent关联发布后的正式撤回状态

三来源合成SQL发布及intent/queue active后，正式撤回验证错误revision冲突不改变快照；真实withdraw提交后丢确认以原UUID readRequest核对。queue变cancelled/inactive，intent保持历史published但headRevoked=true/inactive，修订与撤回回执一致。旧view的chunk/source精确拒读，新view排除旧版本；原命令和intent重放不激活，旧operation begin/publish明确拒绝，旧asset保留。

报告`.codex-tmp/t08-provider-dispatch-drill-09d413aebab37c49.json`，PG 1/1、0跳过，27份prepared/claimed资产；源GET16/15/15、回环tags/version各132、embed43、unexpected=0，容器/凭据清理完成。定向128通过、2个实库默认跳过，ESLint及复审通过，仅测试/文档改动。历史published不等于当前active，未重写生产状态或写入业务库；owner/SQL合成seal不代替真实backend、物理清理或HTTP/UI验收，详见[Worker手册](../runbooks/connector-worker-handoff.md)。

## 32. 2026-12-01 撤回后的显式重新启用准入

三来源通过真实PostgresPublicationReenableStore/受限client检查当前授权、配置/模型策略和保留准备，未注入验证替代函数。复用旧撤回UUID或旧修订冲突且不改变快照；实际事务提交后丢确认，以原reenable UUID核对sourceGeneration、acceptedRevision及enabled=false，重放不重复接收。新队列admission.kind=reenable，完整asset匹配原Worker保留结果，新intent/begin分配新generation/collection，新代seal为0，不能复用旧证明；接受、begin及暂存后仍不可检索，publish因缺新ES身份拒绝。旧撤回命令/reenable重放不取消新claimed队列，新attempt也接受最终配置漂移拒绝验证。

报告`.codex-tmp/t08-provider-dispatch-drill-17d6092acccf1f65.json`，PG 1/1、0跳过，27份T05 prepared/claimed另加3份reenable claim；源GET16/15/15、回环tags/version各132、embed43、unexpected=0，容器/凭据已清理。定向128通过、2个实库默认跳过，ESLint及复审通过，仅测试/文档改动，无业务库写入。此阶段未最终发布重新启用版本、未运行真实backend、完整publisher服务或HTTP/UI/来源ACL/checkpoint，边界见[Worker手册](../runbooks/connector-worker-handoff.md)。

## 33. 2026-12-01 重新启用新代际的最终SQL发布

三来源reenable新generation补独立合成ES identity及双seal，原生发布COMMIT后丢确认，以原operation的state/request/queue/intent核对published/active、enabled=true及新generation。缺证明失败时enabled保持false，验证试设retrieval_enabled也随事务回滚。受理回执enabled=false不等于实时currentlyEnabled；新view原文匹配保留资产，旧view仍失效，旧withdraw/reenable受理重放不撤新发布、旧publish不可覆盖新代，发布重放修订/快照稳定。

报告`.codex-tmp/t08-provider-dispatch-drill-6b008b7ee510183e.json`，PG 1/1、0跳过，27份T05 prepared/claimed+3份reenable claim；源GET16/15/15、回环tags/version各132、embed43、unexpected=0，容器/凭据已清理。定向128通过、2个实库默认跳过，ESLint及复审通过，仅测试/文档改动。此处是合成SQL证明下的发布和状态合同，无真实backend、完整publisher/HTTP/UI、业务库写入、物理清理或checkpoint推进，见[Worker手册](../runbooks/connector-worker-handoff.md)。

## 34. 2026-12-01 全新隔离环境的真实后端安全基线

从SQL合同推进到[真实后端安全基线](../runbooks/publication-sandbox-baseline.md)：使用随机全新Compose项目、本地精确版本镜像与回环端口，禁止拉取镜像或接受旧sandbox ID。实际检查PG角色隔离、ES TLS/匿名401/三身份权限、Milvus身份清单及角色权限、匿名认证拒绝和reader真实创建集合拒绝。修复新建环境读取未生成state的循环依赖、分配失败私有目录清理、同步子命令限时和可终止bootstrap子进程；Milvus匿名探针不再把超时或网络失败算作认证拒绝。

报告`.codex-tmp/publisher-baseline-ab238f77eb2c1207.json`，实际演练约39.2秒，6通过、0跳过；随后新增CLI回归后的默认测试7通过、1个实库演练显式跳过。容器、卷、网络及凭据全部清理，未写业务库。此阶段验证真实身份安全基线，未执行当前全量schema迁移、文档代际写入/封存或最终发布；ES通过权限API核查，Neo4j/MinIO/etcd仅启动未做权限验收，不替代完整publisher、人工金标或生产授权。

## 35. 2026-12-01 当前全量迁移与真实发布服务预检

在全新隔离环境应用当前54项迁移至0054，逐项核对版本/名称/checksum，重放全部跳过。原授权模块配置app/publisher实际登录角色，直接控制表读取与app claim均拒绝；真实增加publisher SELECT权限后生产能力检查拒绝，撤销后恢复通过。先持久化operation ID，再经原runPublicationOnce构造实际TrustedPublicationService；完成PG能力、ES/Milvus严格预检及Neo4j Community身份检查后，仅因空队列返回原operation的PUBLICATION_CLAIM_UNKNOWN。核对无claim、零发布控制行及owner锁释放，不把未知当作发布成功。

报告`.codex-tmp/publisher-preflight-b2bb2a5ba0342950.json`，实测约31.7秒，真实模式10通过/1个原基线跳过；默认9通过/2个真实演练跳过，原迁移/消费者单元26通过，定向ESLint与复审通过。初次TSX模块加载失败已改为仓库原生TS钩子并新增加载回归；失败和成功两套环境均清理，未改已有迁移、业务库或生产发布协议。边界见[预检手册](../runbooks/publication-sandbox-preflight.md)：尚未写入或封存真实文档代际，后续接入当前受理/默认Worker及固定向量集成验证，不替代人工金标。

## 36. 2026-12-01 默认Worker到真实三后端封存发布

新建随机隔离环境并应用54项迁移至0054，实际app角色保存激活KB，原receiveIngestionUpload与默认runIngestionOnce完成小文本准备/入队，prepared阶段仍不可见。单次持久operation经原runPublicationOnce/TrustedPublicationService，真实ES/Milvus/Neo4j写入、回读验证并封存，queue/intent同代际published/active，原文身份字节与分块匹配；独立ES reader读取及writer封存后写入得到block403，Milvus强一致查询文本与768D固定向量匹配。临时用户/角色退休，journal末条保持unknown，不冒充RPC排空。Publisher未重新embedding，owner锁释放。

报告`.codex-tmp/publisher-document-d87e393258f94d08.json`，实测约44.2秒，1文档/1分块/1次固定向量embedding；真实模式11通过/2个独立模式跳过，默认10通过/3个真实模式跳过，定向ESLint与复审通过。修复验收结果受stdout模型日志污染：采用本次私有目录wx结果文件，父进程仅在子进程exit0后读取；日志/伪JSON/缺失文件/覆盖回归通过。容器、卷、网络及凭据已清理，未写业务库、未改生产发布协议或人工构造SQL seal；固定向量不代替真实模型或金标。详见[文档发布验收](../runbooks/publication-sandbox-document.md)，后续推进真实撤回/重新启用及HTTP/UI，来源ACL/checkpoint/质量门禁仍待后续。

## 37. 2026-12-01 真实撤回与新代际重新启用

全新环境完成原受理/默认Worker/第一代真实三后端发布后，实际app adapter撤回：错误修订冲突，正确撤回使queue/intent失活、旧视图原文及分块拒读，旧ES索引和Milvus集合仍存在。重新启用经原adapter检查撤回UUID复用、旧修订与成员撤销负例，受理enabled=false且仍不可见；保留准备由新operation真实发布第二代，Milvus/ES物理身份及各自manifest、Neo4j graph版本/manifest均独立。实时enabled=true与历史受理enabled=false区分，旧视图不复活，旧withdraw/reenable命令重放保持控制快照、新视图及原文有效。

报告`.codex-tmp/publisher-lifecycle-2bf97ae9c450d252.json`，54迁移至0054，约53.2秒，1文档/1分块/2代际/1次固定向量embedding；真实模式12通过/3个独立模式跳过，默认11通过/4个真实模式跳过，代际合同及生产lifecycle/reenable回归20通过，定向ESLint与复审通过。共2 attempt/资产、4 provider seal、2 graph seal，无prepare/enqueue/provider覆盖或合成SQL证明；临时身份退休但journal保留unknown。容器、卷、网络及凭据已清理，未写业务库或修改生产协议。边界见[生命周期手册](../runbooks/publication-sandbox-lifecycle.md)：尚未验收HTTP/UI授权与引用、物理回收或真实后端故障恢复，不替代金标/模型质量，后续推进HTTP/UI发布状态与引用失效。

## 38. 2026-12-03 引用预览与生命周期 HTTP 合同回归

在真实三后端生命周期之后，复验 HTTP 层的当前授权和失效语义：引用预览 GET 会重新鉴权并只返回不透明 partition；POST 只接受 locator，actor/tenant/corpus 不匹配在读取 source 前拒绝；撤回/重新启用路由在鉴权前不读取 body，viewer/错误 scope 返回拒绝，错误和大请求不泄露原文、DSN 或凭据。引用运行时覆盖撤回后 source/chunk 拒读、PDF source map/坐标回投影、渲染后再次撤回、取消不迟到读源，以及 Neo4j 只读证据。

定向 HTTP/引用集合 **45/45** 通过；`pnpm test:publication-lifecycle` 修复 Node 25 + tsx 对 route 测试虚拟 `data:text/javascript` 模块的加载边界后 **48 通过、4 个环境跳过、0 失败**。修复只作用于测试 loader，生产生命周期 route 未改。该结果证明 HTTP/存储合同，不等于真实浏览器页面、生产网关或人工金标质量验收；T10d2 的实际页面与 T11 的真实模型质量仍待后续。

## 39. 2026-12-03 生命周期 UI 浏览器旅程

使用现有 Chrome headless loopback 夹具完成文档工作区生命周期旅程：inactive 目录和明确撤回、重新启用 pending、CAS409、丢 ACK/unknown 对账、只读清理证明、双账号/双知识库隔离、CSRF/viewer 拒绝，以及390px无横向溢出均通过。报告`.codex-tmp/t10b3-browser-next/report.json`为passed，9项checks、browserClosed=true、fixtureStopped=true，桌面和移动截图保留在同一临时目录。

该证据是浏览器组件与合成 HTTP 存储夹具验收；没有把 fixtureOnly 结果当作真实后端、真实模型、人工金标或生产激活。真实三后端第二代发布/撤回/重新启用已由§37完成；T10d2真实生产页面、正式网关、Recall/MRR、Docling/OCR和质量/容量门禁仍待具备授权环境后执行。详细步骤见[HTTP与浏览器生命周期手册](../runbooks/http-ui-lifecycle-acceptance.md)。

## 40. 2026-12-03 资源引用、GC fence 与物理清理前置

全新无卷 PostgreSQL 演练应用54项迁移，实际 app 最小权限和资源引用函数验证通过。撤回后 reader/backup/publisher pin、共享 root、foreign root、retention、unknown writer/provenance、GC fence 和读已提交竞争均按协议阻止清理；迟到 pin/activation/managed writer 拒绝，proof 永不授予物理删除权限，originalsRetained保持true。报告`.codex-tmp/t07-resource-drill-7fea6fdfb03ee057.json`，20项verified、containerRemoved/credentialsDestroyed均true；失败的首轮 TS loader 问题已补 integration 测试原生 resolver 后通过，单元12/12和lint通过。

这一步只验证PostgreSQL引用与清理前置，未执行真实provider物理删除、writer drain或G3 consumer，也不将GC fence当作物理回收完成。详细边界见[资源引用手册](../runbooks/publication-resource-references.md)。

## 41. 2026-12-03 G3 物理清理门禁固化

根据资源引用演练结果补齐[G3物理清理门禁](../deployment/publication-resource-cleanup-g3.md)：撤回 revision、保留期、备份/reader/publisher pin、unknown writer、backend identity、writer drain 和同代际 manifest 必须全部通过后，才可单独授权 provider 删除。当前 consumer 仍未实现，系统默认停留在 retained/GC fenced；reconcile 只读，不由 proof 或环境变量授予物理删除权限。该文档把授权、删除顺序、未知 RPC 永久保留 identity、provider 回读与原件/PDF/图谱二次检查固化为后续实施清单。

## 42. 2026-12-08 P2 全局摘要对照、连接器 Checkpoint/ACL 门禁与 G3 Consumer 框架

补齐本对比文档剩余三项本地工程交付，均保持严格 fail-closed 边界与零生产改动：

1. **RAPTOR 与 Neo4j U4 全局摘要对照**：新增 `src/lib/rag/retrieval/raptor-summary-tree.ts`、`src/lib/rag/eval/global-summary-comparison.ts` 与 `scripts/run-raptor-vs-community-experiment.mjs`。支持有界层级聚类摘要、最严格子级 trust 继承、已撤回/过期文档版本强制剔除以及实测/部分/不可用用量分开计量。合成对照测试通过（零陈旧泄漏），明确标记 `humanGoldVerified=false`。
2. **连接器持久同步 Checkpoint 与源端 ACL 门禁**：新增迁移 `db/postgres/migrations/0055_connector_sync_checkpoints_and_acl.sql`（`connector_source_acl_mappings`、`connector_sync_checkpoints`、`connector_sync_checkpoint_history`，全部 `revoke all from public`），以及 `src/lib/documents/connector-sync-coordinator.ts`、`src/lib/documents/postgres-connector-sync-store.ts`。强制要求显式 `verified` ACL 映射与摘要核验后方可执行同步派发；单批出现失败或 unknown 绝不推进 checkpoint；`no_longer_visible` 仅记账不自动删除。
3. **G3 物理清理 Consumer 框架**：新增 `src/lib/documents/publication-g3-cleanup-consumer.ts`，默认只读 dry-run（`executePhysicalDelete=false`）；执行删除须持有与 scope/文档/generation/manifest/资源清单/变更单/备份引用/过期时间绑定的 `G3PhysicalDeletionPermit` 摘要；单次 provider 删除禁止重试，unknown 永久保留 identity 并入 reconcile 队列，完成后重读 PG proof 并二次校验保留期/backup pin/图谱删除证明。生产仍保持只读未授权，待独立 G3 变更审批。
