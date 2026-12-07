# 网页采集安全评审

已落实：用户触发采集、URL query/fragment 移除、敏感文本脱敏、Content Script 无正式令牌访问。正式认证采用管理员账号、PostgreSQL 不透明会话、扩展 S256 PKCE、精确 Origin/client/redirect 白名单、事务轮换和持久化撤销，见 ADR 0003。`identity` 权限用于用户主动登录。

仍需：网页采集 store 的 PostgreSQL 实现、既有全站 Content Script 权限边界收敛，以及部署环境 HTTPS/客户端/账号配置与人工验收。两套扩展的合并和采集持久化仍属后续任务，不能因认证接通而视为已完成。
