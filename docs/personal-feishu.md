# 飞书个人应用接入

本入口默认关闭。仅在已获准向个人账号披露对应信息时启用。飞书有消息留存和锁屏预览，撤权无法收回历史消息。使用单独的个人应用，限定可用范围为本人，禁用对外共享。不要给旧飞书采集器或其他长连接消费者复用这个应用。

## 准备应用

创建和复用已有专用应用只做一次。授权工具的 `create` 只创建新应用。如果已经用 CLI 建好了本次专用应用，用 `node scripts/authorize-feishu.mjs connect=cli_xxx` 代替 `create`，将 cli_xxx 替换为应用 ID。它要求本人重新核对指定应用，不会从 CLI 读取已保存的密钥。复用应用不会自动移除旧权限。不要对已有业务机器人执行 `configure`，它会修改可用范围、订阅方式和菜单。若管理 API 无权限（如 99991672），核对下面的手动配置项，不要为运行时增加管理权限。授权文件 pending.json 不可提交、分享或截图。

1. 在飞书开发者后台创建个人自建应用，添加机器人。使用应用身份，申请 `im:message:send_as_bot` 和 `im:message.p2p_msg:readonly`。不申请通讯录、群聊、历史、文档或代发权限。参考[飞书机器人示例](https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/quick-start)。
2. 事件和回调均选择长连接。订阅事件 `im.message.receive_v1`、`application.bot.menu_v6`，回调 `card.action.trigger`。机器人输入框设三个点击事件菜单，分别为「需要我」`mate_you`、「跟进中」`mate_tracking`、「今日简报」`mate_today`。核对开发配置，创建版本并按当前租户流程发布。实际个人身份和审批要求以后台为准。
3. 对新应用也可分步运行项目配套工具 `node scripts/authorize-feishu.mjs create`、`node scripts/authorize-feishu.mjs configure`，核对并发布后运行 `node scripts/authorize-feishu.mjs bind-card`。在本人私聊中点击原卡「确认绑定」，30 分钟内也可在该私聊回复「确认绑定」。纯文本方式可用 `node scripts/authorize-feishu.mjs bind`，按提示发送 5 分钟有效的一次性校验文本。绑定工具退出后再启动正式连接。手工配置时，须在本机核对同一应用下本人 open_id 和该本人单聊 chat_id，禁止按首位来信者自动认领。
4. 私有文件默认示例位置为 `~/.config/superagent-feishu/personal.json`。目录 0700，文件 0600，当前用户所有，禁止软链接。只在本机填写密钥，勿放进仓库、提示词、面板配置或命令行。以下为占位示例。

```json
{
  "appId": "cli_example",
  "appSecret": "replace-locally",
  "ownerOpenId": "ou_owner",
  "chatId": "oc_private",
  "aliases": {},
  "allStatuses": false,
  "summaries": false,
  "useMainModel": false
}
```

## 启动与核验

按 [部署说明](006-deployment.md) 准备独立 superagent profile、安装本地插件并完成 DSH 初始设置。确保没有另一个实例运行。桌面常驻时在该 profile 的 dsh-superagent 配置中指定 `personalFeishuConfig`，值为本人私有 JSON 的绝对路径，重启后生效。应用凭据只保存在该文件内，权限为 0600。此路径优先于环境变量。未指定路径时可用以下前台启动方式。已有 tmux 服务不会自动继承当前 shell 的新变量。

```sh
pnpm install --frozen-lockfile
pnpm build
DSH_PERSONAL_FEISHU_CONFIG="$HOME/.config/superagent-feishu/personal.json" dsh --profile superagent --no-open
```

工具验证后会保存与应用、本人、私聊对应的 verifiedBinding 标记，正式连接启动后即可直接点菜单。该标记仅用于匹配本地配置，不能替代文件权限和事件身份校验。手工配置未验证时需先从指定单聊发「需要我」。既有事项建立基线，不批量提醒。默认返回空列表。依次验证菜单、单项详情、刷新和引用追问。用模拟事项测试受阻、撤权和完成。关闭时正常停止该进程，下次启动前移除配置路径和环境变量。修改配置需重新启动。只建立出站 WebSocket 和 HTTPS 连接，无新增 HTTP 路由。

- `aliases` 是已批准的事项 ID 到安全别名的映射，例如 `{"demo-id":"下载页"}`。可从本地面板事项详情请求取得 ID。默认只允许映射内的事项。`allStatuses` 为 true 会把范围扩大到全部可读事项，无别名时用摘要编号。两者均受工单授权和钉钉会话读取权限约束。
- `summaries` 为 true 会对上述允许范围展示事项标题、进展、下一步，最多 48、120、100 字。与 `allStatuses` 同时开启会披露全部可读事项摘要。字段过滤会跳过部分原话、长编号、链接和疑似凭据，不能保证识别所有敏感内容。不要在未批准环境开启。无原始聊天、附件、工单问题或工具结果出口。
- 本入口只从授权投影查询。保留 `useMainModel: false`，不启用独立模型分类。身份和卡片版本无效时拒绝查询。完成或介入状态变化只刷新已有卡片，不发起新提醒。
- Main 可通过 ask 或 remind 显式指定 channel 为 feishu。仅使用已启用的本人私聊绑定，文案须匹配该事项允许展示的字段。无通道或超范围时拒绝。勿扰期间暂扣，归档或版本失效时取消。发送结果未知时不重发。飞书入站查询不能修改事项、授权或发起执行。
