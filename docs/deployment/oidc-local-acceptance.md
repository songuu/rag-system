# 通用 OIDC 本地接入与权限管理

T03 使用 `openid-client` 6.8.9、授权码 + PKCE S256、服务端不透明会话与可撤销 API 凭据。身份以提供方原始 `issuer` 和区分大小写的 `subject` 绑定，不按邮箱自动合并或自动授权。生产身份切换仍需商用计划的 G1；本文记录本地实现和验收方式。

## 配置与数据库

先在隔离 PostgreSQL 中执行仓库既有 `scripts/migrate-postgres.mjs`，追加到 `0027_workspace_knowledge_access.sql`。迁移连接使用受控维护身份，`POSTGRES_APP_ROLE` 指向预先创建的应用角色；应用连接使用该非所有者角色。应用角色不能更改成员关系、禁用状态或系统管理员标记，认证审计只追加。

| 环境变量 | 含义 |
| --- | --- |
| `RAG_ACCESS_MODE=oidc` | 显式启用；未启用时保持原模式，认证写入口关闭 |
| `RAG_OIDC_ISSUER` | 精确的提供方 issuer，含尾斜线时须与 discovery 一致 |
| `RAG_OIDC_CLIENT_ID` / `RAG_OIDC_CLIENT_SECRET` | 机密客户端参数，仅保存在服务端环境 |
| `RAG_AUTH_PUBLIC_URL` | 浏览器实际访问的应用基址，可含部署前缀；回调固定为该基址下 `/api/auth/callback` |
| `RAG_DEFAULT_TENANT_ID` / `RAG_DEFAULT_CORPUS_ID` | 默认工作区与知识库；仍必须检查当前主体成员关系 |
| `RAG_SESSION_TTL_SECONDS` | 可选，300–86400 秒，默认 28800 秒 |
| `POSTGRES_URL` | 具有迁移所授列权限的应用角色连接；与其他 PostgreSQL 配置沿用既有规则 |
| `RAG_OIDC_ALLOW_HTTP_LOOPBACK=true` | 仅供非生产环境，issuer 和应用地址都必须是精确本机回环地址；生产禁止开启 |

正式环境要求 HTTPS。会话 Cookie 为 `__Host-`、Secure、HttpOnly、SameSite=Lax；本地 HTTP 使用不带 `__Host-` 的 Cookie。会话和 API 密钥原文不入库，仅存用途隔离的 SHA-256 摘要。浏览器写请求必须具有匹配配置公共 origin 的 Origin 与会话派生 CSRF；客户端通过统一 transport 读取最新状态后提交，不能用自报 actor 或转发头充当身份。

反向代理必须保留浏览器 Cookie、Origin 和 CSRF 头，并转发登录/回调/会话及凭据路径。回调令牌交换只使用配置的公共 redirect URI，Next 内部监听地址和 Host/forwarded 头不能改变它。现有 songuu 公共 viewer 网关会覆盖 Authorization 且限制写方法，不能直接当成 OIDC 网关部署；G1 需单独准备、检查和验收候选代理配置。

## 操作员授权

维护操作仅由服务器本地 CLI 提供，没有 HTTP 授权后门。下列命令默认只输出 dry-run；检查 issuer/subject、scope、角色与原因后，设置独立的 `RAG_AUTH_OPERATOR_DATABASE_URL` 并追加 `--apply` 才写入。维护连接不能下发给 Web 或后台普通业务进程，不会回退使用应用连接。

```powershell
pnpm auth:access grant --issuer https://idp.example --subject exact-subject --tenant workspace-a --corpus knowledge-a --workspace-role member --knowledge-role viewer --reason "Approved knowledge access"
pnpm auth:access revoke --issuer https://idp.example --subject exact-subject --tenant workspace-a --corpus knowledge-a --reason "Access removed"
pnpm auth:access disable --issuer https://idp.example --subject exact-subject --reason "Account suspended"
pnpm auth:access enable --issuer https://idp.example --subject exact-subject --reason "Account restored"
```

`grant` 可显式指定 `--system-administrator true|false`；这是全局运行时管理权限，须连同授权原因检查，知识库 owner 本身不会获得该权限。授权、撤权、禁用、恢复均在同一事务内记录原因、变更内容及不可由应用伪造的数据库 `session_user`。撤销知识库成员关系同时删除其 API 凭据，重新授权不会复活旧密钥；禁用账号撤销所有会话及密钥，恢复账号也不会复活它们。会话/密钥签发与禁用使用冲突行锁，避免并发签发越过禁用。

浏览器 `/auth` 页面可查看已授权知识库，创建 7 天只读凭据、隐藏一次性明文、撤销凭据和退出。API 凭据只能访问绑定的一个工作区/知识库，不能签发更多凭据；权限由工作区、知识库和凭据三者的最小角色决定。调用业务 API 时可通过 `x-rag-workspace-id`、`x-rag-corpus-id` 选择已获授权的 scope；这些头只用于选择，不提供授权。未知及无权资源均返回 404。

OIDC 普通 Ask 缓存包含服务端 actor。旧本地 durable POST 返回 422，检查、恢复及取消在认证后、持久存储 IO 前返回 410；尚未具备主体隔离的持久会话和用户 trace 历史继续关闭。

## 验收证据与复验

仓库 `pnpm test:rag-auth` 已纳入 `pnpm test`。真实数据库测试默认不执行写入；只在显式允许、URL 为回环地址、数据库名以 `rag_auth_test_` 开头且连接后再次核对实际库名时运行。

- `postgres-auth-store.integration.test.mjs`：`RAG_AUTH_TEST_DATABASE_URL` 使用隔离库所有者，`RAG_AUTH_TEST_ALLOW_MUTATIONS=1`；创建受限角色并验证授权、撤权与禁用/签发并发。
- `auth-http.integration.test.mjs`：`RAG_AUTH_TEST_DATABASE_URL` 使用隔离库应用角色，`RAG_AUTH_OPERATOR_TEST_DATABASE_URL` 使用同库维护角色，另显式设置相同允许标记；运行真实本地 HTTP 身份服务、SDK 和 PostgreSQL。
- `fixtures/oidc-test-provider.mjs` 仅为测试 RSA/JWKS、PKCE 与单次授权码提供方，不得作为生产身份系统。

2026-11-09 本地 PostgreSQL 17 验证：存储集成 6/6（含四个真实双连接并发子例），HTTP/SDK/数据库集成 3/3，均无跳过。新建 Edge 无头上下文完成真实重定向登录、HttpOnly Cookie、CSRF 拦截、只读密钥签发及撤销、退出后刷新等 6 项检查。浏览器通过隔离反向代理，业务 API 在进入 Next 前拦截，未调用付费模型或写入现有业务库。测试上下文和临时进程均关闭，凭据隐藏后才截图。

全量测试、构建和生产边界以同日 [实施记录](../reports/2026-11-09-rag-commercial-priority-implementation.md) 为准。上述验收不代替生产提供方接入、代理切换、真实检索质量或负载门禁。
