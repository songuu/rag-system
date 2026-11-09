# songuu RAG 网关访问策略

自 2026-10-11 起，共享 Deploy Console 登录仅用于 `/pipeline/` 及其部署控制接口。RAG 页面和浏览器 API 支持新设备直接访问，不再检查 `dm_session`。

- `/rag-system`、`/rag-system/`：公开页面，匿名访问返回 200。
- `/rag-api/`：公开查询入口，要求服务器环境显式设置 `RAG_SINGLE_TENANT_ROLE=viewer`。Nginx 注入服务端 Token，浏览器提交的 Authorization 会被替换；owner/admin/member 或缺失角色均不能启用公开访问。
- `/rag-api/health/live`：存活检查，匿名访问返回 200。
- `/rag-system/api/`：继续返回 404，禁止绕过专用 API 入口。
- Pipeline 的共享登录规则和控制 API 的认证保持原有保护。

`patch-nginx.py` 首次安装生成上述公开规则。已有完整 RAG location 的网关可通过 `apply-nginx.sh patch-nginx.py --public-access` 移除三个 RAG 代理中的已知共享登录规则；它拒绝重复 location 和未识别的共享登录规则，保留其他应用与 Pipeline 的配置。`apply-nginx.sh` 先备份、执行 `nginx -t` 再 reload，校验或 reload 失败会恢复准确备份。

公开 API 允许 GET/HEAD；POST 仅允许问答、引用预览、请求级模型选择、模型预热、文档搜索和图谱路径查询。其他写方法返回 403，trace 和 reinitialize 路径全部拒绝。模型配置与列表的 GET 仍供界面读取脱敏信息，注册、测试、重载、清缓存、拉取和删除模型均由应用层要求 `manage-runtime`，不能经公开共享身份操作。

环境文件必须是唯一的声明式 `KEY=literal` 赋值，可使用 `export`、字面量单/双引号与注释；不接受 Shell 命令、变量展开、重复赋值或非标准换行。该限制使网关预检与运行器 Bash 加载的角色保持一致。配置中不要使用 `unset`、`declare` 或多变量同行赋值。

`--refresh-token` 在写入前检查访问策略：公开 API 必须保持 viewer，并补齐公共方法策略；已有单一直接 `$dm_authed` 登录守卫的受保护 API 可保留其管理员角色。它与 `--public-access`、`--check-access` 互斥，拒绝不完整 location、重复 header 和不安全 token。生产令牌保留在服务器环境和 Nginx 配置中。

`python3 patch-nginx.py --check-access --config <nginx.conf> --env-file <env>` 只验证候选环境，输出 `access-policy=public/protected/absent`，不写配置或备份。环境重载必须在启动新应用进程前执行该检查，即使 Token 未变化也不能跳过；拒绝角色升权时恢复 last-known-good 配置。

`post-release-gate.sh` 对已有规则先迁移公开访问，再刷新私有 bearer。正式验收不带 Cookie，要求页面和 `/rag-api/health` 返回 200，原始 Next API 路由返回 404。发布前保存旧网关的页面/API访问状态；若发布回滚，恢复并验证准确配置快照后按原状态验收，首次安装没有旧 RAG 路由时验证其仍不存在。

定向回归：

```sh
python3 deploy/songuu/patch-nginx.test.py
node deploy/songuu/github-deploy-artifact.test.mjs
bash -n deploy/songuu/apply-nginx.sh
bash -n deploy/songuu/post-release-gate.sh
```

Python 测试在 Windows 从已安装 Git 的位置选择 Git Bash，也可通过 `RAG_TEST_BASH` 指定，不调用系统 WSL Bash。发布契约测试会执行这些 Python 回归，现有 `test:model-runtime` 包含该契约入口。
