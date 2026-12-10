# 真实发布后的撤回与显式重新启用

本验收承接[真实文档发布](publication-sandbox-document.md)，在全新本地 sandbox 中完成同一文档的两代真实封存发布，并验证撤回、旧视图失效、重新启用准入及旧命令重放。文本与固定向量均为合成夹具，不依赖人工金标或外部来源账号。

## 运行方式

依赖与此前 sandbox 验收相同：Docker Desktop、Node.js、OpenSSL、仓库依赖和 Compose 指定的六个本地镜像。不得设置 `PUBLICATION_SANDBOX_ID`，不复用现有环境、不拉取镜像。

```powershell
$env:RAG_PUBLICATION_LIFECYCLE_ALLOW_LOCAL_DRILL = '1'
try {
  pnpm test:publication-sandbox
  if ($LASTEXITCODE -ne 0) { throw 'Publication lifecycle drill failed' }
} finally {
  Remove-Item Env:RAG_PUBLICATION_LIFECYCLE_ALLOW_LOCAL_DRILL
}
```

仅需开启此模式，内部会执行当前迁移、安全基线、默认 Worker 与首次真实发布。其他独立模式无需同时开启。默认命令运行单元回归，四个真实模式均明确跳过。

父进程沿用随机项目分配、私有结果文件、子进程限时和精确项目清理。两次发布各自持久化并 `fsync` 独立 operation ID，每代只尝试一次，不自动重发未知代际；成功或失败后均清理本次全部容器、卷、网络和凭据。未写业务库，报告 `productionAuthorized=false`。

## 实际验证

1. 原受理、默认 Worker 和实际 `TrustedPublicationService` 完成第一代真实三后端发布，原文/分块及 ES/Milvus 实际数据回读匹配。
2. 实际 app 角色通过原生命周期 adapter 撤回。错误 head revision 必须冲突且不改变控制快照；正确撤回后旧 queue 失活，intent 保留历史 published 但当前 inactive、head revoked，发布视图为空。
3. 旧视图的 current 检查、原文与分块读取均明确拒绝。ES 旧索引、Milvus 旧集合仍存在，撤回不被当作物理删除。
4. 原 `PostgresPublicationReenableStore` 验证复用撤回 UUID、旧修订和 KB 成员被撤销的负例；均不能新接受任务。恢复测试成员后，新的重新启用请求复用保留准备，受理回执 `enabled=false`，队列 queued/currentlyActive=false，视图仍为空。
5. 受理后重放原撤回/重新启用命令，不改变控制快照。新 operation 经实际 publisher 发布第二代，复用同一套三后端封存与回读检查，不注入 prepare/enqueue/provider 验证器或 SQL seal。
6. 第二代必须有更大的 generation、新 Milvus collection/collection ID、新 ES index/index UUID，以及各自不同的 provider manifest 摘要、Neo4j graph version/manifest 摘要。缺失、重复或复用旧证明均不能满足验收。
7. 重新启用后的 queue/intent 为 published/active；实时状态 enabled=true，受理回执仍 enabled=false，读取请求得到 currentlyEnabled=true。旧 queue/intent 当前失活，旧视图即使内容相同也不能恢复读取。
8. 再次重放旧命令，head/attempt/seal/graph/queue/intent/withdrawal/reenable 控制快照不变；新视图摘要及原文读取仍有效。最终 2 个 attempt、2 份暂存资产、4 份 ES/Milvus seal、2 份 graph seal；旧物理资源仍存在。
9. 重新启用不新增 ingestion job，Worker 返回 idle，全部回环模型请求计数保持不变。两代仅 1 次 embedding；Milvus 临时身份均退休，journal 保持 unknown，owner 锁释放。

## 2026-12-01 实测

脱敏报告：`.codex-tmp/publisher-lifecycle-2bf97ae9c450d252.json`。全新 sandbox `2ae1c84ea7b97eccdebb1a10`，当前 54 项迁移至 0054，实测约 **53.2 秒**。上述生命周期断言及两代真实后端封存回读均通过：1 份文本、1 个分块、2 个代际、1 次固定向量 embedding。

真实模式套件 **12 通过、3 个独立模式跳过**；默认套件 **11 通过、4 个真实模式跳过**。代际证明及生产生命周期/重新启用定向回归 **20/20**；定向 ESLint 与启动前复审通过。报告清理标记全部为 true，并独立核对本次 Docker 容器、卷、网络列表为空，私有目录不存在。

最终默认复验曾在原生依赖加载 smoke 达到 30 秒期限，单独复验也超时；之后限时模块路径诊断正常完成，未修改实现或放宽期限，再次完整默认套件 11 通过、4 跳过。日志见 `C:/Users/Administrator/.bb/thread-storage/publisher-lifecycle-final-default.log`、`publisher-lifecycle-loader-trace.log` 和 `publisher-lifecycle-final-default-2.log`。超时原因尚未确认，未据此宣称加载稳定性已修复。

## 边界与下一步

本轮使用原服务和存储接口，尚未验证 HTTP/UI 的授权、生命周期状态轮询或引用预览。旧资源存在只表明本轮未物理删除，不代表物理回收、引用证明或备份恢复已经验收；也未注入网络故障或提交确认丢失来测试真实后端的恢复路径。

固定向量不能证明真实模型或检索质量。来源 ACL、持久同步 checkpoint、Recall/MRR 和 Docling/OCR 质量门禁仍待后续。下一步可推进 HTTP/UI 的发布状态与引用失效验证。
