---
type: implementation-evidence
status: completed-local-slice
created: 2026-11-30
scope: T09b-local-trusted-rerank-identity
implementation_complete: true
verification_complete: true
production_activated: false
physical_deletion_authorized: false
---

# T09b 可信重排身份验收记录

按[冻结合同](../plans/2026-11-30-rag-trusted-rerank-identity.md)实现通用服务端身份端口、请求级回执与eval接入。本片只交付本地协议实现和固定响应夹具验收；现有云适配器没有可信revision端口时仍在观察/POST前拒绝，未调用外部模型、配置生产凭据或宣称真实云版本已被验证。

原正常Ask/search不处于verified scope时继续使用既有适配器。eval只有拿到进程内opaque deployment并真正观察匹配时才输出enabled rerank manifest；配置pin、model名、endpoint哈希、JSON diagnostics或复制出来的receipt均不具来源权威。manifest增加deploymentDigest并拒绝enabled=true且revision=none，旧disabled控制臂不添加字段、保留原哈希。

真实调用前观察、当前nonce/有序query+documents摘要绑定的实际排名响应、调用后观察共享原8000ms预算；50候选、32768B单文档、262144B总正文、8000B query不变。普通模型错误、身份漂移、取消、迟到、非完整排列都不降级、不重试。empty由原发布重排函数确认并观察部署，明确零模型调用；阈值全拒绝仍保留已执行证明。

AsyncLocalStorage隔离execution与每次live invoke；opaque WeakMap句柄及同Response回执跨Next分块共享。每轮私有observation token在结束后撤销，晚起子任务不能启动模型；历史/并发交换Response与对旧Response重复签发均被拒绝。live target继续核对query、scope、知识配置、发布view及模型revision/deployment，内部冻结比较事实不与返回的可变metadata共享引用。

本地HTTP夹具绑定127.0.0.1临时端口，通过GET identity及POST rerank进入实际 `rerankPublicationEvidence`，验证真实nonce/digest与一次性调用；一次错误nonce不被重发。eval的POST为进程内NextRequest测试端口，LLM/索引/身份库存均为夹具，不能冒充真实云或整套Ask SDK验收；T09c承接真实三入口组合。

## 测试与复审

- manifest/知识配置响应绑定：行为红测23项/20通过/3失败，修后23/23。旧配对实验中enabled但revision=none的夹具改为显式fixture版本，比较断言保留。
- eval身份接入：23项/18通过/5失败；live JSON伪造：15项/14通过/1失败；empty证明与非空served evidence：41项/40通过/1失败；历史同query同Response：18项/17通过/1失败；返回观察对象反向改写冻结比较：25项/24通过/1失败。各失败日志保留在 `.codex-tmp/t09b-*-red.log`。
- 核心经历可加载stub行为红测、闭合数组/数据验证与早期timeout未处理拒绝修复；最终37/37。最终五文件组合99/99零跳过，包含loopback HTTP、empty/threshold、Unicode与字节边界、请求重放、跨chunk registry及16MiB响应正负边界。
- 独立code/TypeScript/security复审均绑定最终九文件，未关闭finding为0。复审指出的历史回执重放、失效observation子任务和过窄2MiB响应上限已按真实红测关闭。响应副本现沿用原live target16MiB，不提高原输入/RPC预算。

当前实际源码清单1659项，摘要 `2309720efad243d540021f3d0ef9a92c050b63f644437d80b4fb0d9af53c2a73`；与T09a已验收2c802439清单仅九个归属文件不同，新增identity模块及测试两文件。原T09a三份文档按原SHA保存在 `.codex-tmp/t09b-before/accepted-t09a-documents.json`，不把后续计划更新混称旧文档原件。

原完整五项以 `.codex-tmp/t09b-final-*` 新前缀运行，函数/helper字节、并发及全部原预算不变，严格依赖校验保持error。全量4447项中4320通过、127环境跳过、零失败/取消；完整类型/lint/build/postbuild均退出0。五项耗时依次为265.082、10.006、30.012、170.038、10.003秒。127项环境跳过不计作实库、真实云端或质量验收。

严格产物审计确认48个迁移、133份追踪清单及64个操作员模块；privateReferences、privateOperatorReferences、standaloneRaw均为0。验收前、验收后与产物审计后的1659项源码清单完全一致，next-env原字节保留。九个归属文件与三份独立复审的SHA绑定全部相符，未关闭问题为0。本地T09b完成，详见[完成凭据](../../.codex-tmp/t09b-final-confirmation.json)。

历史T09a凭据未改写；其三份文档原字节另存于 `.codex-tmp/t09b-before/accepted-t09a-documents/`，可按原凭据SHA复核。总计划和T09父计划现更新为本轮状态，原T09a报告保持原件；本轮完成凭据分别绑定历史副本与更新后文档，不把两个版本混用。

T09c三入口与流终态、真实云端可信identity adapter、T12a人工质量、正式SLO与生产放行仍待办。本片不实施提交、推送、迁移、生产激活或物理删除。
