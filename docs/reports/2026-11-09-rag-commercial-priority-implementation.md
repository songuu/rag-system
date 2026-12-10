---
type: implementation-report
date: 2026-11-09
baseline_commit: 1f799dfb711cb778dc73d16eb3377325eeee8176
validation_head: 27d49490c70febc80543364d3e7b07b574561fed
status: local-t00-t03-verified-production-gates-pending
---

# RAG 商用化首批优先任务实施记录

本轮执行 [商用化计划](../plans/2026-11-09-rag-commercial-readiness.md) 的 T00、T01、T02，并按用户确认实现 T03 通用 OIDC 与本地验收。未提交、推送或部署，未修改生产数据库、网关或令牌。保留共享工作树中其他会话的页面、启动器、诊断、解析、预览和检索改动。下文区分 T01 历史绿色快照与新增 T03 后的最终候选，较早失败日志保持原样。

`baseline_commit` 是原审查起点；最终测试时共享仓库 HEAD 已为 `validation_head`，候选还包含未提交的本轮与其他会话改动。本 agent 未创建该提交，也未回退其他会话的提交或改动。所有验证只覆盖所记录的工作树快照。

后续更新（2026-11-10）：T03a 依赖处置已完成本地验证，生产依赖扫描全部等级为 0，开发图仍有 5 moderate / 1 low，最新完整主测试 2816 pass / 77 skip / 0 fail，类型、lint 与构建通过。详见 [独立处置记录](2026-11-10-rag-dependency-security.md)；下文保留 2026-11-09 的历史证据与扫描快照。

## 实现

| 范围 | 已实现行为 |
| --- | --- |
| 模型管理 | model-config、embedding-config、ollama/models 的 POST 在解析正文、工厂或供应商调用前验证 manage-runtime。GET 要求 query，普通读取者不获得服务地址与动态注册详情；所有响应 no-store |
| 未隔离旧接口 | 16 个路由、24 个 handler 增加真实 legacy 守卫；生产或显式认证模式返回 410，本地 local-dev 行为保留。涉及 MAIC、旧分析、实体、domain/intent/conversation 扩展、trace-trie、ontology/profile |
| 敏感诊断 | trace 列表、详情、反馈收窄为 manage-runtime；OIDC 普通主体的自助历史继续关闭 |
| 公共网关 | 新装、转公开以及公共 Token 刷新要求显式 viewer；GET/HEAD 加精确查询 POST 白名单，拒绝管理与写入方法；受保护旧 API 的高权限身份要求真实、唯一、直接的登录守卫 |
| 环境校验 | 整个环境文件只接受唯一声明式字面赋值；拒绝动态 Shell 覆盖、重复键、伪造行分隔符。新增 --check-access，无配置写入或 reload |
| 环境重载 | watcher、installer 在环境求值和任何运行时交接前检查候选策略；同 Token 的角色升权或删 ROLE 也被拒绝并恢复 last-good。恢复旧运行时仍经过策略检查 |
| CI 基线 | ubuntu-24.04 / Node 22.22.0；子进程显式 TAP；离线 fixture 加载真实发布/legacy 守卫，保持业务断言与生产安全检查 |
| 其他基线兼容 | Windows fixture 仅对 winerror=32 做有界清理重试；回填 fixture 规范化合法临时根，不规范化绕过符号链接反例；会话 CLI/test 补齐父目录 TS 模块解析 |
| Windows 持久存储 | 可控真实句柄复现 EPERM；检查点与结果产物共用 Windows EPERM/EACCES/EBUSY 重试，最终 8 次尝试、累计退避 2540ms。保留同一临时文件、原锁、旧可见文件及原生失败；清理也失败时保留两层异常原因；新测试接入主套件 |
| OIDC 与权限 | 显式 oidc 模式，真实 SDK 验证、PKCE/state/nonce、服务端会话、可撤销凭据、逐请求工作区/知识库 ACL、CSRF 与角色上限；应用数据库角色不能自授权限 |
| 浏览器与运维入口 | `/auth` 账号/凭据页面、统一写入 transport、本地操作员 CLI 与事务内审计；反向代理回调使用配置公共地址，禁止转发头改变 token 交换身份 |

API 清单见 [逐路由审查](2026-11-09-rag-api-capability-inventory.md)。原 T00/T02 为 77 路由、136 方法；补录预览、检索能力发现和认证入口后，AST 统计为 84 路由、145 方法：legacy 32、业务授权 44、健康检查 2、认证协议及会话/凭据管理 6，无未分类项。此分类不是整个商用计划完成的声明。

## 验证证据

测试供应商和存储 IO 使用隔离依赖，网关/重载 fixture 执行真实 Python 与 Git Bash，PM2/nginx/systemctl/curl 均为替身；未对生产执行管理动作。

| 命令/检查 | 本轮结果 | 边界 |
| --- | --- | --- |
| 管理路由 + legacy + 既有模型 GET 组合 | 92/92，0 skip | 拒绝路径、管理员正例及普通读取 DTO |
| python deploy/songuu/patch-nginx.test.py | 25/25 | 包括公开角色、Bash覆盖、控制字符、只读预检、刷新及方法策略；不替代真实 nginx -t |
| reload-rag-system-env + postgres-release-contract | 23/23，0 skip | 同 Token 升权/缺角色、有效 viewer/protected/absent、回滚与安装顺序 |
| pnpm test:rag-security | 最后一次执行 exit 0 | 已包含新增管理/legacy 路由和重载用例；日志 .codex-tmp/commercial-security-final.log |
| pnpm test:rag-local-boundaries | 131/131 | 使用真实发布及 legacy 守卫的离线 fixture |
| pnpm test:conversation-routing | 176/176 | 包括真实 mock CLI 子进程与混合会话模块解析 |
| pnpm test:postgres | 通过 | 含合法临时根规范化后的回填 17/17 |
| pnpm exec tsc --noEmit --incremental false | exit 0 | 修复 NextRequest 必需参数类型后复验 |
| pnpm build | exit 0 | 完整 prebuild/build/postbuild；115 manifest，privateReferences=0、standaloneRaw=0，依赖从发布产物加载 |
| T01最终类型与构建 | 均exit 0 | commercial-t01-types-final.log、commercial-t01-build-final.log；116 manifest，privateReferences=0、standaloneRaw=0，依赖从产物加载；next-env.d.ts保留原开发引用 |
| 本批 TS/JS scoped ESLint | exit 0 | 排除用户原有/其他会话改动；后续小增量于最终核验补验 |
| 状态刷新 UI 行为测试 | 5/5，scoped lint 通过 | 用 AST 提取并执行真实回调，保留探测等待语义；页面源码未改 |
| 检查点原测试 + Windows 回归 | 31/31，0 skip | 22 个原用例 + 9 个新用例；真实 Windows FileStream 无 Delete 共享从红转绿，持续失败、不可重试错误及旧数据保留 |
| 两类存储原测试 + Windows 回归 | 66/66，0 skip | 检查点22 + 结果产物27 + 两类 writer 回归17；scoped ESLint 通过 |
| PDF asset store 故障恢复回归 | 38/38，0 skip，scoped ESLint通过 | 控制时钟复现时间预算yield，按有界批次推进，保留原完整性拒绝并补错误码检查；仅改fixture |
| T01历史 pnpm test | exit 0 | commercial-t01-full-test-complete.log：TAP摘要合计2681项、2608通过、0失败、73跳过；包含全部主脚本及最终fixture/matrix/production-policy契约，不代表被跳过的真实服务集成已验收 |

此前完整门禁先后暴露 WinError32 清理、Windows短路径、conversation expansion 守卫依赖 fixture、CLI 父目录 TS 导入问题；分别修复后保留原断言并定向复验，不能将较早失败日志覆盖解释为通过。

Node 22.22.0，pnpm 12.3.4。CI reporter 定向对照另在已安装 Node 24.22.1 验证；正式 CI 尚未因本轮改动重新触发。真实 PostgreSQL 集成依赖 TEST_DATABASE_URL，未配置时的 skip 不算真实数据库验收。

本地基线机器：Windows 11 专业版 10.0.26100，Ryzen 7 9800X3D（系统报告8核/8逻辑处理器），可见内存31.11 GiB，GPU枚举为AMD Radeon与RTX 5070 Ti。此轮是离线fixture/契约回归，未加载真实回答/Embedding模型，输入量为各仓库测试fixture，不包含人工金标语料；这些硬件信息不是RAG吞吐或质量测量。

## 安全复审

代码/TypeScript审查发现 Next 路由 GET 可选参数与生成约束不兼容，已改成必需 NextRequest，并更新真实请求 fixture；类型与构建复验通过。

安全复审发现两个同根边界问题并纳入本轮修复：

1. 网关预检的 dotenv 读取与 Bash source 语义不同，可经 unset/declare、多变量同行、动态表达式或非 Shell 换行伪造 viewer。已限制整个文件为唯一字面赋值并使用显式 LF/CRLF 规则。
2. 原 watcher 仅在 Token 变化时刷新，角色单独升权可绕过检查；installer 也存在先重载后校验路径。已把只读检查放在环境求值和所有重载/恢复之前，加入真实解释器 fixture。

代码、安全、TypeScript 与 Python 最终复审均通过。发现的问题已按实际源码和 fixture 核对关闭。真实 Nginx 没有可复用本地镜像，本轮未运行真实 nginx -t。

## Windows 原子替换修复与完整门禁

上轮失败记录保留如下，当时未修改其生产实现或原始测试：

- 首轮组合：ledger I/O 测试出现 EPERM rename。
- 独立 node --test 复验：22/22 通过。
- 再次组合：容量并发用例期望 8 个成功，实际 0 个。只增诊断的临时副本确认 9 个请求均因 ledger.json 原子替换的原生 EPERM 失败，不是配额拒绝或短路径授权校验失败。
- Windows 诊断副本分别由直接入口与 --test 执行，均 21/22；排除了仅由两种入口差异导致的解释。源码中的临时写入句柄在 rename 前关闭，未发现可证实的句柄泄漏。
- 缓存 node:24-bookworm 容器断网、项目只读挂载、仅容器 /tmp 可写时，原始检查点测试 22/22。Windows 使用 Node 22.22.0，平台与 Node 版本同时变化，不能仅凭此锁定操作系统根因。
- 占用来源、只读状态与稳定触发条件尚未确认；不能通过忽略错误或放宽容量断言放行，也不据此修改高风险持久化实现。

2026-11-09 继续实施时，新回归用例以真实 .NET FileStream 打开 ledger.json（可写、FileShare.ReadWrite，无 Delete 共享），稳定触发相同原生 EPERM；释放句柄后原子替换可成功。旧实现立即失败，缺少对此类 Windows 短暂占用的有界处理。具体是哪一个外部进程触发了历史失败，仍未知。

首个完整 pnpm test 已通过检查点部分，随后在结果产物存储 case9 的 reservation 原子替换出现相同 EPERM。先增加该 writer 的红例（4 fail/13 pass），再提取 atomic-file-rename.ts，供两个存储的 replaceBytesAtomically 共用。等待 20/40/80/160/320ms 后重试，持续失败仍抛原生错误；不删除目标、不重复业务回调、不改 CAS/锁/摘要/事务协议。跨平台错误与 ENOENT/ENOSPC 等立即传播。原 22+27 个测试未改；新 17 个测试验证两类 writer 恢复、上限、旧数据与临时文件清理、真实句柄和非 Windows 行为。新测试只在编译测试副本时暴露内部 writer，未新增 store 生产导出。

66/66 定向通过后重跑完整 pnpm test，已通过两类存储和新回归，随后停在 PDF asset store case18 的 Missing expected rejection（该文件37/38）。诊断确认 recoverLedgerBatch 同时受256分片与50ms限制，旧测试假定第2批必达孤立journal。受控Date.now每次+10ms时前两批各扫描4分片、游标仍在bundles/shard8；继续推进仍按预期完整性拒绝。只修改fixture：前两批受控时钟验证yield，随后最多768批推进；中间必须complete:false，必须按原消息及PDF_ASSET_RECOVERY_REQUIRED拒绝，提前完成或超限仍失败。原PDF生产实现未改；定向38/38及复审通过后，再次完整pnpm test已exit 0，最终类型与构建也已exit 0，T01本地完整基线已通过。

新增 Windows fixture 的子进程启动/清理也已改为有界等待；正常17/17，PATH排除powershell故障注入在2.02秒以明确 ENOENT 退出，无挂起，相关审查P2已关闭。

证据文件除上述历史日志外，新增 .codex-tmp/checkpoint-windows-red.log（5 fail/4 pass，含真实 EPERM）、checkpoint-windows-green.log（31 pass）、durable-artifact-windows-red.log、durable-file-windows-green.log（66 pass）、durable-windows-final.log（17 pass）、durable-windows-missing-powershell.log（预期失败退出）、checkpoint-rename-probe*.log（未遇瞬时失败的对照）、commercial-t01-full-test.log（结果产物 EPERM）和 commercial-t01-full-test-final.log（PDF故障恢复断言）。Windows 文件共享语义参考 [Microsoft 文件移动与替换文档](https://learn.microsoft.com/en-us/windows/win32/fileio/moving-and-replacing-files)。

T03 全量复验再次遇到超过旧 620ms 预算的自然占用：诊断观察到 current.json 原子替换在约 1000/1022ms 后仍失败，扩大诊断等待后 ledger.json 在约 1581ms 恢复。另用明确标注的故障注入证明 reservation 首次 rename 失败后，清理完整性异常会掩盖原始原因；该注入不是历史 case22 原始操作的自然复现。具体占用进程仍未知。

最终最小修复将共用 helper 调为 8 次尝试，退避 20/40/80/160/320/640/1280ms（总计 2540ms），仍只在 Windows 的三个可重试错误码上处理；不删除旧目标、不重放业务、不释放原锁。reserve 清理同时失败时以 `AggregateError([original, cleanupError])` 保留原因，外层完整性错误码不变；清理成功仍抛原异常对象。真实无 Delete 共享句柄延迟 1600ms 释放的测试、持续失败上限及两个错误原因用例红转绿：`.codex-tmp/checkpoint-long-lock-red.log`、`checkpoint-long-lock-green.log`（68/68，0 skip）。代码与 TypeScript 增量复审通过。

## T03 通用 OIDC、本地权限与验收

配置、操作员 dry-run/授权及复验方法见 [本地 OIDC 接入说明](../deployment/oidc-local-acceptance.md)。生产提供方、客户端、回调及代理尚未配置。

- `openid-client` 6.8.9 固定版本，真实 discovery/JWKS/签名验证、PKCE S256、state、nonce、issuer/audience、单次 code；仅非生产精确回环地址可显式使用 HTTP。令牌 IO 有界超时，禁止重定向转发客户端认证。
- 新增 0027 迁移及 PostgreSQL AuthStore。应用角色只有认证业务所需列权限，不能改 ACL、禁用或系统管理员标记；审计仅追加，数据库角色取 `session_user`。禁用与签发采用冲突行锁，防止禁用检查与 session/key 插入之间竞态；恢复账号不复活旧会话/密钥。
- 工作区、知识库与 API 凭据角色取最小值；每次请求重新查成员关系，缓存不提供授权。主体 ID 由服务器产生；未知/无权资源同为 404。全局 manage-runtime 另需系统管理员，知识库 owner 不能管理全局模型。
- 会话和 API 凭据仅持久化用途隔离摘要；Cookie 为 HttpOnly/Lax，HTTPS 使用 `__Host-`/Secure。浏览器写操作同时验证公共 Origin 与派生 CSRF。新增 6 个认证路由、`/auth` 页面及共用客户端 transport；兼容模式不初始化 OIDC/认证数据库。
- API 密钥绑定单个 scope、有角色和寿命上限、仅创建时返回一次原文；API 密钥不能递归签发。撤权级联删除密钥；禁用撤销所有会话/密钥。服务器本地 CLI 默认 dry-run，显式维护 DSN + `--apply` 才写入，并记录原因与操作数据库身份。
- 普通 Ask 缓存增加服务端 actor 分区。旧本地 durable 会话尚无主体隔离，OIDC 的 durable POST 返回 422，检查/恢复/取消在认证后、durable IO 前返回 410；原 local-dev/token 行为保留。用户 trace 历史继续关闭。

安全审查发现并已关闭：运行时 DTO 能力投影与执行判断不一致（改用统一 canRagCapability）；账号 A→B 切换时旧凭据明文和异步响应滞留（主体/刷新代际检查、清空敏感状态、焦点重验）；禁用与并发签发竞态（行锁及四种双连接真实 PostgreSQL 用例）。相关代码、TypeScript、数据库和安全审查通过。

浏览器验收还发现反向代理下真实回调 401：Next 使用内部监听地址构造 Request.url，旧 origin 比较阻断登录。先增加代理/伪造转发头红例（9 pass/1 fail），再以配置 callbackUrl 加请求 query 送入 SDK，仍校验路径、绑定 Cookie、单次 state/code，且 SDK 继续严格校验配置公共 callback。46/46 HTTP 单元/SDK 测试通过；代码与 TypeScript 复审确认未引入开放重定向。真实浏览器重验通过全部流程。

| 最新候选验证 | 结果 | 证据及限制 |
| --- | --- | --- |
| pnpm test | exit 0；TAP 合计 2868 项，2791 pass、0 fail、77 skip | `.codex-tmp/commercial-t03-final-test.log` 与 `commercial-t03-final-tap-summary.json`；含新增真实 compiler 套件；按主脚本中 TAP 摘要累加，不是去重测试数量；真实服务 skip 不算已验收 |
| tsc --noEmit --incremental false | exit 0 | `commercial-t03-final-types.log` |
| pnpm build | exit 0 | `commercial-t03-tracing-fixed-build.log`；123 manifest，privateReferences=0、standaloneRaw=0，运行时依赖从发布产物加载 |
| 真实 PostgreSQL 存储集成 | 6/6，0 skip | `auth-pg-verified.log`；含四种真实双连接禁用/签发顺序 |
| 真实 HTTP + SDK + PostgreSQL 集成 | 3/3，0 skip | `auth-http-verified.log`；应用/维护角色分离、跨 scope/撤权、真实本地 RSA/JWKS 提供方 |
| 浏览器端到端 | 6 项检查通过 | `auth-browser-result.json`；新建 Edge 无头上下文，真实反向代理登录、Cookie、CSRF、只读凭据、撤销和退出后刷新；隐藏原文后截图 |
| AuthWorkspace 主体切换行为 | 3/3 | `auth-account-switch-green.log`，红例暴露的旧主体敏感数据问题已修复 |
| 本地操作员 CLI | dry-run/grant/revoke/审计通过 | `auth-cli-*.log`；仅新建隔离数据库，未使用现有业务库 |
| scoped ESLint | exit 0 | `auth-root-scoped-lint.log`、`auth-proxy-callback-lint.log`、`checkpoint-long-lock-lint.log` 及各子模块记录 |

真实集成使用缓存 PostgreSQL 17 镜像、新建临时容器、回环随机端口和 tmpfs，没有挂载现有卷。测试写入前校验目标及实际库名；浏览器夹具的业务 API 在进入 Next 前拦截，未调用付费模型。身份服务、反向代理、隔离 Next 和浏览器均已停止，测试行已清理；核对容器 ID、名称、镜像、端口和 tmpfs 后移除了自建容器及私密连接文件，未更改既有容器。清理证据为 `auth-t03-cleanup.json`。主套件仍为 fixture/契约回归，不测量真实 RAG 质量和容量。

保留失败日志：`commercial-t03-full-test.log` 暴露 UI fixture 未映射新 transport（原断言保留并补真实边界依赖后 131/131）；`commercial-t03-full-test-final.log` 暴露旧 Windows 等待预算（上述 68/68 修复）。它们都不是绿色证据，最终结果以上表 final 与 tracing-fixed 日志为准。编译器套件加入前的 verified-test/verified-types 也已通过，但不代替最终复验。

Next 升级后的首次构建 `commercial-t03-verified-build.log` 编译成功，但原 postbuild guard 拒绝了 180 个私有会话引用及 144 个原始源码文件。现有真实编译器测试 `context-session-tracing.integration.test.mjs` 也稳定红：list-sessions 收集了合成私有 canary。没有修改 guard 或扩大 tracing excludes；仅给六个运行时路径调用补既有 `turbopackIgnore` 标记（context-management 的 readdirSync；MiroFish 缓存清理、图谱 store、checkpoint、result artifact 与 PDF asset store 的 path.resolve），路径、授权、锁与 IO 逻辑不变。真实编译器、公开资源/过度追踪正对照、guard 与 next-config 共 28/28 通过，已通过新 `test:standalone-tracing` 纳入完整主套件；代码/TypeScript 复审及 scoped lint 通过。修后完整 build/postbuild 退出 0，原开发 next-env 类型引用已恢复；补入新套件后的最终全量 test/tsc 也均退出 0。

## 依赖扫描与剩余发布阻塞

审查发现 Next 16.2.6 的 critical 报告，已将 Next 与 eslint-config-next 同步固定到 16.4.5，保留其他工作树依赖改动。升级后的生产依赖审计 `.codex-tmp/next-after-security-audit.json`：critical=0、high=43、moderate=30、low=8；high 报告涉及 15 个模块，不能据此宣称漏洞清零。

优先处理直接接收上传内容的解析链：`xlsx` 0.18.5（document-parser/document-pipeline 的 XLSX.read）与 `mammoth` 间接的 `@xmldom/xmldom` 0.8.13。其余涉及 thrift、protobufjs、form-data、undici、ws、sharp、socket.io-parser、browserslist、engine.io、grpc-js、source-map-js、zod、multer。扫描报告不等于所有路径均可被当前路由利用；需逐项核对可达性、修复版本、替换及解析/模型 SDK 回归，作为后续高优先级安全任务。正式生产放行前仍须关闭适用的 high 阻塞。

## 部署与后续边界

- 共享工作树仍有其他会话持续修改文档上传、解析与预览等代码，本记录的构建和类型结果只对应当时测试快照，不代表这些后续改动已验收；本轮未覆盖或回退它们。
- 本轮对 songuu.top 的页面、health/live、health 只读探测均超时。不能据此判断服务下线、是否有 dm_authed 守卫或实际进程角色；生产状态仍未知。
- 生产 G0 待完成：记录真实网关和运行进程角色，在公开只读 viewer 与恢复登录守卫之间确定访问方案，完成备份、nginx -t、灰度和回滚验证后部署。
- 环境文件语法已收窄。现有含 Shell 命令、变量展开或重复键的环境文件会被拒绝；部署前需整理为字面配置。安装/重载 checker、helper 和候选应用必须按同一版本交付。
- T03 通用 OIDC 已完成本地协议、权限、真实数据库和浏览器验收；生产提供方/回调/客户端参数仍未配置。现有公共 viewer 网关会覆盖 Authorization 且拦截写方法，不能直接用于 OIDC，生产身份接入继续按 G1 单独验收。
- T03a 已于 2026-11-10 完成本地处置与完整门禁，后续进入 T04 知识库配置与版本。异步入库、生命周期、质量/容量与计费均尚未完成，当前候选不能标记为直接商用就绪。
