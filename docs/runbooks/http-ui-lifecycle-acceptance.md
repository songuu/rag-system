# HTTP 与浏览器生命周期验收

本验收覆盖 T07/T10 的 HTTP 合同和文档工作区 UI 旅程。后端夹具是仓库已有的 loopback 合成存储，主要验证浏览器状态、鉴权、CSRF、重放、取消、跨知识库隔离和旧响应防串线；它不替代真实 PostgreSQL/Milvus/Elasticsearch/Neo4j 验收。真实三后端发布、撤回和重新启用见[生命周期手册](publication-sandbox-lifecycle.md)。

## 运行

先启动文档生命周期浏览器夹具，再运行 Chrome headless 验收：

```powershell
node scripts/tests/document-lifecycle-browser-fixture.mjs t10b3-browser-next
node scripts/tests/document-lifecycle-browser-acceptance.mjs t10b3-browser-next
```

夹具只监听 `127.0.0.1`，脚本限制外部 origin、浏览器 profile、截图和临时目录，并在结束时关闭浏览器和 fixture。报告写入 `.codex-tmp/t10b3-browser-next/report.json`，截图写入同目录；运行结束时 `browserClosed=true`、`fixtureStopped=true`。

## 2026-12-03 结果

报告状态 `passed`，9 项旅程通过：

- 统一目录包含 inactive 文档并显示明确撤回确认，不调用旧 DELETE；
- 重新启用受理保持 pending，离开知识库后仍从原始请求收据恢复；
- CAS 409 保留 request identity，不自动重放；
- 丢 ACK 与 unknown GET 可跨关闭/重载对账，不重发 POST；
- 清理证明只读展示 root/pin/writer 阻断，不声明物理清理完成；
- 两个账号、两个知识库和延迟旧响应保持隔离；
- member 权限可撤回，错误 corpus 返回 404；
- Cookie CSRF 和 viewer 权限拒绝 lifecycle 写入；
- 390px 视口下 lifecycle 控件和 operation identity 无横向溢出。

截图：`lifecycle-proof-desktop.png`、`lifecycle-mobile.png`。报告明确 `fixtureOnly`，没有把合成目录、解析、检索或 UI 结果写成生产激活、真实模型或人工金标证据。

## 其他定向回归

引用与生命周期 HTTP 合同 45/45 通过；`pnpm test:publication-lifecycle` 为 48 通过、4 个环境跳过、0 失败；引用组件/运行时集合 147/147 通过。生命周期 route 测试的 Node 25 + tsx data URL loader 已修复，生产 route 未改。

未在本验收中宣称真实浏览器连接已发布文档、真实模型质量、Recall@10/MRR、Docling/OCR、生产网关或物理资源回收。
