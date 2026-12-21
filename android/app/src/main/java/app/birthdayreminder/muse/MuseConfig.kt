package app.birthdayreminder.muse

import android.content.Context
import app.birthdayreminder.data.BackupCrypto
import app.birthdayreminder.domain.MuseSyncCodec
import java.security.SecureRandom

/**
 * Muse 云端桥接设置：
 * - 桥接服务地址（museBridgeUrl）与自动同步开关（museAutoSync）存在 li_native_prefs 里，随备份自动保存与恢复；
 * - 访问密钥（museBridgeToken）用 Android 系统密钥库 AES-GCM 加密保存，不放进明文备份（见 BackupRunner.SKIP_PREFS）。
 */
object MuseConfig {
    private const val FILE = "li_native_prefs"
    private fun sp(ctx: Context) = ctx.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    fun url(ctx: Context): String = sp(ctx).getString("museBridgeUrl", "") ?: ""

    fun setUrl(ctx: Context, raw: String) {
        sp(ctx).edit().putString("museBridgeUrl", MuseSyncCodec.normalizeBaseUrl(raw)).apply()
    }

    fun token(ctx: Context): String =
        BackupCrypto.decryptLocalSecret(sp(ctx).getString("museBridgeToken", ""))

    fun setToken(ctx: Context, raw: String) {
        val clean = raw.trim()
        val enc = if (clean.isEmpty()) "" else BackupCrypto.encryptLocalSecret(clean)
        sp(ctx).edit().putString("museBridgeToken", enc).apply()
    }

    fun autoSync(ctx: Context): Boolean = sp(ctx).getBoolean("museAutoSync", true)

    fun setAutoSync(ctx: Context, on: Boolean) {
        sp(ctx).edit().putBoolean("museAutoSync", on).apply()
    }

    fun configured(ctx: Context): Boolean = url(ctx).isNotBlank() && token(ctx).isNotBlank()

    fun lastSeq(ctx: Context): Long = sp(ctx).getLong("museLastSeq", 0L)
    fun setLastSeq(ctx: Context, seq: Long) = sp(ctx).edit().putLong("museLastSeq", seq).apply()

    fun lastAt(ctx: Context): Long = sp(ctx).getLong("museLastAt", 0L)
    fun lastError(ctx: Context): String = sp(ctx).getString("museLastError", "") ?: ""
    fun lastSummary(ctx: Context): String = sp(ctx).getString("museLastSummary", "") ?: ""

    fun recordSuccess(ctx: Context, seq: Long, summary: String) {
        sp(ctx).edit()
            .putLong("museLastSeq", seq)
            .putLong("museLastAt", System.currentTimeMillis())
            .putString("museLastError", "")
            .putString("museLastSummary", summary)
            .apply()
    }

    fun recordError(ctx: Context, error: String) {
        sp(ctx).edit()
            .putString("museLastError", error)
            .apply()
    }

    fun resetCursor(ctx: Context) {
        sp(ctx).edit()
            .putLong("museLastSeq", 0L)
            .putString("museLastSummary", "")
            .apply()
    }

    /** 生成一个高强度随机 Bearer Token（方便用户同时填进 Cloudflare Secret 和 Meta Muse） */
    fun generateToken(): String {
        val bytes = ByteArray(24)
        SecureRandom().nextBytes(bytes)
        val hex = bytes.joinToString("") { "%02x".format(it) }
        return "riji_$hex"
    }
}
