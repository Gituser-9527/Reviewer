# ADR 0003：服务端账号、会话与扩展 PKCE

- 状态：已接受，管理员开通账号方案
- 日期：2026-12-07

## 背景

现有管理台的演示角色和身份请求头不能用于正式认证。开发扩展令牌没有正式登录、持久化撤销和租户成员校验闭环。用户已选择管理员开通的账号密码登录，不开放自行注册；本次不依赖外部身份供应商。

## 决定

1. 用户、密码哈希、启用状态、租户成员角色和不透明会话保存在 PostgreSQL。密码派生统一扩展 core/security，scrypt 使用 `N=32768,r=8,p=3` 的 32 MiB 配置；不记录密码、令牌、授权码或原始认证请求。开通、重置和禁用通过管理员 CLI 完成，不提供匿名注册接口或默认密码。
2. Web 会话使用 host-only、HttpOnly Cookie，生产必须 Secure、SameSite=Strict；默认 8 小时绝对过期，过期重新登录。Cookie 写请求要求同步 CSRF token 和精确可信 Web Origin，登录也校验 Origin。CSRF token 仅保留内存，不以浏览器存储中的角色或租户作为权限依据。
3. API 异步验证会话，将服务端可信身份绑定到单次请求，现有同步权限方法只消费该身份。每次认证读取当前用户状态、租户成员关系和角色，禁用、退出或撤销跨实例立即生效。测试身份头只在 test 模式保留，失效的正式凭据不得降级到测试身份。
4. 租户选择只允许用户已获授权的成员关系；切换产生新 Web 会话并撤销旧会话。请求中的 tenant 必须与当前会话一致，平台管理操作按平台管理员权限执行，扩展 scope 与当前角色权限取交集。
5. 扩展使用浏览器 identity 授权流程、随机 state 和 S256 PKCE。用户在管理台登录后明确确认授权；服务端将一次性授权码绑定到 client、精确 redirect URI、tenant、scope、challenge 和 5 分钟有效期。PKCE 编码与验证集中在 security 模块。
6. 扩展 access token 默认 15 分钟，refresh token 默认绝对 24 小时；类型前缀和哈希存储分离，refresh 不能作为 access。刷新在事务中轮换，复用旧 refresh 触发授权族撤销，撤销必须提交后再返回错误。令牌仅由 Background 使用并存放在 chrome.storage.session；Popup 和 Content Script 不接收原始凭据。
7. 扩展客户端和回调由服务端精确白名单配置。不得用请求头角色、请求体用户/tenant 或任意 redirect URI 签发身份。产品 API Key 保留独立既有入口，不与正式 Web/扩展凭据混淆。
8. Next 代理去掉客户端身份覆写头，正确转发 Cookie、CSRF、Origin 和 Set-Cookie。各页面从服务端身份获取 tenant，不自行提升角色。认证接口禁止缓存，对外错误不区分未知账号与错误密码，不泄漏内部异常。
9. 私有接口必须有认证门禁；租户资源的详情和变更还必须验证真实归属。尚未具备租户分区的全局运营模块仅允许平台管理员，不能因“已经登录”而开放全部数据。
10. 保留显式、仅 loopback 的开发扩展适配器用于隔离回归；生产不能启用开发令牌或测试角色头。原内存授权码/令牌接口仅限测试或受控开发兼容，不作为正式认证。

## 后果与验收

- 新增认证数据库迁移；不把已有业务用户自动转换为已验证登录账号，不迁移演示凭据，不改历史审核结果。
- 部署需配置 Web Origin、精确扩展 client/redirect 白名单，并通过安全渠道开通管理员和租户成员。没有部署配置与实测，不能宣称生产认证已启用。
- 验收包括密码错误/限速、CSRF/Origin、身份头伪造、跨租户、禁用/重置/撤销、过期、PKCE/授权码并发与重用、refresh 重放、跨实例持久化及 Web/扩展操作链路。
- 法规规则不在此次变更范围；本次不开放外部自动注册、SSO 或自动切换到其他身份供应商。

协议依据：[RFC 7636](https://www.rfc-editor.org/rfc/rfc7636)、[OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)、[OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)。
