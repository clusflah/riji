package app.birthdayreminder.data

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.EOFException
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

/**
 * 1) Android Keystore AES-256-GCM 本地敏感凭据加解密（兼容旧明文无缝迁移）；
 * 2) 云盘备份归档流式分块加密（RIJIENC2：PBKDF2WithHmacSHA256 + 64KB 分帧 AES-256-GCM，
 *    将帧序号与结束标志绑定至 GCM AAD，既避免大附件 OOM，又防重排/截断攻击；同时兼容 RIJIENC1 读取）。
 */
object BackupCrypto {
    private val MAGIC_V1 = "RIJIENC1".toByteArray(Charsets.US_ASCII)
    private val MAGIC_V2 = "RIJIENC2".toByteArray(Charsets.US_ASCII)
    private const val SALT_LEN = 16
    private const val IV_LEN = 12
    private const val GCM_TAG_BITS = 128
    private const val PBKDF2_ITERATIONS = 100_000
    private const val KEY_BITS = 256
    private const val CHUNK_SIZE = 64 * 1024

    private const val KS_PROVIDER = "AndroidKeyStore"
    private const val KS_ALIAS = "rijii_prefs_secret_v1"
    private const val PREF_PREFIX = "enc:v1:"

    @Synchronized
    private fun keystoreKey(): SecretKey {
        val ks = KeyStore.getInstance(KS_PROVIDER).apply { load(null) }
        (ks.getKey(KS_ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KS_PROVIDER)
        gen.init(
            KeyGenParameterSpec.Builder(KS_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return gen.generateKey()
    }

    fun encryptLocalSecret(plain: String): String {
        if (plain.isEmpty() || plain.startsWith(PREF_PREFIX)) return plain
        return runCatching {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, keystoreKey())
            val iv = cipher.iv
            val ct = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
            val out = ByteArray(1 + iv.size + ct.size)
            out[0] = iv.size.toByte()
            System.arraycopy(iv, 0, out, 1, iv.size)
            System.arraycopy(ct, 0, out, 1 + iv.size, ct.size)
            PREF_PREFIX + Base64.encodeToString(out, Base64.NO_WRAP)
        }.getOrDefault(plain)
    }

    fun decryptLocalSecret(stored: String?): String {
        if (stored.isNullOrEmpty()) return ""
        if (!stored.startsWith(PREF_PREFIX)) return stored
        return runCatching {
            val raw = Base64.decode(stored.removePrefix(PREF_PREFIX), Base64.NO_WRAP)
            if (raw.size < 2) return ""
            val ivLen = raw[0].toInt() and 0xFF
            if (ivLen <= 0 || raw.size <= 1 + ivLen) return ""
            val iv = raw.copyOfRange(1, 1 + ivLen)
            val ct = raw.copyOfRange(1 + ivLen, raw.size)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, keystoreKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
            String(cipher.doFinal(ct), Charsets.UTF_8)
        }.getOrDefault("")
    }

    private fun matchesMagic(head: ByteArray, len: Int, magic: ByteArray): Boolean {
        if (len < magic.size) return false
        for (i in magic.indices) if (head[i] != magic[i]) return false
        return true
    }

    fun isEncryptedHeader(head: ByteArray, len: Int): Boolean =
        matchesMagic(head, len, MAGIC_V2) || matchesMagic(head, len, MAGIC_V1)

    private fun deriveKey(password: String, salt: ByteArray): SecretKey {
        val spec = PBEKeySpec(password.toCharArray(), salt, PBKDF2_ITERATIONS, KEY_BITS)
        val secretFactory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
        val raw = secretFactory.generateSecret(spec).encoded
        spec.clearPassword()
        return SecretKeySpec(raw, "AES")
    }

    private fun buildChunkAad(seq: Long, isFinal: Boolean): ByteArray =
        ByteBuffer.allocate(9).putLong(seq).put(if (isFinal) 1.toByte() else 0.toByte()).array()

    /**
     * 流式加密文件 -> 输出流（内存占用恒定 < 256KB，支持数百 MB 照片日记备份不触发 OOM）。
     */
    fun encryptFileToStream(plainFile: File, password: String, rawOut: OutputStream) {
        val rng = SecureRandom()
        val salt = ByteArray(SALT_LEN).also { rng.nextBytes(it) }
        val key = deriveKey(password, salt)
        val out = DataOutputStream(rawOut)
        out.write(MAGIC_V2)
        out.write(salt)

        plainFile.inputStream().buffered().use { ins ->
            val curBuf = ByteArray(CHUNK_SIZE)
            var nextByte = ins.read()
            var seq = 0L
            while (true) {
                var curLen = 0
                if (nextByte != -1) {
                    curBuf[0] = nextByte.toByte()
                    curLen = 1
                    while (curLen < CHUNK_SIZE) {
                        val r = ins.read(curBuf, curLen, CHUNK_SIZE - curLen)
                        if (r < 0) break
                        curLen += r
                    }
                    nextByte = ins.read()
                }
                val isFinal = nextByte == -1
                val iv = ByteArray(IV_LEN).also { rng.nextBytes(it) }
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
                cipher.updateAAD(buildChunkAad(seq, isFinal))
                val ct = cipher.doFinal(curBuf, 0, curLen)
                out.write(iv)
                out.writeInt(ct.size)
                out.write(ct)
                seq++
                if (isFinal) break
            }
        }
        out.flush()
    }

    /**
     * 流式解密输入流 -> 临时明文文件（同时兼容 RIJIENC2 分块流式格式与 RIJIENC1 单块格式）。
     */
    fun decryptStreamToFile(rawIn: InputStream, password: String, destPlainFile: File, maxPlainBytes: Long) {
        val dis = DataInputStream(rawIn)
        val magic = ByteArray(8)
        dis.readFully(magic)
        when {
            matchesMagic(magic, 8, MAGIC_V2) -> {
                val salt = ByteArray(SALT_LEN)
                dis.readFully(salt)
                val key = deriveKey(password, salt)
                var seq = 0L
                var totalPlain = 0L
                var sawFinal = false
                destPlainFile.outputStream().buffered().use { fos ->
                    while (!sawFinal) {
                        val iv = ByteArray(IV_LEN)
                        try {
                            dis.readFully(iv)
                        } catch (eof: EOFException) {
                            throw IllegalArgumentException("加密备份被截断（未检测到结束帧）", eof)
                        }
                        val ctLen = dis.readInt()
                        if (ctLen < 16 || ctLen > CHUNK_SIZE + 64) {
                            throw IllegalArgumentException("加密数据帧长度异常")
                        }
                        val ct = ByteArray(ctLen)
                        dis.readFully(ct)
                        // 先按非末帧尝试，若末尾无剩余字节则按末帧校验 AAD
                        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                        val plainChunk = try {
                            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
                            cipher.updateAAD(buildChunkAad(seq, false))
                            cipher.doFinal(ct)
                        } catch (_: Exception) {
                            val finalCipher = Cipher.getInstance("AES/GCM/NoPadding")
                            finalCipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
                            finalCipher.updateAAD(buildChunkAad(seq, true))
                            sawFinal = true
                            finalCipher.doFinal(ct)
                        }
                        totalPlain += plainChunk.size
                        if (totalPlain > maxPlainBytes) {
                            throw IllegalStateException("备份解压体积超过上限")
                        }
                        if (plainChunk.isNotEmpty()) fos.write(plainChunk)
                        seq++
                    }
                    if (dis.read() != -1) {
                        throw IllegalArgumentException("加密备份包含多余尾部数据")
                    }
                }
            }
            matchesMagic(magic, 8, MAGIC_V1) -> {
                val salt = ByteArray(SALT_LEN)
                val iv = ByteArray(IV_LEN)
                dis.readFully(salt)
                dis.readFully(iv)
                val ct = dis.readBytes()
                if (ct.size > maxPlainBytes) throw IllegalStateException("备份太大")
                val key = deriveKey(password, salt)
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
                destPlainFile.writeBytes(cipher.doFinal(ct))
            }
            else -> throw IllegalArgumentException("未知的加密备份版本")
        }
    }
}
