package com.xiaoxiao.kakake.android

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.FileProvider
import java.io.File
import java.util.concurrent.atomic.AtomicInteger

/**
 * Android 下载任务栏通知。
 *
 *  - 下载中：百分比进度，常驻不可划掉，点击回咔咔珂；
 *  - 下载完成：进度条收起，文案改为完整保存路径，通知保留。点击直接弹系统
 *    「打开方式」选择面板，不经过咔咔珂的任何页面：
 *      1) 视频播放器 —— ACTION_VIEW + video/mp4；
 *      2) 找文件位置 —— ACTION_OPEN_DOCUMENT + DocumentsUI 直达目录。
 *  - 下载失败：文案写明原因，通知保留。
 */
object Android_DownloadNotifier {
    private const val CHANNEL_ID = "Android_downloads"
    private const val UPDATE_CHANNEL_ID = "Android_updates"
    private const val TASK_CHANNEL_ID = "Android_tasks"
    private val androidNextId = AtomicInteger(3100)

    /** 每个下载任务分配一条独立通知，避免并发下载互相覆盖进度 */
    fun androidNewId(): Int = androidNextId.getAndIncrement()

    private fun androidManager(context: Context): NotificationManager {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID, "${Android_Brand.title()}下载", NotificationManager.IMPORTANCE_LOW
            ).apply { description = "显示资源下载进度与保存位置" }
            val update = NotificationChannel(
                UPDATE_CHANNEL_ID, "${Android_Brand.title()}更新", NotificationManager.IMPORTANCE_HIGH
            ).apply { description = "新版本 APK 已就绪，点击安装" }
            val task = NotificationChannel(
                TASK_CHANNEL_ID, "${Android_Brand.title()}任务进度", NotificationManager.IMPORTANCE_LOW
            ).apply { description = "插件安装、在线更新等后台任务进度" }
            (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).apply {
                createNotificationChannel(channel)
                createNotificationChannel(update)
                createNotificationChannel(task)
            }
        }
        return context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    }

    private fun androidAppIntent(context: Context): PendingIntent =
        PendingIntent.getActivity(
            context, 0, Intent(context, Android_MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

    private fun androidBase(context: Context, title: String, intent: PendingIntent): NotificationCompat.Builder =
        NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(title)
            .setContentIntent(intent)
            .setAutoCancel(false)
            .setOnlyAlertOnce(true)

    private fun androidNoOpIntent(context: Context): PendingIntent =
        PendingIntent.getBroadcast(
            context, 0, Intent("com.xiaoxiao.kakake.DO_NOTHING"),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

    /** 插件安装 / 在线更新等后台任务：带进度条的通知，点击不跳回应用 */
    fun androidTaskProgress(
        context: Context, id: Int, title: String, percent: Int, detail: String,
    ) {
        androidManager(context).notify(
            id,
            NotificationCompat.Builder(context, TASK_CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle(title)
                .setContentText(detail.ifBlank { "进行中 ${percent.coerceIn(0, 100)}%" })
                .setProgress(100, percent.coerceIn(0, 100), false)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(androidNoOpIntent(context))
                .build()
        )
    }

    fun androidTaskDone(
        context: Context, id: Int, title: String, ok: Boolean, detail: String,
    ) {
        androidManager(context).notify(
            id,
            NotificationCompat.Builder(context, TASK_CHANNEL_ID)
                .setSmallIcon(if (ok) android.R.drawable.stat_sys_download_done else android.R.drawable.stat_notify_error)
                .setContentTitle(if (ok) "$title · 完成" else "$title · 失败")
                .setContentText(detail)
                .setProgress(0, 0, false)
                .setOngoing(false)
                .setAutoCancel(true)
                .setContentIntent(androidNoOpIntent(context))
                .build()
        )
    }

    fun androidProgress(context: Context, id: Int, title: String, percent: Int, detail: String) {
        androidManager(context).notify(
            id,
            androidBase(context, title, androidAppIntent(context))
                .setContentText(if (detail.isBlank()) "正在下载… $percent%" else "$detail · $percent%")
                .setProgress(100, percent.coerceIn(0, 100), false)
                .setOngoing(true)
                .build()
        )
    }

    fun androidIndeterminate(context: Context, id: Int, title: String, detail: String) {
        androidManager(context).notify(
            id,
            androidBase(context, title, androidAppIntent(context))
                .setContentText(if (detail.isBlank()) "正在保存…" else detail)
                .setProgress(0, 0, true)
                .setOngoing(true)
                .build()
        )
    }

    /** 完成通知：点击直接弹系统「选择应用打开」，不跳回咔咔珂；「查看位置」作为候选项 */
    fun androidDone(context: Context, id: Int, title: String, savedPath: String, mime: String = "video/mp4") {
        var contentText = "已保存到 $savedPath · 点击选择打开方式"
        val pi = try {
            val file = File(savedPath)
            if (!file.exists()) throw IllegalArgumentException("文件不存在")
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
            val view = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, mime)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            val chooser = Intent.createChooser(view, "选择应用打开").apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            // 作为候选项放进同一个系统选择器，不再弹应用内悬浮窗
            val folder = Intent(Intent.ACTION_VIEW).apply {
                data = Uri.parse("content://com.android.externalstorage.documents/document/primary%3Akakake%2Fdownloads")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(folder))
            // Android 14+ 禁止对隐式 Intent 用 FLAG_MUTABLE；URI 授权由 chooser 里的
            // FLAG_GRANT_READ_URI_PERMISSION 完成，PendingIntent 固定 immutable 即可。
            PendingIntent.getActivity(
                context, id, chooser,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )
        } catch (e: Exception) {
            contentText = if (!File(savedPath).exists()) {
                "文件不存在：$savedPath"
            } else {
                "无法生成打开方式：${e.message ?: e.javaClass.simpleName}"
            }
            // 空广播：点击不做任何跳转，绝不回应用内
            PendingIntent.getBroadcast(
                context, id, Intent("com.xiaoxiao.kakake.DO_NOTHING"),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )
        }
        androidManager(context).notify(
            id,
            androidBase(context, title, pi)
                .setContentText(contentText)
                .setProgress(0, 0, false)
                .setOngoing(false)
                .build()
        )
    }

    /** 新版 APK 已验签落盘：发通知，用户点击时才走安装权限流程 */
    fun androidApkReady(context: Context, path: String, version: String) {
        val intent = Intent(context, Android_InstallApkActivity::class.java).apply {
            putExtra(Android_InstallApkActivity.EXTRA_PATH, path)
            putExtra(Android_InstallApkActivity.EXTRA_VERSION, version)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val pi = PendingIntent.getActivity(
            context, androidNextId.getAndIncrement(), intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        androidManager(context).notify(
            androidNextId.getAndIncrement(),
            NotificationCompat.Builder(context, UPDATE_CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle("${Android_Brand.title()}新版本已就绪")
                .setContentText("点击安装 v$version")
                .setContentIntent(pi)
                .setAutoCancel(true)
                .setOngoing(false)
                .build()
        )
    }

    fun androidFailed(context: Context, id: Int, title: String, reason: String) {
        androidManager(context).notify(
            id,
            androidBase(context, title, androidAppIntent(context))
                .setContentText("下载失败：$reason")
                .setProgress(0, 0, false)
                .setOngoing(false)
                .build()
        )
    }
}
