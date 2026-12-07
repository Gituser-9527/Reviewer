# 扩展认证设计

正式流程见 [ADR 0003](./adr/0003-server-authentication-and-extension-pkce.md) 和 [部署运行手册](./AUTHENTICATION_RUNBOOK.md)。管理员开通账号后，扩展通过浏览器 `identity.launchWebAuthFlow` 打开管理台登录及授权页，使用随机 state 与 S256 PKCE，不复用 Cookie 到 Content Script、不创建独立扩展账号。

新接口为 `/api/auth/extension/authorize|token|refresh|revoke`。授权码和会话接入 `auth_extension_codes`、`auth_sessions`、`auth_used_refresh_tokens`，独立于旧 `extension_authorizations` 草案表；code 绑定源 Web 会话、用户/租户、client、精确 redirect、S256 challenge 和有效期，原子单次消费。

Background 独占正式 access/refresh，保存在 `chrome.storage.session`，并绑定签发时 API/Web Origin 和 clientId；配置变更不能把旧凭据发送到新地址。Popup 只接收公开身份和到期信息。access 15 分钟，refresh 绝对 24 小时并事务轮换；refresh 重放撤销同族，不能将 refresh 作为 access 使用。

退出立即清除本地凭据、旧租户结果与高亮；并发刷新若晚返回，Background 撤销新 access，不能恢复已退出的会话。已过期 access 可用于幂等撤销自己的授权族，不授予读取或业务权限；网络失败时只能报告本地清除，服务端撤销未确认。

旧 `/api/extension-auth/*` 内存流程仅作为测试夹具兼容，部署环境关闭；显式 loopback 开发 adapter 仍可供原回归脚本使用，不能当成正式登录。新增 `identity` 权限只用于用户主动登录，不扩大站点权限。
