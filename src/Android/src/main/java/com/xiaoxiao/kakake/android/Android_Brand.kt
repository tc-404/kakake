package com.xiaoxiao.kakake.android

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * 读取设置页「自定义标题名字」，供原生通知 / Toast 使用。
 * 公开只读接口无需登录；取不到时回落到默认品牌名。
 */
object Android_Brand {
    private const val DEFAULT = "咔咔珂"

    fun title(): String {
        var conn: HttpURLConnection? = null
        try {
            conn = (URL("http://127.0.0.1:${Android_NodeRuntime.androidPort}/api/appearance/public")
                .openConnection() as HttpURLConnection).apply {
                connectTimeout = 800
                readTimeout = 800
                requestMethod = "GET"
            }
            val body = conn.inputStream.bufferedReader().use { it.readText() }
            val custom = JSONObject(body)
                .optJSONObject("appearance")
                ?.optString("customTitle", "")
                ?.trim()
            return custom?.takeIf { it.isNotEmpty() } ?: DEFAULT
        } catch (_: Exception) {
            return DEFAULT
        } finally {
            conn?.disconnect()
        }
    }
}
