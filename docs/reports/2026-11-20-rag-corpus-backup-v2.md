---
type: implementation-evidence
status: completed-local
created: 2026-11-20
scope: T08-5b
implementation_complete: true
verification_complete: true
production_activated: false
physical_deletion_authorized: false
---

# T08-5b 实现及验收记录

2026-11-26 本地实现与完整验收已完成。原项目与独立固定副本均为1657项源码，摘要 `4f59daed3fd38ea79d964e3b96d7a5d78b94823562bdd00271fee8bcbb32ad79`；最终审计退出0，十项检查全部通过，审计后再次逐项核对两份源码一致。新的[完成凭据](../../.codex-tmp/t08-b5b-4f59-final-confirmation.json)绑定13份证据的SHA，不覆盖T08-5a确认。原始[最终审计](../../.codex-tmp/b5fixed/.codex-tmp/t08-b5b-final-release-audit.json)的SHA为 `d13b062a86e4020296b55cb91b7f699c77907eed0abd1f5e3be39631f490e73a`。

- 同版完整五项：4379项/4252通过/127环境跳过，零失败/取消；类型、lint、build、postbuild-tsc全部退出0，源码前后一致且next-env字节保留。产物核对48迁移、133NFT、64操作模块，private/operator/raw引用均为0。
- 真实PG38/38零跳过、28报告；认证查询/Ask/search/eval SDK1/1零跳过、37断言，首次实际Ask HTTP成功且无回退。正式small完成四根/68资源/136实际行恢复，11次实际Docker空查询及五处秘密路径检查通过。50000条逐条fsync、认证inspect/iterate与1659源码绑定通过，自有目录已消失。
- 正式scale1/1零跳过：100文档×1000当前块，101文档资源对、25共享资源对、四根、一次增量复用七分片及两次实际全量重建。完整加密备份82表/252资源/828000实际provider行，662文件、4144383971加密字节；备份完成后卸载126个源Milvus缓存，再完成新quarantine身份的252资源/828000行恢复及完整实际回读、owner marker核验。wrapper耗时14257.842秒，未超过原14400秒总预算；备份2891144.6482ms、恢复3412195.2311ms仅为本机测量，不作生产SLO或吞吐对照。
- 正式scale前后1657/4f59及supplemental稳定。五容器原内存/swap、30秒RPC、300秒owner、逐条fsync、双遍完整校验及并发边界均保持。原11次清理查询与额外已知匿名卷查询共12次实际为空，五处秘密路径不存在；[原始规模证据及SHA](../../.codex-tmp/b5fixed/.codex-tmp/isolated-4f59-formal-scale-validation.json)保留。
- 最小修复为物理行解析复用同次私有canonical字节，最终metadata仍按当前schema重编码；回归先18通过/1行为失败，修后19/19，协议90/90，backup-v2为153通过/2环境跳过。独立77项语义差分一致，代码/TS/安全复核无未关闭问题；五类文件绑定49/50/47/15/6。独立SQL请求探针仅按54项未变依赖复用，不冒充本轮真实原生来源或全局同版门禁。

本地T08-5b与混合物理归档验收关闭，下一任务为T09统一授权检索执行。`productionActivated=false`、`physicalDeletionAuthorized=false`；未提交、推送或发布。T12a人工金标、正式质量/负载SLO、T14运营恢复与T15生产放行继续待办，不能据此标记整个项目已可商用。

## 历史轮次与诊断记录（以下状态为当时状态）

2026-11-26 当前候选：原项目与独立固定副本已同步为1657项源码，摘要 `4f59daed3fd38ea79d964e3b96d7a5d78b94823562bdd00271fee8bcbb32ad79`，仅修改物理行解析及其回归测试。正确红测18/1、修后19/19，独立77项旧新行为/摘要/恶意输入/容量差分一致；六轮同环境纯内存解析中位耗时由508.20915ms到398.63045ms，仅诊断，不外推正式恢复或生产SLO。协议组合90/90零skip、backup-v2共155项中153pass/2环境skip、均退出0。代码/TS/安全独立复核通过，新的可执行类型/lint仍由完整五项门禁确认。固定副本33份de8旧输出按逐SHA原样移入 `.codex-tmp/retired-de8-canonical-outputs-20261126/`，包含SDK源清单及本轮scale的source-after；原helper、独立原生报告、加密档案未移动，原T08-5a确认未覆盖。原门禁于 `2026-11-26T08:17:03.447017+00:00` 启动，实际source-before已与1657/4f59清单一致。本4f59版本完整五项现已全部通过：4379项/4252pass/127环境skip、零失败/取消，类型/lint/build/postbuild-tsc全部0、源前后一致且next-env字节保留；严格产物48迁移、133NFT、64操作模块及私有引用/原始数据排除通过。PG38/38零skip/28报告、认证查询SDK1/1零skip/37断言且首次实际Ask无回退、正式small68资源/136行完整恢复与11项实际Docker清理及5秘密路径、50000逐条fsync及1659源绑定/实际自有目录消失均通过原checker。small额外live见证未生成，不额外声称匿名卷12项检查；正式原11项检查已独立通过。所有规模前证据见固定根 `.codex-tmp/isolated-4f59-prescale-validation.json`。正式scale于 `2026-11-26T09:00:45.292415+00:00` 单次独占启动，PID29496、fixture `a8e454b051b2a3ed`、project `ragcorpusa6be026c634a3393291a7c71`；实际source-before已匹配1657/4f59，五个容器精确身份/镜像/挂载、原memory/swap上限、PG2GiB tmpfs4g及当前无OOM已只读记录。当前真实文档来源构造中，100000当前行/四根/252资源/828000provider行仍是待完成目标；四小时、30秒RPC、300秒owner、逐条fsync、两遍完整验证和并发边界未变。最终审计尚未执行，T08-5b未关闭、T09未启动；此前通过及自然超时均保留为各自版本历史证据。源修订和静态验证见固定根 `.codex-tmp/row-canonical-source-revision-20261126.json`、`.codex-tmp/isolated-row-canonical-source-capture-validation.json`。

2026-11-26 上一候选 de8 的前置验收记录：原项目新增的连接器预检模块及测试、package 测试链已纳入固定副本。独立审查发现的三个 P2 已按红测修复：TypedArray 原型链副作用、取消选项异常逃逸、依赖错误 code getter/Proxy/coercion；新增四项测试先 10 pass/4 fail，修后 14/14 零 skip，独立组合链 63/63 零 skip，定向类型/lint 及代码、TypeScript、安全复审均通过。旧字节保留，package 的新增链未被改写。该轮原项目与固定副本均为 1657 项源码，摘要 `de8b06bf3a76c7bcb41f94bfd09a596eb902b9a4d5828ee8c6cebe896ad91958`；真实启动后 source-before 已与冻结清单逐项一致。31 份旧固定输出已逐 SHA 归档。新完整五项全部通过：4378 项/4251 pass/127 环境 skip、零失败/取消，类型、lint、build、postbuild-tsc 均退出 0，前后源码相同，next-env 保留原字节；原严格产物检查通过平面 48 迁移逐字节一致、133 NFT、64 个操作模块及私有引用/原始数据排除。旧版本通过结果不计为本版本通过。当前修订及静态证据：固定根 `.codex-tmp/connector-binding-source-revision-20261126.json`、`.codex-tmp/isolated-de8-review-aggregate-validation-final.json`、`.codex-tmp/t08-b5b-de8-full-launch.json`、`.codex-tmp/isolated-de8-full-and-artifact-validation.json`。

同一 de8 版本全部规模前门禁也已通过原验证器：PG38/38 零 skip、28 份报告；全新十万行 SQL 请求诊断未复现旧超时且 provider/model 调用为 0（诊断不是原生备份来源证明）；认证查询 SDK1/1 零 skip、37 断言、首次 Ask HTTP 成功且无诊断回退；正式 V2 small1/1 零 skip、四根/68 资源/136 实际 provider 行完整归档与隔离恢复，11 次实际清理查询和五处秘密路径检查通过；50000 条逐条 fsync 演练完成，source bindings1659 前后一致、cleanup=true、peakRSS74080256 字节。J 与部分前置测试并行，1287384ms 仅记本地测量，不作为速度或生产 SLO 对照。原探针单元12/12、当前审核器单元21/21；只读审核器相对原 C4 仅改新探针定位，10 个 checker/main/预算/清理协议不变，Python及代码/安全双复审通过。五类静态绑定48/49/47/15/6，继承不变文件的精确字节审查，新三文件另有独立闭环。证据为固定根 `.codex-tmp/isolated-de8-prescale-validation.json`，相关原始报告均保留。

本轮 de8 正式 scale 于 `2026-11-26T03:18:58Z` 单次启动，fixture `38ce6ab58b3832a0`、project `ragcorpusf24a131557daae35ae7086c1`，最终自然四小时超时，非环境中断。原 TAP 为 tests1/pass0/fail0/cancelled1、testTimeoutFailure、14400000ms；wrapper failed/TAP_RESULT/exitCode1。真实100文档×1000当前chunk、101文档对、25共享对、四根来源闭包及完整加密备份均已完成：252资源、828000实际provider行、82表、662文件、4144384445加密字节；备份耗时3280765.5789ms仅为本机测量。源缓存全部卸载后隔离恢复在 corpus/Milvus `resource-000242` 取消，无完整恢复结果，不能记为252资源恢复通过。前后1657/de8源码与supplemental完全稳定；五个容器固定内存上限不变，运行期间观察无OOM。主agent与独立复核者均执行11项原Docker查询及额外匿名卷查询，共12项实际空结果，五处秘密路径不存在；清理通过不代表正式scale通过。原始日志、加密档案与清理证据保留在固定根 `.codex-tmp/t08-b5b-de8-scale-natural-timeout-cleanup-validation.json`、`.codex-tmp/t08-b5b-de8-scale-natural-timeout-independent-review.json`。当前定位原预算内的耗时瓶颈，未放宽四小时/RPC/owner/逐条fsync/双遍完整校验/并发边界；最终release审计仍未执行，T08-5b未关闭，T09未启动。

当前超时诊断及最小修复：已有时序探针以全新夹具 `c3b48e4473de10a5` 构造100000行SQL诊断源，并真实完成13000行Milvus/Elasticsearch封存；source/supplemental稳定、清理/原型恢复完成、owner约240241ms且原300000ms不变。它明确属于synthetic SQL诊断源，启用了CPU采样，不能代替正式混合备份来源或生产SLO。采样中物理行解析约55.86s inclusive、canonical约53.90s inclusive，两者重叠，不能相加。当前仅在原项目物理行解析中复用同次私有canonical字节，最终metadata按当前schema校验后重新编码；public摘要字段顺序、长度帧、容量/F32/逻辑ID/未知输入校验保持。新增回归实际先19项中18pass/1行为失败（重复向量字符串编码2!=1），修后19/19零skip；尚待独立复审与完整新源码门禁。曾误带tsx导致的加载失败不算红测，与测试编辑重叠的前置捕获也已作废；旧字节已从完整de8固定副本逐SHA补备份。固定副本当前仍为旧de8，未将本修复计作正式scale通过。证据：原项目 `.codex-tmp/t08-b5b-de8-native-timing-validation.json`、`.codex-tmp/t08-b5b-row-canonical-reuse-red-validation.json`、`.codex-tmp/t08-b5b-row-canonical-reuse-green-validation.json`。

历史证据沿革补充：未改动的 SDK runner 会单独覆盖 `t08-b5b-sdk-source.json`，先前31项退役清单未包含该文件，4e9轮次该独立文件的序列化字节及字节SHA未另存。其已验证的逻辑源码摘要4e9仍有旧验证记录与保留的 full 源图佐证，已生成明确标注为派生的逻辑源图，不能算作旧 SDK 原件逐字节保留；本轮 de8 的新鲜源清单则已直接捕获、原校验通过并另存 raw pin。记录 `.codex-tmp/historical-4e9-sdk-source-provenance-correction.json`；今后退役需额外包含该独立文件。

上一轮 4e9 的真实四根来源闭包和完整加密备份已完成：252 资源、828000 实际 provider 行、82 表、4144384162 加密字节；来源缓存卸载后已进入隔离恢复。最后进程心跳为 `2026-11-25T14:39:53.544268Z`，恢复日志最终 4445885 字节，无完成标记、无 TAP 终态、无 source-after；2026-11-26 主机已重启且原进程不存在。因此该轮分类为环境中断，未证实自然四小时超时，也未通过正式 scale。12 份元数据逐字节封存，663 个加密文件共 4148830047 字节原位保留并经两方全量 SHA 核验；旧夹具四容器、五卷、一网络已按不可变 ID/镜像/挂载/项目标签与卷独占前检清理，原 11 次实际 Docker 查询和额外匿名卷查询共 12 次均为空，五处秘密路径均不存在。证据：固定根 `.codex-tmp/t08-b5b-4e9-interrupted-scale-20261126/manifest.json`、`.codex-tmp/t08-b5b-4e9-interrupted-cleanup-validation.json`；原项目 `.codex-tmp/t08-b5b-4e9-interruption-review.json`。

Docker 重启阻塞的实际错误为旧零字节 IPC `engine.sock` 无法访问；仅含该端点的普通父目录已在 Desktop 退出后完整改名保留，未删除 Docker 数据或修改全局设置。首次 PowerShell 父路径核对参数不兼容已记录，随后以 .NET 路径函数和全部祖先无 reparse 检查独立补核；重启后 Engine 29.8.2 API 已恢复。无网络五秒探针验证了脱离父命令的子进程启动，尚不能替代四小时正式运行证明，也不能保证主机重启后继续。证据为原项目 `.codex-tmp/t08-b5b-docker-ipc-directory-repair-20261126.json`、`.codex-tmp/t08-b5b-local-runtime-recovery-review.json`。四小时总预算、30 秒 RPC、300 秒 owner、逐条 fsync、两遍完整校验及原并发边界不变。最终 release 审计未执行，T08-5b 尚未关闭，T09 尚未启动。以下保留历史轮次。

2026-11-25 固定副本前置门禁记录：固定根 `.codex-tmp/b5fixed` 的 1655 项源码摘要为 `4e9eec07be910e62e5ecac67fe5ddefbcd97f464b6c49e3a1151714f7f323f9b`。本版本完整五项门禁全部退出 0：完整套件 4364 项、4237 pass、127 环境 skip、零失败/取消，类型、lint、build、postbuild-tsc 均通过；严格产物检查通过平面 48 迁移逐字节对照、133 NFT 与私有数据排除。固定副本初始未复制的 dev 类型声明已由真实 Next dev 生成，无页面请求、无源码修改，精确自有进程树已停止且端口释放，随后 tsc 通过。

同一摘要的 PG 矩阵 38/38 零 skip、28 原始报告，认证查询 SDK 1/1 零 skip、37 断言且首次 Ask HTTP 成功，正式 V2 small 1/1 零 skip、68 资源/136 实际 provider 行，以及 50000 条逐条 fsync 日志演练均通过原验证器。small 的 11 次实际 Docker 清理查询和五处凭据路径检查通过。新 10 万行 PG 请求诊断未复现旧超时，但属于 SQL 诊断，不替代真实来源演练。证据汇总为固定根 `.codex-tmp/isolated-4e9-prescale-validation.json`；各原始日志及独立审查绑定均保留。

2026-11-25 已中断轮次的启动记录：曾独占运行原正式 scale，夹具 `29b7dfcc2a29e6d3`，启动后实际捕获的源码清单已核对为上述 1655/4e9 摘要。目标仍为 100 文档×1000 当前 chunk、四根/252 资源/828000 实际 provider 行；此处目标数值尚不是整轮通过结果。五个自有容器的精确 ID、固定内存上限和无 OOM 状态已记录，Postgres 使用 tmpfs、无持久卷。四小时总预算、30 秒 RPC、300 秒 owner、两遍完整校验及原并发边界保持。启动和资源证据为固定根 `.codex-tmp/t08-b5b-4e9-scale-launch.json`、`.codex-tmp/t08-b5b-4e9-scale-owned-resource-witness.json`。历史通过结果不能替代本轮门禁。

2026-11-25 固定副本验收：重试 scale 已完成真实 100000 当前行、101 组文档 seal、25 组共享 seal 和四根来源闭包，但随后全局源码一致性检查发现并行编辑，已限定停止并清理；该轮没有完整恢复或正式通过结果，也不计为自然四小时超时。实际启动摘要为 1651/acaeaa99，之后变为 1655/25593212；启动前 1651/b1c53f95 的通过证据仅保留为历史记录。停止前后原始文件已逐字节封存，五个容器、五个卷、一个网络与本轮凭据的实际清理核查通过。

2026-11-25 应用根追加修复：0ab1233e 版完整五项通过（4363 项/4236 pass/127 环境 skip，类型/lint/build/postbuild-tsc均0且源码前后相同），PG38/38 零 skip 与28报告也通过原验证器；额外产物检查发现Next推断父workspace，把server.js与48迁移放入 `.next/standalone/.codex-tmp/b5fixed/`。嵌套48迁移与源及原项目逐字节一致，原严格产物门禁仍拒绝该布局。已显式令 outputFileTracingRoot 与 turbopack.root 共用当前应用 cwd，符合现有pnpm脚本cwd=app契约；真实Next生产配置加载红测先选父根失败，修后相关30/30零skip。代码/安全/TS审查通过，配置与测试两个文件写前SHA核对、旧字节备份后已合入；原项目与副本新摘要 `4e9eec07be910e62e5ecac67fe5ddefbcd97f464b6c49e3a1151714f7f323f9b` 一致。新完整五项正在运行，随后先重新执行未改动的严格artifact_facts，核实平面48迁移、启动入口及私有数据排除，再启动耗时门禁。0ab的部分日志演练已按精确进程身份限定停止并封存，不记通过；旧full/PG43文件逐字节封存。证据：固定根 `.codex-tmp/standalone-build-root-source-revision.json`、`.codex-tmp/standalone-build-root-repair.json`、`.codex-tmp/fixed-standalone-artifact-root-diagnosis.json`、`.codex-tmp/standalone-root-pre-fix-0ab-archive/manifest.json`。

历史独立副本验收记录：`.codex-tmp/b5fixed`，1655 个源码文件，修复后摘要 `0ab1233e224f771c2b9ebef8988eb1eb2ccf9d26de8631f35c7e1d954eab6829`。初始固定版本 `25593212` 的完整套件为 4360 项/4233 pass/127 环境 skip，类型与 lint 通过；Next 编译和 133 NFT guard 通过，但 standalone runtime guard 发现 Milvus 的 logform 缺少 `@colors/colors` consumer alias。该轮构建失败已逐字节封存，不记完整通过。

本轮只修改 `scripts/standalone-runtime-dependencies.mjs` 及其测试：对已追踪包的 canonical target 精确匹配，补回所需邻接/hoisted 别名，scope 仅枚举实体一层，不补未追踪包或外部目标。真实隔离 Milvus 红测与 projectRoot symlink 红测均先失败，修复后相关 9/9 零 skip；完整代码/安全与 TypeScript 审核均无阻断项。合入原项目前校验两文件的封存基线并保存旧字节，其余源码未变；原项目与固定副本当前摘要一致。新版本完整五项门禁已重新启动；PG、查询 SDK、small、50000 日志、正式 scale 与最终 release 审计仍待本版本结果。原四小时/30 秒 RPC/300 秒 owner 预算及两遍完整校验不变。证据：固定根 `.codex-tmp/standalone-sdk-alias-source-revision.json`、`.codex-tmp/standalone-sdk-alias-repair.json`、`.codex-tmp/standalone-first-build-failure-20261125/manifest.json`。

后续 ESM 闭包修复：3919 版完整套件 4362 项/4235 pass/127 环境 skip、类型/lint 均过，构建的 Milvus runtime guard 已过，随后 Xenova 的传递 ESM Jinja index.js 缺失；该轮构建失败已另行逐字节封存。已安装 NFT 按每条边选择 require/import，原显式全局 require 条件会遮蔽混合依赖的 import 导出。生产仅改为 node 条件并添加 WHY 注释，前轮 alias 逻辑字节保持；新混合图红测和全 SDK 红测先失败，修复后相关 10/10 零 skip。全新隔离子进程清理 NODE_PATH/NODE_OPTIONS、约束所有 fileURL 在产物内、加载 18 个 require 入口和 1 个 ESM 入口，JS 网络调用为 0。代码/安全/TS 双文件审核通过，两文件已按写前 SHA 合入，原项目与副本摘要一致；0ab1233e 完整五项正在重跑，尚未正式通过。3919 版日志门禁在后续源码修订前按 PID/命令行/精确创建时间限定停止，原 journal 保留、claim/progress 字节封存，不记为通过或自然失败。固定根证据 `.codex-tmp/standalone-sdk-esm-source-revision.json`、`.codex-tmp/standalone-sdk-esm-repair.json`、`.codex-tmp/standalone-esm-build-failure-3919-20261125/manifest.json`、`.codex-tmp/journal-3919-controlled-stop.json`。

固定副本环境修复记录：首次 `pnpm test` 在 TAP 启动前因原绝对 workspace 路径触发自动依赖重建并失败；6 份原始输出已封存，该次测试数为 0。恢复工具经代码与 Python 独立复审后运行，4 项安全回归通过；57460 个文件的独立 inode/nlink 与字节、2920 个链接、39 个生成元数据/启动脚本的限定根迁移已全量独立核验。原依赖内容与链接亦全量匹配初始清单；唯一当前悬空的 zod alias 按源保留，其封存时可用性未知。pnpm 严格模式已验证，后续漂移直接失败；其唯一合法缓存变化为 `lastValidatedTimestamp`。固定根证据 `.codex-tmp/fixed-harness-dependency-review.json`、`.codex-tmp/dependency-restoration.json`、`.codex-tmp/pnpm-resolution-smoke.json`；原请求探针单元 12/12、原审计单元 21/21 通过。五类精确文件静态审核绑定为 42/43/41/11/6，聚合已独立复核；以上均不替代本版本运行门禁。

2026-11-24 C4 前置验收及被中断轮次记录：1651 文件源码摘要 `b1c53f95eb52da27ec71e7ca18022c5787e88d44fc0fbcc68ca27655f8caf717`；T08-5b 尚未关闭。

| 门禁 | 2026-11-24 历史版本结果 |
| --- | --- |
| 完整五步 | 4339 项，4212 pass、127 环境 skip；类型、lint、构建和构建后类型通过 |
| PostgreSQL | 38/38 零 skip，28 份原始报告 |
| 认证查询与 Ask/eval SDK | 1/1 零 skip、37 项断言，首次 Ask HTTP 成功；使用本地固定响应模型 |
| 正式 small 与日志 | small 1/1、11 项实际 Docker 清理核查通过；50000 条逐条持久化日志及清理通过 |
| 正式 scale | 真实 100000 当前行和四根来源已完成，完整加密备份通过（82 表/252 资源/828000 实际记录）；该轮已中断，未通过 |
| 最终 release 审计 | 待 scale 完整通过后执行；未生成通过声明 |

截至 `2026-11-24T12:38:12Z`，独立只读核对仍为同一源码。正式 scale 保持原四小时总时限、30 秒 RPC 和 300 秒 owner 预算。当前记录仅证明本地门禁进度；生产启用、物理删除均未授权。

C3 历史结论（不计入当前 C4 门禁）：最近 C3 正式 scale 完整备份成功（82 表、252 资源、828000 条实际 provider 记录，约 50 分 41 秒），隔离恢复在原四小时总时限自然取消，最终资源为 `resource-000247`（corpus/Milvus），TAP 1 项/0 pass/1 cancel/0 skip；未形成恢复完成标记。原进程全部退出，原 finally 与 11 项独立只读 Docker 查询、5 个凭据路径核对确认本轮资源清理完成。测试期间 0038、package 及 S3 准备/测试共 7 文件变化，因此 C3 的全量、PG、SDK、small、日志通过仅为历史快照证据。用户确认编辑结束时的基线摘要为 `b842ede4493322f9a0ea33133c15197a147e9e08059d531479835cb01ea4430f`（1650 文件），新全局门禁待恢复性能修订后完整重跑。当前先分离 CPU、原生 SDK 及逐条 fsync 等待；不放宽原时间/内存/批次预算。证据：`.codex-tmp/t08-b5b-recovery-production-scale-natural-timeout.json`、`.codex-tmp/t08-b5b-recovery-production-scale-natural-timeout-cleanup.json`、`.codex-tmp/t08-b5b-c4-source-editing-ended-baseline.json`。

C4 最小修订已迁入：1651 文件源码 `b1c53f95eb52da27ec71e7ca18022c5787e88d44fc0fbcc68ca27655f8caf717`。backup/dispatch 的严格复制先在原数组上限拒绝，再检查全部自有属性名数量及逐索引 data/enumerable descriptor，减少整包描述符对象分配；symbols、原型差异、祖先环、节点/深度/字节和 UTF8 规则保持。新六项正式回归先红 4 pass/2 fail，迁入后相关两组 64/64（tsx）及 34/34（原生 TS）零 skip，通过 package 原 `test → test:backup → test:backup-v2` 链纳入完整测试。独立 TS 复核 76 个实际 imports 边界通过；候选中 `unknown` 数组 push 的类型错误已用局部 `unknown[]` 输出修正。虚拟全恢复 CPU 三轮交替对照显示 document/M 718→626ms、corpus/M 22765→19219ms，ES 78→78/10000→10109ms，不能据此声称 ES 或原生墙钟提速。证据 `.codex-tmp/t08-b5b-c4-copy-compare-evidence.json`、`.codex-tmp/t08-b5b-c4-copy-production-targeted-green.log`、`.codex-tmp/t08-b5b-c4-copy-production-native-ts-green.log`。完整五步门禁已在原冻结入口同源通过：4339 项/4212 pass/127 环境 skip/0 fail/cancel，类型/lint/build/postbuild 全部退出0，1651 文件前后一致且 next-env 保持。48 迁移、133 NFT、private/operator/raw0 及64 operator 模块隔离通过；五组复核绑定 code31/TS32/security30/Python11/DB6 已由原检查函数验证。新版本 PG38/38（28 报告）、认证 query SDK1/1（37 断言、首次 Ask HTTP成功）已同源通过。正式 small1/1 零skip（四根/68资源/136条实际provider记录）及11项实际独立清理核查通过，备份47310ms、恢复208509ms、peakRSS430325760B；源码绑定50000条逐条fsync及完整inspect/iterate、清理已通过（1653绑定，elapsed1038365ms、peakRSS68325376B）。日志期间与PG/SDK有重叠，不将其耗时作为提速对比。全部原前置验证器与当前产物再次核对通过，见 `.codex-tmp/t08-b5b-c4-copy-production-prescale-check.json`。原正式 scale于2026-11-24T10:03:32Z启动，wrapperPID180、driverNode9504、testNode16420，精确创建时间见 `.codex-tmp/t08-b5b-c4-copy-production-scale-owned-process-tree.json`；数据、原四小时/RPC30秒/owner300秒预算保持。本轮真实来源构造已完成：100000当前行、101document对/25shared对、四根（1active/3retained），七片复用与两轮完整重建通过；1651源码仍等于已通过全部门禁的b1c53f95，五容器运行且无OOM，见 `.codex-tmp/t08-b5b-c4-copy-production-full-source-ready-check.json`。原完整加密备份已实际通过：82表/252资源/828000条记录，3153774ms，明文4143555054B/密文4144385975B/662文件，完整标记存在；证据 `.codex-tmp/t08-b5b-c4-copy-production-scale-backup-complete.json`。原流程继续源缓存释放与隔离恢复，完整恢复和最终release审计尚未通过。

新鲜目标原生计时已完成：document1000/corpus13000 各 M/ES，真实默认准入、两遍记录、163 个 plan/ACK、334 次逐条 journal append、完整 Strong4×32/PIT32 回读及全部关闭保持；四组墙钟 10.99/1.51/86.51/20.03 秒，corpus/M 点读阶段 61.38 秒。M query 的并发累计 232.05 秒不能加为墙钟；日志 append 累计 9.54 秒包含加密与落盘，不能当作独立 fsync 计时。该诊断来源为生产工厂合成记录，不包含真实源 SDK、归档准入、PG 恢复，明确 `formalScaleAccepted=false`、`genuineSourceArchiveAcceptance=false`。原四容器 teardown 和父任务 7 项实际只读查询核对通过，凭据路径消失，29 绑定稳定；它不能冒充正式五容器 11 查询。原生报告 `.codex-tmp/t08-b5b-c4-native-wait-26caac8400189d18.json`，独立审查 `.codex-tmp/t08-b5b-c4-native-wait-baseline-independent-review.json`。

0038 当前修正保留；旧 PG request 探针的 54 依赖包含它，已用新夹具真实重做 100 文档/100000 行 request/claim/prepare，约 6.75/6.77/6.76 秒、原 30 秒预算内 ACK，48 迁移及清理通过。新报告 `.codex-tmp/t08-b5b-scale-request-probe-51367b8f80673f15.json` 经原检查函数及父任务复核通过；旧 08c03 不改绑。新审计副本 `.codex-tmp/t08-b5b-c4-release-audit.py` 仅显式替换这一报告 basename，10 个检查函数逐字不变，21/21 测试；最终审计仍未执行。C3 所有实际固定输出含 `final-full.log` 和核心源码均已逐字节复制归档（40 文件），见 `.codex-tmp/t08-b5b-c3-before-c4-archive.json`。现有生产迁移账本谱系未知，须在 T15 上线预检核实，不能凭本地新库验收宣称原环境可直接升级。

本片继续既定的 RAG 商用化计划，前置 T08-5a 的验收证据保持不变。[实现契约](../plans/2026-11-20-rag-corpus-backup-v2.md)要求混合 document/shared 资源、逐段认证密文、只读来源凭据及新隔离目标。上一轮1649源码快照c47b6dda的五步门禁、PG38、认证查询SDK37项断言、正式small及50000条逐条fsync基准均已同源通过。正式scale在原RPC30秒、owner/lease300秒预算下完成100份真实文档、初始八分片、增量和两轮重建，形成四根、252资源；备份阶段发现32行串行Strong扫描的性能机会，以及验收取消信号未传入备份的问题。该轮由根任务受控停止本轮owned Milvus，让原JS走正常失败/排空/finally，明确记为人为中止、未通过，不能归为自然provider故障或已实测四小时超时。三个原进程均退出，11项独立只读残留核对通过；旧31份证据按原SHA归档至 `.codex-tmp/t08-b5b-before-query-wave-evidence-archive.json`。有界query wave与取消接入已完成正式迁入及独立复核；新一轮同源scale因原四小时总时限自然超时，本片仍未完成，当前优先修复恢复性能。

已归档的C30快照为1649文件 `c30a0a3e7cf53a6f9d14cb15b42025968a6e1544774d1b2bed221db45118d359`，相对上一版仅变更两个provider实现、provider行为测试及两个SDK工作流文件。正式provider测试33/33、夹具测试22/22均零skip/cancel；代码/安全与独立TS复核批准，迟到诊断取消竞态已先红后绿关闭。原32行批次、共享四个RPC槽、每响应32MiB、RPC30秒及四小时预算保持；每资源结果缓冲提高为最多四批128行，本轮记录peakRSS为856776704B，整体规模性能门禁仍未通过。取消接入覆盖fixture-ready后的备份、恢复和诊断，未在此变更前置source构造的全局取消。新的完整五步门禁已通过：4302项/4175pass/127环境skip/0fail/cancel，类型/lint/build/postbuild均0，源码前后稳定且next-env保持；产物48迁移/133NFT及private/operator/raw排除检查通过。PG38/38及28报告与全量源码相同，恢复检查通过；认证查询SDK1/1、37断言及首次Ask HTTP与清理均同源通过。正式small1/1零skip同源通过，四根/68资源/136条实际provider记录及11项独立清理检查通过；50000条逐条fsync、完整inspect/iterate及清理已同源通过（1833373ms、peakRSS59101184B）。所有前置源映射相等、五组复核通过且原进程均退出；正式scale因原四小时总时限自然超时，最终规模门禁未通过，release审计尚未执行。独立复核见 `.codex-tmp/t08-b5b-query-wave-production-reviews.json`。

C30正式scale已完成100份真实文档来源、初始八片、七片复用增量及两轮完整重建，原预算下形成4根/101document pairs/25shared pairs/252资源与100000当前块。完整加密备份现已完成：82表、252资源、828000条实际provider记录，nativeCoverageVerified=true；耗时2914501.236ms，明文4143554518B、密文4144385439B、662文件。源端缓存卸载已完成；隔离恢复在原14400000ms总时限自然超时，最后资源为Milvus corpus `resource-000229`，正式TAP为1项/0pass/1cancel/0skip。源码及补充源码前后一致，三个原进程已退出，原finally清理及11项独立只读残留检查通过；该备份阶段通过不能代替完整恢复。新性能修复和完整同源门禁仍待完成。原始报告为 `.codex-tmp/t08-backup-v2-sdk-71658eb21271a9f1.json`。

本轮自然超时及清理见 `.codex-tmp/t08-b5b-scale-natural-timeout.json`、`.codex-tmp/t08-b5b-scale-timeout-cleanup.json`；29份本轮门禁与四个源码基线副本按原SHA记录在 `.codex-tmp/t08-b5b-before-recovery-perf-evidence-archive.json`。静态核对确认Milvus archive记录在首次exactRecord、组装writeBatch、第二遍records replay各完整decode一次（3N），每次还执行native→archive roundtrip和corpus physical校验；私有解码复用与两遍digest钉住已完成正式红绿迁入，新增写批四项边界已通过定向测试与独立复核，新的完整同源门禁正在运行。所有原生数据、F32、隔离身份和完整回读要求保持。

历史 C3 验收源码为1649文件 `c3b39b56f2a68e81f130d412baa3a1bfcb38eb52dfd60ab29ff0fc8f6aed2cf0`，相对C30仅改 `rag-backup-restore-provider-v2.mjs`（`71f96a9a…`）及其独立测试（`0ca69a32…`）。原9790B测试逐字节保留；正式58/58零fail/cancel/skip，语法及目标lint均0，代码/安全与独立TS复核批准。首遍严格解码后的私有native payload只保留于当前batch，首遍hash在SDK访问前固定；完整第二遍仍strict copy并逐行匹配首遍hash，保留第二遍顺序和原verificationDigest。写批最多256行，同时限制归档JSON UTF8总和1MiB、native DATA数组20万节点和native JSON视图8MiB；Milvus计入1024B包络预留，ES按bulk NDJSON项计量。batch及一条lookahead会改变暂存量，实际RSS须由新原生演练确认。每次实际mutation仍逐条持久化plan→串行SDK→持久化ACK，掉ACK/部分确认/取消不重试；原point4×32、PIT32串行、wire四槽/响应32MiB/20万节点、RPC30秒及四小时总时限保持。

新正式实现与归档C30的512×768离线对照各provider三次交替采样：Milvus CPU中位1375→766ms，ES422→375ms；各自写批16→3（190/190/132），摘要和两遍完整读取相同。该计时包含新增JSON/node计量，但不测真实fsync、网络、原生RSS或四小时全流程；不能沿用早先scratch ES约31%的结果代替当前约11%的观察。证据为 `.codex-tmp/t08-b5b-recovery-actual-benchmark-evidence.json`，独立复核与三类mutation见 `.codex-tmp/t08-b5b-recovery-production-ts-review.json`、`.codex-tmp/t08-b5b-recovery-perf-code-review-production.json`。新源码已通过完整五步：4315项/4188pass/127环境skip/0fail/cancel，类型、lint、生产构建、构建后类型均0，源码前后C3相同且next-env保持。独立产物核验48迁移/133NFT/63operator及private/operator/raw排除均通过；PG38/38零skip和28原始报告同源通过；认证查询SDK1/1、37断言、首次Ask HTTP及owned清理同源通过。该查询夹具明确使用SQL准备seal，只验证认证和查询接入，不替代genuine native备份来源或质量/延迟SLO。新正式small已同源通过1/1零skip：4根/68资源/136实际provider行，备份51053ms、恢复246893ms、峰值RSS436097024B；原始报告301b8ca40ebff026及wrapper通过，根代理另用原check_formal完成11项实际Docker查询与5个凭据路径不存在核对。50000条来源绑定日志已完整通过：1651项绑定（1649源码加原2项辅助）、append1804955ms、inspect3289ms、iterate2841ms、峰值RSS58650624B，运行前后源码一致且日志清理完成。原验证器汇总核对通过见 `.codex-tmp/t08-b5b-recovery-production-prescale-check.json`。首轮C3正式scale按原入口启动（PID17416，2026-11-23T13:43:10Z），100000当前行/4根/252资源/828000provider行及原预算不变；该轮后因桌面更新/系统重启中断，未进入归档，不能计为通过。旧非绑定journal-benchmark.json不计作本轮门禁。

C3首次五步运行在全量步骤遇到原有runtime-module-import.test.mjs的tsx子进程20000ms超时，仅完成3080项（2953pass/1fail/126skip，0cancel），源码前后一致；原20000ms隔离重测3/3零fail/cancel/skip，未改该用例或业务源码，随后相同C3源码已重新通过全部五步门禁。失败全部输出保存于 `.codex-tmp/t08-b5b-recovery-runtime-import-timeout-evidence-archive.json`。另如实记录归档遗漏：先前只匹配final-gates，C30旧full原始日志及runner专用source/process/stage文件被本次运行覆盖，旧汇总仍在原29文件清单，其他5份旧步骤产物已另存 `.codex-tmp/t08-b5b-before-recovery-perf-extra-full-archive.json`；缺失原始文件不补造，不作为可再次独立核验的完整旧门禁证据。当前C3须取得全新完整输出。

首轮C3规模已完成100份真实文档和初始八分片，推进到shared-incremental-shard-0；中途1649源码再次与全量/PG/查询/small/日志快照相同。2026-11-24确认桌面更新及系统重启（OS boot03:41:33Z），原进程均退出，最后心跳停于前日14:54:11Z，原始Node最终计数不可用；这是环境中断，不记为自然四小时超时或原生测试通过。Docker初次尚未启动，inspect失败不能证明资源不存在；恢复Docker后核实原4容器均停止/exit255/无OOM，按原ID、镜像、标签、bind和卷拥有权清理，PG在重启后已按精确测试名不存在，test tmpfs来源不能继续。清理完成10项Docker残留查询、5项显式卷核对和5凭据路径核对；原PG ID未持久化，故不冒充正式11查询证明。五份原输出按原SHA及mtime归档，原始running状态不改写，见 `.codex-tmp/t08-b5b-reboot-interruption.json`、`.codex-tmp/t08-b5b-reboot-interruption-cleanup.json`、`.codex-tmp/t08-b5b-reboot-interrupted-evidence-archive.json`。当前源码C3不变，原验证器已在重启后复核全部此前证据通过（含small正式11清理），见 `.codex-tmp/t08-b5b-recovery-production-reboot-prescale-check.json`。全新正式scale按原入口再次启动，PID16364/2026-11-24T03:54:56Z，fixture a12a454823688d89；原100000当前行、4根、252资源、828000原生provider行及时间预算不变。该轮已完成100份真实文档、初始八片、七片复用增量及两次完整重建；实际100000当前行、101 document对、25 shared对、四根（1 active/3 retained）及1649源码C3一致性在06:10:09Z再次核对通过，见 `.codex-tmp/t08-b5b-recovery-production-reboot-source-ready-check.json`。该轮完整加密归档已经返回成功：两后端nativeCoverageVerified、82表/252资源/828000实际行，明文4143554091B、密文4144385012B/662文件，耗时3040534ms（约50分41秒）；来源cache在完整归档及pin结算后释放。该次隔离恢复最终在原四小时截止自然取消，具体结果与清理核查见本文开头；完整恢复与最终 release 审计仍未通过。

## 上一源码的验收状态（归档）

以下仅指 1649 文件快照 `c47b6dda80d7ad2e63495842d7aff65e9c4dbae7cf8a103d0c18531610750a9d`。后文保留的旧失败、诊断及旧版本通过结果均不能替代本表。

| 门禁 | 当前结果 | 证据 |
| --- | --- | --- |
| 全量测试 | 4280 项：4153 pass、127 环境 skip、0 fail/cancel | `.codex-tmp/t08-b5b-before-query-wave-final-gates.json` |
| 类型、lint、生产构建、构建后类型 | 全部退出 0；133 NFT，private references/raw source 均为 0 | 同上 |
| 真实 PostgreSQL | 38/38、零 skip；28 份原始报告通过 | `.codex-tmp/t08-b5b-before-query-wave-postgres-matrix.json` |
| 认证查询 SDK | 1/1、零 skip；37 项断言；首次 Ask HTTP 成功 | `.codex-tmp/t08-b5b-before-query-wave-auth-sdk-final.json` |
| 正式 small 备份恢复 | 1/1、零 skip；4 根、68 资源、136 条实际 provider 记录；11 项清理核对通过 | `.codex-tmp/t08-b5b-before-query-wave-v2-sdk-small-final.json` |
| 日志持久化基准 | 50000 条逐条 fsync，完整 inspect/iterate 通过；运行前后源码一致，临时日志已清理 | `.codex-tmp/t08-b5b-before-query-wave-journal-benchmark-bound.json` |
| 正式 scale 备份恢复 | 人为受控中止、未通过；四根/252资源来源构造完成，完整归档与恢复未完成 | `.codex-tmp/t08-b5b-before-query-wave-v2-sdk-scale-final.json` |
| 最终同源审计 | 未执行；该轮正式 scale 未通过 | `.codex-tmp/t08-b5b-release-audit.py` |

规模验收要求 100 份真实文档、100000 当前块、4 根、252 资源及 828000 条实际 provider 记录，全部真实写入与回读；原 RPC 30 秒、owner/lease 300 秒预算保持。该备份恢复门禁不等于 AC-08 的并发查询负载验收，生产激活和物理删除未授权。

已落地独立 archive-v2、recovery journal-v2、历史资源计划及 expected 流、实际 native reader/quarantine restorer、专用只读凭据和 C42 expectedBackupReaders、备份/恢复编排和显式格式 router。document-v1 默认路径及其共享覆盖拒绝保持；旧47迁移字节不变，本轮追加0048快照manifest缓存性能修订。

2026-11-22 SQL性能修订后的第一版同版五步门禁通过：全量 4216 项（4089 pass、127 个环境 skip、0 fail/cancel），无增量 tsc、lint、生产 build、构建后 tsc 均退出 0；lint 保留既有 56 warnings。1642 文件的运行前后源码映射相等；快照摘要 `19036bd424eade50e04330112ca75bd725c0b237e6557c07dceb1e1f828ec2e5`。证据 `.codex-tmp/t08-b5b-schema48-before-readback-final-gates.json`。该证据不覆盖下述后续批处理修订及S3变更。

该历史schema48快照的真实 PG 矩阵 38/38、零 skip，28 份报告全部 passed 且容器/凭据清理；恢复保持 78 受保护函数、9 类隔离角色和 18 张非空私表，0047 校验值保持。旧认证八分片查询 SDK 1/1、零 skip，临时栈/卷/凭据清理，覆盖原查询/Ask/search/eval 兼容；两组源码均与五步门禁一致。证据 `.codex-tmp/t08-b5b-schema48-before-readback-postgres-matrix.json`、`.codex-tmp/t08-b5b-schema48-before-readback-auth-sdk-final.json`。局部红绿与各审查组有交集，不相加作测试总数。

目前已复现并修复或在修的边界包括：未注册入根的 completed shared operation 必须拒绝；manifest 在释放 pin 前独占持久化；dump/close/取消失败不发布成功标记；目标凭据全部在首个 writer 构造前验证；TSX 与 native TS namespace 解包一致；源 descriptor 必须满足恢复端同一支持集；目标 ES 适用模板、自动 alias/pipeline 在创建/首批写入前检查。最终以同版测试及独立复核结果更新此记录。

2026-11-22 补齐完整原生目录 admission：Milvus 使用专用 `Collection:*:default:IndexDetail` 元数据授权，ES 仅对同一 cluster-state 中 UUID/成员关系完整匹配的两个引擎观测 stream 作例外。备份读取前及 prepare 前重复核对全部名称/ID；receipt 与归档物理计划精确绑定。非空权限语义更新为 `corpus-backup/readers/v2`，原 query 权限保持。空计划在备份 dump 前拒绝，已认证空计划归档在打开恢复目标前拒绝。状态机夹具已经过默认 reader/restorer，7/7；独立原生目录/权限复核 24/24、安全复核 31/31，均无 fail/skip/cancel。

旧 50,000 条恢复日志事件的真实逐条 fsync 基准已完成：append 2,378,069ms，inspect 4,840ms，iterate 4,447ms，峰值 RSS 53,194,752 bytes，日志 13,414,447 bytes；本基准生成的资源清理已验证。证据 `.codex-tmp/t08-b5b-journal-benchmark.json`。独立复审指出该旧报告缺少运行前后源码绑定，因此最终验收会重跑新的 `t08-b5b-journal-benchmark-bound.json`；不事后补写旧报告，也不把它代替物理 SDK 规模验收。

schema48 正式 small 门禁已完整通过：真实 document 配对封印、初始八片、七复用增量及两次完整重建，共四根、9 document 对、25 shared 对、68 资源/136 provider 行。归档明文 1,896,946 bytes、密文 2,242,123 bytes；备份 40,940ms、恢复 204,191ms、峰值 RSS 429,768,704 bytes。全部资源使用新身份/隔离 marker 且完整实际回读，5 容器健康、无 OOM；wrapper 确认1642文件及脚本前后相等，owned容器/卷/网络和凭据全部清理。证据 `.codex-tmp/t08-b5b-schema48-before-readback-v2-sdk-small-final.json`、`t08-backup-v2-sdk-4441a4bc50f3d25c.json`。之前schema47结果与诊断probe仅保留历史，不替代本轮门禁。

首次正式规模演练失败：100 份各 1000 块的文档已完成真实构造，但 `rag_request_corpus_build` 在初始共享根前返回 `CORPUS_BUILD_UNKNOWN`，尚未进入归档；该次原始 SQLSTATE 未保留。后续纯 PG 诊断复现原生 57014/statement timeout，0048 修复及实测见下文；30 秒预算保持。临时 PG、原生栈与凭据已清理。证据 `.codex-tmp/t08-backup-v2-sdk-022cfadeff702512.json`。

首次规模运行期间另检测到 S3 并行编辑（package.json、plan-s3-sync 与 s3-connector 共五文件），wrapper 按约拒绝同版本验收。首次全量/PG/query/small通过属于先前1636文件快照；用户已确认暂停S3，当前1642文件/schema48快照已重跑五步门禁、PG38、查询SDK和small并通过。完整规模仍要求当前 100000 行、101 document 对、25 shared 对、252 资源/828000 provider 行及真实字节、RSS、耗时；当前不关闭该门禁。

schema48 第二次正式规模演练在同一1642文件快照下失败：完成100份各1000块的真实文档后，停在 `shared-initial-full-shard-0`，返回 `CORPUS_SEAL_UNKNOWN`，未进入备份。原生测试耗时约2035秒；五个容器检查时均运行、无OOM，临时PG、原生栈及凭据清理通过。该错误未保留内部失败阶段，尚不能认定为初始feed扫描租约到期或物理阶段300秒上限；后续通过独立PG feed诊断区分，不放宽预算。证据 `.codex-tmp/t08-b5b-schema48-before-readback-v2-sdk-scale-final.json`、`t08-backup-v2-sdk-1824fd1a0860b7aa.json`、`corpus-trusted-stack-7f20b9933f9b9d911bb35eb1.json`。

0048 已通过独立代码/TypeScript/数据库/安全复核。真实47→48升级用例验证完整snapshot/摘要、OID/owner/函数属性、ACL grantor/grant option链、不同文档3/7块缓存刷新、原始SHA与manifest形状/数量/首尾descriptor拒绝、±Inf/NaN明确命中有限值检查、`-0`合法及重复迁移幂等，1/1零跳过；两份报告源码55项一致且容器/凭据已清理（`d38930c01336c5fc`、独立DB复跑`897250cae4a740a2`）。readiness已绑定0048及实际文件checksum，10/10通过。

100×1000真实PG诊断保持30000ms预算，SQL计数确认100 active heads/100 assets/100000 current chunks；协议SQL seal、provider/model calls均0。实测如下，正式原生SDK规模门禁继续单独执行。

| 版本 | request | claim | prepare |
| --- | --- | --- | --- |
| 0047 基线 | 30008ms，原生57014/外层UNKNOWN，原request未落盘 | 未运行 | 未运行 |
| 0048 缓存 | 6752ms，acknowledged | 6505ms，acknowledged | 6604ms，acknowledged |

两次诊断 source hashes前后稳定、临时PG及凭据清理；见 `.codex-tmp/t08-b5b-scale-request-probe-8471b6c403f4e566.json`、`08c03aea053b5abe.json`。当前1642文件/schema48的五步门禁、PG38/28报告和查询SDK已通过；正式small也已同源通过；scale、源码绑定日志基准和最终审计仍待完成。

同版独立 PG feed 诊断已完成：100 active heads、100 assets、100000 current chunks；初始续租一次300秒后，使用真正 expected-index 与 physical-row 校验完整消费首片13000行/204页，总耗时32546ms，其中原生feed SQL累计7716ms、整个store读取累计10726ms、行消费校验累计21758ms。无原生错误，源码1642项及诊断脚本前后稳定，容器/凭据清理通过。它未复现扫描租约到期，不能替代真实C42双provider诊断或正式规模验收。证据 `.codex-tmp/t08-b5b-scale-feed-probe-8f0a9c8b66ec5c4f.json`。

独立单片真实C42诊断进一步确认物理阶段总时限失败：`owner.execute` 在300364ms命中原内部固定timeout，Milvus已ACK10373行、255条命令，Elasticsearch尚未开始；service返回后的瞬时观察显示build lease未过期，不能把它误判为租约到期或重发原请求。所有内层work排空、原型恢复及五容器/凭据清理通过。该诊断明确使用synthetic SQL文档seal，仅共享分片是真实SDK；期间七个S3文件变化，sourceStable:false，因此不作正式同版验收。证据 `.codex-tmp/t08-b5b-scale-seal-probe-47cac5aaef29e4c5.json`。

批处理修订已落 `corpus-provider-dispatch-runtime.ts`：暂存同时限制64行及1MiB JSON，完整provider wire测量移到flush；超限时仅拆分尚未发出的连续行，每次实际dispatch保留完整测量、持久化begin、一次性permit及ACK。未知写入立即停止，不重发后缀；30秒RPC和300秒lease/owner预算保持。原实现64小行批次测量访问2144行，候选128行；原红测1fail/2pass，真实代码运行时15/15、物理行/适配器/manifest等36/36通过，类型及lint通过；真实文件独立代码/TS/安全复核均批准。

修订后单片诊断仍失败：本次1647文件快照及脚本前后稳定，全部Milvus13000行/411条命令确认、writer drainage和实际回读完成，但Elasticsearch确认4736行后仍在300123ms触发同一owner总时限。五容器健康、全部内层work排空/原型恢复、容器及凭据清理通过。进展超过旧基线，但尚未满足同一预算；下一步按原生方法、owner校验和CPU分段计时定位剩余开销。证据 `.codex-tmp/t08-b5b-scale-seal-probe-b56a9a7c38f59f4c.json`。零原生调用的1000行纯CPU微基准仅辅助定位：Milvus约2593ms、ES约1998ms，不能代替真实物理验收。

细分计时诊断同版稳定且清理通过：原owner时限仍在300002ms触发，owner窗口进程CPU104140ms；345次Milvus Query全部ACK，原生方法累计128897ms，整个Milvus实际回读跨度150801ms。最大其他原生方法listGrants2578次累计6903ms，支持优先优化串行只读回读等待。该次启用CPU采样，原生方法统计可能嵌套重叠，不把各项之和当总时间，也不作正式吞吐验收。证据 `.codex-tmp/t08-b5b-scale-seal-timing-probe-90716400c52c5acc.json`；后续方案保持Strong、每组64行/1MiB、前后count/schema和逐批owner检查，以最多四组一波执行，只在实际Query与owner校验全部排空后返回；ES/PIT保持原逻辑。该方案随后完成27项真实模块测试及独立代码、类型和安全复核；下述真实封存复测仍不替代正式规模门禁。

另通过零原生调用红测发现并修复Milvus角色清单覆盖缺口：重复admin可以填满旧数量检查并漏掉public grants校验。现在先验证完整且唯一的角色集合与全部users映射，再进入原串行grant读取；显式拒绝缺失用户数组，不改变权限或响应预算。原红测1pass/2fail，真实主测试9项及三项重复scratch全部通过，安全独立追加八项负例也通过；代码/TS/安全均批准真实补丁。第三项红测仅增加“完整预检先于读取”的顺序要求，不是第二个权限绕过。完整新源码验收仍待执行。

未连接生产、未发布、未提交或推送。恢复目标保持 owner-only PG 和隔离 native namespace，原 root/seal/registry 仅作历史，生产激活、重绑及删除另受后续门禁。


有界 Strong 回读修订后的真实单片诊断已通过：同一100000行SQL来源、首片13000行在Milvus与Elasticsearch均完成封存，owner窗口297792ms，仍使用原300000ms总预算；Milvus345次Query的实际回读跨度降至36470ms。1647项源码及补充脚本前后稳定，五容器健康，全部真实work排空、原型恢复、栈和凭据清理通过。证据 `.codex-tmp/t08-b5b-scale-seal-timing-probe-3bdb50adccb6233d.json`。仅有约2208ms余量，不能据此承诺正式规模恢复通过。

为增加预算余量，R3将重复的plan/embedding校验移到每个prepared-feed页边界：初始、每页及最终freshness页仍完整解析plan、layout和五项embedding字段；显式摘要变化仍返回SOURCE_CHANGED。物理行继续使用现有绑定工厂进行逐行内容、metadata、F32和摘要校验。provider适配器仅在模块内部复用已复制、深冻结且完整验证的command，公开输入验证、实际wire字节相等、权限与一次性permit均保留，无跨命令授权缓存。

R3真实模块回归99/99通过、零跳过；runtime24项覆盖第二页及最终页的plan/embedding漂移、八个非空分片与双provider行/manifest对照及SOURCE_CHANGED兼容；adapter12项含18组insert字节对照、9组ES正文摘要及非法公开输入前置拒绝。独立代码、TypeScript、安全复核均批准，tsc和目标lint退出0；安全追加五项边界通过。无原生调用的measure微基准约2062ms降至1425ms，仅用于证明CPU开销减少。当前源码摘要 `66191440abdf8148f17354ea2243e915a5533389961ca70ce814eca480811d6b`，真实13k性能余量复测随后通过（结果如下）；新的全量/PG/查询/small/scale、绑定50000次fsync和最终审计仍待完成。

R3真实13k双provider复测通过：owner窗口243014ms，比上一版减少54779ms（约18.4%），原300000ms预算剩余56986ms。Milvus13000行/411条命令、ES13000行/207条命令均completed，实际Strong/PIT回读全部确认；1647项源码与脚本前后稳定，五容器均健康无OOM、原型恢复及容器/凭据清理通过。证据 `.codex-tmp/t08-b5b-scale-seal-timing-probe-4c3a6ff4991e1625.json`。此为诊断性能验收，正式混合归档、隔离恢复及完整规模门禁尚待完成。

R3当前快照的五步门禁已通过：全量4263项，4136pass、127环境skip、0fail/cancel；无增量tsc、lint、生产build、构建后tsc全部退出0。1647源码前后相等，next-env保持；133份NFT、privateReferences=0、standaloneRaw=0，原生SDK闭包2153项。证据 `.codex-tmp/t08-b5b-final-gates.json`。真实PG、查询SDK、正式small/scale、绑定fsync及最终审计尚待完成。

当前66191440快照的真实PG矩阵38/38、零跳过，28份原生演练报告全部passed；认证八分片查询SDK1/1、零跳过，37项断言通过且临时栈、卷及凭据清理。两组完整源码映射与本轮五步门禁相同。证据 `.codex-tmp/t08-b5b-postgres-matrix.json`、`.codex-tmp/t08-b5b-auth-sdk-final.json`。正式混合备份small正在执行，scale、绑定fsync和最终审计仍待完成。

当前66191440正式small验收1/1通过、零跳过：4roots、9document pairs、25shared pairs、68resources、136actual provider rows，备份与完整隔离恢复均验证双后端实际内容；总耗时520秒，源码及补充脚本前后稳定；所有本轮容器、卷、网络和临时凭据清理通过。证据 `.codex-tmp/t08-b5b-v2-sdk-small-final.json`、`.codex-tmp/t08-backup-v2-sdk-65b45711b633d8e1.json`。正式100000 current rows/252resources/828000 actual provider rows规模验收接续执行；绑定50000次fsync及最终审计尚待完成。

正式scale已完成100份文档各1000行的真实来源构造，并通过此前失败的initial-full shard0（13000行），进入shard1。当前证据 `.codex-tmp/t08-backup-v2-sdk-ff6f21977dd2a8a7.json` 尚在运行；该里程碑只确认原失败点已通过，不关闭剩余共享根、备份与恢复规模门禁。用户已确认全部S3编辑结束，最终仍核对源码映射。

本轮正式scale最终失败：100份真实文档×1000构造完成，initial-full shard0–4封存成功，第六片shard5返回CORPUS_SEAL_UNKNOWN；总3656秒。1647源码与补充脚本前后稳定，五容器运行且无OOM；原栈/容器/卷/网络及凭据通过11条独立只读查询确认清理，证据 `.codex-tmp/t08-b5b-scale-shard5-failure-cleanup.json`。错误栈落在service对非CorpusTrustedSealError的最终转换处，尚未进入commitPhase，现有报告不足以断言仍是owner超时；已排除累计一小时API token和跨片owner定时器，不重发未知写入。先补充连续分片诊断以捕获内部封闭错误码/原生阶段，再按实际根因修复与重新验收，规模门禁保持未通过。

连续八片SQL来源诊断已通过：真实共享100000行、8个sealed分片，排空后的16条provider operation均completed且sequence=ack、行数按13k/12k匹配。各owner窗口259433/246536/245180/246245/234494/235210/235243/234664ms，原300000ms保持。1647源码及补充脚本前后稳定，五容器均运行且无OOM，原型/容器/凭据清理通过且诊断进程退出；约2495秒。证据 `.codex-tmp/t08-b5b-multishard-seal-probe-9be6c49b93f0ee65.json`，脚本独立代码/TS/安全均41/41批准。该诊断明确使用synthetic SQL文档seal、六值向量，未包含正式100对原生文档资源，不能排除正式负载差异或替代scale门禁。正式shard5失败仍未知；继续新增scratch wrapper保持原正式100×1000与七值含-0数据/全部校验，仅在进程内SHA绑定的fixture调用点采集初始8片并严格提前停止，原生产及已验文件不改。

2026-11-22继续时，审批/复核服务已恢复；补齐pre-entry实际hook门禁，新增deferred post-native drain与final16ACK→restore→privateStop时序回归，并修正raw sandbox受控Stop应为failed、独立stack四组service/ID绑定。当前实现461ce724...、测试e79914cd...，完整23/23、syntax与显式eslint --no-ignore通过；代码/安全仅批准实现，TypeScript复核批准测试，精确进程删除await的变异被新测试拦住。证据 `.codex-tmp/t08-b5b-native-document-initial-reviews.json`。

随后发现六处并行S3准备/测试变更：package仅test:s3-preparation脚本变化，运行时/开发依赖字段与7934基线一致；静态依赖核对确认不进入固定fixture文本资产与C42路径。保留全部改动，本诊断单独绑定1648项源码摘要45f68b9277149d4c16fa27fbb36ff679e8cad20f5a82bec98640e5de3537da46；旧全量4263/PG38/query/small只属于6619历史快照，最终完整门禁仍须重跑，不更新或放宽验收Oracle。当前原生文档初始8片诊断已启动，报告 `.codex-tmp/t08-b5b-native-document-initial-probe-1a7827e5fe08f0e1.json`；100×1000正式夹具数据、七值含-0及实际SDK回读保持，尚未得出诊断结论。


真实100文档×1000行诊断已复现正式规模的第六片失败：owner.execute在300035ms触发固定总时限，Milvus12000行全部确认，Elasticsearch6336行确认后进入UNKNOWN（序列101/ACK100）；前五片共64000行完成封存。实际内层work排空后租约仍余279132ms，因此该次失败由owner总时限触发。首片/第六片Milvus写入RPC累计仅3371/5160ms，但写入跨度101.5/161.0秒；owner窗口CPU119.0/103.2秒，续租SQL累计19.3/38.0秒，后续优先定位重复验证和数据处理开销。源码1648项及诊断脚本前后稳定，进程已退出，11项独立只读Docker及凭据清理审计全部通过。证据 `.codex-tmp/t08-b5b-native-document-initial-probe-1a7827e5fe08f0e1.json`、`.codex-tmp/t08-b5b-native-document-initial-attempt1-cleanup.json`。该诊断失败，仍不计作正式验收；RPC30秒、owner/lease300秒保持。


重复行校验修订已实现：模块私有WeakSet仅记完整校验并深冻结的parse输出，省略metadata schema且同一对象身份时才复用；任何clone/Proxy/伪造冻结输入仍完整校验，显式schema每次重验。完整64行拆32的Milvus路径原每行约13次完整parse，本修订可省7次重复parse，复制边界保留约6次完整parse；owner、source freshness、plan、manifest、命令绑定、permit及ACK/RBAC均保留。新增3项TDD先红（2fail/1pass）后绿，相关6suite98/98零skip，tsc和lint0；独立code34/34、TS18/18及两项进程内mutation、安全54/54及跨scope对抗检查均通过。1000行同一identity重复parse的零原生CPU对比2791→654ms仅为辅助证据，不能代表真实封存吞吐。已启动修订后全量五步门禁及源码绑定50000条逐条fsync基准，正式small/scale仍待验收。证据 `.codex-tmp/t08-b5b-row-reuse-reviews.json`。


修订后首轮全量在standalone追踪组停止：合成Turbopack编译在原60000ms预算内未完成，401项已运行（392pass/1fail/8环境skip），后续组未运行，不记作完整回归通过；源码前后稳定。保持源码和预算不变的单独复测1/1通过，实际编译46617ms，所有私有canary均未追踪，正向对照与schema资产追踪保留。失败6份证据按原hash归档至 `.codex-tmp/t08-b5b-row-reuse-tracing-timeout-*`，待串行fsync基准结束后重新完整验收；期间推进同一修订的PG协议验收。


修订后PG38/38零skip、28份原始报告全部通过，1648源码稳定；认证query SDK到真实Ask HTTP返回500，已捕获TypeError fetch failed，栈为undici→provider-admission→Ollama post，查询路径不调用physical-row parser，目前无证据指向本轮行identity复用。原fixture内HTTP失败后的直接executor诊断未再抛错，但不能据此确认socket复用竞态；底层cause code未知。查询夹具的容器/卷/凭据已清理。新的只读网络观察需启动全新本地隔离夹具，两次被自动审批拒绝（将助手“不重试同一传输”说明理解为用户禁止新生成请求），命令均未执行；已请求用户明确授权完整本地回归及新Ask验收，依赖步骤等待回复。现有50000条逐条fsync基准继续，正式small/scale与最终全量仍未通过。


当前修订的源码绑定日志基准已完整通过：50000条逐条fsync，总1976086ms（约32.9分钟），append1922669ms，完整inspect5411ms/iterate4564ms，peakRSS56127488字节；实际进程退出，临时日志清理完成。执行前后1650项哈希一致（1648项目源码+基准/验收helper两项），并通过最终审计原有check_benchmark逐项验证；与本轮PG源码相同。证据 `.codex-tmp/t08-b5b-journal-benchmark-bound.json`、`.codex-tmp/t08-b5b-row-reuse-benchmark-gate-check.json`。这仅关闭日志基准门禁，完整回归、正式查询SDK、small/scale及最终release审计仍未完成。


用户已明确授权“允许，继续完整本地验收”，新的本地Ask诊断/完整回归不再等待授权。修订后正式small验收已完成1/1零skip：4roots、9文档pair/25共享pair、68资源、136实际provider记录；665秒完成，1648源码和补充脚本前后一致且与PG同源，原runner的11项只读Docker/凭据清理全部通过。原始报告 `.codex-tmp/t08-backup-v2-sdk-da5d22f7c9ede245.json`，汇总 `.codex-tmp/t08-b5b-v2-sdk-small-final.json`。随后串行重跑完整五步门禁。


修订后的串行五步门禁完整通过：4278 tests/4151pass/127环境skip/0fail/cancel，完整测试260秒、tsc40秒、lint40秒、build176秒、postbuild-tsc45秒，1648项源码映射前后相同，next-env字节保留。正式构建133NFT、privateReferences0、standaloneRaw0，SDK closure2153。此前60秒合成编译超时的同一用例，本次原预算内17812ms完成。当前全量、PG、small及已完成日志基准严格同源（formal source摘要c3a49275156ae12bd68ace561c834abd7ba3dad061f32562b4148c3a928e1ee3）。证据 `.codex-tmp/t08-b5b-final-gates.json`；新的Ask诊断 `.codex-tmp/t08-b5b-query-fetch-diag-*` 明确diagnosticOnly，不计作正式SDK门禁。


本地Ask网络诊断复现114秒，原始首个chat在正确owned oracle地址出现ECONNRESET且无headers，原fixture内失败后direct executor诊断有headers；1648源码稳定，Node进程退出，11项独立只读Docker/凭据清理全部通过。基础HTTP/冷ModelFactory控制均200，不能单凭idle时长归因。精确最小复现增加“连接入空闲池→同步阻塞7100ms→让过期计时器执行→首个POST”后，默认连接ECONNRESET且serverchat0；仅Connection:close控制200且serverchat1，无重试。现开始为实际oracle helper补真实HTTP红测，再做测试夹具连接生命周期修复，生产provider传输及所有预算保持。上述c3a492同源门禁只覆盖修复前1648源码，新测试/夹具修订后全部全局门禁将重跑。证据 `.codex-tmp/t08-b5b-oracle-lifecycle-reproduction.json`、`.codex-tmp/t08-b5b-query-fetch-diag-result.json`。


2026-11-23已完成本地oracle连接生命周期修订：导出原helper为createCorpusQueryModelOracle并为固定响应设置Connection:close；首个chat不预热、不重试，生产fetch、权限和30秒RPC/300秒owner预算均不变。新增实际helper回归先红1pass/1fail（ECONNRESET/attempts1/chat0），后绿2/2零skip，JSON/NDJSON和metadata协议保持。独立code及security由同一reviewer审查，独立TS reviewer另实跑2/2并在进程内仅删除header后再次1pass/1fail；两file语法及lint通过。精确当前源码1649项，摘要c47b6dda80d7ad2e63495842d7aff65e9c4dbae7cf8a103d0c18531610750a9d，新的完整五步门禁运行中。旧c3的23份全量/PG/small/日志证据已按原hash归档至 `.codex-tmp/t08-b5b-before-oracle-lifecycle-evidence-archive.json`，不计作当前同源门禁。审查证据 `.codex-tmp/t08-b5b-oracle-lifecycle-reviews.json`。


新1649源码完整五步门禁通过：4280tests/4153pass/127环境skip/0fail/cancel，tsc/lint/build/postbuild-tsc退出0，源码前后一致、next-env保留、133NFT/privateReferences0/standaloneRaw0。PG38/38零skip、28份报告全部passed且同源；修复后原正式query SDK1/1零skip、37项断言全部true，未进入askHttpFailure回退诊断，首个真实Ask HTTP成功。原测试调用无附加hook/变体，控制模型仍为本地固定响应oracle，原生存储、权限及HTTP消费者实际执行；containers/volumes/凭据清理通过。当前开始原正式V2small并继续源码绑定50000日志，scale待两者完成后运行。


当前c47b6dda/1649源码的全部规模前门禁已完成并经原审计函数逐项复核：完整4280项/4153pass/127环境skip、PG38/38及28报告、认证query SDK1/1及37断言、正式V2small1/1（4roots/68资源/136实际provider记录，625秒）、源码绑定50000条逐条fsync（1412366ms约23.5分钟，peakRSS64147456字节，1651项前后哈希一致及私有日志清理）。small原runner11项清理与全套同源/补充脚本检查通过。证据 `.codex-tmp/t08-b5b-oracle-prescale-check.json`。两项长任务已真实退出，现独占运行原正式scale：100文档×1000当前chunk，4roots/252资源/828000实际provider记录，30秒RPC/300秒owner及既有内存边界保持；使用全新随机夹具，未重发旧UNKNOWN请求。scale尚未通过，最终release审计及整体T08-5b仍未完成。


当前原正式scale已完成100文档×1000chunk的真实原生准备，并在原300秒owner预算内完成前六个共享分片，已推进shared-initial-full-shard-6（第七片）。此前反复失败的0-based shard5本轮通过，证明本次物理行复用修订在原预算下通过该具体回归；整轮scale的其余分片、重建及828000记录的归档/恢复仍在运行，不能据此关闭正式scale或T08-5b。观察依据为未改测试调用的 `.codex-tmp/t08-b5b-v2-sdk-scale-final.log`，过程JSON `.codex-tmp/t08-b5b-oracle-scale-launch-process.json`。
