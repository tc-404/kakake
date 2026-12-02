package com.xiaoxiao.kakake.android

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Log
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import java.io.File
import java.io.FileOutputStream

/**
 * WebView 文件选择器。
 *
 * 前端大量使用 <input type="file">（背景图/连接导入/插件导入/各类工具），
 * Android WebView 默认不处理，必须实现 WebChromeClient.onShowFileChooser，
 * 并在 onActivityResult 里把选中的 URI 回传给 ValueCallback。
 *
 * 选中文件后复制到 App 私有 cache 目录（content:// URI 无法跨进程持久访问），
 * 再把 cache 文件的 file:// URI 回传给网页。
 */
object Android_FileChooser {

    private const val TAG = "Android_FileChooser"
    const val REQ_PICK_FILE = 3001

    private var filePathCallback: ValueCallback<Array<Uri>>? = null

    /** 创建 WebChromeClient，挂到 WebView 上 */
    fun androidCreateChromeClient(activity: Activity): WebChromeClient =
        object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: android.webkit.WebView?,
                callback: ValueCallback<Array<Uri>>?,
                params: FileChooserParams?
            ): Boolean {
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback
                val intent = try {
                    params?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                        type = "*/*"
                        addCategory(Intent.CATEGORY_OPENABLE)
                    }
                } catch (_: Exception) {
                    Intent(Intent.ACTION_GET_CONTENT).apply {
                        type = "*/*"
                        addCategory(Intent.CATEGORY_OPENABLE)
                    }
                }
                // 允许选多个（前端 multiple 属性由 params 决定）
                if (params?.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                try {
                    activity.startActivityForResult(
                        Intent.createChooser(intent, "选择文件"), REQ_PICK_FILE
                    )
                } catch (e: Exception) {
                    Log.e(TAG, "拉起文件选择器失败", e)
                    callback?.onReceiveValue(null)
                    filePathCallback = null
                }
                return true
            }
        }

    /** 在 Activity.onActivityResult 中调用 */
    fun androidHandleResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode != REQ_PICK_FILE) return
        val cb = filePathCallback ?: return
        filePathCallback = null
        if (resultCode != Activity.RESULT_OK || data == null) {
            cb.onReceiveValue(null)
            return
        }

        val uris = mutableListOf<Uri>()
        data.clipData?.let { clip ->
            for (i in 0 until clip.itemCount) uris.add(clip.getItemAt(i).uri)
        } ?: data.data?.let { uris.add(it) }

        if (uris.isEmpty()) {
            cb.onReceiveValue(null)
            return
        }

        // content:// 复制到私有 cache，转成 file:// 给网页用
        val result = uris.mapNotNull { uri -> androidCopyToCache(activity, uri) }
        cb.onReceiveValue(result.toTypedArray())
    }

    private fun androidCopyToCache(context: Context, uri: Uri): Uri? = try {
        val name = androidQueryName(context, uri) ?: "picked_${System.currentTimeMillis()}"
        val safeName = name.replace(Regex("[^A-Za-z0-9._-]"), "_")
        val dest = File(context.cacheDir, "picker_${System.currentTimeMillis()}_$safeName")
        val stream = context.contentResolver.openInputStream(uri)
        if (stream == null) {
            null
        } else {
            stream.use { input ->
                FileOutputStream(dest).use { output -> input.copyTo(output, 64 * 1024) }
            }
            Uri.fromFile(dest)
        }
    } catch (e: Exception) {
        Log.e(TAG, "复制选中文件失败: $uri", e)
        null
    }

    private fun androidQueryName(context: Context, uri: Uri): String? = try {
        context.contentResolver.query(uri, null, null, null, null)?.use { cursor ->
            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (idx >= 0 && cursor.moveToFirst()) cursor.getString(idx) else null
        }
    } catch (_: Exception) {
        null
    }
}
