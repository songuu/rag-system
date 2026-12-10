---
type: implementation-contract
status: completed-local-slice
created: 2026-11-30
scope: T10a-initialize-save-activate
implementation_complete: true
verification_complete: true
---

# T10a 配置初始化、保存与激活合同

按[控制台计划](2026-11-30-rag-knowledge-console.md)实施，前置1661项源码与T09c验收摘要`2587252d…`完全一致。界面沿用现有文档工作区，服务端授权、CAS及首次激活的空库/准备身份校验保持。本片风险L3，无生产参数、索引迁移或模型管理写入。

## 初始化补充

现有legacy导入不填embedding revision，不能将导入当作可激活初始化。新增现有`/api/knowledge-bases/[corpusId]/config`的POST，转到`initialize`操作：仅reindex权限，body只含expectedVersion；active存在或CAS不匹配时在模型IO前拒绝。以已有draft或服务端legacy投影为基底，保留用户参数，仅补真实安装parser和实例已准备模型的身份，保存新manual草稿，不激活。

初始化只观察既有Ollama库存、runtime和内容寻址alias。扩展既有embedding resolver的明确禁止创建alias选项；缺少alias时返回可解释的阻塞，要求模型管理员先准备，绝不以知识库权限调用copy/embed/generate。模型和端点不接受浏览器覆盖；同次操作受总时限、取消和当前模型策略约束。

## 通用浏览器客户端

新增knowledge-settings-client，统一issued session/WeakMap scope绑定、状态解析、32KiB限制、一次CAS写入、响应核对与未知结果；metadata-settings-client仅保留字段转换、metadata专用blocker并转用同一协议。不得把server config-schema及node:crypto引入浏览器。

冻结接口：loadKnowledgeSettings(schema,fetcher?,signal?)；initializeKnowledgeSettings(session,fetcher?,signal?)（POST config）；importLegacyKnowledgeSettings(session,fetcher?,signal?)；saveKnowledgeSettings(session,configuration,fetcher?,signal?)；activateKnowledgeSettings(session,fetcher?,signal?)；knowledgeActivationBlocker(session)；reconcileKnowledgeMutation(session,unknownError)→pending/expected/changed；knowledgeSettingsEqual。session.state保留version、active/draft配置与identity、indexChange。

未知请求读回相同head继续锁定；head前进后原CAS不能再成功，可重新核对，只有目标配置/active修订匹配才说明当前状态符合预期，不能证明是哪次请求提交。无自动重发。initialize/import的未知结果不得仅凭版本前进宣称本次成功。

## UI 与退出门禁

新KnowledgeBaseSettings展示当前授权库、active/draft/head及模型/解析身份；显式初始化、导入、保存、激活。首片编辑实际支持的检索/回答参数，保留metadata及其他字段；需要重建或身份未准备时显示阻塞。初始化/保存只更新草稿，激活开始清除旧预览，成功后刷新schema。

完整配置与元数据设置共享按owner区分的写锁，阻止对方面板及上传，保留本面板核对未知结果的能力。每次已确认变更刷新另一面板的head；取消/卸载/旧scope结果不能覆盖新页面或释放别人的锁。

client owner：knowledge-settings-client.ts/.test.mjs和metadata-settings-client.ts；UI owner：KnowledgeBaseSettings.tsx、局部CSS、knowledge-settings-form.ts及其form/UI测试；root：初始化后端/真实HTTP、父工作区共享锁/刷新、浏览器fixture、组合验证及文档。各owner不覆盖他人文件。

先行为测试、再最小实现；真实React交互与本地浏览器旅程，代码/TS/安全复审后运行同版本完整test/tsc/lint/build/postbuild及产物审计。原生服务、真实模型质量、人工金标及商用放行不因本地夹具完成。

2026-11-30 本地退出门禁已完成，见[验收记录](../reports/2026-11-30-rag-knowledge-settings-console.md)及[完成凭据](../../.codex-tmp/t10a-final-confirmation.json)。T10整体继续进行。
