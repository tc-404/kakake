package com.xiaoxiao.kakake.android

import android.content.Context
import android.util.Log
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android 侧 Node.js 运行时封装。
 *
 * 职责：
 *  1. 加载 libnode.so 与 JNI 桥接库
 *  2. 由 Android_ResourceManager 完成资源解压后，启动 packages/server/main.mjs
 *  3. 固定端口 8787（打包时写入 config.json），轮询探测服务就绪
 *
 * 命名约定：所有类/方法/字段以 Android_ 前缀，与桌面端源码物理隔离。
 */
object Android_NodeRuntime {

    private const val TAG = "Android_NodeRuntime"
    const val androidPort = 8787

    private val androidStarted = AtomicBoolean(false)

    init {
        // 顺序不能颠倒：桥接库依赖 libnode.so 的符号
        System.loadLibrary("node")
        System.loadLibrary("Android_nodebridge")
    }

    private external fun androidStartNode(
        arguments: Array<String>,
        modulesPath: String,
        redirectOutput: Boolean,
        workDir: String
    ): Int

    private external fun androidGetAbiName(): String

    fun androidGetCurrentAbi(): String = try {
        androidGetAbiName()
    } catch (e: Throwable) {
        "arm64-v8a"
    }

    /** 启动 Node 服务；阻塞直到服务就绪或超时。返回 true 表示 8787 已可访问。 */
    fun androidStart(context: Context, projectDir: File, timeoutMs: Long = 90_000): Boolean {
        if (!androidStarted.compareAndSet(false, true)) {
            Log.w(TAG, "Node 已启动，忽略重复请求")
            return androidWaitForServer(timeoutMs)
        }

        val mainJs = File(projectDir, "packages/server/main.mjs")
        if (!mainJs.exists()) {
            Log.e(TAG, "缺少 ${mainJs.absolutePath}")
            return false
        }

        // NODE_PATH 指向随包安装的生产依赖；bundle 内部 require 由 esbuild 打包，
        // 这里主要为动态 import / wasm 依赖兜底
        val modulesPath = listOf(
            File(projectDir, "node_modules").absolutePath,
            File(projectDir, "packages/web/node_modules").absolutePath
        ).joinToString(File.pathSeparator)

        androidStartInThread(mainJs.absolutePath, modulesPath, projectDir.absolutePath)
        return androidWaitForServer(timeoutMs)
    }

    private fun androidStartInThread(scriptPath: String, modulesPath: String, workDir: String) {
        Thread({
            try {
                // cwd 必须是项目根：main.mjs 里 resolveProjectRoot 向上找 package.json。
                // 不能只靠 System.setProperty("user.dir")：MuMu 等模拟器会忽略它，
                // 导致 Node 解析 package.json 失败并崩溃。真正 cwd 在 JNI 层 chdir()。
                val args = arrayOf("node", scriptPath)
                val code = androidStartNode(args, modulesPath, true, workDir)
                Log.w(TAG, "node::Start 退出，code=$code")
            } catch (e: Throwable) {
                Log.e(TAG, "启动 Node 失败", e)
            }
        }, "Android-NodeThread").apply { isDaemon = true }.start()
    }

    /** 轮询本机 8787，直到返回任意 HTTP 响应即视为就绪 */
    private fun androidWaitForServer(timeoutMs: Long): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (androidProbePort()) return true
            try {
                Thread.sleep(300)
            } catch (_: InterruptedException) {
                return false
            }
        }
        Log.e(TAG, "等待 8787 超时")
        return false
    }

    private fun androidProbePort(): Boolean {
        var conn: HttpURLConnection? = null
        return try {
            conn = URL("http://127.0.0.1:$androidPort/").openConnection() as HttpURLConnection
            conn.connectTimeout = 1000
            conn.readTimeout = 1000
            conn.requestMethod = "GET"
            conn.responseCode > 0
        } catch (_: Exception) {
            false
        } finally {
            conn?.disconnect()
        }
    }
}
