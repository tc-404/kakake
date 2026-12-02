package com.xiaoxiao.kakake.android

import android.content.Context
import android.os.Environment
import android.util.Log
import android.webkit.CookieManager
import android.webkit.URLUtil
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * Android 版统一下载落地：所有资源都写到 /storage/emulated/0/kakake/downloads/。
 *
 * 不用系统 DownloadManager：在 targetSdk 36 下去写公共目录经常被 scoped storage 拒掉，
 * 表现为「点了没反应、没网速、没通知」。这里直接流式下载，权限已经由
 * Android_PermissionManager 拿到 MANAGE_EXTERNAL_STORAGE，写公共目录稳定可控。
 *
 * 支持候选地址列表：当前镜像优先，失败自动切下一个，最后才直连官方。
 * 全程共用同一条任务栏通知，用户只看到一次下载流程。
 */
object Android_DownloadManager {
    private const val TAG = "Android_Downloads"
    const val DOWNLOADS_DIR = "kakake/downloads"

    private val androidScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** 对外暴露的下载目录绝对路径（供 UI 提示用户） */
    fun androidDownloadsDir(): File =
        File(Environment.getExternalStorageDirectory(), DOWNLOADS_DIR)

    /** 单地址入口（WebView DownloadListener 等） */
    fun androidHandleDownload(
        context: Context,
        url: String,
        userAgent: String,
        contentDisposition: String,
        mimeType: String,
        contentLength: Long,
        forcedName: String? = null,
    ): Boolean = androidHandleDownload(
        context, listOf(url), userAgent, contentDisposition, mimeType, contentLength, forcedName)

    /**
     * 多候选地址入口。立即返回（真实传输在 IO 协程），进度走任务栏通知。
     * 按顺序尝试，前一个失败自动换下一个；全部失败才把通知改成失败原因。
     */
    fun androidHandleDownload(
        context: Context,
        urls: List<String>,
        userAgent: String,
        contentDisposition: String,
        mimeType: String,
        contentLength: Long,
        forcedName: String? = null,
    ): Boolean {
        val candidates = urls
            .filter { it.startsWith("http://") || it.startsWith("https://") }
            .distinct()
        if (candidates.isEmpty()) return false

        val appContext = context.applicationContext
        val notifId = Android_DownloadNotifier.androidNewId()
        val rawName = (forcedName?.takeIf { it.isNotBlank() }
            ?: URLUtil.guessFileName(candidates.first(), contentDisposition, mimeType))
            .replace(Regex("[/\\\\:*?\"<>|]"), "_")
            .ifBlank { "download" }

        return try {
            val dir = androidDownloadsDir()
            if (!dir.exists() && !dir.mkdirs()) {
                Android_DownloadNotifier.androidFailed(appContext, notifId, rawName, "无法创建下载目录")
                Log.e(TAG, "创建下载目录失败: ${dir.absolutePath}")
                return false
            }
            val dest = androidUniqueFile(dir, rawName)
            // 先出通知，用户点完立刻有反馈
            Android_DownloadNotifier.androidIndeterminate(appContext, notifId, rawName, "准备下载")
            val cookie = try {
                CookieManager.getInstance().getCookie(candidates.first()).orEmpty()
            } catch (_: Exception) { "" }
            val mime = mimeType.takeIf { it.isNotBlank() } ?: "application/octet-stream"

            androidScope.launch {
                var lastError = "没有可用下载地址"
                for ((index, url) in candidates.withIndex()) {
                    if (index > 0) {
                        Android_DownloadNotifier.androidIndeterminate(
                            appContext, notifId, rawName, "切换备用源 ${index + 1}/${candidates.size}")
                    }
                    Log.i(TAG, "尝试下载 ${index + 1}/${candidates.size}: $url")
                    val error = androidDownloadDirect(
                        appContext, url, dest, rawName, userAgent, cookie, notifId, mime)
                    if (error == null) return@launch   // 成功（完成通知已在内部发出）
                    lastError = error
                }
                Android_DownloadNotifier.androidFailed(appContext, notifId, rawName, lastError)
                Log.e(TAG, "所有下载地址均失败: $lastError")
            }
            Log.i(TAG, "下载已开始 notif=$notifId 候选源=${candidates.size} → ${dest.absolutePath}")
            true
        } catch (e: Exception) {
            Log.e(TAG, "启动下载失败: ${e.message}", e)
            Android_DownloadNotifier.androidFailed(appContext, notifId, rawName, e.message ?: "未知错误")
            false
        }
    }

    /** 同名文件不覆盖：追加 -1 / -2，保证每次下载都能找回来 */
    private fun androidUniqueFile(dir: File, name: String): File {
        var dest = File(dir, name)
        if (!dest.exists()) return dest
        val dot = name.lastIndexOf('.')
        val stem = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0) name.substring(dot) else ""
        var i = 1
        while (dest.exists()) {
            dest = File(dir, "$stem-$i$ext")
            i++
        }
        return dest
    }

    /** @return null=成功；否则返回失败原因，交给上层决定是否换源 */
    private suspend fun androidDownloadDirect(
        context: Context,
        url: String,
        dest: File,
        title: String,
        userAgent: String,
        cookie: String,
        notifId: Int,
        mime: String,
    ): String? {
        var conn: HttpURLConnection? = null
        var tmp: File? = null
        try {
            conn = URL(url).openConnection() as HttpURLConnection
            conn.instanceFollowRedirects = true
            conn.connectTimeout = 15_000
            conn.readTimeout = 30_000
            conn.requestMethod = "GET"
            if (userAgent.isNotBlank()) conn.setRequestProperty("User-Agent", userAgent)
            if (cookie.isNotBlank()) conn.setRequestProperty("Cookie", cookie)

            val code = conn.responseCode
            if (code !in 200..299) {
                Log.e(TAG, "下载失败 HTTP $code: $url")
                return "HTTP $code"
            }

            val total = conn.contentLengthLong
            tmp = File(dest.absolutePath + ".part")
            tmp.parentFile?.mkdirs()
            var received = 0L
            var lastTime = System.currentTimeMillis()
            FileOutputStream(tmp).use { out ->
                conn.inputStream.use { input ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        out.write(buf, 0, n)
                        received += n
                        val now = System.currentTimeMillis()
                        if (now - lastTime >= 300) {
                            lastTime = now
                            if (total > 0) {
                                val pct = (received * 100 / total).toInt().coerceIn(0, 99)
                                Android_DownloadNotifier.androidProgress(context, notifId, title, pct, "正在下载")
                            } else {
                                Android_DownloadNotifier.androidIndeterminate(context, notifId, title, "正在下载 ${received / 1024} KB")
                            }
                        }
                    }
                }
            }
            if (dest.exists()) dest.delete()
            if (!tmp.renameTo(dest)) {
                tmp.copyTo(dest, overwrite = true)
                tmp.delete()
            }
            Android_DownloadNotifier.androidDone(context, notifId, title, dest.absolutePath, mime)
            Log.i(TAG, "下载完成 ${dest.absolutePath} (${received} bytes)")
            return null
        } catch (e: Exception) {
            Log.w(TAG, "当前源失败 ${url}: ${e.message}")
            return e.message ?: "未知错误"
        } finally {
            conn?.disconnect()
            tmp?.takeIf { it.exists() }?.delete()
        }
    }

    /**
     * 视频解析下载：字节由本机后端代理（带 Cookie/Referer），走 POST 拿流式响应。
     * 原生侧直接读流并更新任务栏进度条，避免 Web 先把整段视频读进内存再写盘。
     */
    fun androidDownloadMediaPost(
        context: Context,
        bodyJson: String,
        fallbackName: String,
        mime: String,
    ) {
        androidScope.launch {
            val notifId = Android_DownloadNotifier.androidNewId()
            Android_DownloadNotifier.androidIndeterminate(
                context.applicationContext, notifId, fallbackName, "准备下载")
            var conn: HttpURLConnection? = null
            var tmp: File? = null
            try {
                conn = (URL("http://127.0.0.1:${Android_NodeRuntime.androidPort}/api/tools/media-download")
                    .openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    connectTimeout = 15_000
                    readTimeout = 60_000
                    doOutput = true
                    // 后端 Nest body parser 只接 application/json，带 charset 会被判空 body
                    setRequestProperty("Content-Type", "application/json")
                }
                conn.outputStream.use { it.write(bodyJson.toByteArray(Charsets.UTF_8)) }

                val code = conn.responseCode
                if (code !in 200..299) {
                    Android_DownloadNotifier.androidFailed(
                        context.applicationContext, notifId, fallbackName, "下载失败 HTTP $code")
                    return@launch
                }

                val dispo = conn.getHeaderField("Content-Disposition").orEmpty()
                val name = Regex("filename\\*?=(?:UTF-8''|\")?([^\";]+)", RegexOption.IGNORE_CASE)
                    .find(dispo)?.groupValues?.get(1)?.trim('"')
                    ?.takeIf { it.isNotBlank() }
                    ?: fallbackName
                val safeName = name.replace(Regex("[/\\\\:*?\"<>|]"), "_")
                val dest = File(androidDownloadsDir(), safeName)
                val total = conn.contentLengthLong
                tmp = File(dest.absolutePath + ".part")
                tmp.parentFile?.mkdirs()

                var received = 0L
                var lastTime = System.currentTimeMillis()
                FileOutputStream(tmp).use { out ->
                    conn.inputStream.use { input ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            out.write(buf, 0, n)
                            received += n
                            val now = System.currentTimeMillis()
                            if (now - lastTime >= 300) {
                                lastTime = now
                                if (total > 0) {
                                    val pct = (received * 100 / total).toInt().coerceIn(0, 99)
                                    Android_DownloadNotifier.androidProgress(
                                        context.applicationContext, notifId, safeName, pct, "正在下载")
                                } else {
                                    Android_DownloadNotifier.androidIndeterminate(
                                        context.applicationContext, notifId, safeName,
                                        "正在下载 ${received / 1024} KB")
                                }
                            }
                        }
                    }
                }
                if (dest.exists()) dest.delete()
                if (!tmp.renameTo(dest)) {
                    tmp.copyTo(dest, overwrite = true)
                    tmp.delete()
                }
                val resultMime = conn.contentType?.takeIf { it.isNotBlank() } ?: mime
                Android_DownloadNotifier.androidDone(
                    context.applicationContext, notifId, safeName, dest.absolutePath, resultMime)
            } catch (e: Exception) {
                Log.w(TAG, "媒体代理下载失败: ${e.message}")
                Android_DownloadNotifier.androidFailed(
                    context.applicationContext, notifId, fallbackName, e.message ?: "未知错误")
                tmp?.takeIf { it.exists() }?.delete()
            } finally {
                conn?.disconnect()
            }
        }
    }
}
