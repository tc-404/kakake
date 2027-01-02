package com.xiaoxiao.kakake.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat

/**
 * 后台保活服务。
 *
 * Node 跑在 App 主进程（与 Activity 共享），Activity 退后台后系统会降低进程优先级，
 * 冻结定时器、停止网络监听，表现为"一离开前台就掉线"。
 *
 * 前台服务 + 常驻通知让进程保持 foreground 优先级，系统不会冻结；
 * PARTIAL_WAKE_LOCK 防止屏幕关闭后 CPU 深度睡眠打断 Node 的事件循环。
 * 服务本身不启动 Node（避免与 Activity 重复），只负责把整个进程钉在前台。
 */
class Android_KeepAliveService : Service() {

    companion object {
        private const val TAG = "Android_KeepAlive"
        private const val CHANNEL_ID = "Android_keepalive"
        private const val NOTIF_ID = 20261130

        fun androidStart(context: Context) {
            val intent = Intent(context, Android_KeepAliveService::class.java)
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            } catch (e: Exception) {
                Log.w(TAG, "启动保活服务失败", e)
            }
        }
    }

    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        androidCreateChannel()
        startForeground(NOTIF_ID, androidBuildNotification())
        androidAcquireWakeLock()
        // 进程被回收后由 START_STICKY 重建时，把用户开启的悬浮球一并恢复
        Android_FloatingBall.sync(applicationContext)
        Log.i(TAG, "保活服务已启动，进程提升为前台优先级")
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // 被系统回收后自动重建
        return START_STICKY
    }

    private fun androidAcquireWakeLock() {
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Kakake::KeepAlive")
                ?.apply { acquire() }
        } catch (e: Exception) {
            Log.w(TAG, "获取 WakeLock 失败", e)
        }
    }

    private fun androidCreateChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(
                CHANNEL_ID, "${Android_Brand.title()}后台服务", NotificationManager.IMPORTANCE_LOW
            ).apply { description = "保持控制台在后台持续运行，不掉线" }
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                .createNotificationChannel(ch)
        }
    }

    private fun androidBuildNotification(): Notification {
        val pi = PendingIntent.getActivity(
            this, 0, Intent(this, Android_MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setContentTitle(Android_Brand.title())
            .setContentText("后台运行中 · 控制台 127.0.0.1:8787")
            .setOngoing(true)
            .setContentIntent(pi)
            .build()
    }

    override fun onDestroy() {
        wakeLock?.let { if (it.isHeld) it.release() }
        // 服务被意外杀死时尝试重启，保证保活连续性
        try {
            androidStart(applicationContext)
        } catch (_: Exception) { }
        super.onDestroy()
    }
}
