# 新建隔离发布环境的真实后端安全基线

本验收承接 connector → 默认 Worker → SQL 发布合同验证，使用全新本地 Docker Compose 项目检查后端身份与权限。不依赖人工金标、模型服务或外部来源账号；不会连接已有 sandbox 或业务数据库。

## 运行

需要 Docker Desktop、Node.js、OpenSSL、本仓库依赖和 `deploy/publication-sandbox/compose.yaml` 中六个精确版本的本地镜像。缺镜像会在分配环境前失败，运行时使用 `--pull never`。普通命令仅运行单元测试，并明确跳过真实演练：

```powershell
pnpm test:publication-sandbox
```

执行真实演练：

```powershell
$env:RAG_PUBLICATION_BASELINE_ALLOW_LOCAL_DRILL = '1'
try {
  pnpm test:publication-sandbox
  if ($LASTEXITCODE -ne 0) { throw 'Publication sandbox baseline failed' }
} finally {
  Remove-Item Env:RAG_PUBLICATION_BASELINE_ALLOW_LOCAL_DRILL
}
```

不得设置 `PUBLICATION_SANDBOX_ID`；脚本明确拒绝调用者提供的旧环境 ID。环境使用随机 24 位十六进制 ID、独立容器/卷、回环端口和随机凭据。报告写入 `.codex-tmp/publisher-baseline-<随机值>.json`，仅保留阶段、结论和摘要，不记录密码、连接串或 SDK 错误正文。

初始化通过显式 bootstrap 配置读取尚无 `state.json` 的新目录。CLI 创建流程先完成 bootstrap 和配置验证，再写连接文件及状态；已初始化环境不能使用 bootstrap 配置。分配失败会删除本次私有目录。外部同步命令限时 60 秒，真实 bootstrap/verify 在可终止的子进程中限时 300 秒；父进程在成功或失败后均清理自己的项目，并核对容器、卷、网络及凭据目录已消失。若报告 `cleanupFailed=true`，需按报告中的精确 sandbox ID 检查，不能删除其他环境。

## 2026-12-01 实测

脱敏报告：`.codex-tmp/publisher-baseline-ab238f77eb2c1207.json`。全新项目 `ragpub8922d545ece2402e127c1048` 真实演练约 39.2 秒，6 项测试通过、0 跳过；随后补充 CLI 纯模拟回归后的默认测试为 7 通过、1 个真实演练默认跳过。

| 已验证内容 | 实际检查 |
| --- | --- |
| PostgreSQL 角色隔离 | migration/app/publisher 均无 superuser、BYPASSRLS、CREATEROLE、CREATEDB；app 不属于 migration/publisher |
| Elasticsearch TLS 与匿名拒绝 | 使用新建 CA 校验证书，匿名请求明确返回 401 |
| Elasticsearch 身份与权限 | 三个身份认证匹配；`security.hasPrivileges` 核对 reader 只读、writer 无 manage、sealer 有 manage |
| Milvus 身份与权限 | 匿名请求明确认证/授权拒绝；仅 root/reader/writer 用户，reader/writer 角色匹配且无 admin；writer 无额外 wildcard collection 权限 |
| Milvus reader 写入拒绝 | 实际随机集合创建请求返回权限拒绝；不把网络失败或超时当作拒绝证据 |
| 环境清理 | 本次容器、卷、网络及私有凭据目录均已删除；未拉镜像、未写业务库 |

单元回归覆盖显式 bootstrap 与已初始化配置边界、分配失败清理、CLI 先验证后保存状态、失败停止且不回显 SDK 错误，以及匿名探针成功/畸形响应/超时/不可用的失败分支。

## 验收边界与下一步

这里验证真实后端的安全基线，未运行 schema 全量迁移、connector 文档写入、真实代际授权/封存、publisher 服务、最终发布或问答。Elasticsearch 权限检查使用权限 API，未提交 reader 写入请求；Neo4j、MinIO 和 etcd 虽随环境启动，但未在此执行独立权限验收。不存在生产发布授权，报告中的 `productionAuthorized` 始终为 `false`。

当前迁移及 publisher 严格预检已由[独立预检验收](publication-sandbox-preflight.md)推进。后续仍需验证真实代际写入、封存、发布和撤回；不能沿用 SQL 合成 seal 作为真实后端证明。Recall/MRR 和 Docling/OCR 质量验收仍需已授权真实语料及人工金标。
