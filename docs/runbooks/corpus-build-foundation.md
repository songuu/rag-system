# 私有构建快照与租约（T08-2 首片）

本协议使用 schema0038，固定 8 分片、768 维，并要求知识库已有 active 配置和明确的 embedding revision。它保存下一步共享构建所需的成员快照与租约；在线检索仍沿用 document 布局。没有 HTTP 入口、provider 写入、共享根激活或物理删除许可。

## 账户与调用

使用独立的构建 LOGIN 账户，不复用应用账户或逐文档 publisher 账户。现有 `grantCorpusBuildOperatorRole` 是显式 operator 工具，不会被普通迁移或应用启动自动调用。它只授予六个协议函数 EXEC 与两张知识库配置表 SELECT，并在同一事务内检查账户权限，检查失败则回滚。

私有 runner 在使用显式数据库连接前应执行 `assertCorpusBuildOperatorPostgresCapability`。该检查拒绝超级用户、角色成员关系、public CREATE、原始内容访问、表及列级写入和额外 SECURITY DEFINER 执行权。当前 store 构造器接受调用方提供的连接，不会替调用方创建或降权账户；生产 runner 尚未接入。

`PostgresCorpusBuildStore` 提供 request、read、readMembers、claim、renew、abandon。每次 request/claim/renew 重新解析 active 配置并检查当前实例模型策略；read/abandon 不依赖模型出口，便于停用模型后的核对与收尾。scope 与 requestId 必须明确传入；此私有账户可操作其数据库内的知识库，不能作为终端用户凭据使用。

## 快照与幂等

首次 request 从已发布的 canonical 资产和不可变准备数据捕获整个知识库的有效成员。块数来自完整 manifest/private chunks 校验，目录的 metadata.chunks 不参与权威计数。源原件、内容、元数据、Float32LE 向量和双后端封印的摘要关系不满足时拒绝整个快照。

每块准备 metadata 中的 knowledgeConfig 身份还必须关联同 scope 的不可变配置 revision，且 indexFingerprint 与当前 active 配置精确一致。只改变 answer 等不影响索引的配置时，允许复用旧 revision 的准备结果；缺失绑定、legacy 准备结果或索引配方变化要求重新准备。本片采取保守的精确 fingerprint 检查，尚不应用默认 metadata filter 变化的兼容例外。

成员按 documentId 的 UTF8 字节序排列，通过稳定 hash 分入 8 个分片。SQL 与 TypeScript 使用带长度前缀的 UTF8 frame 计算摘要，配置摘要继续使用既有 T04 authority，不以 PostgreSQL JSON 序列化重造 Node 摘要。成员分页默认有界，最多 200 项，不返回原件、向量或 metadata 正文。

同 scope、同 requestId、同配置输入重放原回执；输入冲突返回 409。回执读取不表示源文档此刻仍与快照一致；claim/renew 会再次检查完整配置与源指纹。发生源或配置漂移后应保留原请求用于核对，并在确认新配置和源数据后创建新的构建请求。

## 租约与未知结果

pending 的 fence 为 0。claim 使用 expectedFence，并由数据库时钟签发 1–300 秒租约。两个 worker 竞争时只有一个成功；显式重新认领过期租约会递增 fence 并更换 token。旧 token/fence 不能续租或终止新任务。abandon 为终态，同一 token/fence 可幂等重放。

token 仅出现在 claim/renew 的私有租约结果中，不出现在 read 或错误对象里。传输错误及无法确认提交的变更返回 UNKNOWN/503，保留原 requestId。按原 scope/requestId 执行 read 核对状态，不生成新 UUID 假装重试成功；read 不会补发丢失的 token。

租约过期只支持本片尚无 provider dispatch 的本地构建认领。它不证明外部 writer 已停止，不释放 reader/backup/publisher pin，也不允许清理物理资源。未来首次 provider mutation 必须采用新的 attempt/resource 身份并通过追加迁移显式开放。

## 容量与边界

准入上限为 1000 文档、100000 块、单分片 13500 块；源数据总量 8GiB、canonical metadata 32MiB、prepared payload 2GiB、manifest 64MiB、摘要 DTO 1MiB。每文档原件不超过 50MiB、metadata 64KiB、manifest 256KiB。越界明确返回 422，不截断成员。13500 是该 profile 的准入限制，不能推断任意 hash 分布都自然满足它。

所有回执固定 `layoutMode=document`、`activeRootId=null`、`providerDispatchAllowed=false`、`physicalDeletionAuthorized=false`，数据库约束禁止提前激活。生产共享 publisher、可信 seal、根切换、候选点查、根感知 pin 和流式备份仍属于后续任务；本片通过不代表十万块检索或规模恢复 SLO 已通过。

## 本地回归

`pnpm test:corpus-build` 运行协议、store 和权限窄测，默认跳过需要 Docker 的实库测试。实库测试需要本地 Docker Linux engine 与已有 `postgres:17-bookworm` 镜像，并显式设置 `T08_CORPUS_BUILD_ALLOW_LOCAL_DRILL=1` 后运行 `node --test src/lib/documents/corpus-build.integration.test.mjs`。它自行创建随机命名的 tmpfs PostgreSQL、owner 与专用 operator，使用真实准备字节和明确标记的 synthetic SQL seals；不会调用模型或索引 provider。成功或失败均按记录的资源身份清理容器并销毁密码 env，原始报告保存在 `.codex-tmp/t08-corpus-build-drill-*.json`。
