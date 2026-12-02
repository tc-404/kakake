package com.xiaoxiao.kakake.android

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Log
import android.webkit.JavascriptInterface

/**
 * 前端外链统一走这里：让系统弹出「打开方式」，可落到浏览器、GitHub App
 * 或其它支持 http(s) 的应用；不再在 WebView 内部开新窗口。
 */
class Android_ExternalBridge(private val context: Context) {
    @JavascriptInterface
    fun open(url: String): String {
        if (!url.startsWith("http://") && !url.startsWith("https://")) return "ERROR: 仅支持 http(s)"
        return try {
            val view = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            val chooser = Intent.createChooser(view, "打开链接").apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(chooser)
            "OK"
        } catch (e: Exception) {
            Log.w(TAG, "打开外链失败 $url: ${e.message}")
            "ERROR: ${e.message}"
        }
    }

    companion object {
        private const val TAG = "Android_External"
    }
}
