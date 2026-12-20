package app.birthdayreminder.notify

import android.Manifest
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.RingtoneManager
import android.os.Build
import android.widget.RemoteViews
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import app.birthdayreminder.MainActivityCompose
import app.birthdayreminder.R
import app.birthdayreminder.data.AppDatabase
import app.birthdayreminder.data.MedLog
import app.birthdayreminder.data.Medication
import app.birthdayreminder.domain.DeliveryPlan
import app.birthdayreminder.domain.MedLogic
import app.birthdayreminder.domain.MedicalLogic
import app.birthdayreminder.domain.Modules
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.util.UUID

/** 服药的记录操作（界面和通知按钮共用）：已服用（扣库存、低库存提醒）、跳过、撤销、临时加一次 */
object MedActions {
    /**
     * 记完之后等重排做完再返回。以前是另开一个协程“发出去就不管”：点通知上的“已服用”时广播一结束，
     * OPPO 等系统马上冻结或杀掉日迹，重排刚把旧定时取消、新的还没排上就断了，当天后面的吃药提醒全没了，
     * 要等凌晨检修才当成漏掉的补发（晚上 9 点的药半夜才弹）
     */
    private suspend fun resched(app: Context) = MedScheduler.rescheduleSafe(app)

    /** 在 App 里记了这一次：通知栏上还挂着的那条收掉，没处理的再提醒和稍后提醒也取消 */
    private fun settle(app: Context, medId: String, date: String, time: String) {
        val nid = MedScheduler.notifId(MedLogic.doseKey(medId, date, time))
        MedNag.cancel(app, nid)
        MedSnooze.cancel(app, nid)
        app.getSystemService(NotificationManager::class.java).cancel(nid)
    }

    suspend fun take(ctx: Context, medId: String, date: String, time: String, amount: Double, scheduled: Boolean = true) {
        val app = ctx.applicationContext
        val dao = AppDatabase.get(app).medDao()
        val med = dao.getMed(medId) ?: return
        val id = if (scheduled) MedLogic.doseKey(medId, date, time) else UUID.randomUUID().toString()
        val old = if (scheduled) dao.getLogs().firstOrNull { it.id == id } else null
        dao.upsertLog(MedLog(id, medId, med.name, date, time, amount, "taken", System.currentTimeMillis(), scheduled))
        if (scheduled) settle(app, medId, date, time)
        // 之前没吃过（或之前是跳过）才扣库存，避免重复扣
        if (old?.status != "taken") {
            val after = med.copy(stock = MedLogic.afterTake(med.stock, amount), updatedAt = System.currentTimeMillis())
            dao.upsertMed(after)
            if (MedLogic.isLow(after) && !MedLogic.isLow(med)) MedNotify.lowStock(app, after)
        }
        resched(app)
    }

    suspend fun skip(ctx: Context, medId: String, date: String, time: String, amount: Double) {
        val app = ctx.applicationContext
        val dao = AppDatabase.get(app).medDao()
        val med = dao.getMed(medId) ?: return
        val id = MedLogic.doseKey(medId, date, time)
        val old = dao.getLogs().firstOrNull { it.id == id }
        // 从“已服用”改成“跳过”：把扣掉的库存加回来
        if (old?.status == "taken" && med.stock != null) dao.upsertMed(med.copy(stock = med.stock + old.amount))
        dao.upsertLog(MedLog(id, medId, med.name, date, time, amount, "skipped", System.currentTimeMillis(), true))
        settle(app, medId, date, time)
        resched(app)
    }

    /** 记成某个时间吃的（避孕药历史里改时间、补记用）；之前没吃过才扣库存 */
    suspend fun takeAt(ctx: Context, medId: String, date: String, time: String, amount: Double, actionAt: Long) {
        val app = ctx.applicationContext
        val dao = AppDatabase.get(app).medDao()
        val med = dao.getMed(medId) ?: return
        val id = MedLogic.doseKey(medId, date, time)
        val old = dao.getLogs().firstOrNull { it.id == id }
        dao.upsertLog(MedLog(id, medId, med.name, date, time, amount, "taken", actionAt, true))
        settle(app, medId, date, time)
        if (old?.status != "taken") dao.upsertMed(med.copy(stock = MedLogic.afterTake(med.stock, amount)))
        resched(app)
    }

    /** 撤销一条记录（吃过的话把库存加回来） */
    suspend fun undo(ctx: Context, log: MedLog) {
        val app = ctx.applicationContext
        val dao = AppDatabase.get(app).medDao()
        dao.deleteLog(log.id)
        if (log.status == "taken") dao.getMed(log.medId)?.let { m -> if (m.stock != null) dao.upsertMed(m.copy(stock = m.stock + log.amount)) }
        resched(app)
    }
}

/** 用药通知：单独的通知渠道（可以单独设置铃声、重要程度）。私密的药品和就医记录照样提醒，但不写药名、病情 */
object MedNotify {
    /** 通知里显示的药名：私密药品不写名字（空字符串），免得在锁屏和通知栏露出来 */
    fun shownName(m: Medication) = if (m.isPrivate) "" else m.name

    const val CHANNEL = "medication"
    private const val LOW_BASE = 32000
    private const val EXP_BASE = 33000

    /** 设成“像闹钟一样响”的药走这个渠道：闹钟铃声，一直响到点了按钮或划掉 */
    const val CHANNEL_RING = "medication_ring"

    fun ensureChannel(ctx: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CHANNEL) == null) {
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "用药提醒", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "到点吃药、库存不足、药品过期"
                if (nm.isNotificationPolicyAccessGranted) setBypassDnd(true)   // 有勿扰权限：勿扰时也照常提醒
            })
        }
        if (nm.getNotificationChannel(CHANNEL_RING) == null) {
            nm.createNotificationChannel(NotificationChannel(CHANNEL_RING, "用药提醒（响铃）", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "设成“像闹钟一样响”的药：用闹钟铃声，一直响到点“已服用 / 跳过”"
                setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM),
                    AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
                enableVibration(true)
                if (nm.isNotificationPolicyAccessGranted) setBypassDnd(true)
            })
        }
    }

    private fun allowed(ctx: Context) = Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun openApp(ctx: Context) = PendingIntent.getActivity(ctx, 0,
        Intent(ctx, MainActivityCompose::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra("li_open", "med"),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    /** 到点吃药：自定义通知放进“已服用 / 10分后 / 1小时后 / 跳过”四个一键按钮（收起态右侧也直接出“已服用”）；round > 0 是没处理之后的第几次再提醒 */
    fun dose(ctx: Context, notifId: Int, medId: String, name: String, dosage: String, date: String, time: String, amount: Double, unit: String, round: Int = 0) {
        ensureChannel(ctx)
        if (!allowed(ctx)) return
        fun extras(i: Intent) = i
            .putExtra("nid", notifId).putExtra("medId", medId).putExtra("name", name).putExtra("dosage", dosage)
            .putExtra("date", date).putExtra("time", time).putExtra("amount", amount).putExtra("unit", unit)
        fun action(act: String, code: Int, minutes: Int? = null): PendingIntent {
            val i = extras(Intent(ctx, MedReceiver::class.java).setAction(act))
            if (minutes != null) i.putExtra("minutes", minutes)
            return PendingIntent.getBroadcast(ctx, notifId * 8 + code, i,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }
        val takePi = action(MedReceiver.ACTION_TAKE, 1)
        val skipPi = action(MedReceiver.ACTION_SKIP, 2)
        val snooze10Pi = action(MedReceiver.ACTION_SNOOZE, 3, minutes = 10)
        val snooze60Pi = action(MedReceiver.ACTION_SNOOZE, 4, minutes = 60)

        val ring = medId in Prefs.medRingIds(ctx)
        val head = if (round > 0) "💊 还没吃药" else "💊 该吃药了"
        val title = if (name.isBlank()) head else "$head：$name"
        val text = "$time · " + (dosage.ifBlank { MedLogic.fmt(amount) + unit }) + (if (round > 0) " · 第 ${round + 1} 次提醒" else "")

        // 安卓原生通知最多只能显示 3 个按钮，改用 DecoratedCustomViewStyle（保留系统通知外壳）把 4 个按钮全做成一键操作：
        // 收起态限高 48dp，右侧直出“已服用”；展开态和悬浮横幅直接展示 4 个按钮
        val collapsed = RemoteViews(ctx.packageName, R.layout.notif_med_collapsed).apply {
            setTextViewText(R.id.med_notif_title, title)
            setTextViewText(R.id.med_notif_text, text)
            setOnClickPendingIntent(R.id.med_notif_btn_take, takePi)
        }
        val expanded = RemoteViews(ctx.packageName, R.layout.notif_med_expanded).apply {
            setTextViewText(R.id.med_notif_title, title)
            setTextViewText(R.id.med_notif_text, text)
            setOnClickPendingIntent(R.id.med_notif_btn_take, takePi)
            setOnClickPendingIntent(R.id.med_notif_btn_snooze_10, snooze10Pi)
            setOnClickPendingIntent(R.id.med_notif_btn_snooze_60, snooze60Pi)
            setOnClickPendingIntent(R.id.med_notif_btn_skip, skipPi)
        }

        val n = NotificationCompat.Builder(ctx, if (ring) CHANNEL_RING else CHANNEL)
            .setSmallIcon(android.R.drawable.ic_popup_reminder)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.DecoratedCustomViewStyle())
            .setCustomContentView(collapsed)
            .setCustomBigContentView(expanded)
            .setCustomHeadsUpContentView(expanded)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setAutoCancel(true)
            .setContentIntent(openApp(ctx))
            .apply { if (ring) setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM), AudioManager.STREAM_ALARM) }   // 安卓 8 以下没有渠道，铃声设在通知上
            .build()
        // 响铃的药：铃声一直重复，直到点了按钮或把通知划掉
        if (ring) n.flags = n.flags or Notification.FLAG_INSISTENT
        ctx.getSystemService(NotificationManager::class.java).notify(notifId, n)
    }

    /** 复诊提醒 */
    fun followUp(ctx: Context, nid: Int, title: String, text: String) {
        ensureChannel(ctx)
        if (!allowed(ctx)) return
        val n = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_popup_reminder)
            .setContentTitle(title).setContentText(text)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true).setContentIntent(openApp(ctx)).build()
        ctx.getSystemService(NotificationManager::class.java).notify(nid, n)
    }

    fun lowStock(ctx: Context, m: Medication) {
        ensureChannel(ctx)
        if (!allowed(ctx)) return
        val n = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_popup_reminder)
            .setContentTitle(if (m.isPrivate) "💊 有一种药快吃完了" else "💊 ${m.name} 快吃完了")
            .setContentText("还剩 ${MedLogic.fmt(m.stock ?: 0.0)}${m.unit}，记得补药")
            .setAutoCancel(true).setContentIntent(openApp(ctx)).build()
        ctx.getSystemService(NotificationManager::class.java).notify(LOW_BASE + (m.id.hashCode() and 0x3FF), n)
    }

    fun expired(ctx: Context, m: Medication) {
        ensureChannel(ctx)
        if (!allowed(ctx)) return
        val n = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_popup_reminder)
            .setContentTitle(if (m.isPrivate) "💊 有一种药已过有效期" else "💊 ${m.name} 已过有效期")
            .setContentText("有效期到 ${m.expiry}，请检查后再服用")
            .setAutoCancel(true).setContentIntent(openApp(ctx)).build()
        ctx.getSystemService(NotificationManager::class.java).notify(EXP_BASE + (m.id.hashCode() and 0x3FF), n)
    }
}

/**
 * 用药提醒的排程：接下来 48 小时里还没记录的每一次服药，各排一个准时闹钟。
 * 每次提醒响了都会再往后排一次，所以不打开 App 也能一直提醒下去。
 */
object MedScheduler {
    private const val BASE = 30000
    private const val MAX = 60
    private const val PREF = "med_sched"
    private const val FU_BASE = 35000
    private const val FU_MAX = 40
    const val GROUP = "med"

    /** 通知编号按这一次服药固定下来：重排时顺序会变，用序号的话后面的提醒会顶掉还没处理的通知 */
    fun notifId(doseKey: String) = BASE + 1000 + Math.floorMod(doseKey.hashCode(), 1000)   // 31000–31999，不和低库存（32000 起）撞

    fun reschedule(ctx: Context) {
        val app = ctx.applicationContext
        CoroutineScope(Dispatchers.IO).launch { try { rescheduleNow(app) } catch (e: Exception) { } }
    }

    suspend fun rescheduleNow(app: Context) = withContext(Dispatchers.IO) { Delivery.lock.withLock { rescheduleLocked(app) } }

    /** 重排做完再返回，出错不往外抛。能等的地方都用这个，不要用 reschedule()“发出去就不管” */
    suspend fun rescheduleSafe(ctx: Context) {
        try { rescheduleNow(ctx.applicationContext) } catch (e: Exception) { }
    }

    private suspend fun rescheduleLocked(app: Context) {
        val dao = AppDatabase.get(app).medDao()
        // 用药就医功能关掉了：取消所有用药和复诊提醒，不再排新的
        val on = Prefs.moduleOn(app, Modules.MED)
        val meds = if (on) dao.getMeds() else emptyList()
        val logs = dao.getLogs()
        val am = app.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val sp = app.getSharedPreferences(PREF, Context.MODE_PRIVATE)
        val zone = ZoneId.systemDefault()
        // 往前多看 6 小时：到点时被推迟、又赶上重排的那一次，还没记录就补发（见 DeliveryPlan）
        val ups = MedLogic.upcoming(meds, logs, LocalDateTime.now().minusHours(6), zone, hours = 54, max = MAX)
        val byKey = ups.associateBy { it.dose.key }
        val slots = DeliveryPlan.plan(ups.map { it.dose.key to it.at }, Delivery.promised(app, GROUP), System.currentTimeMillis()).take(MAX)
        val byId = meds.associateBy { it.id }
        // 先记“答应过”再排：排到一半被打断，没排上的也在名单里，下次检修会当成漏掉的补发
        Delivery.savePromised(app, GROUP, slots.map { it.key })
        slots.forEachIndexed { i, slot ->
            val u = byKey.getValue(slot.key)
            val m = byId[u.dose.medId] ?: return@forEachIndexed
            val intent = Intent(app, MedReceiver::class.java).setAction(MedReceiver.ACTION_SHOW)
                .putExtra("nid", notifId(u.dose.key)).putExtra("medId", m.id).putExtra("name", MedNotify.shownName(m)).putExtra("dosage", if (m.isPrivate) "" else m.dosage)
                .putExtra("date", u.dose.date.toString()).putExtra("time", u.dose.time).putExtra("amount", u.dose.amount).putExtra("unit", m.unit)
                .putExtra(Delivery.EXTRA_KEY, slot.key).putExtra(Delivery.EXTRA_AT, slot.fireAt).putExtra(Delivery.EXTRA_DUE, slot.due)
            val pi = PendingIntent.getBroadcast(app, BASE + i, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            Delivery.setExact(app, slot.fireAt, pi)
        }
        // 同一个请求码再排一次会直接顶掉旧的，所以先排新的、最后只取消多出来的：
        // 重排中途被系统打断，手里也还有一套完整的定时，不会出现旧的取消了、新的没排上
        for (i in slots.size until maxOf(sp.getInt("count", MAX), 1)) {
            am.cancel(PendingIntent.getBroadcast(app, BASE + i, Intent(app, MedReceiver::class.java).setAction(MedReceiver.ACTION_SHOW),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
        }
        sp.edit().putInt("count", slots.size).apply()

        // 复诊：前一天 20:00、当天 09:00 各提醒一次（复诊不多，提前排好，不受 48 小时限制）
        val nowMs = System.currentTimeMillis()
        var n = 0
        for (f in MedicalLogic.upcomingFollowUps(if (on) dao.getRecords() else emptyList(), LocalDate.now())) {
            val text = if (f.record.isPrivate) "打开日迹查看" else MedicalLogic.followUpText(f.record)
            for ((at, title) in listOf(
                f.date.minusDays(1).atTime(20, 0) to "🏥 明天要复诊",
                f.date.atTime(9, 0) to "🏥 今天要复诊"
            )) {
                val ms = at.atZone(zone).toInstant().toEpochMilli()
                if (ms <= nowMs || n >= FU_MAX) continue
                val intent = Intent(app, MedReceiver::class.java).setAction(MedReceiver.ACTION_FOLLOWUP)
                    .putExtra("nid", FU_BASE + 500 + n).putExtra("title", title).putExtra("text", text)
                    .putExtra("medId", "-").putExtra("date", f.date.toString()).putExtra("time", "09:00")
                val pi = PendingIntent.getBroadcast(app, FU_BASE + n, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
                Delivery.setExact(app, ms, pi)
                n++
            }
        }
        for (i in n until maxOf(sp.getInt("fu_count", FU_MAX), 1)) {
            am.cancel(PendingIntent.getBroadcast(app, FU_BASE + i, Intent(app, MedReceiver::class.java).setAction(MedReceiver.ACTION_FOLLOWUP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
        }
        sp.edit().putInt("fu_count", n).apply()
        // 有效期：过期的药每天最多提醒一次
        val today = LocalDate.now()
        for (m in meds) {
            if (!m.active) continue
            val past = MedLogic.daysPastExpiry(m, today) ?: continue
            val key = "exp_${m.id}"
            if (past >= 0 && sp.getString(key, "") != today.toString()) {
                MedNotify.expired(app, m)
                sp.edit().putString(key, today.toString()).apply()
            }
        }
    }
}

/**
 * 吃药通知弹出来以后没处理（没点已服用 / 跳过，划掉了、没看到）：隔一段时间再提醒一次，最多几次（设置 → 通知）。
 * 用“稍后提醒”同一套记录，手机重启后也会排回来；记了已服用 / 跳过、点了“稍后提醒”就取消。
 */
object MedNag {
    private const val BASE = 38000

    private fun code(nid: Int) = BASE + Math.floorMod(nid, 1000)

    /** 排第 round 次再提醒（round 从 1 开始），超过设置的次数就不排 */
    fun schedule(ctx: Context, src: Intent, round: Int) {
        val app = ctx.applicationContext
        val minutes = Prefs.medNagMinutes(app)
        if (minutes <= 0 || round > Prefs.medNagMax(app)) return
        val nid = src.getIntExtra("nid", 0)
        val i = Intent(app, MedReceiver::class.java).setAction(MedReceiver.ACTION_NAG).putExtras(src).putExtra("round", round)
        Delivery.snooze(app, code(nid), i, System.currentTimeMillis() + minutes * 60_000L)
    }

    fun cancel(ctx: Context, nid: Int) {
        val app = ctx.applicationContext
        val am = app.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        am.cancel(PendingIntent.getBroadcast(app, code(nid), Intent(app, MedReceiver::class.java).setAction(MedReceiver.ACTION_NAG),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
        Delivery.forgetSnooze(app, code(nid))
    }
}

/**
 * 吃药通知点“稍后提醒”后排出来的那一次（10 分钟后 / 1 小时后）：
 * 取消原通知和没处理的再提醒，记在 Delivery 里手机重启也不丢；还没到点就在 App 里记了服药的话，一起取消。
 */
object MedSnooze {
    private const val BASE = 34000
    val OPTIONS = listOf(10 to "10 分钟后", 60 to "1 小时后")

    fun label(minutes: Int): String =
        OPTIONS.firstOrNull { it.first == minutes }?.second
            ?: if (minutes % 60 == 0) "${minutes / 60} 小时后" else "${minutes} 分钟后"

    private fun code(nid: Int) = BASE + Math.floorMod(nid, 1000)

    fun schedule(ctx: Context, src: Intent, minutes: Int) {
        val app = ctx.applicationContext
        val nid = src.getIntExtra("nid", 0)
        MedNag.cancel(app, nid)
        app.getSystemService(NotificationManager::class.java).cancel(nid)
        val i = Intent(app, MedReceiver::class.java).setAction(MedReceiver.ACTION_SHOW)
            .putExtra("nid", nid)
            .putExtra("medId", src.getStringExtra("medId"))
            .putExtra("name", src.getStringExtra("name") ?: "")
            .putExtra("dosage", src.getStringExtra("dosage") ?: "")
            .putExtra("date", src.getStringExtra("date"))
            .putExtra("time", src.getStringExtra("time"))
            .putExtra("amount", src.getDoubleExtra("amount", 1.0))
            .putExtra("unit", src.getStringExtra("unit") ?: "")
        // 记下来，重启手机后也会重新排上
        Delivery.snooze(app, code(nid), i, System.currentTimeMillis() + minutes * 60_000L)
    }

    fun cancel(ctx: Context, nid: Int) {
        val app = ctx.applicationContext
        val am = app.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        am.cancel(PendingIntent.getBroadcast(app, code(nid), Intent(app, MedReceiver::class.java).setAction(MedReceiver.ACTION_SHOW),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
        Delivery.forgetSnooze(app, code(nid))
    }
}

/** 到点弹通知；处理通知上的“已服用 / 10分后 / 1小时后 / 跳过”一键按钮 */
class MedReceiver : BroadcastReceiver() {
    companion object {
        const val ACTION_SHOW = "app.birthdayreminder.MED_SHOW"
        const val ACTION_TAKE = "app.birthdayreminder.MED_TAKE"
        const val ACTION_SKIP = "app.birthdayreminder.MED_SKIP"
        const val ACTION_SNOOZE = "app.birthdayreminder.MED_SNOOZE"
        const val ACTION_FOLLOWUP = "app.birthdayreminder.MED_FOLLOWUP"
        const val ACTION_NAG = "app.birthdayreminder.MED_NAG"
    }

    override fun onReceive(context: Context, intent: Intent) {
        val app = context.applicationContext
        val nid = intent.getIntExtra("nid", 0)
        if (intent.action == ACTION_FOLLOWUP) {
            MedNotify.followUp(app, nid, intent.getStringExtra("title") ?: "🏥 复诊提醒", intent.getStringExtra("text") ?: "")
            return
        }
        val medId = intent.getStringExtra("medId") ?: return
        val name = intent.getStringExtra("name") ?: ""
        val dosage = intent.getStringExtra("dosage") ?: ""
        val date = intent.getStringExtra("date") ?: return
        val time = intent.getStringExtra("time") ?: return
        val amount = intent.getDoubleExtra("amount", 1.0)
        val unit = intent.getStringExtra("unit") ?: ""
        when (intent.action) {
            ACTION_SHOW -> {
                // 以前只在冷启动 App、点通知按钮时才排后面 48 小时的提醒：App 一直开在后台、通知又没点，
                // 两天后就不再提醒了。现在每响一次就接着往后排
                val pending = goAsync()
                CoroutineScope(Dispatchers.IO).launch {
                    try {
                        // 补发的和原来那次都到了，只弹一次
                        if (Delivery.claim(app, MedScheduler.GROUP, intent)) {
                            // 稍后提醒（尤其是 1 小时后）还没到点时，可能已经在 App 里记了服药，或者药删了、停用了
                            val dao = AppDatabase.get(app).medDao()
                            val med = dao.getMed(medId)
                            val logged = dao.getLogs().any { it.id == MedLogic.doseKey(medId, date, time) }
                            if (med != null && med.active && !logged) {
                                val shownName = MedNotify.shownName(med)
                                val shownDosage = if (med.isPrivate) "" else med.dosage
                                MedNotify.dose(app, nid, medId, shownName, shownDosage, date, time, amount, unit)
                                MedNag.schedule(app, Intent(intent).putExtra("name", shownName).putExtra("dosage", shownDosage), 1)
                            }
                        }
                        MedScheduler.rescheduleNow(app)
                    } catch (e: Exception) { } finally { pending.finish() }
                }
            }
            ACTION_NAG -> {
                val pending = goAsync()
                CoroutineScope(Dispatchers.IO).launch {
                    try {
                        Delivery.claim(app, MedScheduler.GROUP, intent)      // 只为划掉重启后要重排的记录
                        // 这一次已经记了已服用 / 跳过，或者药删了、停用了：不再催
                        val dao = AppDatabase.get(app).medDao()
                        val med = dao.getMed(medId)
                        val logged = dao.getLogs().any { it.id == MedLogic.doseKey(medId, date, time) }
                        if (med != null && med.active && !logged) {
                            val round = intent.getIntExtra("round", 1)
                            MedNotify.dose(app, nid, medId, name, dosage, date, time, amount, unit, round)
                            MedNag.schedule(app, intent, round + 1)
                        }
                    } catch (e: Exception) { } finally { pending.finish() }
                }
            }
            ACTION_SNOOZE -> {
                val minutes = intent.getIntExtra("minutes", 10).coerceAtLeast(1)
                MedSnooze.schedule(app, intent, minutes)
                Toast.makeText(app, "已设为 ${MedSnooze.label(minutes)}再提醒", Toast.LENGTH_SHORT).show()
            }
            ACTION_TAKE, ACTION_SKIP -> {
                MedNag.cancel(app, nid)
                MedSnooze.cancel(app, nid)
                app.getSystemService(NotificationManager::class.java).cancel(nid)
                val pending = goAsync()
                CoroutineScope(Dispatchers.IO).launch {
                    try {
                        if (intent.action == ACTION_TAKE) MedActions.take(app, medId, date, time, amount)
                        else MedActions.skip(app, medId, date, time, amount)
                    } finally { pending.finish() }
                }
            }
        }
    }
}
