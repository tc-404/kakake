package com.xiaoxiao.kakake.android

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * 可选资源下载前台服务。
 * 核心资源随 APK 内置（Android_ResourceManager 负责），这里下载的是可选重资源，
 * 例如渲染工具浏览器运行时、插件资源包。
 *
 * 通过 LocalBroadcast 把进度发给悬浮窗（Android_DownloadOverlay）。
 */
class Android_ResourceDownloadService : Service() {

    companion object {
        private const val TAG = "Android_DownloadService"
        private const val CHANNEL_ID = "Android_resource_download"
        private const val NOTIF_ID = 20261129

        const val ACTION_DOWNLOAD = "com.xiaoxiao.kakake.android.ANDROID_DOWNLOAD"
        const val EXTRA_URL = "Android_url"
        const val EXTRA_TARGET = "Android_target"
        const val EXTRA_SHA256 = "Android_sha256"
        const val EXTRA_LABEL = "Android_label"

        const val BROADCAST_PROGRESS = "com.xiaoxiao.kakake.android.ANDROID_DL_PROGRESS"
        const val EXTRA_PERCENT = "Android_percent"
        const val EXTRA_SPEED = "Android_speed"
        const val EXTRA_STATUS = "Android_status"
        const val EXTRA_DONE = "Android_done"
    }

    private val job = SupervisorJob()
    private val scope = CoroutineScope(Dispatchers.IO + job)

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        androidCreateChannel()
        startForeground(NOTIF_ID, androidBuildNotification(0, "准备中", 0L))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val url = intent?.getStringExtra(EXTRA_URL)
        val target = intent?.getStringExtra(EXTRA_TARGET)
        if (url.isNullOrBlank() || target.isNullOrBlank()) {
            stopSelf()
            return START_NOT_STICKY
        }
        val sha256 = intent.getStringExtra(EXTRA_SHA256).orEmpty()
        val label = intent.getStringExtra(EXTRA_LABEL) ?: "资源"

        scope.launch {
            val dest = File(target)
            val ok = androidDownload(url, dest, sha256, label)
            androidNotify(100, if (ok) "$label 下载完成" else "$label 下载失败", 0L, ok)
            // 前台服务停止会撤掉自己的通知；用户要求完成后仍看得到通知并知道文件位置，
            // 所以另发一条常驻通知写清楚落盘路径，再把前台通知取消。
            if (ok) {
                Android_DownloadNotifier.androidDone(
                    applicationContext, NOTIF_ID + 100, "$label 下载完成", dest.absolutePath,
                    "application/octet-stream")
            } else {
                Android_DownloadNotifier.androidFailed(
                    applicationContext, NOTIF_ID + 100, label, "资源下载失败，请重试")
            }
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).cancel(NOTIF_ID)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(Service.STOP_FOREGROUND_DETACH)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(false)
            }
            stopSelf()
        }
        return START_NOT_STICKY
    }

    private fun androidDownload(url: String, dest: File, sha256: String, label: String): Boolean {
        var conn: HttpURLConnection? = null
        return try {
            dest.parentFile?.mkdirs()
            val tmp = File(dest.absolutePath + ".part")
            conn = URL(url).openConnection() as HttpURLConnection
            conn.connectTimeout = 15_000
            conn.readTimeout = 30_000
            conn.requestMethod = "GET"
            if (conn.responseCode !in 200..299) {
                Log.e(TAG, "HTTP ${conn.responseCode}: $url")
                return false
            }

            val total = conn.contentLengthLong
            var received = 0L
            var lastBytes = 0L
            var lastTime = System.currentTimeMillis()
            var speed = 0L

            FileOutputStream(tmp).use { out ->
                conn.inputStream.use { input ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        out.write(buf, 0, n)
                        received += n
                        val now = System.currentTimeMillis()
                        if (now - lastTime >= 500) {
                            speed = (received - lastBytes) * 1000 / (now - lastTime)
                            lastBytes = received
                            lastTime = now
                            val pct = if (total > 0) (received * 100 / total).toInt() else 0
                            androidNotify(pct, label, speed)
                        }
                    }
                }
            }

            if (sha256.isNotBlank() && Android_ResourceManager.androidSha256(tmp) != sha256.lowercase()) {
                Log.e(TAG, "SHA256 校验失败: $label")
                tmp.delete()
                return false
            }
            if (dest.exists()) dest.delete()
            tmp.renameTo(dest)
            true
        } catch (e: Exception) {
            Log.e(TAG, "下载失败: ${e.message}")
            false
        } finally {
            conn?.disconnect()
        }
    }

    private fun androidNotify(pct: Int, label: String, speedBps: Long, done: Boolean = false) {
        val speedText = if (speedBps >= 1024 * 1024) "%.1f MB/s".format(speedBps / 1024f / 1024f)
                        else "%.0f KB/s".format(speedBps / 1024f)
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.notify(NOTIF_ID, androidBuildNotification(pct, "$label · $pct% · $speedText", speedBps))

        Intent(BROADCAST_PROGRESS).apply {
            putExtra(EXTRA_PERCENT, pct)
            putExtra(EXTRA_SPEED, speedText)
            putExtra(EXTRA_STATUS, label)
            putExtra(EXTRA_DONE, done)
            setPackage(packageName)
        }.also { sendBroadcast(it) }
    }

    private fun androidCreateChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID, getString(R.string.Android_notif_channel_name),
                NotificationManager.IMPORTANCE_LOW
            ).apply { description = getString(R.string.Android_notif_channel_desc) }
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                .createNotificationChannel(channel)
        }
    }

    private fun androidBuildNotification(pct: Int, text: String, speed: Long): android.app.Notification {
        // 点击进度通知不跳回应用；进度本身已在通知栏，无需进 App
        val pi = PendingIntent.getBroadcast(
            this, 0, Intent("com.xiaoxiao.kakake.DO_NOTHING"),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle("${Android_Brand.title()} · 资源下载")
            .setContentText(text)
            .setProgress(100, pct, false)
            .setOngoing(true)
            .setContentIntent(pi)
            .build()
    }

    override fun onDestroy() {
        super.onDestroy()
        job.cancel()
    }
}
