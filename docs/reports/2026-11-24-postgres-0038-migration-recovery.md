# 本地启动：0038 checksum mismatch 修复

2026-11-24，`pnpm dev` 在PostgreSQL迁移校验阶段退出。Docker依赖已经healthy，Next.js尚未启动；失败来自迁移历史完整性检查。

## 已确认原因与修复

本地 `rag-system-postgres-1` 的 `rag_system` 数据库已经应用0001–0038。账本0038记录为 `92ae0f31f91985b4dff7005fad9b28a9d43f6812c44f6a7a19b5fbcd220067cc`，当前源码按runner既有LF规范化规则计算却是 `ad57fc9d75c344f04101b2268ba9669cb9ae459c2b3b3c4ef2062e9c18475ced`，不是单纯LF/CRLF差异。

只读提取数据库保存的函数原文，替换当前0038中的 `rag_corpus_build_snapshot` 函数体，重建文件的完整SHA-256精确命中旧账本。另一旧Git blob替换数据库中的renew函数体后也重建出相同完整摘要，交叉证明原文恢复正确。

当前与原始0038唯一语义差异是后补的 `prepared_config` 声明及配置历史验证。恢复0038原始内容，既有追加迁移0048完整保留这些对象/source/revision/bigint/indexFingerprint及同scope历史绑定检查。未修改0048、迁移runner或任何旧账本checksum；没有新增白名单、跳过checksum或清库。新增回归固定0038历史摘要，验证旧38前缀只执行39+、不重跑旧SQL或改写账本。

0038以及现在本地已应用的0039–0048应保持不可变，后续schema/function变更通过0049+追加迁移承接。

## 验证与数据保护

- 新增两个回归先复现失败（`migration-0038-immutability-red.tap`），恢复后migration runner与local-dev测试40/40通过；新增测试文件ESLint退出0。原任意未知checksum漂移仍拒绝，未放松启动门禁。
- 升级前完整备份约6.1MB：`C:/Users/Administrator/.bb/thread-storage/local-dev-before-0038-repair-20261124-9501148549a9.dump`，custom-format文件头PGDMP有效，SHA-256为 `dfa1d77fb3d0ddfc73828ebc9535980a8a02b8482b6651b655a023880e3bd24a`。备份含本地业务数据，沿用受限目录访问权限保存。
- 用该备份恢复本次专用临时数据库并应用0039–0048。原63张业务表、807行数据的逐表排序行SHA指纹完全一致，旧38条迁移记录（包括applied_at）逐字段一致；0048配置历史检查在最终函数中存在；再次迁移全部skip。临时数据库随后删除，原库在此隔离验证期间保持38条账本不变。证据：线程存储 `migration-0038-isolation-report.json`。
- 独立真实PostgreSQL `0048 snapshot manifest caching preserves47 output authority and rejection semantics` 回归1/1通过，包含完整snapshot/digest、OID/owner/ACL、既有grantor链、畸形manifest/descriptor/非有限向量拒绝、重复升级幂等。测试使用自动清理的独立容器，没有访问业务库；证据 `migration-0038-snapshot-upgrade.tap`。
- 两位只读复审无剩余发现。0039–0048顶层没有业务表UPDATE/DELETE/TRUNCATE/DROP；0043事务临时ACL快照和权限恢复不修改业务记录。
- 备份、隔离验证和复审通过后，实际重跑 `pnpm dev`：本地迁移0039–0048正常应用，账本48条；0038仍为原 `92ae…067cc`，0048配置历史检查已生效。Next.js在3000端口Ready，`/api/health/live` 返回200，问答API预编译完成。日志：线程存储 `migration-0038-pnpm-dev.log`。
- 首页首次冷编译超过初始HTTP探针等待时间，未将Ready当作完整页面可用证据；trace记录页面编译完成后，实际并发验证首页200（3214ms）、health/live 200（683ms），见 `migration-0038-http-final.log`。没有为此修改页面源码或构建配置，服务保持运行于localhost:3000。
- 最后对真实本地库开启READ ONLY事务执行完整迁移校验，applied=0/skipped=48，见 `migration-0038-ledger-verified.log`；再次启动不需要改写或重跑历史迁移。

本次只恢复历史迁移并增加回归；没有提交、推送、部署，未重建或删除业务数据库。
