---
title: "本地 CUDA 模型接入可行性研究与架构设计"
type: research
status: active
date: 2026-12-10
tags: [research, cuda, local-models, llm, embedding, rerank, blackwell, rtx-5070-ti, commercial-rag]
aliases: ["本地 CUDA 模型接入调研", "Local CUDA Integration"]
related:
  - "[[2026-11-09-rag-commercial-readiness]] - RAG 商用化实施计划（revision 43，T09/T13/T14 约束）"
  - "[[2026-11-09-ragflow-architecture-comparison]] - 架构对比与发布控制面基线"
  - "[[2026-12-02-knowledge-wiki-execution]] - 渐进源文件检索（无分块模式对长上下文 LLM 的需求）"
hardware_snapshot:
  os: "Windows 10/11 Build 26100"
  gpu: "NVIDIA GeForce RTX 5070 Ti (Blackwell, sm_120, 16,303 MiB VRAM)"
  driver: "581.15 (CUDA 13.0)"
  nvcc: "CUDA 13.5 (V13.5.37)"
  cpu: "AMD Ryzen 7 9800X3D (8-Core)"
  ram: "31.11 GB total (~7.75 GB free during baseline probe)"
sources_consulted:
  - "本机只读探测：nvidia-smi、nvcc、WMI、Conda (base & colpali)、Ollama 0.40.21、WSL2/Docker"
  - "本仓库代码只读核对：model-config.ts、embedding-config.ts、publication-embedding.ts、rerank-providers.ts、publication-rerank*.ts、config-schema.ts、provider-admission.ts、ollama-readiness.ts、provider-usage-observer.ts、request-budgets.ts、request-validation.ts、safe-external-url.ts、check-standalone-traces.mjs"
---

# 本地 CUDA 模型接入可行性研究与架构设计

> 本文基于 2026-12-10 对本机 GPU/CUDA 环境与当前 `rag-nextjs` 代码库的逐行实测核对写成。文档区分**已核实的硬件与代码事实**、**可行架构选型**与**后续实施设计契约**，不将规划能力写成已上线功能。

---

## 0. 核心结论速览

1. **总体结论：高度可行，且工程收益显著。** 本机配备 **NVIDIA GeForce RTX 5070 Ti（16 GB VRAM，Blackwell `sm_120`）**，扣除 Windows 桌面进程占用后仍有约 **13.4 GB 可用显存**，完全支持在单卡上常驻“**7B–8B 量化 LLM + Embedding + Cross-Encoder Reranker**”三模型组合，零云端 API 费用且延迟大幅下降。
2. **唯一正确的架构形态：独立本地 CUDA 推理服务（Sidecar）+ 回环 HTTP 协议。** 明确**禁止**将 CUDA 绑定进 Next.js/Node.js 进程（如 `node-llama-cpp`、`onnxruntime-node` CUDA），否则会破坏 Next.js standalone 产物守卫、跨进程配额/限流隔离与 Web 进程稳定性（单次显存 OOM 会拖垮整个应用进程）。
3. **本机实测的三个关键避坑点（必须提前规避）：**
   - **Blackwell `sm_120` 兼容性**：`conda base` 中的 `torch 2.6.0+cu124` **明确不兼容 RTX 5070 Ti (`sm_120`)**；但 `conda env colpali` 已验证安装 `torch 2.11.0.dev+cu128` 且原生支持 `(12, 0)` 无告警。
   - **驱动与工具链版本差**：当前 NVIDIA 驱动 `581.15` 最高支持 **CUDA 13.0**，而系统 `nvcc` 为 **CUDA 13.5**；若本地源码编译 CUDA 算子，需注意驱动向后兼容或升级驱动至匹配版本。
   - **系统内存偏紧**：宿主机总内存 `31.11 GB`（实测空闲约 `7.75 GB`），叠加 PostgreSQL/Milvus/ES 后不可依赖 CPU offload，模型权重与 KV Cache 应严格控制在 GPU 显存预算内。
4. **代码库视角下 ROI 最高的切入点：**
   - **LLM 接入最省力**：[model-config.ts](../../src/lib/model-config.ts) 已支持 OpenAI-compatible `custom` / `lemonade` 与 `ollama`，仅需补齐本地单卡并发准入控制（[provider-admission.ts](../../src/lib/models/provider-admission.ts)）与回环地址约束。
   - **Reranker 收益最高**：[rerank-providers.ts](../../src/lib/rag/retrieval/rerank-providers.ts) 目前仅有三个云端提供商（`siliconflow` / `cohere` / `voyage`），且 T09b 中云端默认适配器缺乏可信 `revision`。接入本地 CUDA Reranker Sidecar（如 `BAAI/bge-reranker-v2-m3`，~1.2 GB VRAM，50 候选 ~30–80ms）不仅零费用，还能直接签发 [publication-rerank-identity.ts](../../src/lib/documents/publication-rerank-identity.ts) 要求的 `publication-rerank-identity/v1` 加密身份证明。
   - **商用统一发布 Embedding 暂保留 Ollama CUDA**：[publication-embedding.ts](../../src/lib/documents/publication-embedding.ts) 与 [config-schema.ts](../../src/lib/knowledge/config-schema.ts) 当前强绑定 `ollama` 内容寻址不可变 alias（`rag-publication-<sha256>`）；阶段 1–2 保留 Ollama CUDA Embedding 可零成本保住全部商用发布不变量，阶段 3 再按需扩展非 Ollama 的 `local-cuda-publication/v1` 身份协议。

---

## 1. 本机 CUDA 硬件与运行时实测基线

以下数据均为 2026-12-10 本机只读实测结果：

### 1.1 硬件资源快照

| 资源项 | 实测值 | 对本地模型部署的约束 |
| --- | --- | --- |
| **GPU 型号** | `NVIDIA GeForce RTX 5070 Ti`（WDDM 模式） | Blackwell 架构，Compute Capability `12.0`（`sm_120`），支持 FP16 / BF16 / FP8 / INT4 |
| **显存容量** | `16,303 MiB` 总量；桌面/浏览器/IDE 占用 `2,614 MiB`；**净可用 ≈ 13.4 GiB** | 必须为 WDDM 桌面合成器与突发激活张量预留 ≥ 2 GiB 余量，单卡模型常驻红线设为 **11.5–12.0 GiB** |
| **驱动与 CUDA** | Driver `581.15`（CUDA Runtime 上限 `13.0`）；`nvcc V13.5.37`（CUDA `13.5`） | 优先选用官方预编译 Blackwell 镜像/二进制（cu128/cu130 或 llama.cpp CUDA），避免 `nvcc 13.5` 产出超出驱动支持的 cubin |
| **CPU** | `AMD Ryzen 7 9800X3D`（8 核） | 文本解析、切分与 tokenize 极快，但不宜拿来承担大模型层 offload |
| **系统内存** | `31.11 GB` 总量；基线空闲 `7.75 GB` | Docker + Milvus + ES + PG 运行时内存紧张，**禁止大 GGUF 部分卸载到内存** |

### 1.2 本机已安装软件与环境排查

| 运行时 / 环境 | 实测状态 | 发现的问题 / 可复用资产 |
| --- | --- | --- |
| `ollama` (`0.40.21`) | 已安装于 `AppData\Local\Programs\Ollama\ollama.exe` | 探测时出现 `detected previous ollama process, cleaning up pid=33420` 及日志文件锁冲突导致启动超时；使用前需清理僵尸实例并固定受控启动方式 |
| `Conda base` (Python `3.13.9`) | `torch 2.6.0+cu124`、`onnxruntime 1.32.0`、`fastapi 0.165.0`、`uvicorn 0.41.0` | **不可直接用于 RTX 5070 Ti CUDA**：① PyTorch `cu124` 仅编译到 `sm_90`，报 `sm_120 is not compatible`；② `onnxruntime` 仅含 CPU/Azure Provider；③ 存在 `libiomp5md.dll` 双重 OpenMP 冲突 |
| `Conda colpali` (Python `3.11.14`) | `torch 2.11.0.dev20260126+cu128`、`transformers 4.57.6` | **已实测通过**：`torch.cuda.is_available() == True`，`get_device_capability(0) == (12, 0)` 无兼容性告警，可直接作为 Python CUDA Sidecar 的验证基座 |
| `WSL2` & `Docker` | `docker-desktop` (WSL2) 已安装 | 支持通过 NVIDIA Container Toolkit（`--gpus all`）运行 Linux CUDA 镜像（`vLLM`、`SGLang`、`TEI`、`llama.cpp-server`） |
| `llama-server` / `vllm` | 本机 PATH 未安装 | 阶段 1–3 按选型引入独立二进制或 Docker 镜像，不污染主仓依赖树 |

### 1.3 当前 `.env.local` 模型配置摘要（已脱敏）

- `MODEL_PROVIDER=ollama`，`MODEL_REQUEST_TIMEOUT_MS=180000`
- `EMBEDDING_PROVIDER=ollama`，`OLLAMA_EMBEDDING_MODEL=nomic-embed-text`
- `CUSTOM_BASE_URL=http://127.0.0.1:8045/v1`（已存在本地 OpenAI-compatible 代理配置位）
- `CUSTOM_EMBEDDING_MODEL=BAAI/bge-m3`，`CUSTOM_EMBEDDING_DIMENSION=1024`

---

## 2. 代码库现有模型抽象与商用约束核对

在引入任何本地 CUDA 后端前，必须遵守当前仓库已经落地的安全、发布一致性、预算与构建不变量。

### 2.1 LLM / Reasoning / Fast-LLM 层

| 文件与位置 | 当前机制 | 对接入本地 CUDA 的影响 |
| --- | --- | --- |
| [model-config.ts](../../src/lib/model-config.ts#L43-L127) | `ModelProvider = 'ollama' \| 'openai' \| 'azure' \| 'custom' \| 'openrouter' \| 'lemonade'` | 已有 `custom` 与 `lemonade` 两条 OpenAI-compatible 路径；可直接新增 `local-cuda` 或复用 `custom` 指向 `http://127.0.0.1:<port>/v1` |
| [model-config.ts](../../src/lib/model-config.ts#L580-L697) | `createOllamaLLM` 包装了 `createModelRequestTimeoutFetch` + `createProviderAdmissionFetch`；而 `createCustomLLM` / `createOpenAICompatibleLLM` **未包装** `createProviderAdmissionFetch` | **必须补齐**：单卡本地 CUDA 服务若无客户端准入排队，多路并发问答会造成 KV Cache 耗尽或 500 崩溃；且 `createCustomLLM` 当前强制要求非空 `CUSTOM_API_KEY` |
| [provider-admission.ts](../../src/lib/models/provider-admission.ts#L42-L58) | 按 `provider:origin+pathname` 分池限流；`ollama` 默认并发 `1`，其他默认 `4`，队列满/超时抛 `ProviderAdmissionError`（HTTP `503 + Retry-After: 3`） | 本地 CUDA LLM 应纳入独立并发池（如 `PROVIDER_ADMISSION_LOCAL_CUDA_CONCURRENCY`，支持按后端能力在 `1..8` 之间配置），并与 T13 工作区配额（HTTP `429`）保持正交 |
| [provider-usage-observer.ts](../../src/lib/rag/core/provider-usage-observer.ts#L136-L181) | 同时支持 LangChain `AIMessage.usage_metadata`（`input_tokens` / `output_tokens`）与原始 Ollama `prompt_eval_count` / `eval_count`，并已由 `peekCurrentAskProviderUsage()` 接入 T13 账本 | 要求本地 CUDA OpenAI-compatible 后端在非流式及流式（`stream_options: { include_usage: true }`）响应中返回标准 `usage` 字段，确保 T13 记账为 `measured` 而非 `unknown` |
| [request-budgets.ts](../../src/lib/rag/core/request-budgets.ts#L6-L30) | `ollama` 生成超时 `240s`（兼容冷加载），远端模型 `90s`；同步 Ask 总预算 `285s` | 本地 CUDA 独立服务模型常驻显存，无冷加载抖动，生成预算可稳定控制在 `90s`（首字延迟远低于 AC-15 的 `5s` 目标） |
| [ollama-readiness.ts](../../src/lib/ollama-readiness.ts#L3-L153) | 针对 Ollama 的 `keepAlive`/`numCtx` 预热与显存换出探活 | 仅在 `resolveRuntimeEmbeddingProvider() === 'ollama'` 时触发（[ask/route.ts](../../src/app/api/ask/route.ts#L115)）；脱离 Ollama 的独立 CUDA 服务需对应自己的轻探活（`/health` 或 `/v1/models`） |

### 2.2 Embedding 层与统一发布不可变契约

| 文件与位置 | 当前机制 | 对接入本地 CUDA 的影响 |
| --- | --- | --- |
| [embedding-config.ts](../../src/lib/embedding-config.ts#L134-L553) | `EmbeddingProvider = 'ollama' \| 'siliconflow' \| 'openai' \| 'custom'`；`custom` 走 `OpenAIEmbeddings` + `CUSTOM_EMBEDDING_DIMENSION` | 普通（legacy）路径已支持任意本地 CUDA OpenAI-compatible `/v1/embeddings` |
| [publication-embedding.ts](../../src/lib/documents/publication-embedding.ts#L41-L166) | **商用硬约束**：① `summary.provider !== 'ollama'` 直接抛错；② 强制 `loopback`（`127.0.0.1` / `localhost` / `[::1]`）；③ 要求内容寻址不可变 alias `rag-publication-<64hex>:latest`；④ 每次入库批次与查询前后均核验 `/api/tags` digest 与 `/api/version`，计算 `revision = sha256({ schema: 'ollama-publication/v1', digest, runtimeVersion, numCtx: 8192, truncate: false })` | **核心设计分水岭**：任何替代 Ollama 的本地 CUDA Embedding 后端，若想进入商用统一发布路径，**绝不能只实现 `/v1/embeddings`**，还必须提供可复核的不可变权重摘要与运行时版本端点，并显式拒绝截断（`truncate: false`） |
| [config-schema.ts](../../src/lib/knowledge/config-schema.ts#L28-L31) & [L165-L176](../../src/lib/knowledge/config-schema.ts#L165-L176) | `parseKnowledgeBaseConfig` 已允许 `embedding.provider` 为 `'ollama' \| 'openai' \| 'siliconflow' \| 'custom'`，但 `assertExecutableKnowledgeConfig` 明确门禁：`embedding.provider !== 'ollama'` 或非 `rag-publication-<sha256>` 则抛 `KNOWLEDGE_CONFIG_UNSUPPORTED` | 草稿契约已预留扩展空间，但激活执行层刻意 fail-closed；只有完成新 provider 的不可变身份与实库回归测试后才可放行 |

### 2.3 Reranker 层与 T09b 可信重排身份

| 文件与位置 | 当前机制 | 对接入本地 CUDA 的影响 |
| --- | --- | --- |
| [rerank-providers.ts](../../src/lib/rag/retrieval/rerank-providers.ts#L46-L257) | `RerankerProviderId = 'siliconflow' \| 'cohere' \| 'voyage'`；无本地 provider | 需新增 `'local-cuda'` provider（支持无云端 API Key 的本机回环调用 + 可选本地 Bearer Token） |
| [publication-rerank.ts](../../src/lib/documents/publication-rerank.ts#L7-L110) | 强约束：最多 `50` 候选、单条 `<= 32 KiB`、总量 `<= 256 KiB`、query `<= 8000 B`、超时 `<= 8000ms`；要求返回**完整排列**（长度必须等于输入候选数，禁止静默丢弃） | 本地 CUDA Cross-Encoder 对 50 候选全量打分仅需 ~30–120ms，天然满足 `8000ms` 硬上限与完整排列契约 |
| [publication-rerank-identity.ts](../../src/lib/documents/publication-rerank-identity.ts#L7-L267) | 定义 `publication-rerank-identity/v1`：`{ profile, provider, model, revision: 'sha256:...', deploymentDigest: 'sha256:...' }`；每次调用前后各执行一次 `observe(signal)` 校验，且 `rerank()` 响应必须回显 `invocationId`、`requestDigest` 与 `identity` | **云端 API 难以提供真实可验证的 `revision`/`deploymentDigest`，而本地 CUDA Sidecar 天生掌握权重文件与 CUDA 运行时精确字节**，可直接填补 T09b 商用闭环 |
| [config-schema.ts](../../src/lib/knowledge/config-schema.ts#L172) | `assertExecutableKnowledgeConfig` 仅放行 `['siliconflow', 'cohere', 'voyage']` | 新增 `'local-cuda'` 时需同步更新 `config-schema.ts`、`publication-rerank.ts` 与 `publication-rerank-identity.ts` |

### 2.4 安全、白名单与构建守卫边界

- **模型白名单与请求校验**（[request-validation.ts](../../src/lib/security/request-validation.ts#L186-L360)）：所有 LLM / Embedding 模型名必须通过 `RAG_ALLOWED_LLM_MODELS` / `RAG_ALLOWED_EMBEDDING_MODELS` 白名单；客户端请求体**不可**注入任意模型 URL、路径或 CUDA 参数。
- **SSRF 与端点隔离**（[safe-external-url.ts](../../src/lib/security/safe-external-url.ts#L21-L37) & [publication-embedding.ts](../../src/lib/documents/publication-embedding.ts#L158-L166)）：外部爬虫工具严格禁止访问 loopback/私网，而本地模型服务端点必须由**服务端环境变量**配置并默认锁定 loopback（`127.0.0.1` / `[::1]`，拒绝带凭据/查询串/路径注入的 URL，且日志不打印内部地址）。
- **Standalone 构建与进程边界**（[check-standalone-traces.mjs](../../scripts/check-standalone-traces.mjs#L9-L51)）：Next.js 生产包通过 `postbuild` 严格检查 `.nft.json` 追踪边界与原生依赖闭包；独立 CUDA Sidecar 进程完全在 Next.js 打包图之外，不会破坏 `standaloneRaw=0` 与 `manifests=135` 构建门禁。

---

## 3. 五种本地 CUDA 接入路线深度对比

### 3.1 推荐目标拓扑（Sidecar 算力解耦模式）

```mermaid
flowchart LR
    subgraph Web["Next.js / Node.js 控制面与 Worker"]
        ASK["Ask / Document-Search / Progressive-Source"]
        ING["Ingestion Worker (T05/T06)"]
        ADM["Provider Admission + T13 Quota/Ledger"]
        IDV["Identity Verifier (Embedding Alias / Rerank v1)"]
        ASK --> ADM
        ING --> ADM
        ADM --> IDV
    end

    subgraph GPU["本机 RTX 5070 Ti (16 GB VRAM, Blackwell sm_120)"]
        LLM["CUDA LLM Runtime<br/>llama-server (Win) 或 vLLM (WSL2/Docker)<br/>127.0.0.1:8081 /v1"]
        EMB["CUDA Embedding Runtime<br/>阶段1-2: Ollama CUDA (11434)<br/>阶段3可选: TEI / CUDA Sidecar"]
        RRK["CUDA Reranker Sidecar<br/>PyTorch cu128 FastAPI 或 TEI Wrapper<br/>127.0.0.1:8082 /v1/rerank + /v1/identity"]
    end

    IDV -->|"OpenAI /v1/chat/completions"| LLM
    IDV -->|"/api/tags + /api/version + /api/embed"| EMB
    IDV -->|"/v1/identity + /v1/rerank"| RRK
```

### 3.2 候选方案横向评估

| 评估维度 | 方案 A：Ollama (CUDA) | 方案 B：`llama.cpp` (`llama-server` CUDA) | 方案 C：Docker/WSL2 `vLLM` + `TEI` | 方案 D：Python CUDA Sidecar (`torch cu128` + FastAPI) | 方案 E：Node.js 进程内 N-API CUDA |
| --- | --- | --- | --- | --- | --- |
| **底层加速** | llama.cpp CUDA | 原生 llama.cpp CUDA（GGUF） | PagedAttention + FlashInfer / TEI FlashAttn | PyTorch 2.11+ `cu128`（SDPA / FlashAttn） | `node-llama-cpp` / `onnxruntime-node` |
| **Blackwell `sm_120` 成熟度** | 高（0.40+ 原生支持） | 高（官方预编译 Windows CUDA 二进制） | 高（Linux 官方 cu128+ 镜像；Windows 需 WSL2/Docker） | 高（本机 `colpali` 已实测通过） | 差（Windows `nvcc 13.5` + N-API 编译脆） |
| **LLM 并发吞吐（对照 AC-08 10 并发）** | 中偏低（无真正 continuous batching，多模型易换出） | 中高（支持 `-np` 多并发槽 + KV Cache Q8/Q4 量化） | **最高**（PagedAttention + continuous batching，商用首选） | 低（不建议裸跑高并发 LLM） | 极差（阻塞/拖垮 Node.js 进程） |
| **Embedding 支持** | **原生满足商用 `publication-embedding.ts`** | 支持 `/v1/embeddings`（需补不可变身份层） | TEI 吞吐极高（需补不可变身份层） | 支持且可原生算权重 `sha256`（适合研发/中小规模） | 不满足独立算力隔离 |
| **Reranker（Cross-Encoder）支持** | 不原生支持（仅能 hack prompt 打分，精度与速度差） | 原生支持 `--reranking` `/v1/rerank`（GGUF） | vLLM / TEI 原生支持 `/v1/rerank`（精度最高） | **极佳**：可直接实现 `publication-rerank-identity/v1` 完整协议 | 不推荐 |
| **显存控制精度** | 较弱（自动加载/卸载易引发 VRAM 抖动） | **极强**（精确 `-ngl`、`-c`、`-ctk q8_0`、单进程锁定显存） | 强（`--gpu-memory-utilization` 精确配额，但单卡多容器需留余量） | 强（FP16/BF16 + `torch.inference_mode()` + 固定 batch） | 不可控（OOM 直接崩 Web） |
| **部署运维复杂度** | 低（但当前本机需先解决僵尸进程与日志锁） | **最低**（Windows 原生单 exe，无 WSL/Python 依赖） | 中高（依赖 Docker Desktop / WSL2 GPU 透传） | 中（独立 Conda/uv 进程，需管理 Python 环境） | 极高（破坏 standalone 构建与恢复） |
| **推荐结论** | **阶段 1–2 保留为商用 Embedding 基线** | **Windows 本机 LLM 首选（最轻最稳）** | **Linux GPU 预发/生产环境终极方案** | **本机可信 Reranker（及未来 PDF 视觉/ColPali）首选** | **明确排除** |

---

## 4. RTX 5070 Ti（16 GB）单卡显存与并发容量规划

基于实测 **13.4 GiB 净可用显存**（16,303 MiB − 2,614 MiB 桌面占用），规划三套可落地的显存配比（均严格禁止 CPU offload）：

### 4.1 显存预算方案对比

| 配置档位 | 主问答 LLM | Embedding | Reranker | 预计 VRAM 占用 | 建议并发度 | 适用场景 |
| --- | --- | --- | --- | --- | --- | --- |
| **档位 1：三模型平衡常驻（推荐）** | `Qwen2.5-7B-Instruct` 或 `Qwen3-8B`（Q4_K_M / AWQ，8K–16K ctx，KV Q8_0）≈ **6.5–7.8 GB** | `nomic-embed-text`（~0.6 GB）或 `BAAI/bge-m3` FP16（~1.3 GB） | `BAAI/bge-reranker-v2-m3` FP16（~1.2 GB） | **8.5–10.5 GB**（余量 2.9–4.9 GB） | LLM `2–4`；Embed `2`；Rerank `2` | **本机日常开发、全链路联调与严格证据模式（T11）** |
| **档位 2：高质量 14B 回答模式** | `Qwen2.5-14B-Instruct` 或 `Qwen3-14B`（Q4_K_M，8K ctx，KV Q8_0）≈ **9.5–10.2 GB** | `nomic-embed-text`（~0.6 GB） | `BAAI/bge-reranker-v2-m3` FP16（~1.2 GB） | **11.3–12.0 GB**（余量 1.4–2.1 GB） | LLM `1–2`；Embed `1`；Rerank `1` | **复杂推理、长文对比、Progressive Source 源文件阅读** |
| **档位 3：Linux 生产/预发 24GB+ 卡（对比参考）** | `vLLM` 14B AWQ/FP8（`--gpu-memory-utilization 0.72`，≈ 17 GB） | `TEI` `bge-m3`（≈ 2.0 GB） | `TEI` `bge-reranker-v2-m3`（≈ 2.0 GB） | **~21 GB / 24 GB** | LLM `8–16`；支持 AC-08 10 并发 P95 | **正式商用预发/生产验收（T12 30 分钟压测）** |

### 4.2 关键显存与性能工程要点

1. **避免“模型乒乓（VRAM Thrashing）”**：如果把 LLM 和 Embedding 都塞给同一个 Ollama 且超出可用显存，每次 Ask 会触发“卸载 LLM → 加载 Embedding → 卸载 Embedding → 重新加载 LLM”，单次请求飙升至 30–120 秒。采用**独立常驻进程 + 显存上限锁死**（例如 `llama-server` 锁定 7.5 GB + Embedding 锁定 1.3 GB + Reranker 锁定 1.2 GB）可彻底消灭冷加载抖动。
2. **Windows WDDM 共享显存陷阱**：NVIDIA 驱动在 Windows 上默认启用“Sysmem Fallback”（显存满时自动溢出到系统内存），会导致速度断崖式下跌 10× 甚至拖死 7.75 GB 剩余系统内存。启动推理服务时应显式限制上下文窗口、并发槽（`-np`）与 `--gpu-memory-utilization`，宁可返回受控的 `503` 队列满，也绝不溢出到主机内存。
3. **与本项目 `contextTokenBudget` 对齐**：统一发布问答默认上下文预算 `4000 tokens` + 最大输出 `1024 tokens`（[config-schema.ts](../../src/lib/knowledge/config-schema.ts#L104-L105)），因此单槽 `8192` 上下文窗口已覆盖 99% 场景；仅在启用渐进源文件检索（[2026-12-02-knowledge-wiki-execution.md](../plans/2026-12-02-knowledge-wiki-execution.md)，累计最多 `12000 tokens` 原文）时，需配置 `16384` 上下文槽。

---

## 5. 面向商用架构的核心接口契约设计

若进入代码实施阶段，建议按以下三份契约保持与现有安全、审计、配额和发布体系的 100% 一致性。

### 5.1 本地 CUDA LLM Provider 契约（`local-cuda`）

- **环境变量（服务端独占，禁止由客户端请求体传入）**：
  - `MODEL_PROVIDER=local-cuda`（或沿用 `custom` 并增加显式本地模式标记）
  - `LOCAL_CUDA_LLM_BASE_URL=http://127.0.0.1:8081/v1`（强校验仅允许 `http://127.0.0.1` / `http://[::1]`，或由显式运维开关 `LOCAL_CUDA_ALLOW_PRIVATE_LAN=true` 放行内网 GPU 节点，禁止公网重定向与凭据嵌入 URL）
  - `LOCAL_CUDA_LLM_MODEL=<model-id>`（必须包含于 `RAG_ALLOWED_LLM_MODELS`）
  - `LOCAL_CUDA_API_KEY`（可选；若为空则不强制要求密钥，或用于本机进程间共享 bearer 防误触）
  - `PROVIDER_ADMISSION_LOCAL_CUDA_CONCURRENCY=2`（默认 `2`，范围 `1..16`，防止单卡过载）
- **运行时不变量**：
  - 复用 `createProviderAdmissionFetch` + `createModelRequestTimeoutFetch`（与 `createOllamaLLM` 对等）；队列满/超时抛 `ProviderAdmissionError` → HTTP `503 + Retry-After: 3`。
  - 强制透传 `AbortSignal`；客户端取消或截止时间到达时中止底层 HTTP 连接，通知 `llama-server` / `vLLM` 立即释放 KV Cache 槽位。
  - 请求携带 `stream_options: { include_usage: true }`（流式）或读取 `usage`（非流式），保证 `provider-usage-observer.ts` 的 `peekCurrentAskProviderUsage()` 向 T13 账本写入真实 `measured` token 数。
  - **结构化输出兼容**：统一发布问答中的 `resolveGroundedJudgmentAnswer` 使用 `llm.withStructuredOutput(..., { method: 'jsonSchema' })`（[publication-runtime.ts](../../src/app/api/ask/publication-runtime.ts#L113-L115)）；选型 `llama-server`（支持 GBNF JSON Schema grammar）或 `vLLM`（支持 guided decoding `response_format: { type: "json_schema" }`）均可原生满足，上线前须用真实本地模型跑一次结构化输出回归。

### 5.2 本地 CUDA 可信 Reranker Sidecar 契约（对接 `publication-rerank-identity/v1`）

这是当前仓库**最直接的商用补盲**。Sidecar（可基于现有 `colpali` 的 `torch 2.11+cu128` + `FastAPI`，或用轻量代理包一层 TEI/`llama-server`）暴露两个本地回环端点（如 `http://127.0.0.1:8082`）：

1. **`GET /v1/identity`（只读身份观测，供 `VerifiedRerankPort.observe(signal)` 在重排前后双重调用）**：
   ```json
   {
     "profile": "publication-rerank-identity/v1",
     "provider": "local-cuda",
     "model": "BAAI/bge-reranker-v2-m3",
     "revision": "sha256:<canonical-sha256(model_files_sha256 + tokenizer_sha256 + dtype + max_length)>",
     "deploymentDigest": "sha256:<canonical-sha256(revision + torch_version + cuda_version + gpu_arch + service_version)>"
   }
   ```
   - 启动时对本地模型目录全部权重分片（`*.safetensors` / `*.gguf`）与 `tokenizer.json` / `config.json` 按文件名排序计算确定性 SHA-256；**任何权重更新、量化变更、PyTorch/CUDA 升级都会自动改变 `revision` 或 `deploymentDigest`**，触发 `publication-rerank-identity.ts` 的 `identity-mismatch` fail-closed 拦截。

2. **`POST /v1/rerank`（供 `VerifiedRerankPort.rerank(...)` 调用）**：
   - **请求体**（严格受控于 [publication-rerank.ts](../../src/lib/documents/publication-rerank.ts#L7-L8) 限额：`candidates <= 50`、`documentBytes <= 32 KiB`、`totalBytes <= 256 KiB`、`queryBytes <= 8000 B`）：
     ```json
     {
       "model": "BAAI/bge-reranker-v2-m3",
       "query": "...",
       "documents": [{ "id": "candidate-0", "content": "..." }],
       "topN": 10,
       "invocationId": "<uuid>",
       "requestDigest": "sha256:..."
     }
     ```
   - **响应体**（服务端重新校验 `requestDigest` 与输入匹配，并返回完整排列与当前冻结 `identity`）：
     ```json
     {
       "identity": { "...same as /v1/identity..." },
       "invocationId": "<echoed-uuid>",
       "requestDigest": "<echoed-sha256>",
       "ranking": [
         { "index": 0, "score": 0.9142 },
         { "index": 1, "score": 0.1283 }
       ]
     }
     ```
   - **代码侧需改动清单**：
     - [rerank-providers.ts](../../src/lib/rag/retrieval/rerank-providers.ts)：扩展 `RerankerProviderId` 增加 `'local-cuda'`，新增 `LocalCudaReranker`（经 `createProviderAdmissionFetch` 限流 + loopback 校验）。
     - [publication-rerank-identity.ts](../../src/lib/documents/publication-rerank-identity.ts#L9) & [L114](../../src/lib/documents/publication-rerank-identity.ts#L114)：允许 `provider: 'local-cuda'`。
     - [publication-rerank.ts](../../src/lib/documents/publication-rerank.ts#L25) & [config-schema.ts](../../src/lib/knowledge/config-schema.ts#L172)：放行 `'local-cuda'`，保持未签名/未观测身份时的 fail-closed 语义不变。

### 5.3 本地 CUDA 不可变 Embedding 契约（阶段 3 可选：脱离 Ollama）

若后续高并发批量入库（对照 AC-14：1000 文档 / 10 万块 ≤ 8 小时）需要用 TEI / vLLM / PyTorch CUDA 替代 Ollama，则必须在 [publication-embedding.ts](../../src/lib/documents/publication-embedding.ts) 中新增平行协议 `local-cuda-publication/v1`（**不破坏现有 `ollama-publication/v1`**）：

- 服务端提供 `GET /v1/embedding-identity` 返回 `{ model, dimension, weightsDigest, tokenizerDigest, runtimeVersion, maxTokens, pooling, normalize, truncate: false }`。
- 控制面按与 Ollama 相同的规则计算不可变 `revision = sha256({ schema: 'local-cuda-publication/v1', ... })`，并在每批 `embedDocuments`（batch 16–32）与每次 `embedQuery` 前后各核验一次身份。
- 严格校验返回向量维度等于知识库配置 `dimension`、所有元素 `Number.isFinite`、且不接受静默截断（超长输入必须报错而非悄悄截断改变向量语义）。
- 切换 Embedding 模型或运行时导致 `revision` 变化时，必须走既有 `T08` 新代际重建与 CAS 切换流程，禁止向旧代际索引混写新向量。

---

## 6. 分阶段实施路线图与验收门禁

本路线严格遵循项目“先可逆局部验证、再接商用控制面、不放松既有安全与测试断言”的工程纪律。

| 阶段 | 目标与主要改动 | 涉及文件 | 风险 | 验收标准（DoD） |
| --- | --- | --- | --- | --- |
| **Phase 0：本机环境治理** | 清理本机 Ollama 残留进程与日志锁，确认 `ollama list` 正常且走 RTX 5070 Ti CUDA；新建或确认独立的 Python `cu128` 虚拟环境（不污染 `base`）或安装 Windows CUDA `llama-server` | 本机运行环境（不改仓库代码） | L1 | `nvidia-smi` 可见推理进程稳定驻留显存；`ollama ps` 显示 `100% GPU`；总 VRAM 占用 ≤ 12 GB |
| **Phase 1：本地 CUDA LLM 接入** | 在 `model-config.ts` 新增 `local-cuda` provider（或强化 `custom` loopback 路径），接入 `createProviderAdmissionFetch` 并发限流、超时与取消透传、流式/非流式 `usage` 采集；在 `request-validation.ts` 与 `model-selection.ts` 补齐白名单与诊断摘要 | `src/lib/model-config.ts`、`src/lib/models/provider-admission.ts`、`src/lib/security/request-validation.ts`、对应 `.test.mjs` | L2 | ① 单测验证并发排队 `503 Retry-After`、取消释放、非 loopback 拒绝与 `measured` token 核销；② 实测统一发布问答 + 结构化判断（`jsonSchema`）+ T11 严格证据模式端到端通过；③ 全仓五门禁绿灯 |
| **Phase 2：本地 CUDA 可信 Reranker 闭环** | 提供轻量独立本地 CUDA Reranker Sidecar（`deploy/local-cuda-reranker/` 或 `scripts/` 下独立 Python 服务，含健康检查与权重 `sha256` 身份计算）；在 `rerank-providers.ts`、`publication-rerank*.ts`、`config-schema.ts`、`service-health-and-alerts.ts` 接入 `local-cuda` | `src/lib/rag/retrieval/rerank-providers.ts`、`src/lib/documents/publication-rerank.ts`、`src/lib/documents/publication-rerank-identity.ts`、`src/lib/knowledge/config-schema.ts`、Sidecar 脚本与对应 `.test.mjs` | L3 | ① `publication-rerank-identity` 前后双 `observe` 与 `invocationId`/`requestDigest` 契约全绿；② 篡改权重或 `revision` 触发 `identity-mismatch` fail-closed；③ 50 候选本地 RTX 5070 Ti 实测 P95 延迟 `< 200ms`（远低于 8000ms 上限）；④ 全仓五门禁绿灯 |
| **Phase 3（可选）：高并发容器编排与非 Ollama 商用 Embedding** | 提供 Linux GPU Docker Compose（`vLLM` + `TEI`），并在 `publication-embedding.ts` 与 `config-schema.ts` 扩展 `local-cuda-publication/v1` 不可变身份协议；配合 `scripts/run-rag-load.mjs` 执行真实负载与 T12 质量对照 | `deploy/local-cuda/`、`src/lib/documents/publication-embedding.ts`、`src/lib/knowledge/config-schema.ts`、`src/app/api/health/route.ts` | L3–L4 | ① 新旧代际不可变 `revision` 隔离与实库回归通过；② 与 Ollama 基线在相同语料与预算下做 Recall/P95 对照；③ `standalone` 产物守卫保持 `privateReferences=0, standaloneRaw=0` |

---

## 7. 风险矩阵与运维监控边界

| 风险类别 | 具体表现 | 缓解与 fail-closed 防护 |
| --- | --- | --- |
| **Blackwell `sm_120` 算子不兼容** | PyTorch `cu124` 或旧容器镜像报 `no kernel image is available` | 强制使用 `torch cu128+` / `llama.cpp` Blackwell CUDA / 新版 `vLLM` 镜像；Sidecar 启动自检跑一次真实 GPU Tensor 前向计算，失败直接拒绝就绪 |
| **Windows WDDM 显存溢出 / TDR 重置** | 显存耗尽触发 Sysmem Fallback 降速 10×，或单次 Kernel 超过 Windows 2 秒 TDR 导致驱动重置 | 锁定模型总显存 ≤ 12 GB；限制 `PROVIDER_ADMISSION_LOCAL_CUDA_CONCURRENCY`；长上下文推理控制 batch 与 `max_tokens`；生产环境优先 Linux 无头服务器 |
| **模型静默升级导致向量/排序漂移** | 更新本地权重文件、量化版本或 CUDA/PyTorch 版本后，未重建索引即混用新旧向量 | Embedding 绑定不可变 `revision`（digest + runtimeVersion + 参数配方），Reranker 绑定 `publication-rerank-identity/v1`，任何变化立即报错阻断而非静默降级 |
| **本地服务端点 SSRF / 配置误配** | 将 `LOCAL_CUDA_*_BASE_URL` 指向任意外网或受控内网元数据地址 | 端点仅从服务端环境变量读取，默认强制 loopback（`127.0.0.1` / `[::1]`），禁止请求体覆盖，禁止 HTTP 3xx 重定向，错误日志脱敏不输出内部 URL |
| **单卡并发争抢导致 Ask 超时** | 入库批量 Embedding 与在线交互 Ask 抢占同一张 RTX 5070 Ti | 复用 [provider-admission.ts](../../src/lib/models/provider-admission.ts#L128-L135) 的 `interactive` 优先于 `background` 调度（最多插队 3 次防饥饿）+ T13 工作区配额限流 |
| **健康检查盲区** | Next.js Web 健康但本地 CUDA Sidecar 进程崩溃 | 扩展 [service-health-and-alerts.ts](../../src/lib/ops/service-health-and-alerts.ts) 与 `/api/health` 依赖探针，独立报告 CUDA 模型运行时可用性、显存占用与队列排队深度（只报安全标量，不暴露主机路径或凭据） |

---

## 8. 实施前待确认决策项

在启动 Phase 1 / Phase 2 编码前，只需确认以下 3 个产品与运行偏好：

1. **LLM 本地 CUDA 后端偏好**：
   - **选项 1（推荐本机 Windows 开发）**：Windows 原生 `llama-server`（CUDA，最轻量、零 WSL2 内存开销、支持 KV 量化与 JSON Schema 约束）；
   - **选项 2（推荐贴近 Linux 生产）**：Docker / WSL2 运行 `vLLM`（`--gpus all`，高并发 continuous batching，需确认 Docker Desktop 稳定开启且内存预算足够）。
2. **Reranker Sidecar 形态**：
   - **选项 1（最快验证可信身份）**：基于本机已验证通过的 `colpali` (`torch cu128`) 环境编写轻量 FastAPI Sidecar，原生实现 `publication-rerank-identity/v1`；
   - **选项 2**：Docker 运行 HuggingFace TEI（`bge-reranker-v2-m3`）+ 薄身份代理层。
3. **目标主问答模型档位**：优先 **7B–8B 量化（三模型常驻 + 2–4 并发，推荐）** 还是 **14B 量化（单并发高质量回答）**。
