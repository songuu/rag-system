---
type: implementation-verification
status: locally-verified
date: 2026-11-11
scope: T08-2-private-build-foundation
---

# T08-2 私有构建基础验收

在 T08-1 分页完整验收后，0038 新增不可变成员快照与带 fencing 的数据库时钟租约。它为共享构建保存可信输入，在线仍为 document 布局。本片没有 HTTP 入口、provider mutation、共享 seal、资源向量 CAS 或在线根激活，不能据此宣布 T08 全部完成。

## 实现

- `corpus_build_requests` 与 `corpus_build_members` 保存配置、准备源身份、分片分布和摘要。成员与已封存 header 身份不可变；同 scope/requestId/输入重放原回执，冲突明确拒绝。成员按 UTF8 字节序有界分页，不回传原件、向量或 metadata 正文。
- 捕获以 exclusive config fence 为首锁，再按 documentId 锁当前 heads。所有变更函数要求 Read Committed；claim/renew 重算完整源指纹，新增、撤回、metadata 或配置漂移均阻断旧构建。原有 T07 写入口采用同一配置 fence，本片没有伪造在线 visibility epoch。
- 源校验使用真实 `preparePublicationAsset` 的 canonical descriptor/metadata 字节与 Float32LE 向量摘要，逐块核验 manifest 和既有双封印。准备 metadata 必须绑定同 scope 不可变配置历史，且 indexFingerprint 精确等于 active 配置；answer 等非索引修改可复用旧 revision。目录 metadata.chunks 不参与计数。
- 8 分片算法与原型一致，SQL/TS 使用长度前缀 UTF8 frame 交叉核验 member/source/layout/snapshot 摘要。1000 文档、100000 块、每分片 13500 块及显式字节预算均为准入限制，越界拒绝而不截断。
- claim 通过 expectedFence 竞争，过期后显式重新认领会更换 token 并递增 fence；旧 worker 不能续租或 abandon 新任务。续租在源验证后再次检查 DBclock，避免扫描耗时跨过到期时间后复活旧租约。read 不返回 token；abandon 为幂等终态。
- 专用 LOGIN operator 只获六个协议函数 EXEC 与配置只读权限。表、列级超授、继承或其他私有函数执行权使 admission 失败；授权事务回滚。app/PUBLIC 无构建权限，readiness 与迁移产物基线升为 0038。生产 runner 尚未接入，显式连接的调用方仍须先运行 capability 检查。

## 测试中修复的问题

1. 续租只在完整源验证前检查时钟，可能跨到期后更新。增加提交续租前的检查，并用实库锁等待覆盖该时序。
2. Date.parse 接受无时区或溢出日期，零字节预算也曾被 DTO 接受。现要求真实日历时间与 offset、规范十进制及正预算。
3. 五位字符串不一定是 PostgreSQL SQLSTATE，EPIPE/EPERM 不能证明变更回滚。只映射固定领域错误，其余变更返回 UNKNOWN/503，保留原 requestId 供 read 核对。
4. 状态数组可被 String 强制转换后绕过状态约束；错误码 constructor 等原型键也可能触发裸 TypeError。分别增加类型检查与 Object.hasOwn，并完成先红后绿回归。
5. 只比较 embedding 无法证明准备配方一致。增加 prepared 配置历史与索引指纹绑定；既有不兼容配置激活 guard 保持生效。

首次最终门禁的完整测试、tsc、lint 均通过，生产编译随后也成功，但构建内类型检查发现评测阈值配置只声明 dense、共享策略类型已包含 rerank 的边界不一致。共享工作区同期已有 stage-aware schema/test 修复落盘，root 保留该修改并联合验证，没有覆盖或冒称本片独立实现；定向回归与独立 TS 语义复审通过。首次失败证据保留在 `.codex-tmp/t08-build-build-before-eval-fix.log` 与 `t08-build-gates-before-eval-fix.json`。

随后重跑曾因并行编辑而未关闭一致性门禁：12 个文件变化，包含 package.json、检索策略/执行、候选阶段、搜索界面及测试。该轮各命令成功没有被当成统一版本验收通过。

本次续接已完成稳定组合验收：1470 个关键源码/配置文件在完整门禁前后相同，3579 项测试中 3483 通过、96 环境 skip、0 失败/取消；tsc、lint、build/postbuild 均退出0。稳定版本上的真实 PG 构建、千文档目录和 HTTP/OIDC 组合又完成3/3回归，产物38迁移逐字节匹配、private/raw均0。验收对应 `.codex-tmp/t08-resume-release-audit.json` 中的 snapshotDigest；后续并行任务变更仍需各自验收。

## 验证证据

| 项目 | 结果 | 原始记录 |
| --- | --- | --- |
| 协议/store 独立复审窄测 | 25/25，通过；严格 DTO、bigint、预算、lease/token、fresh config/model policy、未知提交与错误脱敏 | `.codex-tmp/t08-build-ts-independent-final.log` |
| root 权限/迁移/readiness 组合 | 32/32，通过 | `.codex-tmp/t08-build-authority-resume.log` |
| 实际 PG17 构建协议 | 38 迁移、6 份真实非平凡 Float32 准备数据、全部验证断言通过；容器与凭据清理成功 | `.codex-tmp/t08-corpus-build-drill-d117e6b7d596e3fa.json` |
| root 最终实库组合回归 | 3/3，通过；构建、冷统计 1000 文档分页、实际 GET/OIDC/API 在 schema0038 上均通过 | `.codex-tmp/t08-build-postgres-matrix.log`；构建 `4447702f909b5b57`、目录 `fcc335ad938a847c`、HTTP `fe298503ebf5761a` 报告 |
| 独立复审 | code、TS、安全、数据库最终稿均通过，无遗留阻断 | 本会话 review 记录；状态与错误码新增回归各有 red 日志 |
| 最新完整测试 | 3579 项：3483 通过、96 环境 skip、0 失败、0 取消 | `.codex-tmp/t08-resume-full.log`、`t08-resume-gates.json` |
| 类型与 lint | tsc、ESLint 均退出 0 | `.codex-tmp/t08-resume-tsc.log`、`t08-resume-lint.log` |
| 生产 build/postbuild | 退出 0；133 manifests、privateReferences=0、standaloneRaw=0，原生 SDK 产物可加载 | `.codex-tmp/t08-resume-build.log` |
| 本片产物审计 | 38 迁移与源逐字节一致；私有 operator 源码未混入 Web 产物；next-env 原始字节保留、生成类型引用均存在 | `.codex-tmp/t08-resume-release-audit.json` |
| 稳定版本实库复验 | 构建、1000文档目录、HTTP/OIDC全部通过，3/3 | `.codex-tmp/t08-resume-postgres-matrix.log` |
| 整项目版本一致性 | **通过**：1470关键文件门禁前后完全一致，sourceChanges=[] | `.codex-tmp/t08-resume-source-before.json`、`t08-resume-source-after.json`、`t08-resume-gates.json` |

实库的 prepared 字节由真实准备函数生成，既有 provider seal 使用明确标记的 synthetic SQL fixture；provider/model 调用数为 0。这证明私有快照协议，不证明外部索引已经构建或可信封印。六文档租约测试不代表十万块性能；1000 文档目录回归也不等于共享检索规模验收。

## 后续边界

默认 metadata filter 变化虽然可能在既有配置逻辑中索引兼容，本片仍保守要求精确 indexFingerprint，出现差异需重新准备，未实现该兼容例外。lease TTL 不释放资源引用，也不是外部 writer drainage 或 GC 证明。数据库约束固定 layoutMode=document、activeRootId=null、providerDispatchAllowed=false；物理删除许可始终为 false。

T08 后续还需追加协议实现共享资源身份与完整向量 CAS、变化分片多文档写入及双 seal、当前墓碑和候选点查、根感知 reader/backup/publisher pin、流式备份 v2、隔离恢复及真实规模 SLO。只有这些依赖通过后才能激活共享模式。

下一片先推进 snapshot/fence 绑定的分片尝试与资源意图流水：持久分配 attempt/physical generation/provider operation 身份，保持 dispatch 和 activation 关闭。实际 provider 写入前仍须补充有界 prepared feed、新物理 row/manifest profile、owner journal/drainage 与可信双 seal；既有逐文档 issuer、1000块单次写入或 seal 不能直接重标为共享协议。

没有执行生产数据库迁移、部署、物理资源删除、提交或推送。运行语义见[私有构建手册](../runbooks/corpus-build-foundation.md)与[冻结合同](../plans/2026-11-11-rag-corpus-build-foundation.md)。
