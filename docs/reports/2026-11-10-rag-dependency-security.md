---
type: implementation-report
date: 2026-11-10
task: T03a
status: locally-verified-production-audit-clean
validation_head: 27d49490c70febc80543364d3e7b07b574561fed
---

# RAG 商用依赖安全处置

本轮延续 [商用计划](../plans/2026-11-09-rag-commercial-readiness.md) 的 T03a，处理已发现的依赖 high，优先验证上传解析、模型与检索 SDK。未提交、推送、部署、修改生产配置或数据库；保留其他会话的工作树改动。当前候选包含未提交修改，以下结果只对应记录的快照。

## 已验证的扫描结果

| 依赖图 | critical | high | moderate | low | 结果 |
| --- | --- | --- | --- | --- | --- |
| 本轮开始的生产依赖 | 0 | 43 | 30 | 8 | `pnpm audit --prod --json`，退出 1 |
| 修复后的生产依赖 | 0 | 0 | 0 | 0 | 同命令，退出 0 |
| 修复后的完整图，包含开发工具 | 0 | 0 | 5 | 1 | `pnpm audit --json`，退出 1；没有将剩余项忽略或改低等级 |

证据分别为 `.codex-tmp/commercial-t03a-audit-before.json`、`commercial-t03a-audit-prod-final.json`、`commercial-t03a-audit-all-final.json`。生产图统计 497 个 dependencies、93 个 optionalDependencies；这是包管理器统计，不是运行时加载数量或安全保证。扫描表示当时公告库中的结果，不能证明不存在未知漏洞。

## 修复与依赖边界

| 范围 | 最终处理 | 实际可达性与验证 |
| --- | --- | --- |
| XLSX/XLS/CSV | `xlsx` 0.18.5 → 官方 0.20.3 固定 tarball，锁文件包含 SHA-512 | `document-parser.ts` 及发布管道 `document-pipeline.ts` 均真实调用；多表、Unicode、日期序号、空单元格、BIFF8、CSV 及公式缓存回归 |
| DOCX | Mammoth 的 `@xmldom/xmldom` 0.8.13 → 0.8.15 | 真实 DOCX 段落、表格、Unicode 与外部关系；两个入口均不发起外链请求 |
| 压缩归档 | `fflate` 0.8.2 → 0.8.3，含 MOBI 间接依赖 | 修复畸形 ZIP64 公告，保留已有 ZIP 预算与归档安全断言 |
| 工具参数/报告校验 | Zod 4.4.3 → 4.6.7 | 真实 scoped agent 工具参数及导入报告使用；保留 4.x，运行原业务套件 |
| HTTP/RPC | Undici 7.26.0 → 7.30.1；grpc-js 1.14.4 → 1.14.5 | Elasticsearch 实际依赖 Undici，Milvus 实际依赖 grpc-js；不把所有需要特殊代理/缓存条件的公告直接等同匿名可利用 |
| 表格/模型二进制协议 | Parquet 的 Thrift 0.21.0 → 0.23.0；ONNX/Milvus 的 protobufjs 6.11.6/7.6.2 → 7.6.6 | 上游约束跨范围覆盖，增加真实 Parquet UTF8/null/INT64 往返及 compact 偏移、ONNX Model/Tensor 编解码 |
| 图片原生库 | Sharp 0.34.5 及 Transformers 的 0.32.6 → 0.35.5 | 上游约束跨范围覆盖；真实 Transformers RawImage 解码 PNG、bilinear/lanczos resize 与 crop，未下载模型 |
| 其余解析/构建叶依赖 | form-data 4.0.6、browserslist 4.28.7、source-map-js 1.2.2、baseline-browser-mapping 2.11.0、postcss-selector-parser 6.1.5 | `pnpm-workspace.yaml` 仅覆盖受影响的旧版本范围，保留新上游范围正常解析 |
| 开发链 high | brace-expansion 1.1.21/5.0.12、PostCSS 8.5.23、nanoid 3.3.18 | 完整依赖图重新扫描 high=0；全仓 ESLint、类型与构建验证 |

SheetJS 的 npm 发布停留在 0.18.5；维护者要求从官方 CDN 获取新版本，0.20.2 及以上修复所述 ReDoS。本轮没有使用第三方同名重发布，也没有通过 suppression 隐藏公告。[官方安装说明](https://docs.sheetjs.com/docs/getting-started/installation/nodejs/)、[官方 CVE-2024-22363 公告](https://cdn.sheetjs.com/advisories/CVE-2024-22363)。

Sharp 0.35 要求 Node ≥20.9；当前 Node 22.22.0 满足。兼容测试针对 Transformers 实际使用的图片 API，不能只以 tokenizer 或模块加载作为图片链通过证据。Thrift 0.23 保留 Parquet 使用的传输构造与字段，仍以真实序列化往返验证覆盖的接口。[Sharp 迁移说明](https://github.com/lovell/sharp/blob/main/docs/src/content/docs/changelog/v0.35.0.md)、[Thrift 0.23 传输实现](https://raw.githubusercontent.com/apache/thrift/v0.23.0/lib/nodejs/lib/thrift/framed_transport.js)。

## 移除未用依赖与保留的能力

对维护中的 TS/JS 导入、导出、字面 `require/import` 做 AST 扫描，并核对源码、根配置、启动入口与运行时闭包清单：没有找到 Multer、Socket.IO 的业务注册或使用，上传使用 Next 请求解析或限长 JSON。因此移除 `multer`、`@types/multer`、`socket.io`、`socket.io-client`。

`ws` 保留为 LangSmith/OpenAI 的同伴依赖，最终 8.21.0。安装中曾保留 Thrift 的 ws 5.2.5 作为错误的 SDK peer 上下文；恢复直接依赖后，再以 `--fix-lockfile` 重新解析，最终 `pnpm peers check` 退出 0、无问题，未使用 allowedVersions 放宽其版本要求。

`jsdom` 只由测试使用，移到 devDependencies；`@tryfabric/martian` 只由 `scripts/sync-to-notion.mjs` 本地工具使用，也移到 devDependencies。工具仍保留，使用该 CLI 时安装开发依赖；不把它声明成 Web 运行时必需包。仓库无引用不等于任意外部脚本永不注入，生产外围启动配置没有在本轮核验。

完整开发图剩余 6 条公告：4 moderate + 1 low 来自 Martian → remark-math → KaTeX 0.12.0；另 1 moderate 来自 ESLint 链的 minimatch 10.2.5。它们未进入当前生产依赖图，仍需后续升级兼容验证；本轮没有声称完整开发图零漏洞，也没有运行 Notion 同步或向外部服务写入。

## 兼容性差异与测试

新建 `src/lib/document-parser.formats.test.mjs` 与 `src/lib/security/dependency-runtime.test.mjs`，共 9 项，以 `test:dependency-security` 接入主 `pnpm test`。全部使用真实解析器/嵌套依赖及内存 fixture，网络 mock 随测试恢复，不下载模型、不使用付费供应商或现有业务库。

已验证的一处上游文本差异：SheetJS 0.18.5 把 CSV 引号字段中的 CRLF 转成 LF，0.20.3 保留输入 CRLF。本轮接受新库保留原文的行为，测试明确断言 CRLF，未在测试中 normalize 掩盖差异，也未修改生产解析逻辑。历史 CSV 的原文/分块 hash 不能据此承诺逐字节不变；重新入库应按后续配置/索引修订流程处理。

| 检查 | 结果 | 日志 |
| --- | --- | --- |
| 新格式及跨范围真实兼容回归 | 9/9，0 skip | `.codex-tmp/commercial-parser-runtime-final.log` |
| 新文件 scoped ESLint | 退出 0 | `commercial-parser-runtime-final-lint.log` |
| 全仓 ESLint | 退出 0，0 errors / 55 warnings，新文件无警告 | `t03a-review-lint-full.log` |
| `tsc --noEmit --incremental false` | 退出 0 | `t03a-review-types.log` |
| `pnpm peers check` | 退出 0，无 peer 问题 | `commercial-t03a-peer-check-verified.log` |
| 最终完整 `pnpm test` | 退出 0；TAP 摘要合计 2893 项、2816 pass、0 fail、77 skip | `commercial-t03a-full-test-final.log`、`commercial-t03a-tap-summary.json`；按主脚本摘要累加，不是去重测试数，skip 不算真实服务验收 |
| 冻结锁文件离线安装 | 退出 0 | `commercial-t03a-frozen-install.log`；使用现有缓存，未执行依赖生命周期脚本，不代替全新环境联网安装 |
| 完整 `pnpm build` / postbuild | 退出 0 | `commercial-t03a-build.log`；123 manifest，privateReferences=0、standaloneRaw=0，依赖从发布产物加载 |
| 发布产物真实图片处理 | 通过 | `commercial-t03a-artifact-image-result.json`；Sharp 0.35.5、libvips 8.18.7，PNG 解码、bilinear resize 与 crop，拒绝所有 fetch |

首次完整主测试在真实编译器 fixture 的 20 秒预算处 `ETIMEDOUT`，没有编译错误输出，也没有观察到业务断言失败；保留 `commercial-t03a-full-test.log`。随后同一用例在原时限内约 8.6 秒通过（`commercial-t03a-tracing-diagnosis.log`），公开资源与过度追踪正对照、安全断言均保留。具体首次超时来源未确认，不能单凭同时执行过类型/lint 就证明因果；未修改时间预算或跳过该用例，按串行完整复验收尾。

代码、TypeScript 与最终安全复审均通过，主测试与完整构建已经实际退出 0。产物检查额外确认没有打包 `.env`/`.env.*`；图片冒烟在加载前验证 Transformers 与 Sharp 的真实路径均位于发布产物，避免借用工作树依赖取得假绿。构建生成的 next-env 已恢复原开发类型引用。

本地环境为 Windows / Node 22.22.0 / pnpm 12.3.4。未触发远端 CI，也未在本轮重建 Linux 生产镜像；不把 Windows 原生库冒烟写成 Linux 部署验收。验证快照及文件摘要记录于 `.codex-tmp/commercial-t03a-validation-snapshot.json`。

T03a 的生产 high 处置与本地回归完成。T04 知识库配置/版本尚未实施；剩余开发工具 5 moderate/1 low、生产身份切换、真实检索质量和容量门禁仍需分别处理，当前结果不是整个项目商用放行结论。
