package app.birthdayreminder.muse

import android.content.Context
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.room.withTransaction
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import app.birthdayreminder.WidgetUpdater
import app.birthdayreminder.ai.MiniJson
import app.birthdayreminder.data.AppDatabase
import app.birthdayreminder.domain.DiaryBackupText
import app.birthdayreminder.domain.MuseSyncCodec
import app.birthdayreminder.notify.SettingsStore
import app.birthdayreminder.notify.Upkeep
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.time.ZoneId
import java.util.concurrent.TimeUnit

/**
 * 日迹 <-> Cloudflare Workers (Meta Muse 桥接服务) 双向同步引擎：
 * - 打开或回到 App 时自动增量同步（节流 20 秒）；
 * - 开启自动同步时，后台每 15 分钟检查拉取 Muse 中的新建/修改并重排系统精确闹钟与通知；
 * - 隐私空间内容（isPrivate == true）绝不上传，从外面移入隐私空间的条目会自动通知云端删除。
 */
object MuseSync {
    private const val PERIODIC_WORK = "muse_bridge_periodic_sync"
    private const val BASELINE_FILE = "muse_sync_baseline.json"
    private const val FOREGROUND_THROTTLE_MS = 20_000L

    private val mutex = Mutex()
    @Volatile private var lastForegroundTryAt = 0L

    /** 状态变化计数器，供设置页实时刷新摘要与时间 */
    val version = mutableIntStateOf(0)
    val syncing = mutableStateOf(false)

    private fun baselineFile(ctx: Context) = File(ctx.applicationContext.filesDir, BASELINE_FILE)

    /** 恢复备份或切换桥接服务端后清空本地同步基线，下次按全新状态对齐 */
    fun clearBaseline(ctx: Context) {
        val app = ctx.applicationContext
        try { baselineFile(app).delete() } catch (_: Exception) { }
        MuseConfig.resetCursor(app)
        version.intValue++
    }

    /** 按开关排好或取消后台 15 分钟定时同步 */
    fun schedule(ctx: Context) {
        val app = ctx.applicationContext
        val wm = WorkManager.getInstance(app)
        if (!MuseConfig.configured(app) || !MuseConfig.autoSync(app)) {
            wm.cancelUniqueWork(PERIODIC_WORK)
            return
        }
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
        val req = PeriodicWorkRequestBuilder<MuseSyncWorker>(15, TimeUnit.MINUTES)
            .setConstraints(constraints)
            .build()
        wm.enqueueUniquePeriodicWork(PERIODIC_WORK, ExistingPeriodicWorkPolicy.KEEP, req)
    }

    /** 回到前台时在后台静默同步一次 */
    fun onForeground(ctx: Context) {
        val app = ctx.applicationContext
        if (!MuseConfig.configured(app) || !MuseConfig.autoSync(app)) return
        val now = System.currentTimeMillis()
        if (now - lastForegroundTryAt < FOREGROUND_THROTTLE_MS) return
        lastForegroundTryAt = now
        schedule(app)
        CoroutineScope(Dispatchers.IO).launch {
            try { syncNow(app, forceFullReplace = false) } catch (_: Exception) { }
        }
    }

    /** 供系统定时检修任务（UpkeepJob）顺带调用：未配置或未开自动同步则直接跳过 */
    suspend fun syncIfConfigured(ctx: Context) {
        val app = ctx.applicationContext
        if (!MuseConfig.configured(app) || !MuseConfig.autoSync(app)) return
        syncNow(app, forceFullReplace = false)
    }

    /** 测试连接：访问 /api/ping 验证地址和密钥 */
    suspend fun testConnection(rawUrl: String, rawToken: String): Result<MuseSyncCodec.PingInfo> =
        withContext(Dispatchers.IO) {
            val base = MuseSyncCodec.normalizeBaseUrl(rawUrl)
            val token = rawToken.trim()
            if (base.isEmpty() || (!base.startsWith("https://") && !base.startsWith("http://"))) {
                return@withContext Result.failure(IllegalArgumentException("请填写以 https:// 开头的 Worker 服务地址"))
            }
            if (token.isEmpty()) {
                return@withContext Result.failure(IllegalArgumentException("请填写访问密钥（Bearer Token）"))
            }
            try {
                val (status, body) = httpRequest("GET", "$base/api/ping", token, null)
                if (status !in 200..299) {
                    return@withContext Result.failure(IllegalStateException(extractError(status, body)))
                }
                Result.success(MuseSyncCodec.parsePingResponse(body))
            } catch (e: Exception) {
                Result.failure(IllegalStateException("连接失败：${e.message ?: "请检查网络和地址"}"))
            }
        }

    /**
     * 执行一次双向同步。
     * @param forceFullReplace 为 true 时以本机当前全部非私密数据整表覆盖云端 D1。
     * @return 成功返回 null，失败返回中文错误原因。
     */
    suspend fun syncNow(ctx: Context, forceFullReplace: Boolean = false): String? =
        withContext(Dispatchers.IO) {
            val app = ctx.applicationContext
            val base = MuseConfig.url(app)
            val token = MuseConfig.token(app)
            if (base.isBlank() || token.isBlank()) return@withContext "请先填写桥接服务地址和访问密钥"

            mutex.withLock {
                syncing.value = true
                try {
                    val db = AppDatabase.get(app)
                    val bf = baselineFile(app)
                    val savedBaseline = if (forceFullReplace) null else MuseSyncCodec.decodeBaseline(
                        if (bf.exists()) bf.readText(Charsets.UTF_8) else null
                    )
                    val sinceSeq = if (forceFullReplace || savedBaseline == null) 0L else MuseConfig.lastSeq(app)

                    // 首次连接（还没有基线且非强制覆盖）时，先空推拉一次 Muse 里可能已新建的数据，合并后再推送本机全量，两边都不丢数据
                    var pulledCount = 0
                    var currentSeq = sinceSeq
                    if (savedBaseline == null && !forceFullReplace) {
                        val pullJson = MuseSyncCodec.buildSyncRequestJson(
                            sinceSeq = 0L,
                            fullReplace = false,
                            dailyTime = SettingsStore.get(app).dailyTime,
                            timezone = ZoneId.systemDefault().id,
                            upserts = emptyMap(),
                            deletes = emptyMap()
                        )
                        val (st0, body0) = httpRequest("POST", "$base/api/sync", token, pullJson)
                        if (st0 !in 200..299) {
                            val err = extractError(st0, body0)
                            MuseConfig.recordError(app, err)
                            return@withLock err
                        }
                        val resp0 = MuseSyncCodec.parseSyncResponse(body0)
                        if (resp0.remoteChanges.isNotEmpty()) {
                            applyRemoteChanges(app, db, resp0.remoteChanges)
                            pulledCount += resp0.remoteChanges.size
                        }
                        currentSeq = resp0.newSeq
                    }

                    // 读取本机最新非私密数据，计算相对于基线的增量（首次或全量覆盖时 baseline 为空，所有非私密数据都会作为 upserts 上传）
                    val localNow = loadLocalSnapshot(db)
                    val diff = MuseSyncCodec.computeDiff(localNow, savedBaseline ?: emptyMap())
                    val pushedCount = diff.upserts.values.sumOf { it.size } + diff.deletes.values.sumOf { it.size }

                    val reqJson = MuseSyncCodec.buildSyncRequestJson(
                        sinceSeq = currentSeq,
                        fullReplace = forceFullReplace,
                        dailyTime = SettingsStore.get(app).dailyTime,
                        timezone = ZoneId.systemDefault().id,
                        upserts = diff.upserts,
                        deletes = diff.deletes
                    )
                    val (status, body) = httpRequest("POST", "$base/api/sync", token, reqJson)
                    if (status !in 200..299) {
                        val err = extractError(status, body)
                        MuseConfig.recordError(app, err)
                        return@withLock err
                    }

                    val resp = MuseSyncCodec.parseSyncResponse(body)
                    var scheduleAffected = false
                    if (resp.remoteChanges.isNotEmpty()) {
                        scheduleAffected = applyRemoteChanges(app, db, resp.remoteChanges)
                        pulledCount += resp.remoteChanges.size
                    } else if (pulledCount > 0) {
                        scheduleAffected = true
                    }

                    // 重新生成最终合并后的基线并落盘
                    val finalSnapshot = if (resp.remoteChanges.isNotEmpty()) loadLocalSnapshot(db) else localNow
                    bf.writeText(MuseSyncCodec.encodeBaseline(MuseSyncCodec.toBaseline(finalSnapshot)), Charsets.UTF_8)

                    if (scheduleAffected) {
                        Upkeep.runAll(app)
                    }
                    if (pulledCount > 0) {
                        try { WidgetUpdater.sync(app) } catch (_: Exception) { }
                    }

                    val summary = when {
                        forceFullReplace -> "已全量推送 ${resp.counts.values.sum()} 条记录"
                        pulledCount == 0 && pushedCount == 0 -> "已是最新（云端共 ${resp.counts.values.sum()} 条）"
                        else -> "拉取 $pulledCount 项 · 上传 $pushedCount 项"
                    }
                    MuseConfig.recordSuccess(app, resp.newSeq, summary)
                    null
                } catch (e: Exception) {
                    val err = "同步失败：${e.message ?: "网络异常"}"
                    MuseConfig.recordError(app, err)
                    err
                } finally {
                    syncing.value = false
                    version.intValue++
                }
            }
        }

    private suspend fun loadLocalSnapshot(db: AppDatabase): Map<String, Map<String, MuseSyncCodec.LocalItem>> =
        MuseSyncCodec.buildLocalItems(
            reminders = db.reminderDao().getAll(),
            diaries = db.diaryDao().getAll(),
            moods = db.moodDao().getAll(),
            birthdays = db.birthdayDao().getAll(),
            alarms = db.alarmDao().getAll(),
            medications = db.medDao().getMeds(),
            medLogs = db.medDao().getLogs(),
            medicalRecords = db.medDao().getRecords()
        )

    /**
     * 在单个数据库事务里把 Muse 端产生的变更写入本机 Room 数据库。
     * 返回是否改动了需要重排提醒/闹钟的表（生日、提醒、闹钟、用药、就医复诊）。
     */
    private suspend fun applyRemoteChanges(
        app: Context,
        db: AppDatabase,
        changes: List<MuseSyncCodec.RemoteChange>
    ): Boolean {
        var needReschedule = false
        val resolveImg: (String) -> String? = { src ->
            DiaryBackupText.imagePathOf(src)?.takeIf { File(app.filesDir, it).exists() }
        }
        val resolveFile: (String) -> String? = { src ->
            DiaryBackupText.filePathOf(src)?.takeIf { File(app.filesDir, it).exists() }
        }

        db.withTransaction {
            val privateMedIds = db.medDao().getMeds().filter { it.isPrivate }.map { it.id }.toSet()

            for (c in changes) {
                when (c.entity) {
                    "reminders" -> {
                        val existing = db.reminderDao().getById(c.itemId)
                        if (existing?.isPrivate == true) continue
                        if (c.op == "delete") {
                            if (existing != null) { db.reminderDao().delete(existing); needReschedule = true }
                        } else if (c.payload != null) {
                            MuseSyncCodec.parseReminder(c.payload, existing)?.let {
                                db.reminderDao().upsert(it); needReschedule = true
                            }
                        }
                    }
                    "diary" -> {
                        val existing = db.diaryDao().getById(c.itemId)
                        if (existing?.isPrivate == true) continue
                        if (c.op == "delete") {
                            if (existing != null) db.diaryDao().delete(existing)
                        } else if (c.payload != null) {
                            MuseSyncCodec.parseDiary(c.payload, existing, resolveImg, resolveFile)?.let {
                                db.diaryDao().upsert(it)
                            }
                        }
                    }
                    "mood_logs" -> {
                        if (c.op == "delete") {
                            db.moodDao().delete(c.itemId)
                        } else if (c.payload != null) {
                            MuseSyncCodec.parseMood(c.payload)?.let { db.moodDao().upsert(it) }
                        }
                    }
                    "birthdays" -> {
                        val existing = db.birthdayDao().getById(c.itemId)
                        if (existing?.isPrivate == true) continue
                        if (c.op == "delete") {
                            if (existing != null) { db.birthdayDao().delete(existing); needReschedule = true }
                        } else if (c.payload != null) {
                            MuseSyncCodec.parseBirthday(c.payload, existing)?.let {
                                db.birthdayDao().upsert(it); needReschedule = true
                            }
                        }
                    }
                    "alarms" -> {
                        val existing = db.alarmDao().getById(c.itemId)
                        if (existing?.isPrivate == true) continue
                        if (c.op == "delete") {
                            if (existing != null) { db.alarmDao().delete(existing); needReschedule = true }
                        } else if (c.payload != null) {
                            MuseSyncCodec.parseAlarm(c.payload, existing)?.let {
                                db.alarmDao().upsert(it); needReschedule = true
                            }
                        }
                    }
                    "medications" -> {
                        val existing = db.medDao().getMed(c.itemId)
                        if (existing?.isPrivate == true) continue
                        if (c.op == "delete") {
                            if (existing != null) { db.medDao().deleteMed(c.itemId); needReschedule = true }
                        } else if (c.payload != null) {
                            MuseSyncCodec.parseMedication(c.payload, existing)?.let {
                                db.medDao().upsertMed(it); needReschedule = true
                            }
                        }
                    }
                    "med_logs" -> {
                        if (c.op == "delete") {
                            db.medDao().deleteLog(c.itemId); needReschedule = true
                        } else if (c.payload != null) {
                            MuseSyncCodec.parseMedLog(c.payload, privateMedIds)?.let {
                                db.medDao().upsertLog(it); needReschedule = true
                            }
                        }
                    }
                    "medical_records" -> {
                        val existing = db.medDao().getRecord(c.itemId)
                        if (existing?.isPrivate == true) continue
                        if (c.op == "delete") {
                            if (existing != null) { db.medDao().deleteRecord(c.itemId); needReschedule = true }
                        } else if (c.payload != null) {
                            MuseSyncCodec.parseMedicalRecord(c.payload, existing)?.let {
                                db.medDao().upsertRecord(it); needReschedule = true
                            }
                        }
                    }
                }
            }
        }
        return needReschedule
    }

    private fun httpRequest(
        method: String,
        url: String,
        token: String,
        jsonBody: String?
    ): Pair<Int, String> {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.connectTimeout = 15_000
        conn.readTimeout = 30_000
        conn.setRequestProperty("Authorization", "Bearer $token")
        conn.setRequestProperty("Accept", "application/json")
        if (jsonBody != null) {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            conn.outputStream.use { it.write(jsonBody.toByteArray(Charsets.UTF_8)) }
        }
        val status = conn.responseCode
        val stream = if (status in 200..299) conn.inputStream else (conn.errorStream ?: conn.inputStream)
        val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
        return status to text
    }

    @Suppress("UNCHECKED_CAST")
    private fun extractError(status: Int, body: String): String {
        val parsed = try { MiniJson.parse(body) as? Map<String, Any?> } catch (_: Exception) { null }
        val msg = parsed?.get("error") as? String
        return when {
            status == 401 -> msg ?: "访问密钥（Bearer Token）不正确"
            status == 503 -> msg ?: "服务端尚未设置 BRIDGE_TOKEN"
            !msg.isNullOrBlank() -> msg
            else -> "HTTP $status"
        }
    }
}

/** 后台定时双向同步任务：确保在手机未打开日迹界面时，你在 Meta Muse 里设的提醒和闹钟也能同步到手机并准点响铃 */
class MuseSyncWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        if (!MuseConfig.configured(applicationContext) || !MuseConfig.autoSync(applicationContext)) {
            return Result.success()
        }
        val err = MuseSync.syncNow(applicationContext, forceFullReplace = false)
        return if (err == null) Result.success() else if (runAttemptCount < 2) Result.retry() else Result.success()
    }
}
