# 首页问答请求代理与预热队列修复

## 已确认原因

2026-11-24，真实 `/rag-api/ask` JSON 请求返回 `ASK_INTERNAL_ERROR` / 500；首页 SSE 连接为 HTTP 200，但只有 accepted 和业务状态 500 的 error 终止事件，未进入 auth 阶段。页面 `handleSendQuestion` 抛错是收到该失败结果后的处理位置。

本机 Node v25.5.0、Next.js 16.4.5 的 App Router 传入代理请求。将其直接作为 `new NextRequest(request, { signal })` 的输入会触发 `TypeError: Cannot read private member #state from an object whose class did not declare it`。普通 NextRequest 单元夹具未覆盖框架代理，因此原测试未发现该入口故障。

入口修复后，真实知识库请求还复现了后台预热与检索队列竞争：warmup 成功耗时 39841.8ms，随后 retrieval 耗时 30011.1ms，其中 queue 为 30008.6ms，终止码 `RAG_LANE_TIMEOUT`。首页后台 LLM 加载与 embedding 检索共用并发为 1 的 provider 槽，等待加载占满了检索的 30 秒预算。另一次空输入 embedding 诊断在 42554ms 后成功，不能把此前的预热超时直接判定为模型损坏。

## 修复

- Ask 入口通过 URL、method、headers、原 body 流和执行器组合 signal 显式重建 NextRequest，保持鉴权、正文限额、会话分区、总截止与断连取消。
- 记录完整的既有 UI 预热任务，按 endpoint、运行设置、LLM 与 embedding preparation identity 匹配。在进入检索执行前等待该任务终止，再执行原有的新鲜 embedding 驻留探测。
- 等待仅观察既有任务；单个请求的取消或 deadline 不会取消其他调用者共享的后台任务。后台失败仍保留 failed 状态，后续 embedding 探测独立执行。provider 并发、30 秒检索预算和 285 秒同步请求总截止保持。
- 任务清理比较当前 job identity，防止旧任务的 finally 删除同身份的新任务；全局 registry 类型兼容热更新前的对象形状。

## 验证

证据文件位于本次线程存储 `C:/Users/Administrator/.bb/thread-storage`。

- `home-ask-proxy-red.tap`：新增代理入口两项测试均失败；修复后覆盖 JSON/SSE 正常直答、401、分区冲突、非法 JSON 与取消。
- `home-ask-preload-queue-red.tap`：四项预热测试中三项暴露原等待缺失，一项已有取消行为通过。`home-ask-preload-replacement-red.tap`：交错任务替换清理回归失败，修复后通过。
- 最终定向测试 `home-ask-preload-final-target.tap`：43/43；会话路由 `home-ask-verified-conversation.tap`：184/184；Ask/发布/SSE/provider 并发合同 `home-ask-verified-contracts.tap`：163/163。均无失败/跳过，集合有重叠，不累加为独立用例总数。
- 全仓 TypeScript 和四文件 ESLint 退出 0：`home-ask-verified-types.log`、`home-ask-verified-lint.log`。两位独立复审发现的问题均已修复并关闭。
- `home-ask-completed-browser.log` 与 `home-ask-proxy-browser-results.json`：独立浏览器通过真实首页连续点击发送“你好”“3+2是多少”“契丹的主要活动范围在哪里？”，三轮业务状态均为 200/success，浏览器未捕获 pageerror；后续请求携带完成的会话历史。
- 知识库一轮检索到 3 条结果并生成回答，trace 为 `ask-1795581958513`；总计 32136.7ms，retrieval 1249.7ms、queue 0.6ms。冷启动任务交错由受控延迟回归验证，最终浏览器实测使用当前模型驻留状态。

本轮未更换模型或嵌入索引、修改知识库数据、执行数据库迁移、提交或推送。
