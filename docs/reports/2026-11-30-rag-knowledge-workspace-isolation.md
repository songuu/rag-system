---
type: implementation-evidence
status: completed-local-slice
created: 2026-11-30
scope: T10b1-authorized-workspace-isolation
implementation_complete: true
verification_complete: true
production_activated: false
physical_deletion_authorized: false
---

# T10b1 授权选库与工作区隔离

按[本片合同](../plans/2026-11-30-rag-knowledge-workspace-scope-contract.md)实施，前置T10a源码1674项/88a9ab1c与开工快照完全一致。两个文档page接入共同客户端shell，使用现有授权session目录选择知识库；目录、metadata、配置、预览、上传、任务状态及搜索均接入issued账号/库传输。每次资源请求前后复核身份与库授权，写入使用同次账号的CSRF，共享认证函数校验可选expected-principal前提，服务端权限检查保持。

请求在第一次await前生成私有原生Request，固定地址、方法、头及平台可快照的body；不再在会话检查后重新读取调用者的可变URL/init。固定请求快照不是授权凭据，资源仍逐次认证。写后复核失败不能证明未提交，不重发原写入。原件上传保留125秒上限，其他资源/目录及各次会话观察30秒，并服从调用者更短取消。

选库重挂载按账号与库划分，旧目录/游标、源、预览、metadata和搜索状态清除；非合作迟到结果不能更新新实例。配置与元数据owner报告脏输入/未知写入，上传源、上传中、文档变更及未知上传记录同样阻止普通切库。实际账号或授权变化强制清空受保护内容，不将卸载解释为原操作完成。导航和文档搜索链接携带已知scope；OIDC只接纳匹配已授权URL范围的初始参数。非OIDC固定实例首次兼容旧无scope链接，恢复时不重放旧参数，且任务仅用内存，不声称用户身份隔离。

持久化任务复用原publication-client的原子、单调phase及dismiss协议，由v3 Storage view隔离principal/tenant/corpus，旧无归属v1/v2记录保留但不自动采用；存储访问失败在实际访问点显式报告，不能因读取localStorage属性使页面崩溃，也不能在任务身份写入失败后继续上传。viewer不展示上传、任务缓存或配置变更表单；只读发布能力快照允许query权限读取，返回acceptsUploads=false，任务状态仍需ingest。

搜索GET与metadata使用同一修订前提，已生效的strategy/topK显示为只读；POST省略冲突覆盖，保留服务端配置权威。字段刷新后重新核对能力，未完成前不允许发送旧配置查询。尚未激活的兼容调参路径继续保持原权限约束。

## 失败证据与修复

- Storage新行为红测10项/1通过/9失败；真实原客户端组合39/39通过，覆盖两用户×两库同requestId、phase与dismiss隔离、旧缓存不采用及存储失败不上传。
- Scope stub红测12项全失败，服务端身份前提红测8项/6通过/2失败；编码路径、上传预算和可变请求另有真实红测。可变请求全部使用函数内记录器，无网络。最终scope/session组合27/27，保留Request body单次消费与原预算。
- 配置面板新增guard红测27项/22通过/5失败，metadata另有6项/5通过/1失败；旧22行为与新增6项组合28/28。临时null schema和旧scope owner围栏保持。
- Shell首轮6项全失败；管理页注入与旧无归属缓存显示、实际搜索scope/取消、生效配置覆盖、未知上传导航和兼容viewer控件均先出现失败再修复。固定实例会话读取失败后无法恢复也有1项/0通过/1失败，修复后包含恢复行为的Shell13/13通过。
- 最初readonly/storage组合红测明确记录两项失败，但后续断言直接比较React DOM对象与null，诊断显示差异格式化可能导致长时间无输出；本轮只结束已核对自有测试进程，原日志和中断记录保留，不使用不完整计数。后改为等价布尔断言。名含`red-bounded-diff`的隔离日志实际已是修复后通过，不计作负面证据；CLI正则引号错误也不算行为失败。

原安全复审服务两次因自动风险标记中断，不算完成审核；随后改用独立只读静态权限复核和既有本地窄测试。初审发现的请求快照、active搜索参数、未知上传导航、固定实例恢复和兼容viewer控件问题分别保留记录，最终关闭状态与源码SHA待封版核对。

## 当前验收边界

两个尚未执行Chrome旅程的原型HTTP夹具均已关闭并留报告。实际Chrome中保留了配置未展开、文件控件未就绪等失败；明确浏览器焦点、原生点击命中和React提交等待后，配置闭环通过，进一步发现产品移除文件未清原生input。新增用例14项/13通过/1失败，补清空后14/14；最终Chrome移除了驱动主动清空输入的步骤，先断言产品使input.value及files为空，再直接重选同文件，12项全部通过。

早期通过版截图缺少真实page的`styles.page`外层，未作为最终页面样式证据；最终夹具补齐该容器并重新通过全部12旅程，见`.codex-tmp/t10b1-browser-styled/acceptance.json`。包括双用户双库、配置初始化/草稿/激活、未知回执围栏、真实文件输入/预览/确认、scoped导航、active搜索不覆盖、换号取消、viewer、CSRF、身份前提及390px无横向溢出。浏览器与夹具均关闭，无页面异常或外部origin请求。固定库存GET 4次，模型写入/推理0次；内存草稿写入3次、激活1次、合成预览/入库各1次、检索2次。

实际JS/CSS以无写入构建逐字节复现，29个归属文件均早于夹具启动，见[source binding](../../.codex-tmp/t10b1-browser-styled/source-binding.json)。保留[桌面截图](../../.codex-tmp/t10b1-browser-styled/workspace-config-desktop.png)和[移动截图](../../.codex-tmp/t10b1-browser-styled/workspace-isolation-mobile.png)。截图作布局证据，既有content-visibility会延迟绘制未进入视口的目录行；不据全页截图空白区声称数据缺失或全部离屏行已作视觉核验。

最后候选1684项源码、`2a948486c331c098eb3c2d24407ce82d407e35c76dc4be1c87a53978385da971`，仅29处归属变化，迁移与锁文件不变。三份v4复审均绑定全29个SHA且无未关闭发现，完整原五门禁与独立产物审计已通过。较早v2定向组合383项/375通过/8跳过，最终文件重选修复后的14项另行通过；不把较早候选的全源摘要冒充当前版。

## 最终门禁

| 核对项 | 本轮实际结果 |
| --- | --- |
| `pnpm test` | 4608项，4481通过、127跳过，0失败/取消；275.072秒 |
| 构建前/后完整类型检查 | 均exit 0 |
| `eslint .` / `pnpm build` | 均exit 0；预算、并发和严格依赖检查保持 |
| 最终Chrome | 12项通过，原生文件清空断言后直接重选，真实page样式；无页面异常/外部origin请求，自有进程均关闭 |
| 代码 / TypeScript / 静态权限复核 | 三份v4绑定全29个SHA，所有初审发现关闭 |
| 独立产物审计 | 48个迁移逐字节一致；133份清单；私有引用、运维模块引用和原始源码泄漏均0，核对64个运维模块 |
| 源码一致性 | 候选、五门禁前后、审计后1684项逐项相同；`next-env.d.ts`原字节保留 |
| 历史连续性 | T10a原129项证据通过已归档文档原文可重建；未覆盖旧候选、初审、失败或中断记录 |

原始证据见[完整门禁](../../.codex-tmp/t10b1-final-gates.json)、[产物审计](../../.codex-tmp/t10b1-artifact-validation.json)和[完成凭据](../../.codex-tmp/t10b1-final-confirmation.json)。T10b1本地切片完成，整体T10继续进行。127项跳过不算通过；浏览器夹具使用真实React/认证/授权/配置HTTP与固定模型库存，配置、目录、解析、入库和检索均为本地合成服务，不构成原生数据库、真实模型质量或生产放行。未提交、推送、配置生产凭据或执行文档物理删除。

使用与恢复操作见[工作区手册](../runbooks/authorized-knowledge-workspace.md)。五门禁通过后已核对后续状态/取消接口，下一片见[T10b2实施准备](../plans/2026-11-30-rag-ingestion-task-console.md)，尚无T10b2产品代码。
