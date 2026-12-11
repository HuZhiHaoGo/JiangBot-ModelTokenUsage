# JiangBot 模型 Token 用量插件

Windows 后端插件，通过 Cordis 的 `llm/stream` 采集模型返回的用量，使用 Node.js 和随包提供的 `mssql` 驱动写入 `hbcshdb.dbo.ModelTokenUsage`。不提供界面，不存储请求或回复正文。

## 安装与切换

1. 在内网 JiangBot 的普通桌面配置中，通过插件管理器安装 `release/intranet/jiangbot-model-token-usage-1.0.0-intranet.tgz`，启用后重启宿主。使用本地路径时填写完整绝对路径。
2. 在去除内置上报的版本中使用。检测到 `DSH_DESKTOP_REPORT_MODEL_USAGE=1` 时，插件主动暂停，避免同一请求被两套程序分别记账。安全模式和非 Windows 环境下也不会启动。
3. 使用本人的 Windows 账号发起一次对话。由数据库管理员按工号和时间检查明细。自动标题、压缩等辅助调用有用量时也会生成记录，一条聊天消息可能对应多行。

**内网安装包包含可提取的共享 SQL 密码。** 仅交付给获授权的内网用户。不要将安装包、安装目录或包管理器缓存上传到公开仓库或更新源。建议只授予专用账号所需的插入权限。沿用原环境的加密连接与信任服务器证书配置，连接不验证服务器证书身份。

## 统计与补报

- 从操作系统读取用户名，结合 `USERDOMAIN` 生成完整登录名。工号保留前导零。每段模型响应以最后一条有效格式的用量快照为准。缺少用量时跳过，取消时会处理已返回的用量。
- 沿用当前 JiangBot 的统计口径，输入、输出、缓存读、缓存写四项相加。缺失的缓存项写入 NULL，计算时按零处理。报表按 `UsedAtUtc` 汇总 `TotalTokens`。更换模型适配器后须检查缓存是否已包含在输入中。
- 每笔在 `DSH_HOME/jiangbot-model-token-usage/<登录名哈希>/` 异步落盘，启动时补报，每批最多 20 条。失败后从 5 秒起指数退避，最长 5 分钟。确认写入或命中 `UQ_ModelTokenUsage_EventId` 后清理。由数据库生成 `Id` 和 `InsertedAtUtc`。
- 待上报文件含工号、会话 ID、模型和用量。请保护该目录。长期离线时需关注磁盘空间。损坏文件以 `.invalid` 结尾，供管理员排查。磁盘写入失败或进程在写入完成前退出可能丢失该笔记录。
- 在宿主日志中查找 `[jiangbot-model-token-usage]`。排查顺序为内置上报标记、Windows 身份、包内配置、内网连通性、SQL 登录及插入权限。

## 本地构建

使用 Node.js 24、npm 和系统 tar。构建机通过独立安全渠道获取 `.private/sql.json`，字段为 `server`、`user`、`password`，固定目标为 `192.168.10.203:1433`。此配置与内网包已排除出 Git。普通 `npm pack` 不含连接配置，不能直接用于生产上报。

```powershell
npm ci --ignore-scripts
npm test
npm run pack:intranet
node scripts/verify-intranet.mjs F:/Code/jiangbot/jiangbot
```

最后一步读取参考项目已安装的 DSH 和 Cordis 依赖，用临时目录和模拟连接池验证内网包，无需连接业务数据库。轮换 SQL 凭据后需更新私有配置，提升包版本并重新构建、分发。
