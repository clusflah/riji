package app.birthdayreminder.notify

import android.content.Intent
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import app.birthdayreminder.domain.MedLogic
import app.birthdayreminder.ui.theme.LiTheme

/**
 * 旧版（1.12.3/1.12.4）吃药通知点“稍后提醒”弹出的轻量选择弹窗：保留用于兼容升级前已留在通知栏的旧通知。
 * 新版吃药通知已改为自定义通知布局，四个按钮（已服用 / 10分后 / 1小时后 / 跳过）全部一键生效。
 */
class MedSnoozeActivity : ComponentActivity() {
    private var currentIntent by mutableStateOf<Intent?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!valid(intent)) {
            finish()
            return
        }
        currentIntent = intent
        val themeSetting = SettingsStore.get(this).theme
        setContent {
            val dark = when (themeSetting) {
                "dark" -> true
                "light" -> false
                else -> isSystemInDarkTheme()
            }
            val src = currentIntent ?: return@setContent
            val name = src.getStringExtra("name").orEmpty()
            val dosage = src.getStringExtra("dosage").orEmpty()
            val time = src.getStringExtra("time").orEmpty()
            val amount = src.getDoubleExtra("amount", 1.0)
            val unit = src.getStringExtra("unit").orEmpty()
            val doseText = dosage.ifBlank { MedLogic.fmt(amount) + unit }
            val detail = listOfNotNull(
                time.takeIf { it.isNotBlank() },
                name.takeIf { it.isNotBlank() },
                doseText.takeIf { it.isNotBlank() }
            ).joinToString(" · ")

            // 透明底弹窗：关掉液体玻璃的整屏背景，只沿用日迹本身的深浅色配色与字号
            LiTheme(darkTheme = dark, liquidGlass = false) {
                AlertDialog(
                    onDismissRequest = { finish() },
                    title = { Text("稍后提醒") },
                    text = {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            if (detail.isNotBlank()) {
                                Text(detail, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            MedSnooze.OPTIONS.forEach { (minutes, label) ->
                                OutlinedButton(
                                    onClick = {
                                        MedSnooze.schedule(this@MedSnoozeActivity, src, minutes)
                                        Toast.makeText(this@MedSnoozeActivity, "已设为 ${label}再提醒", Toast.LENGTH_SHORT).show()
                                        finish()
                                    },
                                    modifier = Modifier.fillMaxWidth()
                                ) { Text(label) }
                            }
                        }
                    },
                    confirmButton = {},
                    dismissButton = { TextButton(onClick = { finish() }) { Text("取消") } }
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (!valid(intent)) {
            finish()
            return
        }
        setIntent(intent)
        currentIntent = intent
    }

    private fun valid(i: Intent?): Boolean =
        i != null && !i.getStringExtra("medId").isNullOrBlank() &&
            !i.getStringExtra("date").isNullOrBlank() &&
            !i.getStringExtra("time").isNullOrBlank()
}
