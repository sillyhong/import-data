### 2026-12-05

- [访问分析] 在 `/app/analytics` 展示网站 PV/UV；Import Data `/app` 与公开 Next.js 站点均记录首次访问及客户端路由跳转。支持 combined 日志历史回填、`.gz` 轮转日志和 Nginx access log 文件变更监听，不再每分钟轮询。仅保存页面路由、来源域名、设备类别及 IP 的 HMAC 摘要。

### 2024-09-22

- [add] 支持 本地 和 cloud 数据库连接
- [add] scripts 支持本地/cloud 批量插入，增加插入逻辑
