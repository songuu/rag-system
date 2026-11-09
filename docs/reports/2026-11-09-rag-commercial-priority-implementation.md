---
type: implementation-report
date: 2026-11-09
baseline_commit: 1f799dfb711cb778dc73d16eb3377325eeee8176
status: verification-in-progress
---

# RAG 商用化首批优先任务实施记录

本轮执行 [商用化计划](../plans/2026-11-09-rag-commercial-readiness.md) 的 T00、T01、T02 本地代码与回归部分。未提交、推送或部署，未修改生产数据库、网关或令牌。本地原有的页面、启动器、诊断、Agentic RAG 等其他改动保留；构建生成的 next-env.d.ts 已恢复原开发类型引用。

## 实现

| 范围 | 已实现行为 |
| --- | --- |
| 模型管理 | model-config、embedding-config、ollama/models 的 POST 在解析正文、工厂或供应商调用前验证 manage-runtime。GET 要求 query，普通读取者不获得服务地址与动态注册详情；所有响应 no-store |
| 未隔离旧接口 | 16 个路由、24 个 handler 增加真实 legacy 守卫；生产或显式认证模式返回 410，本地 local-dev 行为保留。涉及 MAIC、旧分析、实体、domain/intent/conversation 扩展、trace-trie、ontology/profile |
| 敏感诊断 | trace 列表、详情、反馈收窄为 manage-runtime；actor/corpus 级用户历史权限留待 T03 |
| 公共网关 | 新装、转公开以及公共 Token 刷新要求显式 viewer；GET/HEAD 加精确查询 POST 白名单，拒绝管理与写入方法；受保护旧 API 的高权限身份要求真实、唯一、直接的登录守卫 |
| 环境校验 | 整个环境文件只接受唯一声明式字面赋值；拒绝动态 Shell 覆盖、重复键、伪造行分隔符。新增 --check-access，无配置写入或 reload |
| 环境重载 | watcher、installer 在环境求值和任何运行时交接前检查候选策略；同 Token 的角色升权或删 ROLE 也被拒绝并恢复 last-good。恢复旧运行时仍经过策略检查 |
| CI 基线 | ubuntu-24.04 / Node 22.22.0；子进程显式 TAP；离线 fixture 加载真实发布/legacy 守卫，保持业务断言与生产安全检查 |
| 其他基线兼容 | Windows fixture 仅对 winerror=32 做有界清理重试；回填 fixture 规范化合法临时根，不规范化绕过符号链接反例；会话 CLI/test 补齐父目录 TS 模块解析 |

API 清单见 [77 路由、136 方法审查](2026-11-09-rag-api-capability-inventory.md)。32 个路由按 legacy 关闭、43 个直接/wrapper 授权、2 个公开健康检查，无未分类项。此分类不是多用户/多知识库实现完成的声明。

## 验证证据

测试供应商和存储 IO 使用隔离依赖，网关/重载 fixture 执行真实 Python 与 Git Bash，PM2/nginx/systemctl/curl 均为替身；未对生产执行管理动作。

| 命令/检查 | 本轮结果 | 边界 |
| --- | --- | --- |
| 管理路由 + legacy + 既有模型 GET 组合 | 92/92，0 skip | 拒绝路径、管理员正例及普通读取 DTO |
| python deploy/songuu/patch-nginx.test.py | 25/25 | 包括公开角色、Bash覆盖、控制字符、只读预检、刷新及方法策略；不替代真实 nginx -t |
| reload-rag-system-env + postgres-release-contract | 23/23，0 skip | 同 Token 升权/缺角色、有效 viewer/protected/absent、回滚与安装顺序 |
| pnpm test:rag-security | 通过 | 后续新增重载用例已纳入同一脚本，最终候选仍以全量日志为准 |
| pnpm test:rag-local-boundaries | 131/131 | 使用真实发布及 legacy 守卫的离线 fixture |
| pnpm test:conversation-routing | 176/176 | 包括真实 mock CLI 子进程与混合会话模块解析 |
| pnpm test:postgres | 通过 | 含合法临时根规范化后的回填 17/17 |
| pnpm exec tsc --noEmit --incremental false | exit 0 | 修复 NextRequest 必需参数类型后复验 |
| pnpm build | exit 0 | 完整 prebuild/build/postbuild；115 manifest，privateReferences=0、standaloneRaw=0，依赖从发布产物加载 |
| 本批 TS/JS scoped ESLint | exit 0 | 排除用户原有/其他会话改动；后续小增量于最终核验补验 |
| pnpm test 最终候选 | 进行中 | 日志 .codex-tmp/commercial-full-test-final-complete.log；之前失败均保留在单独日志 |

此前完整门禁先后暴露 WinError32 清理、Windows短路径、conversation expansion 守卫依赖 fixture、CLI 父目录 TS 导入问题；分别修复后保留原断言并定向复验，不能将较早失败日志覆盖解释为通过。

Node 22.22.0，pnpm 12.3.4。CI reporter 定向对照另在已安装 Node 24.22.1 验证；正式 CI 尚未因本轮改动重新触发。真实 PostgreSQL 集成依赖 TEST_DATABASE_URL，未配置时的 skip 不算真实数据库验收。

## 安全复审

代码/TypeScript审查发现 Next 路由 GET 可选参数与生成约束不兼容，已改成必需 NextRequest，并更新真实请求 fixture；类型与构建复验通过。

安全复审发现两个同根边界问题并纳入本轮修复：

1. 网关预检的 dotenv 读取与 Bash source 语义不同，可经 unset/declare、多变量同行、动态表达式或非 Shell 换行伪造 viewer。已限制整个文件为唯一字面赋值并使用显式 LF/CRLF 规则。
2. 原 watcher 仅在 Token 变化时刷新，角色单独升权可绕过检查；installer 也存在先重载后校验路径。已把只读检查放在环境求值和所有重载/恢复之前，加入真实解释器 fixture。

最终复审结论随候选验证收尾记录。Python初次复审未发现清理重试缺陷；真实 Nginx 没有可复用本地镜像，本轮未运行真实 nginx -t。

## 部署与后续边界

- 本轮对 songuu.top 的页面、health/live、health 只读探测均超时。不能据此判断服务下线、是否有 dm_authed 守卫或实际进程角色；生产状态仍未知。
- 生产 G0 待完成：记录真实网关和运行进程角色，在公开只读 viewer 与恢复登录守卫之间确定访问方案，完成备份、nginx -t、灰度和回滚验证后部署。
- 环境文件语法已收窄。现有含 Shell 命令、变量展开或重复键的环境文件会被拒绝；部署前需整理为字面配置。安装/重载 checker、helper 和候选应用必须按同一版本交付。
- T02 身份架构选择 OIDC + 服务端会话，API 使用可撤销凭据；当前共享 Token 仅作为过渡。具体身份提供方/回调参数和多用户知识库 ACL 在 T03 接入前核实，不能把裸代理头当用户身份。
- T03 之后继续知识库配置、异步入库、生命周期和质量验收。本轮未完成多用户/多知识库、计费、容量目标或真实业务准确率验收。

