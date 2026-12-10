---
type: implementation-verification
status: locally-verified
date: 2026-11-11
scope: T08-1-keyset-publication-catalog
---

# T08-1 分页目录验收

统一发布active目录已从“完整PublicationView后slice”改为schema0037的UUID keyset摘要读取，默认50、上限200、limit+1哨兵。原GET合同增加page和summaryScope:'page'，前端上一页/下一页替换当前页，不累积整库资料；本地筛选和指标明确标注当前页。legacy保留原列表并明确拒绝不支持的续页模式。

## 实现与权限

- 0037增加scope+UUID部分索引、canonical身份不可变guard、SECURITY DEFINER摘要函数。SQL只投影canonical/head/封印摘要，不读取manifest、chunk表或原件。块数来自既有摘要，缺失时null及相关合计unknown，不通过内容扫描伪造廉价分页。
- cursor严格versioned/canonical base64url，绑定tenant/corpus/trust/pageSize/includeInactive；它不授予权限。每页既有OIDC/API认证在参数细校验和store前执行，includeInactive额外要求ingest。跨scope、撤权、非法游标、重复参数均有实际HTTP回归；private/no-store输出闭合集合。
- 旧内部listDocumentCatalog调用改为有界page迭代，显式limit后停止；纯数字旧消费者遇unknown明确失败。检索本身的128文档/4096块防护未改，本片不是共享索引切换。
- UI以epoch和abort分别控制响应归属/取消；当前取消或失败清空资料并释放busy，迟到旧成功/403不覆盖新页，卸载不写状态。源页目标ref避免发布轮询把待加载下一页重置为旧页。上传和元数据功能及统一发布旧写入guard保留。
- runtime/readiness升0037，app仅新增摘要函数EXEC；身份helper不可执行。standalone目录route包含全部37迁移，next-env仅恢复本次生成路径，其他共享工作区改动保留。

## 实库发现与修复

1000文档fresh新知识库触发15秒statement_timeout；同实例热统计后短查询不是修复证据。冻结空统计、禁autoanalyze及相同参数复现表明：custom plan把document/generation谓词提升为late Join Filter，五层关系只以scope索引查找，形成CPU宽nested-loop组合；无阻塞锁，亦非JIT根因。

逐authority关系使用完整唯一键的LATERAL LIMIT1作为planner barrier后，原30秒诊断失败现场201行约13ms、函数约10ms。scope/trust/可见性过滤仍在最终limit+1前，未先截页再丢弃隐藏记录；每层有PK/唯一约束，LIMIT1不掩盖合法重复。tuple游标边界使force_generic_plan深页也包含scope+UUID IndexCond。新fresh冻结统计实库完整通过，未放宽生产/测试deadline。这些短时值仅用于回归定位，不代表商业30分钟时延SLO。

## 验收

| 项目 | 已验证结果 | 原始记录 |
| --- | --- | --- |
| 定向core/adapter/HTTP/组件 | cursor/nullable/页边界、兼容分页、scope、最新请求与取消；UI/client45项通过，其他组合通过 | `.codex-tmp/t08-catalog-focused.log`、`t08-catalog-ui-abort.log` |
| 实际PG17、37迁移 | 冻结空统计下1000文档5页无重复；201哨兵、增删、unknown、身份约束、role/PUBLIC拒权；内容表持AccessExclusive并rename时摘要仍可返回；深页generic索引与撤EXEC关闭 | `.codex-tmp/t08-catalog-drill-1ba9a77bcbf9fe39.json` |
| 实际导出GET/OIDC/API/受限PG | 129文档3页，管理all=131，外scope/禁用模式/trust、cursor绑定、中途ACL和API撤销、未知块数、无provider/full view/chunk读取；最终SQL再次1/1通过 | `.codex-tmp/t08-catalog-http-latest-sql.log`，关联report见日志 |
| 完整项目 | 3507项：3412通过、95环境skip、0失败、0取消；tsc及ESLint0错误/56既有警告 | `.codex-tmp/t08-catalog-full.log`、`t08-catalog-tsc.log`、`t08-catalog-lint.log` |
| 生产构建/产物 | build/postbuild通过，133 manifest、privateReferences=0、standaloneRaw=0、原生SDK可加载，目录bundle37迁移齐全 | `.codex-tmp/t08-catalog-build.log`、`t08-catalog-release-audit.json` |
| 浏览器生产产物 | Chromium真实点击3轮：next/previous/cursor、替换不累积、末页禁用、unknown、401清页、窄屏分页可达；pageErrors为空。API是受控fixture，不替代实PG/OIDC证据 | `.codex-tmp/t08-catalog-browser-artifact-3e8750e3158e-report.json`及同prefix截图 |
| 独立审查 | code、TS、security、DB及最终LATERAL补审均无遗留阻断 | 本会话review记录 |

首次agent-browser daemon不可启动，隔离Next开发项目Turbopack/webpack暖机也未响应，该尝试明确environment-blocked、0断言；随后采用已验证Chromium与正常生产构建产物完成3轮验收。被刻意阻断的外域CDN/预取及测试401产生预期console网络错误，未标为零网络错误。未访问用户已有浏览器会话或真实provider/model。

所有PG fixture以exact容器ID/name/image/tmpfs/mount核验清理，密码env销毁；开发临时项目及junction仅删link后清理，根AGENTS/next-env未改。中断后复核生产产物浏览器的记录PID37276已不存在、端口11859无监听；独立cleanup记录未落盘，浏览器临时profile销毁未另行核验。未执行生产迁移、部署、物理删除或提交推送。

运行语义见[分页目录手册](../runbooks/publication-catalog-pagination.md)。本片完整门禁通过后开始[0038私有构建快照与租约](../plans/2026-11-11-rag-corpus-build-foundation.md)；共享publisher、在线root切换、候选点查和流式备份v2仍按T08后续独立验收。
