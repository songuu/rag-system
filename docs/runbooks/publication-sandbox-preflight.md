# 当前迁移与真实发布服务预检

本验收在[真实后端安全基线](publication-sandbox-baseline.md)之上，使用全新本地 sandbox，应用当前仓库全部迁移，并调用实际消费者入口及 `TrustedPublicationService`。验证范围止于空队列 claim；不依赖人工金标、来源账号或模型服务。

## 运行方式

前提与安全基线相同：Docker Desktop、Node.js、OpenSSL、仓库依赖和 Compose 指定的六个本地镜像。不得设置 `PUBLICATION_SANDBOX_ID`，不复用现有环境，也不拉取镜像。

```powershell
$env:RAG_PUBLICATION_PREFLIGHT_ALLOW_LOCAL_DRILL = '1'
try {
  pnpm test:publication-sandbox
  if ($LASTEXITCODE -ne 0) { throw 'Publication preflight failed' }
} finally {
  Remove-Item Env:RAG_PUBLICATION_PREFLIGHT_ALLOW_LOCAL_DRILL
}
```

未设置此变量时，迁移合同、加载及其他单元测试正常运行，真实预检显式跳过。`RAG_PUBLICATION_BASELINE_ALLOW_LOCAL_DRILL` 单独控制原安全基线；仅跑预检无需设置它，因为预检内部也会完成原基线检查。

父进程复用随机项目分配、`--pull never` 启动和精确项目清理流程；预检在原生 TypeScript 加载钩子下运行，子进程限时 450 秒，外部同步命令限时 60 秒。子进程结果经本次私有目录中的固定 `publication-result.json` 文件读取，stdout 日志不参与成功判定。报告写入 `.codex-tmp/publisher-preflight-<随机值>.json`，仅记录结论、阶段和可选 SQLSTATE。密码、连接串及原始 SDK 错误不写入报告。

## 实际检查

1. 新建身份和 TLS，执行原真实后端基线，再生成连接文件和状态。
2. 以实际登录的 `pub_migration` 在无迁移账本的数据库应用完整清单，不固定为旧版本下限。逐项核对账本的版本、名称和 checksum；同一清单再次迁移必须全部跳过。
3. 用现有 `grantSandboxPublisher` 配置权限。以实际登录的 `pub_app`、`pub_publisher` 检查 `current_user=session_user`，验证二者均不能直接读取队列、发布 head 和 provider seal 表，app 不能 claim。
4. 调用生产 `assertPublisherPostgresCapability`。临时给 publisher 额外 head 表 SELECT 权限，确认能力检查拒绝，再在 `finally` 中撤销本次授权，复验能力通过。
5. 确认队列、attempt、seal、intent 和 grant event 均为空。先以 `wx` 写入并 `fsync` operation ID，再经实际 `runPublicationOnce` 构造真实发布服务，不替换其后端客户端或能力检查。
6. 服务完成 PostgreSQL owner/session 能力检查、严格 ES/Milvus 预检与 Neo4j Community 单用户身份检查，才会进入空队列 claim。仅精确的 `PUBLICATION_CLAIM_UNKNOWN` 且 operation ID 匹配才满足本测试；其他错误均失败。
7. 以原 operation ID 核对无 claim，控制行数仍为零，owner advisory lock 已释放。父进程删除并核对本次容器、卷、网络及私有凭据目录。

## 2026-12-01 验收结果

报告：`.codex-tmp/publisher-preflight-b2bb2a5ba0342950.json`。全新 sandbox `2a124b684a973e3082e1c043` 实测约 31.7 秒；当前 **54 项迁移（截至 0054）**全部应用、账本身份匹配、重放全部跳过。真实登录权限负例、额外授权拒绝、服务到达空队列 claim、原 operation 核对、零发布行及 owner 锁释放均通过。

本轮真实模式套件 10 通过、1 个原基线默认跳过；默认套件 9 通过、2 个真实演练显式跳过。原迁移运行器与消费者入口单元回归 26/26，定向 ESLint 通过。

首次尝试因 Node 25 下 TSX 对 TS 模块的导出互操作在加载阶段失败，未执行迁移；对应报告 `.codex-tmp/publisher-preflight-0d9dc8ce3e9fc8fa.json`。改用仓库已有的原生 TypeScript 钩子后，新增无 opt-in 的子进程加载回归通过，再使用全新 ID 进行上述成功验收。两次环境均已清理，不复用旧 operation。

## 边界与下一步

空队列返回“结果未知”是消费者的安全合同，不能当作 claim、发布成功或可自动重试的证据。此测试未创建文档受理、prepared 资产或代际；未运行真实写入、grant 生命周期、回读封存、最终发布、撤回或问答。Neo4j 只检查部署版本与用户身份，未验证图谱写入和封存。

当前受理与默认 Worker 已由[真实文档发布验收](publication-sandbox-document.md)继续贯通实际代际写入、回读封存和发布。固定向量只验证集成协议，不能代替检索质量评测或人工金标。此环境未写业务库，报告 `productionAuthorized=false`。
