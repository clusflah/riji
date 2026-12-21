# 日迹 × Meta Muse 云端桥接服务（`muse-bridge`）

日迹是纯本地 Android 应用，不带官方后台服务器。如果你希望在 **Meta Muse** 对话中直接查看、添加、修改或删除日迹的记录，并在 Meta Muse 中接收日迹的提醒通知，可以把本目录一键部署到你自己的 **Cloudflare Workers + D1**（免费额度充裕，自带公网 HTTPS）。

- **隐私保证**：日迹隐私空间里的私密内容（含私密药品的服药记录）**绝不上传**；把原本公开的条目移入隐私空间后，下次同步会自动从云端 D1 删除。
- **鉴权保护**：`/mcp` 与 `/api/*` 均采用 `Authorization: Bearer <密钥>` 常量时间哈希比对校验。

## 支持在 Meta Muse 中操作的功能

| 类别 | MCP 工具 |
|---|---|
| 日程与提醒推送 | `get_day_overview`（任意一天公历/农历总览）、`check_due_reminders`（到期提醒巡检，去重防刷屏） |
| 提醒与待办 | `list_reminders`、`save_reminder`、`complete_reminder`、`delete_reminder` |
| 日记与快捷心情 | `list_diary`、`save_diary`（支持新建、覆盖编辑、末尾追加 Markdown）、`delete_diary`、`list_moods`、`log_mood`、`delete_mood` |
| 生日与闹钟 | `list_birthdays`（含公历/农历换算与周岁）、`save_birthday`、`delete_birthday`、`list_alarms`、`save_alarm`、`delete_alarm` |
| 用药与就医 | `list_medications`、`save_medication`、`log_medication_dose`（打卡自动扣减库存）、`delete_medication`、`list_medical_records`、`save_medical_record`、`delete_medical_record` |

## 3 分钟部署步骤

### 1. 安装依赖并登录 Cloudflare

```bash
cd muse-bridge
npm install
npx wrangler login
```

### 2. 创建 D1 数据库并填入 ID

```bash
npx wrangler d1 create riji-muse
```

把终端输出的 `database_id` 填进 `muse-bridge/wrangler.jsonc` 里的 `d1_databases[0].database_id`，然后初始化云端表结构（即使跳过这一步，Worker 首次收到已鉴权请求也会自动幂等建表）：

```bash
npm run db:migrate:remote
```

### 3. 设置访问密钥并部署

打开手机上的 **日迹 → 设置 → Muse 接入**，点 **“随机生成密钥”** 并复制密钥，在终端运行：

```bash
npx wrangler secret put BRIDGE_TOKEN
# 按提示粘贴刚才复制的密钥并回车

npm run deploy
```

部署完成后，终端会输出你的 Worker 地址（形如 `https://riji-muse-bridge.<你的子域>.workers.dev`）。

### 4. 在日迹与 Meta Muse 中绑定

1. **手机日迹侧**：在 **设置 → Muse 接入** 填入刚才的 Worker 服务地址和密钥，点 **“保存并测试连接”** → **“立即双向同步”**，将手机现有非私密记录同步到 D1。开启“自动双向同步”后，你在 Muse 中新建或修改的提醒、闹钟会在回到日迹或后台定时任务运行时自动拉回手机并排好系统精确闹钟。
2. **Meta Muse 编辑记录**：在日迹的 **设置 → Muse 接入** 点 **“复制 Muse 连接指令”**，粘贴发送给 Meta Muse。当 Muse 弹出安全凭据输入框（Secure Credentials）时粘贴同一把密钥，Muse 就会把日迹保存为可复用的远程 MCP 技能。
3. **Meta Muse 发送提醒**：继续点 **“复制 Muse 提醒任务指令”** 发给 Meta Muse，Muse 会开启定时任务（Scheduled Tasks），定期调用 `check_due_reminders` 并在 Muse 内向你发送日程提醒、生日、吃药打卡、药品低库存/过期与就医复诊通知；你也可以直接在 Muse 对话里回复“已吃药”或“已完成”完成打卡。
