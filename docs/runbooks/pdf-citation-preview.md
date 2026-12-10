# PDF 坐标引用预览

统一发布的引用预览现在从已封印的不可变分块读取文本，不再把原始 PDF 二进制身份当成 UTF-8 文本切片。预览仍须经现有 query 鉴权、actor/tenant/corpus 签名定位符、版本/内容摘要和当前发布可见性检查。

## 展示范围

具备 Docling 版面坐标及页尺寸的新发布，可在引用弹窗展示首个可定位页面的栅格图与解析块高亮。高亮表示与引用文本区间相交的块，可能包含相邻文字；不声称字符级定位。多页片段首版只展示第一个可定位页，原文片段仍按既有文本上限展示。

Docling 页尺寸和坐标原点的处理依据 [Docling 页与来源结构](https://github.com/docling-project/docling-core/blob/main/docling_core/types/doc/common/reference.py) 和 [BoundingBox/Size 定义](https://github.com/docling-project/docling-core/blob/main/docling_core/types/doc/base.py)。TOPLEFT/BOTTOMLEFT 转为相对页面的左上角坐标。页尺寸进入分块/预览 hash 和不可变 metadata 摘要；变化需要重新预览与发布，不回写已有代际。

缺少坐标/尺寸、非法或歧义坐标、超过资源预算、渲染器不可用时，仅显示已经验证的文本。已有无页尺寸 metadata 的发布不会被原地补造坐标。Docling/OCR 真实解析质量仍须用已授权语料与人工金标单独验收。

## 读取与资源边界

- 仅按需读取一块正文和 metadata，校验 root/provider seals 绑定的 descriptorDigest、contentDigest 与 metadataDigest；读取前后都重查当前发布视图。
- 原 PDF 在需要图片时才读取。发布视图中的实际文件大小须为 1–8 MiB；签名来源、原始字节摘要、生命周期、信任级别和发布版本继续校验。
- 最多 100 页的 PDF，单次只渲染选中的一页。渲染宽度按页比例动态缩小，最大 960×1536、1,474,560 像素、1 MiB 图片。原生渲染入口最多 2 个并发、16 MiB 在途输入，沿用已有 admission/取消/延迟清理机制。
- 在原生画布分配前，用 PDFParse.getInfo 读取真实 PDF viewport，核对页数、页号、尺寸与预计像素预算；与解析页尺寸差超过 1 PDF 单位时不渲染。源文件快照和同一解析器会话使预检及绘图使用同一份不可变内容。嵌入图片另有 maxImageSize 约束。
- 渲染在独立 Node 子进程中运行固定可信程序，无 shell，PDF 仅通过二进制 IPC 作为数据传入；没有用户代码执行入口。子进程有 128/32 MiB 的老/新生代 JS heap 限制；原生内存仍依靠页/图像预算约束。固定程序作为模块常量随 bundle 交付，无额外源文件运行资产，也不继承父进程的 Node loader/调试参数。
- 正常与明确失败均等待子进程关闭并回收；仅 exit=0 且接收到完整图片时才接受结果，即使子进程先发出 PNG 再异常退出也拒绝。取消时仅终止并回收本次渲染子进程；原生库崩溃不会终止应用主进程。
- PDF.js 即使 stopAtErrors=true 也可能静默删去超限扫描图。实现采用隔离任务内的 verbosity=warnings 与恢复模式，任何警告都拒绝页图并走文本降级；不修改主进程 logger、不返回诊断内容。依赖升级必须保留扫描图正反对照，防止库诊断语义变化。单靠成功 PNG 或严格错误选项不代表原图完整。
- 仅将受限 PNG/JPEG data URL 和归一化坐标投影给浏览器。禁止外部地址、SVG、iframe、原始 PDF 嵌入及任意 CSS。图片只保存在当前弹窗内存，不进入 IndexedDB/历史；关闭、身份切换或过期会随原有弹窗生命周期移除。
- 渲染结束后再次检查发布视图、定位符有效期及取消状态；撤回/变更后不返回图片或文本。

## 迁移与部署

新增 `0029_publication_citation_chunk.sql` 提供有界 `rag_read_publication_chunk`。函数复用既有发布视图的完整 seal/lifecycle/trust 校验，仅返回指定块的正文、metadataJson、descriptorJson，不返回向量或整库正文。PUBLIC 没有 EXECUTE；迁移工具只向应用角色授予执行权限，不开放底层表权限。

部署候选需先按既有备份与迁移门禁应用 0029，并运行角色授权步骤，再部署应用。本轮只在新建 tmpfs PostgreSQL 中验收，没有修改业务数据库或生产网关。缺少新函数或权限时引用服务拒绝回读，不回退到旧数据源。

发布视图新增 descriptorDigest/metadataDigest 验证字段，会使 `view.digest` 一次性变化；签名引用绑定文档版本、块 hash、actor 和偏移，不含 view.digest，因此不会因字段增加而失效。live eval 将 view.digest 视为索引修订，历史冻结配置需重新观察；不能直接沿用旧 hash 或自动越过人工冻结门禁。

## 验证范围

已有 `test:documents` 覆盖发布视图及解析器；`test:rag-citations` 自动包含新增坐标、原生渲染、分配前预检、DTO 和弹窗测试。原生 PDF 测试使用已知位置的合成文本，并逐像素检查文字落在预期框内；长页验证安全缩放，伪造页尺寸验证 rasterStarted=false。1000×1000 灰色扫描图验证像素保留，2000×2000 超限扫描图验证明确拒绝。测试还验证已进入原生 raster 阶段再取消、子进程已回收且下一次渲染成功，以及先发送 PNG 再异常退出仍拒绝。这些验证不依赖人工金标，也不代表 OCR 或真实语料质量验收通过。
