# T06 解析、切分与预览验收

日期：2026-11-10。范围为本地工作树；没有提交、推送、业务库迁移、生产参数或部署变更。T06 接在 T05 之后，后续顺序仍为 T08a → T14a → T07。

## 已实现

统一准备引擎接通配置驱动的文本清洗、自定义分隔符、真实页/标题/表格来源及显式父子块。默认 TXT 500/50 的文档版本、ID、分块哈希与旧快照完全相同。清洗文本用于检索与回答，原件身份保持；数值 sourceMap 绑定双摘要和范围。预览、兼容上传与 Worker 共用准备逻辑，expectedChunkHash 在模型调用之前校验。

内置 PDF 保留空页编号；DOCX/Markdown 标题和表格 sheet/行/表头有可验证偏移，无法证明的 DOCX 结构回退完整 canonical 文本。表格超预算/超表头列不静默截断。扫描 PDF 明确 OCR_REQUIRED；Docling 默认关闭 OCR，503 暂不可用与422永久来源错误分开。

新增 scoped preview 路由，与旧路由共用 ingest/CSRF、配置和受限正文。鉴权先于正文，body idle5s、body+parser共用30s，取消不等待不合作流。浏览器只导入纯来源契约；PDF选区映射错误安全关闭页图。父子块检索使用子向量、父正文，同父回答证据去重。

详细操作与限制见[运行手册](../runbooks/document-preparation.md)。

## 复审修复

1. 容量预检补齐逐块 canonical 256KiB 上限，复用序列化权威而非复制阈值；总 payload/向量及 source-map 放大在模型前拒绝。
2. 标题上限统一纯契约 4096/32，修复服务器成功而浏览器拒绝的2001字符真实Markdown样本。
3. Docling 表头判断合入已有 cell 遍历，消除按每行扫描全表的二次工作量；计数测试先红后绿。
4. 增加预览 body admission 取消、空闲与总时限，原挂起body PoC 取消后立即400且不启动解析，不合作cancel不拖住响应。

5. 实际发布构建发现知识库预览和共享工作树MCP路由的追踪清单收集原始源码；补齐既有按路由、按源码扩展名的排除规则，并为这两路由增加独立产物guard。未放宽全局检查、未排除真实数据资产。

代码、TypeScript、安全审查发现均已修复并复核。

## 已验证证据

- 准备引擎真实格式和默认身份快照、清洗/父子来源、逐块预算用例通过；实际 Worker asset 与 preview 的正文、Embedding 子文本、sourceMap、chunkHash 一致。
- 隔离 PostgreSQL17，31条迁移全部应用；知识库/HTTP与新预览4/4、认证存储6/6、认证HTTP3/3；入库store2/2、HTTP2/2、真实进程杀停恢复3/3，全部0 skip。
- 首次三组 ingestion 测试误用同库并行，global claim 互抢造成失败；已各建独立数据库完成上述复验，不将初次失败算作通过。
- 新旧预览HTTP/route安全复核21/21；layout/heading/client组合46/46；core/父去重复核37/37。
- TypeScript AST API 清单92 routes/160 methods，清单漏项0。
- 完整测试首轮因既有synthetic compiler的20秒预算超时而停止；同代码独立9秒复验通过，未扩大时限。下一轮完整测试3187 pass/87 skip/0 fail，tsc0，lint0错误/55既有警告。
- 该轮build编译通过，但postbuild拒绝48个原始源码/测试文件。定位修复上述两条路由后，最终完整 `pnpm test` 退出0：TAP合计3280 tests、3193 pass、87 skip、0 fail/0 cancelled。`tsc --noEmit --incremental false` 退出0；全仓ESLint 0错误/55既有警告。
- 最终 `pnpm build`（含postbuild）退出0。131份runtime manifests，privateReferences=0、standaloneRaw=0，原生SDK从发布产物加载成功。运行时声明的0030迁移摘要与打包副本一致；不把这等同完整迁移发布包验收，0031为共享工作树增量、已在上述隔离DB兼容运行。
- next-env.d.ts 在构建后逐字节恢复用户原有 .next-publication/dev 类型导入。测试容器、临时凭据已删除，无持久测试卷。42个相关代码文件的最终哈希与HEAD快照已记录；API清单92/160、漏项0。

日志位于本机忽略目录 .codex-tmp/t06-*；最终验证快照 .codex-tmp/t06-validation-snapshot.json。TAP汇总是各脚本执行次数之和，不是唯一用例数；跳过项不等于真实服务验收。

## 未宣称完成的事项

OCR 识别、真实 Docling 服务与质量、正式人工金标、全库/并发/RSS/30分钟负载与入库时效验收未完成。同步预览仍为2MiB，raw接收50MiB不代表每解析器支持同大小；Docling输入仍2MiB。父证据去重不补足topK，dense重复候选可能有额外PG读取。生产发布仍需独立gate；未将T06等同整个项目商用放行。

后续T08a已完成本地结构基准与8分片方向冻结，见[布局记录](2026-11-10-rag-index-layout-prototype.md)。其后的当前工作树累计完整回归3228 pass/88 skip/0 fail，类型/lint/build/postbuild通过；上文3193/87为T06阶段冻结时的历史门禁。
