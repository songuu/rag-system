---
type: implementation-plan
status: completed-local-slice
created: 2026-11-30
scope: T10b3-document-lifecycle-console
implementation_complete: true
verification_complete: true
---

# T10b3 撤回、重新启用与清理状态

前置[T10b2完整本地验收](../reports/2026-11-30-rag-ingestion-task-console.md)已通过。本片实现、96项定向组合与9组Chrome已通过；三类v5封版复核、原五项完整门禁及49迁移严格产物审计已全部通过，见[进度记录](../reports/2026-11-30-rag-document-lifecycle-console.md)。implementation/verification已更新为true；接续T10c实施准备，整体T10仍未完成。

已核对现有lifecycle GET/POST：当前scope和ingest先于body/store；revoke/delete再要求delete-document，enable要求ingest和接收开关。写入绑定documentId、action、expectedRevision及原requestId；202只表示受理。状态、原操作receipt与cleanup proof分别读取，proof的coverage为index-resources且physicalDeletionAuthorized固定false。

1. 独立有界客户端复用issued scope fetch和隔离存储。先读当前文档head，冻结操作身份；CAS冲突、未知回执、权限撤销、损坏缓存、旧scope和迟到读先写测试。未知写入只核对原receipt/state，不自动重发或生成替代requestId。
2. 在统一发布目录接入撤回及重新启用；只有核对的状态更新目录。重新启用的queued/publishing保持受理提示，持续有界核对到终态。兼容路径保持已有行为和权限。
3. 清理只展示意图、proof覆盖范围与blockers（active/retained roots、pin、unknown writers）；不提供物理删除按钮，不把proof或不可执行删除意图显示成已物理清理。
4. 真实React、本地HTTP/Chrome覆盖两个用户两个库、只读与成员权限、CSRF、CAS冲突、丢回执、202终态组合及卸载。三类复审后跑同源码原五门禁与严格产物审计，通过后再推进T10c。

风险L3，本片16个归属文件已单列，package.json中的连接器脚本为并行改动并保留。本片未新增迁移、生产凭据或外部模型。2026-11-30用户确认连接器任务仍在编辑；该任务已新增0049迁移与绑定存储，原T13预留号码和48迁移验收基线出现冲突。保持外归属源码原样，不在本片执行迁移或更名；待并行任务稳定后重新冻结完整源码与迁移清单，再确定最终严格审计范围。原生数据库/真实模型/生产放行仍未验收。

续验：当前1706项源码连续两次一致，连接器完成说明和独立49迁移PG凭据已读回，0001–0048未变。按[49项重新冻结条款](2026-11-30-rag-document-lifecycle-contract.md)恢复三类最终复审与完整门禁；原等待记录保留，未把静态快照或旧资产结果单独当成最终通过。

最终结果：4720项/4593通过/127跳过/0失败，1706项同源，三类v5复审/Chrome9/原五门禁/49迁移产物审计通过。T10b本地范围完成，T10c仅准备，生产放行未完成。
