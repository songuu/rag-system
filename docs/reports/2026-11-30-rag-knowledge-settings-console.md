---
type: implementation-evidence
status: completed-local-slice
created: 2026-11-30
scope: T10a-initialize-save-activate
implementation_complete: true
verification_complete: true
production_activated: false
physical_deletion_authorized: false
---

# T10a 知识库配置控制台验收

按[本片合同](../plans/2026-11-30-rag-knowledge-settings-contract.md)在现有文档工作区接入完整配置面板，复用元数据设置的通用配置客户端。显式初始化、导入旧配置、保存草稿和激活相互独立；展示当前授权库、head、active/draft修订及只读模型/解析身份。首片编辑已支持的检索策略、候选预算、阶段阈值、回答模型及上下文/输出预算，保留其他配置。active修订与head版本分别展示，浏览器验证head=3、active=2。

旧配置导入不产生可验证的embedding revision。本片新增现有config路由的POST初始化操作：reindex+scope+CSRF，先检查CAS及无active，再从服务端配置和已准备alias观察真实身份，追加manual草稿；不激活、不创建alias、不下载模型或推理。无alias返回409 `KNOWLEDGE_CONFIG_EMBEDDING_UNPREPARED`，由模型管理员先准备。现有publisher的alias创建路径保持；首次激活的空库、解析身份、模型策略及重建屏障未放宽，未新增迁移。

通用客户端保留issued session与scope绑定、32KiB配置限制、一次CAS写入和严格响应核对。网络/5xx/损坏回执视为未知，同head继续锁定；观察到新head后核对目标事实，只表示当前状态符合预期，不声称证明请求或actor归属。完整配置、元数据与上传共享owner写锁，保留未知结果的读取能力；对方面板更新时保留脏输入并要求核对。

## 行为证据与修复

- 只读模型身份红测20项/19通过/1失败，补禁止alias创建选项后20/20；初始化服务红测6项/1通过/5失败，HTTP初始化红测13项/10通过/3失败。
- 安全复审复现同步迟到端口绕过计时器：总时限红测7项/6通过/1失败。现用单调时钟在观察前后及最终解析后复核，超过预算不开始第二观察、不返回可保存候选；后端组合40/40通过。
- 双面板初始红测3项全部失败，补互斥和稳定回调后通过。代码复审另复现schema暂为空时完成回调无法释放锁；现使用有效锁scope保留回调身份，真实React组合22/22通过。早期名为`t10a-null-schema-red.log`的异步运行读到了已修源码，实际4/4，未算作失败证据；独立修复前probe及只反转binding差异的隔离回放3通过/1失败保存在初审报告与`t10a-null-schema-red-reproduction.*`，产品磁盘源码未回改。
- 新客户端、表单和界面用例已加入既有`test:metadata-settings`完整链；后端初始化测试由既有knowledge通配符覆盖。

## 实际浏览器

agent-browser CLI缺失，内置浏览器/原生界面控制运行时启动失败，改用本机已安装Chrome的隔离无头实例。保留实际React、新旧面板共享host、浏览器认证请求、配置HTTP及初始化/embedding身份观察函数；配置与成员存储为内存，模型为本机固定库存HTTP服务，不访问真实模型或生产库。

最终`.codex-tmp/t10a-browser-closed/acceptance.json`八项通过：初始化→保存→激活与预览失效、390px无横向溢出、写入期间schema null加载收口、模型未准备阻塞、只读角色无表单、丢失回执新head核对、同head未知继续锁定，以及真实Cookie请求缺CSRF拒绝。无页面异常或外部origin请求，模型库存GET共14次，copy/embed/generate为0；浏览器与夹具进程均已结束。

当前JS/CSS以无写入构建逐字节复现，23个归属源码均早于夹具启动，绑定见`.codex-tmp/t10a-browser-closed/source-binding.json`。保留[桌面截图](../../.codex-tmp/t10a-browser-closed/initialized-active-desktop.png)和[移动截图](../../.codex-tmp/t10a-browser-closed/initialized-active-mobile.png)。新host的预览失效回调在浏览器夹具验证，真实文档上传/完整工作区旅程由T10后续承接。

首轮完整门禁保存在`.codex-tmp/t10a-final-*`：执行337项，323通过、8失败、6跳过，源码稳定。8项失败均发生在旧`ingestion-workspace.test.mjs`导入新面板容器之前，尚未进入原行为断言；最小修复只将夹具接受的导入从旧元数据面板改为`KnowledgeSettingsPanels`，原有八项上传/目录断言保留并全部通过，见`t10a-ingestion-fixture-green.log`。首次失败不被后续通过覆盖。

浏览器与首轮最终复审绑定的候选为1674项源码、`d50e8868bcd4b00d6b5e6131719b396fc92c23854ebfa2498dc7848bef84d934`、23个归属文件。补旧夹具后仍为1674项，当前摘要`88a9ab1cad71d434c82287dd94687fdf60ac9da2c9c949a0bff4cdecdc776f4c`、24个归属文件；原23项SHA逐一不变，实际运行时代码和浏览器JS/CSS均未变化。[连续性核对](../../.codex-tmp/t10a-runtime-evidence-continuity.json)明确保留两个摘要，不声称Chrome运行了后一个完整源码映射。新完整门禁使用`t10a-final-v2`独立前缀，已通过。

## 最终门禁

| 核对项 | 本轮实际结果 |
| --- | --- |
| `pnpm test` | 4545项，4418通过、127跳过，0失败/取消；400.218秒 |
| `tsc --noEmit --incremental false` | 构建前、构建后均exit 0 |
| `eslint .` / `pnpm build` | 均exit 0；原有严格依赖检查、预算及并发不变 |
| 定向组合 | 193项，191通过、2项原生数据库条件跳过；另旧工作区夹具8/8 |
| 实际Chrome | 八项通过，浏览器与本地夹具均已关闭；固定库存GET 14次、模型写入/推理0次 |
| 代码 / TypeScript / 安全复审 | 三份v2报告绑定全部24个归属SHA；无未关闭发现 |
| 产物审计 | 48个迁移逐字节相同，133份清单，私有引用/运维模块引用/原始源码泄漏均0，核对64个运维模块 |
| 源码一致性 | 候选、五门禁前后、审计后1674项完全相同；仅24个归属文件区别于T09c，`next-env.d.ts`原字节保留 |

原始证据见[五项门禁](../../.codex-tmp/t10a-final-v2-gates.json)、[产物审计](../../.codex-tmp/t10a-artifact-validation.json)及[完成凭据](../../.codex-tmp/t10a-final-confirmation.json)。首次失败、真实红测、初审发现和旧最终报告均保留；原T09c的66个证据pin可用归档文档原文重建。

T10a本地切片完成，T10整体未完成。127项跳过不计为通过；本片不据此声称真实PostgreSQL/云端模型、完整工作区上传、正式质量/负载SLO或商用放行。未提交、推送、配置生产凭据或执行物理删除。下一片已做接口核对，见[T10b实施准备](../plans/2026-11-30-rag-knowledge-console-operations.md)，尚未编写其产品代码。

操作及冲突恢复见[配置手册](../runbooks/knowledge-base-configuration.md)。
