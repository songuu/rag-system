# 默认 Worker 到真实三后端发布

本验收承接[当前迁移与真实发布服务预检](publication-sandbox-preflight.md)，在全新本地 sandbox 中验证小型文本的受理、默认 Worker 准备、真实 publisher 写入/回读封存，以及发布后的原文读取。文本与 768 维固定向量均为合成夹具；不依赖人工金标、模型服务或来源账号。

## 运行

依赖与原安全基线相同：Docker Desktop、Node.js、OpenSSL、仓库依赖和 Compose 指定的六个本地镜像。不得设置 `PUBLICATION_SANDBOX_ID`；脚本拒绝复用现有环境，镜像使用 `--pull never`。

```powershell
$env:RAG_PUBLICATION_DOCUMENT_ALLOW_LOCAL_DRILL = '1'
try {
  pnpm test:publication-sandbox
  if ($LASTEXITCODE -ne 0) { throw 'Publication document drill failed' }
} finally {
  Remove-Item Env:RAG_PUBLICATION_DOCUMENT_ALLOW_LOCAL_DRILL
}
```

只需开启此变量，脚本内部会完成身份基线、当前全量迁移、重放校验和权限检查。其他两个 opt-in 变量分别控制独立基线、空队列预检，无需同时设置。默认命令只运行单元回归，三个真实演练均明确跳过。

父进程只操作本次随机项目、卷和私有目录，子进程限时 450 秒。成功或失败后均执行精确项目清理并核对资源消失；不会写业务库、拉取镜像或自动重发失败代际。

## 验收流程

1. 创建真实 PostgreSQL/ES/Milvus/Neo4j 身份与 TLS，应用当前所有迁移，以实际 app/publisher 登录验证权限边界和 publisher 能力检查。
2. 在新租户/知识库中创建测试成员，以 app 角色保存并激活当前 builtin parser 配方和回环模型身份。模型 HTTP 只能访问本次随机回环 oracle。
3. 使用原 `receiveIngestionUpload` 接收小型中英文文本，再运行默认 `runIngestionOnce`。不注入 prepare/enqueue 函数；实际解析、分块、模型身份与 768 维向量验证完成后进入正式队列，此时发布视图仍为空。
4. 持久化并 `fsync` 本次 operation ID，经原 `runPublicationOnce` 构造真实 `TrustedPublicationService`，只尝试一次。服务使用真实后端客户端、逐代际授权、回读验证和 seal 记录器，不直接由夹具写入 SQL seal。
5. 核对 queue/intent 均为 published/active、同代际 ES/Milvus seal 和 Neo4j graph seal 存在，再以 app 角色读取当前视图、原始字节、身份字节与分块，匹配受理及准备结果。
6. 独立使用 ES reader 回读文档和 write block，使用真实 writer 写入探针确认 `cluster_block_exception/403`。以 Milvus reader 强一致查询，核对实际文本及全部 768 个固定向量分量。
7. 核对本 operation 对应的 Milvus 临时用户和角色已删除，grant journal 末条仍为 `unknown`；这不代表已证明在途 RPC 排空。核对 publisher 未重新 embedding，owner 锁已释放。

## 结果通道

Embedding 配置重载会向 stdout 输出日志。preflight/publish 子进程因此使用本次私有目录中固定的 `publication-result.json`，以 `wx`、0600 创建；父进程仅在子进程 exit0 后读取该文件并检查固定字段，stdout 不参与成功判定。

回归覆盖模型日志、形似结果的 JSON 和结束日志不会污染结果；缺失结果文件不能当作成功，重复写入也不能覆盖原结果。共享独立预检模式同样使用此文件通道。该私有文件和 operation 记录随本次 sandbox 一并销毁；脱敏报告独立保留。

## 2026-12-01 实测

报告：`.codex-tmp/publisher-document-d87e393258f94d08.json`。全新 sandbox `a774860b36f77b7d1a40cc03` 实测约 **44.2 秒**，54 项迁移至 0054；1 份文档、1 个分块、1 次固定向量 embedding。默认准备/入队、真实三后端封存发布、queue/intent active、原文/分块/向量回读、ES 封存后拒写和 Milvus 身份退休检查均通过。

实际模式套件 **11 通过、2 个独立真实模式跳过**；默认套件 **10 通过、3 个真实模式跳过**。定向 ESLint 和启动前复审通过。报告中 `syntheticVectors=true`、`syntheticSqlSeals=false`，prepare/enqueue 均未注入。容器、卷、网络及凭据目录清理标记全部为 true，并经独立 Docker 列表及目录检查确认。

## 边界与后续

这是一份合成小文本的真实后端集成验收，不代表已验证全部格式、大文档、来源 ACL、持久同步 checkpoint、真实模型或检索质量。当前仅通过服务及存储接口读取原文，未执行 HTTP/UI 引用预览、搜索或模型问答。Neo4j 图谱表示确定性的关键词共现，不宣称事实抽取。

真实发布后的撤回、旧视图失效与显式重新启用已由[生命周期验收](publication-sandbox-lifecycle.md)继续验证。生产授权仍为 false；Recall/MRR 与 Docling/OCR 质量门禁继续等待已授权真实语料和人工金标。
