---
type: implementation-verification
status: locally-verified
date: 2026-11-11
scope: T08-2b-private-shard-attempt-intents
---

# T08-2b 分片尝试与资源意图验收

0038 稳定组合门禁完成后，0039 增加真实 PostgreSQL 持久分片尝试与资源意图。数据库为同一 scope/request/fence 原子分配 attempt UUID、各非空分片的 physicalGeneration 和两个 provider 的 operationId/reservedName；并发或丢失确认后可按原 tuple 回查。它建立未来写入的身份归属，仍没有 provider dispatch、shared seal、资源向量CAS或在线根激活。

## 实现与边界

- 新增 `corpus_shard_attempts` 与 `corpus_shard_intents`。attempt 只 FK immutable request 三键，child FK attempt 四键；不会因当前 request.fence 变化而阻止 reclaim 或覆盖旧历史。
- prepare 依次获取 exclusive config fence、request 行锁与排序 heads，重查 active 配置及完整源。租约精确匹配 token/fence，扫描后、持久化返回前再检查 DBclock；超期整笔回滚。历史 read 不依赖当前模型或 lease，不返回 token，不恢复旧租约。
- 每份回执恰好八项，空 shard 没有资源 slot；新 fence 必须产生新 attempt/physical/operation/name。拟议名称不是真实资源 ID，所有 backendId/resourceId 保持 null；CHECK/不可变约束固定 not_dispatched、document layout、无 root、dispatch=false、deletion=false。
- inputDigest 绑定当前索引指纹与七项源语义字段，排除 headRevision/xmin；完整 memberDigest 仍校验冻结成员。planDigest 绑定所有分配身份。seal trigger 从持久的八项 child 独立重算 planDigest，拒绝完整但摘要错误的树。
- TS 增加严格64KiB闭合、深冻结 DTO 和两方法，复用已有配置/模型与错误闭合处理。变更结果未知返回 UNKNOWN/503，按原 request/fence read；不生成新 tuple 掩盖未知结果。
- operator 允许协议由6项扩为8项，新表不给 SELECT/DML。新增固定14项私有 helper 禁EXEC检查；app新增两表六函数拒权，reader保护面与readiness升0039。T13预留后移0040，未创建quota迁移。

旧owner/session、单次≤1000写入、逐文档seal和pin不能直接重标为shared协议。本片既不扩大这些限制，也不把相同inputDigest当物理复用授权。首次provider mutation前仍需有界prepared feed、physical row/manifest profile、新owner journal、drainage/GC指纹覆盖及可信双seal。

## 修复与回归

1. 角色能力检查此前只拒绝额外SECURITY DEFINER执行权，检不出私有invoker helper误授EXEC。新增固定14项禁止清单；实库误授新input_digest和旧build_hash均拒绝，撤销后恢复。原表拒权原本已阻止直接读取，此修复关闭合同准入缺口。
2. JS稀疏数组可保留length=8并跳过map/reduce校验。新增逐槽Object.hasOwn检查；删除空slot后重新计算摘要的回归先红后绿。真实PG JSON不会产生hole，此处保证导出的unknown DTO边界同样严格。
3. 旧实库权限测试硬编码六项，在八项均拒权时误报失败。改为允许清单长度，仍验证每个required函数实际存在且app/PUBLIC拒权，未放宽安全断言。
4. 补充 metadata 恢复测试的异常路径曾可能在 Docker 核验失败时留下本地密码env/明文dump；默认helper超时也长于测试期限。新增故障回归，独立finally保证本地清理/失败报告执行并保留原始错误，预开FileHandle并显式关闭流后unlink；adapter及Docker调用限30秒。该修复仅涉及测试生命周期，未改已通过门禁的生产代码。

## 验证记录

| 项目 | 结果 | 原始记录 |
| --- | --- | --- |
| 独立TS/代码复审 | 最终42/42窄测通过、定向lint通过；无遗留发现 | `.codex-tmp/t08-shard-ts-review-final-tests.log`、`t08-shard-ts-review-final-lint.log`；code review记录 |
| root授权/readiness组合 | 32/32通过；新helper误EXEC检测与8协议授权另有先红后绿记录 | `.codex-tmp/t08-shard-authority-combined.log`、`t08-shard-helper-privilege-*.log` |
| 私有分片协议实PG17 | 39迁移、32验证项全部通过；实际LOGIN operator，容器及凭据清理成功 | `.codex-tmp/t08-shard-intents-drill-624d9e4dfc415706.json` |
| root实库组合回归 | 4/4通过：新分片意图、旧构建、1000文档目录、HTTP/OIDC | `.codex-tmp/t08-shard-postgres-matrix-final.log` |
| DB/安全独立复审 | 最终SQL与已审哈希一致，P2已关闭，无遗留阻断 | SHA256 `721B2872D1089B05D336C3F927C518BE21772C2061678ACA7DA2D1CAE2772713`；review记录 |
| 首轮稳定完整门禁 | 3594项：3497通过、97skip、0失败/取消；tsc/lint/build/postbuild全过，1475关键源文件前后一致 | `.codex-tmp/t08-shard-gates.json` |
| 产物审计 | 39迁移逐字节一致；133manifest/private与raw均0、私有operator源码未进入Web产物、next-env原始字节保留且引用存在 | `.codex-tmp/t08-shard-release-audit.json` |
| 四表非空metadata真实恢复 | 新增专项4/4通过（真实恢复1项、清理故障3项）；四表1/6/1/8，完整inventory一致、guards/硬CHECK恢复、旧grants未授回；容器/env/明文dump清理成功 | `.codex-tmp/t08-shard-restore-drill-490796d03e376195.json`、`t08-shard-restore-final.log` |
| 纳入补充测试后的最终门禁 | 3598项：3500通过、98环境skip、0失败/取消；tsc/lint/build/postbuild均退出0，ESLint 0错误/56既有警告 | `.codex-tmp/t08-shard-final-gates.json`、`t08-shard-final-full.log`、`t08-shard-final-tsc.log`、`t08-shard-final-lint.log`、`t08-shard-final-build.log` |
| 最终版本与产物 | 1476关键文件门禁前后一致且审计时仍匹配；39迁移逐字节一致、133manifest/private与raw均0；恢复专项证据一并核对 | `.codex-tmp/t08-shard-final-release-audit.json`、`t08-shard-final-source-before.json`、`t08-shard-final-source-after.json` |

真实PG使用真实preparePublicationAsset字节和已标注的synthetic SQL seals，provider/model调用为0；这验证私有分配协议，不能证明外部索引已创建或封印，也不代表100k规模与商业时延SLO。

本窄片退出门禁已完成，验收对应最终审计中的snapshotDigest。历史lease/token与拟议名称按历史保留，恢复不自动授回权限；quarantine是工作流与owner-only权限隔离，不能声称它将旧租约物理清零或作为所有DB函数共同检查的开关。metadata恢复证明不替代shared-provider备份v2或规模恢复SLO。

下一片为fenced prepared chunk feed与独立physical row/manifest profile，再接dispatch-aware owner/journal、可信双seal与资源向量CAS；在线共享激活仍须根感知pin、当前墓碑/候选点查和备份v2通过。没有执行生产迁移、真实provider写入、部署、物理资源删除或提交推送。操作语义见[运行手册](../runbooks/corpus-shard-intents.md)与[冻结合同](../plans/2026-11-11-rag-corpus-shard-intents.md)。
