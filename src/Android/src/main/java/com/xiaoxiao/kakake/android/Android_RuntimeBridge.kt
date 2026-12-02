package com.xiaoxiao.kakake.android

import android.app.Activity
import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.Toast
import androidx.core.app.NotificationCompat

/**
 * JS→Kotlin 重启桥接，挂载名 KakakeRuntime。
 *
 * Android 版 Node 跑在 App 进程内（JNI node::Start），桌面端那套「退出码 86 → 外层
 * 启动器重新拉起」在这里没人接，所以设置页点重启以前是彻底静默的。这里补上
 * 真正能看见的行为：
 *  - clearCache=false：在线重启——只做框架自检/临时文件清理，不碰应用缓存与用户数据，
 *    提示后重新拉起应用，等价于框架在线重启；
 *  - clearCache=true：清应用缓存（cacheDir / codeCache / WebView 缓存）后退出并重开 App，
 *    绝不删除 /storage/emulated/0/kakake 下的任何数据。
 *
 * 重启用 AlarmManager 预约 PendingIntent，而不是在当前进程里 startActivity：
 * 进程被 kill 后预约仍然有效，厂商 ROM 也不会把「刚被杀掉又立刻启动」的 Activity 拦掉。
 */
class Android_RuntimeBridge(
    private val activity: Activity,
    private val webView: WebView,
) {
    @JavascriptInterface
    fun restart(clearCache: Boolean): String {
        Log.i(TAG, "收到网页重启请求 clearCache=$clearCache")
        webView.post {
            val ctx = activity.applicationContext
            val message = if (clearCache) "正在清除应用缓存并重启…" else "正在在线重启${Android_Brand.title()}…"
            Toast.makeText(ctx, message, Toast.LENGTH_LONG).show()
            androidNotifyRestart(ctx, message)

            if (clearCache) androidClearAppCache()

            val relaunched = androidScheduleRelaunch(ctx)
            if (!relaunched) {
                Toast.makeText(ctx, "无法预约重启，请手动打开${Android_Brand.title()}", Toast.LENGTH_LONG).show()
                return@post
            }
            Handler(Looper.getMainLooper()).postDelayed({
                try {
                    activity.finishAffinity()
                } catch (e: Exception) {
                    Log.w(TAG, "finishAffinity 失败", e)
                }
                android.os.Process.killProcess(android.os.Process.myPid())
            }, 400)
        }
        return "OK"
    }

    /** 只清应用缓存，绝不碰 /storage/emulated/0/kakake（用户数据独立软链在那里） */
    private fun androidClearAppCache() {
        try {
            listOfNotNull(activity.cacheDir, activity.codeCacheDir, activity.externalCacheDir)
                .forEach { dir ->
                    runCatching { dir.deleteRecursively() }
                    runCatching { dir.mkdirs() }
                }
            // 只清 WebView 的 HTTP 缓存，保留 Cookie（自动登录态不能丢）
            webView.clearCache(true)
            Log.i(TAG, "应用缓存已清除；用户数据目录未触碰")
        } catch (e: Exception) {
            Log.w(TAG, "清理应用缓存失败", e)
        }
    }

    private fun androidScheduleRelaunch(context: Context): Boolean {
        return try {
            val intent = Intent(context, Android_MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                addFlags(Intent.FLAG_ACTIVITY_CLEAR_TASK)
                addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
            }
            val pi = PendingIntent.getActivity(
                context, 4101, intent,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )
            val alarm = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            // 用非精确闹钟：setExact* 在 Android 12+ 需要额外权限，这里几百毫秒的偏差无所谓
            alarm.set(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + 900, pi)
            true
        } catch (e: Exception) {
            Log.e(TAG, "预约重启失败", e)
            false
        }
    }

    private fun androidNotifyRestart(context: Context, text: String) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val channel = NotificationChannel(
                    CHANNEL_ID, "${Android_Brand.title()}重启", NotificationManager.IMPORTANCE_HIGH
                ).apply { description = "框架重启进度提示" }
                (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                    .createNotificationChannel(channel)
            }
            (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                .notify(
                    NOTIF_ID,
                    NotificationCompat.Builder(context, CHANNEL_ID)
                        .setSmallIcon(android.R.drawable.stat_sys_warning)
                        .setContentTitle(Android_Brand.title())
                        .setContentText(text)
                        .setOngoing(false)
                        .setAutoCancel(true)
                        .build()
                )
        } catch (e: Exception) {
            Log.w(TAG, "重启通知失败", e)
        }
    }

    companion object {
        private const val TAG = "Android_Runtime"
        private const val CHANNEL_ID = "Android_restart"
        private const val NOTIF_ID = 4201
    }
}
