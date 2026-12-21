package app.birthdayreminder.domain

import app.birthdayreminder.ai.MiniJson
import app.birthdayreminder.data.Alarm
import app.birthdayreminder.data.Birthday
import app.birthdayreminder.data.BlockConverter
import app.birthdayreminder.data.DiaryEntity
import app.birthdayreminder.data.MedLog
import app.birthdayreminder.data.MedicalRecord
import app.birthdayreminder.data.Medication
import app.birthdayreminder.data.MoodLog
import app.birthdayreminder.data.Reminder

/**
 * 日迹 <-> Cloudflare Workers (Muse 桥接服务) 双向同步的纯逻辑编解码与差异计算。
 * 不依赖 Android 类：
 * 1. 严格过滤隐私空间记录（isPrivate == true 的条目，以及归属私密药品的服药记录绝不进快照）。
 * 2. 用上次同步成功后的基线（baseline：entity -> id -> 指纹 JSON）对比本机当前非私密数据，
 *    自动算出本机新增/修改（upserts）与删除/移入隐私空间（deletes），无需侵入各个业务编辑页。
 * 3. 解析云端由 Meta Muse 产生的变更（remoteChanges），合并时保留本机独有的铃声路径、日记本地图片与病历照片。
 */
/** 基线结构：表名 -> (记录 ID -> 规范化 JSON 指纹) */
typealias MuseBaseline = Map<String, Map<String, String>>

object MuseSyncCodec {
    val ENTITIES = listOf(
        "reminders", "diary", "mood_logs", "birthdays",
        "alarms", "medications", "med_logs", "medical_records"
    )

    data class LocalItem(
        val id: String,
        val fingerprint: String,
        val wirePayload: Map<String, Any?>
    )

    data class RemoteChange(
        val seq: Long,
        val entity: String,
        val itemId: String,
        val op: String, // "upsert" | "delete"
        val payload: Map<String, Any?>?,
        val at: Long
    )

    data class SyncResponse(
        val remoteChanges: List<RemoteChange>,
        val newSeq: Long,
        val serverTime: Long,
        val counts: Map<String, Int>
    )

    data class PingInfo(
        val latestSeq: Long,
        val lastPhoneSyncAt: Long,
        val totalItems: Int,
        val counts: Map<String, Int>
    )

    data class DiffResult(
        val upserts: Map<String, List<Map<String, Any?>>>,
        val deletes: Map<String, List<String>>
    ) {
        val isEmpty: Boolean
            get() = upserts.values.all { it.isEmpty() } && deletes.values.all { it.isEmpty() }
    }

    // ---------------- 本机实体 -> 云端 Wire Map & 指纹 ----------------

    fun buildLocalItems(
        reminders: List<Reminder>,
        diaries: List<DiaryEntity>,
        moods: List<MoodLog>,
        birthdays: List<Birthday>,
        alarms: List<Alarm>,
        medications: List<Medication>,
        medLogs: List<MedLog>,
        medicalRecords: List<MedicalRecord>,
        nowMs: Long = System.currentTimeMillis()
    ): Map<String, Map<String, LocalItem>> {
        val privateMedIds = medications.filter { it.isPrivate }.map { it.id }.toSet()

        val remMap = reminders.filter { !it.isPrivate }.associate { r ->
            val sortedDone = r.done.filterValues { it }.toSortedMap()
            val core = linkedMapOf<String, Any?>(
                "id" to r.id, "title" to r.title, "date" to r.date, "time" to r.time,
                "repeat" to r.repeat, "advance" to r.advance, "note" to r.note,
                "done" to sortedDone, "intervalUnit" to r.intervalUnit, "intervalN" to r.intervalN
            )
            val wire = LinkedHashMap(core).apply { put("updatedAt", nowMs) }
            r.id to LocalItem(r.id, MiniJson.write(core), wire)
        }

        val diaryMap = diaries.filter { !it.isPrivate }.associate { d ->
            val mdText = DiaryBackupText.blocksToText(BlockConverter.fromJson(d.content))
            val wire = linkedMapOf<String, Any?>(
                "id" to d.id, "date" to d.date, "text" to mdText,
                "locationLat" to d.locationLat, "locationLng" to d.locationLng,
                "locationAddress" to d.locationAddress, "updatedAt" to d.updatedAt
            )
            d.id to LocalItem(d.id, MiniJson.write(wire), wire)
        }

        val moodMap = moods.associate { m ->
            val wire = linkedMapOf<String, Any?>(
                "id" to m.id, "date" to m.date, "at" to m.at, "level" to m.level, "note" to m.note
            )
            m.id to LocalItem(m.id, MiniJson.write(wire), wire)
        }

        val bdayMap = birthdays.filter { !it.isPrivate }.associate { b ->
            val core = linkedMapOf<String, Any?>(
                "id" to b.id, "name" to b.name, "type" to b.type, "year" to b.year,
                "month" to b.month, "day" to b.day, "leap" to b.leap,
                "advance" to b.advance, "note" to b.note
            )
            val wire = LinkedHashMap(core).apply { put("updatedAt", nowMs) }
            b.id to LocalItem(b.id, MiniJson.write(core), wire)
        }

        val alarmMap = alarms.filter { !it.isPrivate }.associate { a ->
            val core = linkedMapOf<String, Any?>(
                "id" to a.id, "time" to a.time, "label" to a.label, "repeat" to a.repeat,
                "days" to a.days, "snooze" to a.snooze, "vibrate" to a.vibrate,
                "enabled" to a.enabled, "onceAt" to a.onceAt
            )
            val wire = LinkedHashMap(core).apply { put("updatedAt", nowMs) }
            a.id to LocalItem(a.id, MiniJson.write(core), wire)
        }

        val medMap = medications.filter { !it.isPrivate }.associate { m ->
            val wire = linkedMapOf<String, Any?>(
                "id" to m.id, "name" to m.name, "dosage" to m.dosage, "note" to m.note,
                "plan" to m.plan, "stock" to m.stock, "unit" to m.unit,
                "lowStock" to m.lowStock, "expiry" to m.expiry, "active" to m.active,
                "updatedAt" to m.updatedAt
            )
            m.id to LocalItem(m.id, MiniJson.write(wire), wire)
        }

        val medLogMap = medLogs.filter { it.medId !in privateMedIds }.associate { l ->
            val wire = linkedMapOf<String, Any?>(
                "id" to l.id, "medId" to l.medId, "medName" to l.medName,
                "date" to l.date, "time" to l.time, "amount" to l.amount,
                "status" to l.status, "actionAt" to l.actionAt, "scheduled" to l.scheduled
            )
            l.id to LocalItem(l.id, MiniJson.write(wire), wire)
        }

        val recMap = medicalRecords.filter { !it.isPrivate }.associate { r ->
            val wire = linkedMapOf<String, Any?>(
                "id" to r.id, "date" to r.date, "illness" to r.illness, "symptoms" to r.symptoms,
                "hospital" to r.hospital, "department" to r.department, "doctor" to r.doctor,
                "advice" to r.advice, "followUp" to r.followUp,
                "medIds" to MedicalLogic.listFromJson(r.medIds), "note" to r.note,
                "updatedAt" to r.updatedAt
            )
            r.id to LocalItem(r.id, MiniJson.write(wire), wire)
        }

        return linkedMapOf(
            "reminders" to remMap,
            "diary" to diaryMap,
            "mood_logs" to moodMap,
            "birthdays" to bdayMap,
            "alarms" to alarmMap,
            "medications" to medMap,
            "med_logs" to medLogMap,
            "medical_records" to recMap
        )
    }

    /** 计算当前非私密数据相对于上次基线的增量差异 */
    fun computeDiff(
        current: Map<String, Map<String, LocalItem>>,
        baseline: MuseBaseline
    ): DiffResult {
        val upserts = LinkedHashMap<String, List<Map<String, Any?>>>()
        val deletes = LinkedHashMap<String, List<String>>()

        for (entity in ENTITIES) {
            val curItems = current[entity].orEmpty()
            val baseItems = baseline[entity].orEmpty()

            val entityUpserts = ArrayList<Map<String, Any?>>()
            for ((id, item) in curItems) {
                if (baseItems[id] != item.fingerprint) {
                    entityUpserts.add(item.wirePayload)
                }
            }

            val entityDeletes = ArrayList<String>()
            for (oldId in baseItems.keys) {
                if (oldId !in curItems) {
                    entityDeletes.add(oldId)
                }
            }

            if (entityUpserts.isNotEmpty()) upserts[entity] = entityUpserts
            if (entityDeletes.isNotEmpty()) deletes[entity] = entityDeletes
        }
        return DiffResult(upserts, deletes)
    }

    fun toBaseline(current: Map<String, Map<String, LocalItem>>): MuseBaseline =
        ENTITIES.associateWith { e -> current[e].orEmpty().mapValues { it.value.fingerprint } }

    fun encodeBaseline(baseline: MuseBaseline): String = MiniJson.write(baseline)

    @Suppress("UNCHECKED_CAST")
    fun decodeBaseline(json: String?): MuseBaseline? {
        if (json.isNullOrBlank()) return null
        val root = try { MiniJson.parse(json) as? Map<String, Any?> } catch (e: Exception) { null } ?: return null
        val out = LinkedHashMap<String, Map<String, String>>()
        for (e in ENTITIES) {
            val sub = root[e] as? Map<String, Any?> ?: emptyMap()
            out[e] = sub.mapNotNull { (k, v) -> (v as? String)?.let { k to it } }.toMap()
        }
        return out
    }

    fun buildSyncRequestJson(
        sinceSeq: Long,
        fullReplace: Boolean,
        dailyTime: String,
        timezone: String,
        upserts: Map<String, List<Map<String, Any?>>>,
        deletes: Map<String, List<String>>
    ): String = MiniJson.write(
        linkedMapOf(
            "sinceSeq" to sinceSeq,
            "fullReplace" to fullReplace,
            "settings" to mapOf("dailyTime" to dailyTime, "timezone" to timezone),
            "upserts" to upserts,
            "deletes" to deletes
        )
    )

    // ---------------- 云端响应解析与远端实体还原 ----------------

    @Suppress("UNCHECKED_CAST")
    private fun asMap(x: Any?): Map<String, Any?>? = x as? Map<String, Any?>
    @Suppress("UNCHECKED_CAST")
    private fun asList(x: Any?): List<Any?>? = x as? List<Any?>
    private fun str(x: Any?, def: String = ""): String = (x as? String) ?: def
    private fun strOrNull(x: Any?): String? = (x as? String)?.takeIf { it.isNotEmpty() }
    private fun num(x: Any?): Double? = when (x) {
        is Number -> x.toDouble()
        is String -> x.toDoubleOrNull()
        else -> null
    }
    private fun int(x: Any?, def: Int = 0): Int = num(x)?.toInt() ?: def
    private fun intOrNull(x: Any?): Int? = num(x)?.toInt()
    private fun long(x: Any?, def: Long = 0L): Long = when (x) {
        is Long -> x
        is Number -> x.toLong()
        is String -> x.toLongOrNull() ?: def
        else -> def
    }
    private fun bool(x: Any?, def: Boolean = false): Boolean = when (x) {
        is Boolean -> x
        is Number -> x.toInt() != 0
        else -> def
    }

    fun parsePingResponse(text: String): PingInfo {
        val root = asMap(MiniJson.parse(text)) ?: throw IllegalArgumentException("响应格式无效")
        val countsMap = asMap(root["counts"]).orEmpty()
        val counts = ENTITIES.associateWith { int(countsMap[it], 0) }
        return PingInfo(
            latestSeq = long(root["latestSeq"], 0L),
            lastPhoneSyncAt = long(root["lastPhoneSyncAt"], 0L),
            totalItems = counts.values.sum(),
            counts = counts
        )
    }

    fun parseSyncResponse(text: String): SyncResponse {
        val root = asMap(MiniJson.parse(text)) ?: throw IllegalArgumentException("同步响应格式无效")
        if (root["ok"] != true) {
            throw IllegalStateException(str(root["error"], "服务端返回失败"))
        }
        val changes = asList(root["remoteChanges"]).orEmpty().mapNotNull { raw ->
            val m = asMap(raw) ?: return@mapNotNull null
            val entity = str(m["entity"])
            val itemId = str(m["itemId"])
            if (entity !in ENTITIES || itemId.isBlank()) return@mapNotNull null
            RemoteChange(
                seq = long(m["seq"]),
                entity = entity,
                itemId = itemId,
                op = if (str(m["op"]) == "delete") "delete" else "upsert",
                payload = asMap(m["payload"]),
                at = long(m["at"], System.currentTimeMillis())
            )
        }
        val countsMap = asMap(root["counts"]).orEmpty()
        val counts = ENTITIES.associateWith { int(countsMap[it], 0) }
        return SyncResponse(
            remoteChanges = changes,
            newSeq = long(root["newSeq"], 0L),
            serverTime = long(root["serverTime"], System.currentTimeMillis()),
            counts = counts
        )
    }

    fun parseReminder(p: Map<String, Any?>, existing: Reminder?): Reminder? {
        if (existing?.isPrivate == true) return null
        val id = str(p["id"]).ifBlank { return null }
        val title = str(p["title"]).ifBlank { return null }
        val doneRaw = asMap(p["done"]).orEmpty()
        val done = doneRaw.mapNotNull { (k, v) -> if (bool(v)) k to true else null }.toMap()
        val repeat = str(p["repeat"], "none")
        return Reminder(
            id = id,
            title = title,
            date = str(p["date"]),
            time = str(p["time"]),
            repeat = repeat,
            advance = int(p["advance"], 0),
            note = str(p["note"]),
            done = done,
            intervalUnit = if (repeat == "interval") strOrNull(p["intervalUnit"]) ?: "day" else null,
            intervalN = if (repeat == "interval") intOrNull(p["intervalN"]) ?: 2 else null,
            isPrivate = false
        )
    }

    /**
     * 把 Muse 编辑过的 Markdown 文本转回 DiaryEntity：
     * 如果原文里带了本机已有的图片/附件路径（如 ![](diary_images/xxx.jpg)），通过 resolveImage / resolveFile 原样保留。
     */
    fun parseDiary(
        p: Map<String, Any?>,
        existing: DiaryEntity?,
        resolveImage: (String) -> String?,
        resolveFile: (String) -> String?
    ): DiaryEntity? {
        if (existing?.isPrivate == true) return null
        val id = str(p["id"]).ifBlank { return null }
        val date = str(p["date"]).ifBlank { return null }
        val mdText = str(p["text"])
        val blocks = DiaryBackupText.toBlocks(
            text = mdText,
            resolveFile = resolveFile,
            keepUnresolved = true,
            resolve = resolveImage
        )
        return DiaryEntity(
            id = id,
            date = date,
            content = BlockConverter.toJson(blocks),
            updatedAt = long(p["updatedAt"], System.currentTimeMillis()),
            locationLat = num(p["locationLat"]) ?: existing?.locationLat,
            locationLng = num(p["locationLng"]) ?: existing?.locationLng,
            locationAddress = if (p.containsKey("locationAddress")) strOrNull(p["locationAddress"]) else existing?.locationAddress,
            isPrivate = false
        )
    }

    fun parseMood(p: Map<String, Any?>): MoodLog? {
        val id = str(p["id"]).ifBlank { return null }
        val date = str(p["date"]).ifBlank { return null }
        return MoodLog(
            id = id,
            date = date,
            at = long(p["at"], System.currentTimeMillis()),
            level = int(p["level"], 3).coerceIn(1, 5),
            note = str(p["note"])
        )
    }

    fun parseBirthday(p: Map<String, Any?>, existing: Birthday?): Birthday? {
        if (existing?.isPrivate == true) return null
        val id = str(p["id"]).ifBlank { return null }
        val name = str(p["name"]).ifBlank { return null }
        val adv = asList(p["advance"])?.mapNotNull { intOrNull(it) }?.ifEmpty { listOf(0, 1) } ?: listOf(0, 1)
        return Birthday(
            id = id,
            name = name,
            type = if (str(p["type"]) == "lunar") "lunar" else "solar",
            year = intOrNull(p["year"]),
            month = int(p["month"], 1).coerceIn(1, 12),
            day = int(p["day"], 1).coerceIn(1, 31),
            leap = bool(p["leap"]),
            advance = adv,
            note = str(p["note"]),
            isPrivate = false
        )
    }

    fun parseAlarm(p: Map<String, Any?>, existing: Alarm?): Alarm? {
        if (existing?.isPrivate == true) return null
        val id = str(p["id"]).ifBlank { return null }
        val days = asList(p["days"])?.mapNotNull { intOrNull(it)?.takeIf { d -> d in 0..6 } } ?: listOf(1, 2, 3, 4, 5)
        return Alarm(
            id = id,
            time = str(p["time"], "07:00"),
            label = str(p["label"]),
            repeat = str(p["repeat"], "once"),
            days = days,
            snooze = int(p["snooze"], 10),
            vibrate = bool(p["vibrate"], true),
            // 保留这台手机上已有的自定义铃声路径，Muse 改时间或开关闹钟不会冲掉铃声
            soundPath = existing?.soundPath,
            soundName = existing?.soundName,
            enabled = bool(p["enabled"], true),
            onceAt = if (p["onceAt"] != null) long(p["onceAt"]) else null,
            isPrivate = false
        )
    }

    fun parseMedication(p: Map<String, Any?>, existing: Medication?): Medication? {
        if (existing?.isPrivate == true) return null
        val id = str(p["id"]).ifBlank { return null }
        val name = str(p["name"]).ifBlank { return null }
        return Medication(
            id = id,
            name = name,
            dosage = str(p["dosage"]),
            note = str(p["note"]),
            plan = str(p["plan"]),
            stock = num(p["stock"]),
            unit = str(p["unit"], "片").ifBlank { "片" },
            lowStock = num(p["lowStock"]),
            expiry = strOrNull(p["expiry"]),
            active = bool(p["active"], true),
            updatedAt = long(p["updatedAt"], System.currentTimeMillis()),
            isPrivate = false
        )
    }

    fun parseMedLog(p: Map<String, Any?>, privateMedIds: Set<String>): MedLog? {
        val id = str(p["id"]).ifBlank { return null }
        val medId = str(p["medId"]).ifBlank { return null }
        if (medId in privateMedIds) return null
        return MedLog(
            id = id,
            medId = medId,
            medName = str(p["medName"]),
            date = str(p["date"]),
            time = str(p["time"]),
            amount = num(p["amount"]) ?: 1.0,
            status = if (str(p["status"]) == "skipped") "skipped" else "taken",
            actionAt = long(p["actionAt"], System.currentTimeMillis()),
            scheduled = bool(p["scheduled"], true)
        )
    }

    fun parseMedicalRecord(p: Map<String, Any?>, existing: MedicalRecord?): MedicalRecord? {
        if (existing?.isPrivate == true) return null
        val id = str(p["id"]).ifBlank { return null }
        val illness = str(p["illness"]).ifBlank { return null }
        val medIds = asList(p["medIds"])?.mapNotNull { it as? String }.orEmpty()
        return MedicalRecord(
            id = id,
            date = str(p["date"]),
            illness = illness,
            symptoms = str(p["symptoms"]),
            hospital = str(p["hospital"]),
            department = str(p["department"]),
            doctor = str(p["doctor"]),
            advice = str(p["advice"]),
            followUp = strOrNull(p["followUp"]),
            medIds = MedicalLogic.listToJson(medIds),
            // 保留手机本地已添加的病历/检查单照片
            images = existing?.images ?: "",
            note = str(p["note"]),
            updatedAt = long(p["updatedAt"], System.currentTimeMillis()),
            isPrivate = false
        )
    }

    // ---------------- 给用户复制到 Meta Muse 对话框的一键指令 ----------------

    fun normalizeBaseUrl(raw: String): String =
        raw.trim().removeSuffix("/").removeSuffix("/mcp").removeSuffix("/api/sync")

    fun mcpEndpointUrl(raw: String): String {
        val base = normalizeBaseUrl(raw)
        return if (base.isEmpty()) "https://<你的Worker地址>/mcp" else "$base/mcp"
    }

    /** 发给 Meta Muse 以绑定 Custom Connector 并保存为“日迹”技能的指令 */
    fun museConnectorPrompt(baseUrl: String): String {
        val mcpUrl = mcpEndpointUrl(baseUrl)
        return """
Create a Custom Connector for a remote MCP server called "日迹 (Riji)".
Transport: remote streamable HTTP
URL: $mcpUrl
Authentication: Bearer token (Authorization: Bearer <token>).
Please ask me for the Bearer token through your secure credentials prompt (do not ask me to paste it in chat).
Once connected, inspect all available tools for managing my reminders, todos, diaries, moods, birthdays, alarms, medications, and medical records, and save this connector as a reusable skill so I can view and edit my Riji records anytime.
        """.trimIndent()
    }

    /** 发给 Meta Muse 以开启自动到期提醒推送的定时任务指令 */
    fun museReminderSchedulePrompt(): String = """
Set up a recurring Scheduled Task using my "日迹 (Riji)" connector:
1. Run `check_due_reminders` (with `lookahead_minutes: 30`, `mark_notified: true`) every 30 minutes from 07:30 to 22:30 every day.
2. Whenever `dueCount > 0`, send me a clear Chinese reminder notification listing each due item (reminders, birthdays, medication doses, low stock/expiry alerts, or medical follow-ups) so I can also reply directly to mark them done or taken.
3. Also every morning at 08:30, call `get_day_overview` and send me a concise summary if I have birthdays, reminders, medications, or follow-ups scheduled for today.
    """.trimIndent()
}
