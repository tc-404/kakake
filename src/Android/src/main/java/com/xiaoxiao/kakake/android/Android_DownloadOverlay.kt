package com.xiaoxiao.kakake.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.util.AttributeSet
import android.view.LayoutInflater
import android.view.View
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.FrameLayout

/**
 * 应用内下载进度悬浮窗。
 * 用应用内浮层而非 SYSTEM_ALERT_WINDOW：后者在 Android 10+ 需用户手动授权，
 * 且 Custom ROM 兼容性差。应用内浮层覆盖在 WebView 之上，效果一致，零权限。
 *
 * 接收 Android_ResourceDownloadService 发出的进度广播。
 */
class Android_DownloadOverlay @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null
) : FrameLayout(context, attrs) {

    private val androidPercentText: TextView
    private val androidSpeedText: TextView
    private val androidStatusText: TextView
    private val androidBar: ProgressBar
    private var androidReceiver: BroadcastReceiver? = null

    init {
        LayoutInflater.from(context).inflate(R.layout.android_download_overlay, this, true)
        androidPercentText = findViewById(R.id.Android_dl_percent)
        androidSpeedText = findViewById(R.id.Android_dl_speed)
        androidStatusText = findViewById(R.id.Android_dl_status)
        androidBar = findViewById(R.id.Android_dl_bar)
        visibility = View.GONE
    }

    fun androidStartListening() {
        if (androidReceiver != null) return
        androidReceiver = object : BroadcastReceiver() {
            override fun onReceive(ctx: Context, intent: Intent) {
                val pct = intent.getIntExtra(Android_ResourceDownloadService.EXTRA_PERCENT, 0)
                val speed = intent.getStringExtra(Android_ResourceDownloadService.EXTRA_SPEED).orEmpty()
                val status = intent.getStringExtra(Android_ResourceDownloadService.EXTRA_STATUS).orEmpty()
                val done = intent.getBooleanExtra(Android_ResourceDownloadService.EXTRA_DONE, false)
                androidUpdate(pct, speed, status, done)
            }
        }
        val filter = IntentFilter(Android_ResourceDownloadService.BROADCAST_PROGRESS)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.registerReceiver(androidReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            context.registerReceiver(androidReceiver, filter)
        }
    }

    fun androidStopListening() {
        androidReceiver?.let { context.unregisterReceiver(it) }
        androidReceiver = null
    }

    private fun androidUpdate(pct: Int, speed: String, status: String, done: Boolean) {
        visibility = View.VISIBLE
        androidPercentText.text = "$pct%"
        androidSpeedText.text = speed
        androidStatusText.text = status
        androidBar.progress = pct
        if (done) {
            postDelayed({ visibility = View.GONE }, 1500)
        }
    }
}
