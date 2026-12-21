package app.birthdayreminder.ui.settings

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import app.birthdayreminder.domain.MuseSyncCodec
import app.birthdayreminder.muse.MuseConfig
import app.birthdayreminder.muse.MuseSync
import app.birthdayreminder.ui.common.CardGroup
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 设置 → Muse 接入：
 * 配置 Cloudflare Workers + D1 桥接服务地址与访问密钥，支持测试连接、立即双向同步、
 * 全量推送，以及一键复制发给 Meta Muse 的 Custom Connector 连接指令与定时提醒指令。
 */
@Composable
internal fun MuseSettingsSection(onMessage: (String) -> Unit) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val syncVer by MuseSync.version
    val syncing by MuseSync.syncing

    var url by remember { mutableStateOf(MuseConfig.url(ctx)) }
    var token by remember { mutableStateOf(MuseConfig.token(ctx)) }
    var autoSync by remember { mutableStateOf(MuseConfig.autoSync(ctx)) }
    var showToken by remember { mutableStateOf(false) }
    var testing by remember { mutableStateOf(false) }
    var confirmFullPush by remember { mutableStateOf(false) }

    val lastAt = remember(syncVer) { MuseConfig.lastAt(ctx) }
    val lastErr = remember(syncVer) { MuseConfig.lastError(ctx) }
    val lastSummary = remember(syncVer) { MuseConfig.lastSummary(ctx) }

    fun saveSettings() {
        val oldUrl = MuseConfig.url(ctx)
        val cleanUrl = MuseSyncCodec.normalizeBaseUrl(url)
        url = cleanUrl
        MuseConfig.setUrl(ctx, cleanUrl)
        MuseConfig.setToken(ctx, token)
        MuseConfig.setAutoSync(ctx, autoSync)
        if (oldUrl.isNotBlank() && oldUrl != cleanUrl) {
            // 换了另一个服务端地址时重置本地同步游标
            MuseSync.clearBaseline(ctx)
        }
        MuseSync.schedule(ctx)
        MuseSync.version.intValue++
    }

    fun copyText(label: String, content: String, toast: String) {
        val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText(label, content))
        onMessage(toast)
    }

    CardGroup("桥接服务（Cloudflare Workers）") {
        Text(
            "通过你自己的 Cloudflare Workers + D1 桥接服务，把日迹作为远程 MCP 工具接入 Meta Muse：" +
                "在 Muse 里就能直接查改提醒、待办、日记、心情、生日、闹钟与用药就医，手机也会自动拉取并排好系统闹钟。" +
                "隐私空间里的内容不会上传，Muse 也看不到。",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )

        OutlinedTextField(
            value = url,
            onValueChange = { url = it },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            label = { Text("Worker 服务地址") },
            placeholder = { Text("https://riji-muse-bridge.xxx.workers.dev") }
        )

        OutlinedTextField(
            value = token,
            onValueChange = { token = it.trim() },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            visualTransformation = if (showToken) VisualTransformation.None else PasswordVisualTransformation(),
            label = { Text("访问密钥（Bearer Token）") },
            placeholder = { Text("与 Cloudflare BRIDGE_TOKEN 一致") },
            trailingIcon = {
                TextButton(onClick = { showToken = !showToken }) {
                    Text(if (showToken) "隐藏" else "显示")
                }
            }
        )

        Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.horizontalScroll(rememberScrollState())
        ) {
            TextButton(onClick = {
                token = MuseConfig.generateToken()
                showToken = true
            }) { Text("随机生成密钥") }

            if (token.isNotBlank()) {
                TextButton(onClick = {
                    copyText("Muse 访问密钥", token, "已复制访问密钥，可粘贴到 Cloudflare BRIDGE_TOKEN 和 Meta Muse 凭据框")
                }) { Text("复制密钥") }
            }
        }

        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Column(modifier = Modifier.weight(1f)) {
                Text("自动双向同步")
                Text(
                    "打开 App 时及后台每 15 分钟自动同步，并重排闹钟与提醒",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
            Switch(
                checked = autoSync,
                onCheckedChange = { on ->
                    autoSync = on
                    saveSettings()
                }
            )
        }

        Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.horizontalScroll(rememberScrollState())
        ) {
            OutlinedButton(
                enabled = !testing && !syncing,
                onClick = {
                    saveSettings()
                    testing = true
                    scope.launch {
                        val res = MuseSync.testConnection(url, token)
                        testing = false
                        res.fold(
                            onSuccess = { info ->
                                onMessage("连接正常：云端当前有 ${info.totalItems} 条非私密记录（序号 ${info.latestSeq}）")
                            },
                            onFailure = { e ->
                                onMessage(e.message ?: "连接失败")
                            }
                        )
                    }
                }
            ) { Text(if (testing) "连接中…" else "保存并测试连接") }

            OutlinedButton(
                enabled = !testing && !syncing,
                onClick = {
                    saveSettings()
                    scope.launch {
                        val err = MuseSync.syncNow(ctx, forceFullReplace = false)
                        if (err != null) onMessage(err)
                        else onMessage("双向同步完成：" + MuseConfig.lastSummary(ctx))
                    }
                }
            ) { Text(if (syncing) "同步中…" else "立即双向同步") }
        }

        TextButton(
            enabled = !testing && !syncing && url.isNotBlank() && token.isNotBlank(),
            onClick = {
                saveSettings()
                confirmFullPush = true
            }
        ) { Text("以本机非私密数据全量覆盖云端") }

        val statusText = when {
            lastErr.isNotBlank() -> "⚠️ $lastErr"
            lastAt > 0 -> "上次同步：" +
                SimpleDateFormat("yyyy年M月d日 HH:mm", Locale.CHINA).format(Date(lastAt)) +
                (if (lastSummary.isNotBlank()) "（$lastSummary）" else "")
            else -> "尚未同步过。填好地址和密钥后，点“立即双向同步”把现有记录同步到云端。密钥用系统密钥库加密保存，不进明文备份。"
        }
        Text(
            statusText,
            style = MaterialTheme.typography.bodySmall,
            color = if (lastErr.isNotBlank()) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant
        )
    }

    CardGroup("在 Meta Muse 里接入与接收提醒") {
        Text("第 1 步：绑定日迹远程 MCP 连接器", style = MaterialTheme.typography.labelLarge)
        Text(
            "MCP 地址：" + MuseSyncCodec.mcpEndpointUrl(url) + "\n" +
                "点下面按钮复制指令发给 Meta Muse；当 Muse 弹出安全凭据框（Secure Credentials）时，粘贴上面的访问密钥即可绑定并保存为技能。",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
        OutlinedButton(onClick = {
            saveSettings()
            copyText(
                "Meta Muse 连接指令",
                MuseSyncCodec.museConnectorPrompt(url),
                "已复制连接指令，请打开 Meta Muse 粘贴发送"
            )
        }) { Text("复制 Muse 连接指令") }

        HorizontalDivider(modifier = Modifier.padding(vertical = 6.dp), thickness = 0.5.dp)

        Text("第 2 步：在 Muse 里自动发送日迹提醒", style = MaterialTheme.typography.labelLarge)
        Text(
            "连接成功后，复制下面的定时巡检指令发给 Meta Muse。Muse 会自动定时检查到期的日程提醒、生日、服药打卡、库存告警与就医复诊，并在 Muse 里直接向你发通知提醒（收到后也可以直接在 Muse 对话里回复“已完成”或“已吃药”）。",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
        OutlinedButton(onClick = {
            copyText(
                "Meta Muse 提醒指令",
                MuseSyncCodec.museReminderSchedulePrompt(),
                "已复制提醒任务指令，请发给 Meta Muse 开启自动提醒"
            )
        }) { Text("复制 Muse 提醒任务指令") }
    }

    if (confirmFullPush) {
        AlertDialog(
            onDismissRequest = { confirmFullPush = false },
            title = { Text("全量覆盖云端数据") },
            text = {
                Text("这会用当前手机里的非私密记录（提醒、日记、心情、生日、闹钟、用药就医）整表替换云端 D1 数据库。确定继续吗？")
            },
            confirmButton = {
                TextButton(onClick = {
                    confirmFullPush = false
                    scope.launch {
                        val err = MuseSync.syncNow(ctx, forceFullReplace = true)
                        onMessage(err ?: ("已完成：" + MuseConfig.lastSummary(ctx)))
                    }
                }) { Text("确定覆盖") }
            },
            dismissButton = {
                TextButton(onClick = { confirmFullPush = false }) { Text("取消") }
            }
        )
    }
}
