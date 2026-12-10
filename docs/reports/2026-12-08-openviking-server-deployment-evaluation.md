---
title: "OpenViking 服务端部署与 RAG 接入最终评估报告"
type: evaluation-report
status: concluded-not-adopted
date: "2026-12-08"
image_evaluated: "ghcr.io/volcengine/openviking:v0.5.2.1"
production_authorized: false
---

# OpenViking 服务端部署与 RAG 接入最终评估报告

## 1. 最终结论

**结论：不推荐将 OpenViking 作为生产服务端检索后端或并行检索服务栈接入当前 `rag-nextjs` 架构。**

建议保留已完成的应用容器兼容性修复（`ELASTICSEARCH_*` 运行时白名单、PostgreSQL 启动 `57P03` hydration 容错、Docker liveness 探针兼容），继续将 `.openviking-local-eval/` 保持隔离（已由 `.dockerignore` 排除，不进入生产镜像），无分块/原文级定位方向统一收敛至项目自研的 `progressive-source`（任务三）与商用发布控制面（任务二/五）。

## 2. 已验证的实测证据

### 2.1 等预算检索对照（[traceability-evaluation.md](../../.openviking-local-eval/traceability-evaluation.md)）

在相同两份真实项目文档（`docs/runbooks/neo4j-local.md`、`docs/deployment/container.md`）与六个问题上，使用项目 `composeEvidenceContextV2` 在相同估算 token 预算下对照：

| 估算 token 预算 | 现有短分块 RAG 近似基线 | 原始 OpenViking L2 | OpenViking 映射源块 |
| --- | ---: | ---: | ---: |
| 500 | **5/6** | 1/6 | 2/6 |
| 1000 | **6/6** | 2/6 | 3/6 |
| 2000 | **6/6** | 4/6 | 3/6 |
| 4000 | **6/6** | 4/6 | 4/6 |

### 2.2 来源映射与摘要可靠性

- **精确偏移映射**：30 次候选中 7 个唯一 URI，仅 **4/7** 可原样唯一回溯原文 UTF-16 偏移；另 3 个中 1 个在 CRLF/LF 归一化后可定位，**2/7** 仍无法定位。OpenViking URI 与摘要不能充当引用权威，无法满足 AC-09 精确原文签发与撤回围栏要求。
- **摘要截断风险**：`truncation-audit.mjs` 检查 10 份真实文档摘要/概览，**7/10** 触发结构破损/截断复核；OpenViking 普通文本路径未保留单次 `finish_reason`，曾出现将拒答阈值误读为文档数上限的语义失真。

### 2.3 已通过的子链路与工程回归

- **`.openviking-local-eval` 单元测试**：2026-12-08 复跑 8 个测试文件共 **28/28 全部通过**（`container-inspection`、`online-openviking-client`、`online-publication-adapter`、`publication-resource-guard`、`restore-original`、`small-memory-profile`、`small-resource-checks`、`truncation-audit`）。
- **已跑通的真实子链路收据**：
  - `real-publication`（`.openviking-local-eval/real-publication/b58a1cc9-2d3f-49e2-8820-1837c2db5419/run.json`）：`ok: true, stage: complete`
  - `live-published-mapping`（`.openviking-local-eval/live-published-mapping/78029f07-39cb-415c-829c-f4c90f2a0765/run.json`）：`ok: true, stage: complete`
  - `online-search`（`.openviking-local-eval/online-search/446aa1ec-8368-48ff-a24d-b207a82d47ad/run.json`）：`ok: true, stage: complete`
- **应用容器自身修复回归**：`deploy/songuu/run-rag-system.test.mjs`（3 pass / 2 skip / 0 fail）与 `src/app/api/health/route.test.mjs`（8/8 pass）均通过。

## 3. 最终合并在线链路未执行原因（如实留档）

2026-12-08 实测本机环境状态：

1. `rag-system-app-1` 容器内部健康（`http://127.0.0.1:3000/api/health/live` 返回 `200 live`），但当前容器端口配置为 `{"3000/tcp": null}`，未向宿主机发布映射；Windows 当前 TCP 保留端口段仍覆盖 `1463–1962`（含 OpenViking 默认端口 `1933`）、`1993–2092`、`5255–5354`。
2. 宿主机当前可用物理内存为 **3.20 GB / 31.11 GB**，低于 `online-publication-small.mjs` 的安全内存门槛（`STOP_FREE_BYTES 1536 MiB + 隔离栈总限额 3584 MiB = 5120 MiB`）。为避免干扰本机其他正在运行的服务容器，保持 fail-closed，未强行拉起双栈联调容器，亦不把已通过的分段子链路冒充为合并在线联调通过。

## 4. 架构决策依据汇总

| 维度 | 评估事实 | 决策影响 |
| --- | --- | --- |
| 检索质量 | 同预算下显著落后于现有短分块 RAG（2–4/6 vs 5–6/6） | 无收益替代现有检索 |
| 引用与撤回权威 | URI/摘要非权威，2/7 URI 无法精确定位，缺 `finish_reason` | 违背 AC-06 / AC-09 合同 |
| 运维与资源 | 1.9 GB 额外镜像 + ≥5 GB 内存安全余量，且引入双存储对账 | 显著放大故障面与成本 |
| 替代方案 | 项目已有受控 `progressive-source`（0057 契约）与发布控制面 | 统一在单权威体系内演进 |
