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
    private const val CACHE_MS = 60_000L
    @Volatile private var cached: String? = null
    @Volatile private var cachedAt = 0L

    fun title(): String {
        cached?.takeIf { System.currentTimeMillis() - cachedAt < CACHE_MS }?.let { return it }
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
            val name = custom?.takeIf { it.isNotEmpty() } ?: DEFAULT
            cached = name
            cachedAt = System.currentTimeMillis()
            return name
        } catch (_: Exception) {
            return DEFAULT
        } finally {
            conn?.disconnect()
        }
    }
}
