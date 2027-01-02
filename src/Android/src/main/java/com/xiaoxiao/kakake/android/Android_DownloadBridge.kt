package com.xiaoxiao.kakake.android

import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import org.json.JSONArray
import java.io.File

/**
 * JS→Kotlin 下载桥接，挂载名 KakakeDownload。
 *
 * - saveBytes()：前端 Blob / base64 结果直接写文件（blob: 走不了 DownloadListener）。
 * - downloadUrl()：前端给一个 http(s) 地址（例如插件市场「我要上传」教程视频），
 *   交给系统 DownloadManager 下载，进度与保存路径走任务栏通知。
 *
 * 两条路径都只落到 /storage/emulated/0/kakake/downloads/。
 */
class Android_DownloadBridge(private val context: Context) {
    @JavascriptInterface
    fun saveBytes(name: String, mime: String, base64: String): String {
        val notifId = Android_DownloadNotifier.androidNewId()
        val appContext = context.applicationContext
        Android_DownloadNotifier.androidIndeterminate(appContext, notifId, name, "正在保存")
        return try {
            val dir = Android_DownloadManager.androidDownloadsDir()
            if (!dir.exists() && !dir.mkdirs()) {
                Android_DownloadNotifier.androidFailed(appContext, notifId, name, "无法创建下载目录")
                return "ERROR: 无法创建下载目录"
            }
            val safe = name.replace(Regex("[/\\\\:*?\"<>|]"), "_").ifBlank { "download" }
            val dest = java.io.File(dir, safe)
            val bytes = Base64.decode(base64, Base64.DEFAULT)
            dest.outputStream().use { it.write(bytes) }
            Log.i(TAG, "Blob 下载已保存 ${dest.absolutePath} (${bytes.size} bytes)")
            Android_DownloadNotifier.androidDone(appContext, notifId, name, dest.absolutePath, mime)
            "OK: ${dest.absolutePath}"
        } catch (e: Exception) {
            Log.e(TAG, "Blob 下载失败: ${e.message}", e)
            Android_DownloadNotifier.androidFailed(appContext, notifId, name, e.message ?: "未知错误")
            "ERROR: ${e.message}"
        }
    }

    /** 把 http(s) 资源交给系统下载器；返回 OK 表示已在后台排队，进度看任务栏通知 */
    @JavascriptInterface
    fun downloadUrl(url: String, name: String, mime: String): String {
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            return "ERROR: 仅支持 http(s) 地址"
        }
        val ok = Android_DownloadManager.androidHandleDownload(
            context, url, "", "", mime, -1, name
        )
        return if (ok) "OK: ${Android_DownloadManager.androidDownloadsDir().absolutePath}" else "ERROR: 无法开始下载"
    }

    /**
     * 多候选下载地址：按数组顺序尝试，前面失败自动换下一个。
     * 前端把镜像优先的 URL 列表序列化成 JSON 字符串传进来。
     */
    @JavascriptInterface
    fun downloadUrls(urlsJson: String, name: String, mime: String): String {
        val urls = try {
            JSONArray(urlsJson).let { arr ->
                (0 until arr.length()).mapNotNull { arr.optString(it).takeIf { s -> s.startsWith("http") } }
            }
        } catch (_: Exception) { emptyList() }
        if (urls.isEmpty()) return "ERROR: 没有可用下载地址"
        val ok = Android_DownloadManager.androidHandleDownload(
            context, urls, "", "", mime, -1, name
        )
        return if (ok) "OK: ${Android_DownloadManager.androidDownloadsDir().absolutePath}" else "ERROR: 无法开始下载"
    }

    /** 视频解析：把 POST 参数交给原生流式下载，进度走任务栏通知 */
    @JavascriptInterface
    fun downloadMedia(bodyJson: String, name: String, mime: String): String {
        Android_DownloadManager.androidDownloadMediaPost(context.applicationContext, bodyJson, name, mime)
        return "OK"
    }

    /** Web 侧后台任务（插件安装 / 在线更新）进度同步到任务栏 */
    @JavascriptInterface
    fun taskProgress(key: String, title: String, percent: Int, detail: String): String {
        Android_DownloadNotifier.androidTaskProgress(
            context.applicationContext, key.hashCode(), title, percent, detail)
        return "OK"
    }

    @JavascriptInterface
    fun taskDone(key: String, title: String, ok: Boolean, detail: String): String {
        Android_DownloadNotifier.androidTaskDone(
            context.applicationContext, key.hashCode(), title, ok, detail)
        return "OK"
    }

    /** 新版 APK 已验签并复制到公共目录：发布「点击安装」通知 */
    @JavascriptInterface
    fun apkReady(path: String, version: String): String {
        if (!File(path).exists()) return "ERROR: APK 文件不存在"
        Android_DownloadNotifier.androidApkReady(context.applicationContext, path, version)
        return "OK"
    }

    /**
     * 拉起系统安装器安装已下载的新版 APK（下载完成自动拉起 / 就绪弹窗「立即安装」共用）。
     *
     * requestPermission=false：未授予「安装未知应用」时只返回 NEED_PERMISSION，不跳任何页面，
     * 避免下载刚完成就把用户突然甩到系统设置；true 时由 Android_InstallApkActivity 负责
     * 引导授权（跳「安装未知应用」设置页）后再进入系统安装器。
     * 返回 "OK" / "NEED_PERMISSION" / "ERROR: …"。
     */
    @JavascriptInterface
    fun installApk(path: String, version: String, requestPermission: Boolean): String {
        if (path.isBlank() || !File(path).exists()) return "ERROR: 安装包不存在"
        val app = context.applicationContext
        val granted = try {
            app.packageManager.canRequestPackageInstalls()
        } catch (_: Exception) {
            false
        }
        if (!granted && !requestPermission) return "NEED_PERMISSION"
        Handler(Looper.getMainLooper()).post {
            try {
                val intent = Intent(app, Android_InstallApkActivity::class.java).apply {
                    putExtra(Android_InstallApkActivity.EXTRA_PATH, path)
                    putExtra(Android_InstallApkActivity.EXTRA_VERSION, version)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                app.startActivity(intent)
            } catch (e: Exception) {
                Log.w(TAG, "拉起安装界面失败: ${e.message}")
            }
        }
        return "OK"
    }

    /** 供 UI 展示的下载目录路径 */
    @JavascriptInterface
    fun downloadsDir(): String = Android_DownloadManager.androidDownloadsDir().absolutePath

    companion object {
        private const val TAG = "Android_Downloads"
    }
}
