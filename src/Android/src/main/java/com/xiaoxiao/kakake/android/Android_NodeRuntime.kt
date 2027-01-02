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

    // 记录 Node 线程，用于区分「启动失败」和「只是慢」：
    // 只有线程确实已退出才允许复位 androidStarted，避免同进程内重复调用 node::Start。
    @Volatile
    private var androidNodeThread: Thread? = null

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
            // 复位，否则本次进程内再调用只会空等超时，永远起不来
            androidStarted.set(false)
            return false
        }

        // NODE_PATH 指向随包安装的生产依赖；bundle 内部 require 由 esbuild 打包，
        // 这里主要为动态 import / wasm 依赖兜底
        val modulesPath = listOf(
            File(projectDir, "node_modules").absolutePath,
            File(projectDir, "packages/web/node_modules").absolutePath
        ).joinToString(File.pathSeparator)

        androidStartInThread(mainJs.absolutePath, modulesPath, projectDir.absolutePath)
        if (androidWaitForServer(timeoutMs)) return true
        // 超时：只有 Node 线程确实已退出才复位。线程还活着说明只是启动慢，
        // 此时复位会让下次调用再跑一次 node::Start（V8 不支持同进程二次初始化）。
        if (androidNodeThread?.isAlive != true) {
            Log.w(TAG, "Node 线程已退出，允许下次重试")
            androidStarted.set(false)
        }
        return false
    }

    private fun androidStartInThread(scriptPath: String, modulesPath: String, workDir: String) {
        val thread = Thread({
            try {
                // cwd 必须是项目根：main.mjs 里 resolveProjectRoot 向上找 package.json。
                // 不能只靠 System.setProperty("user.dir")：MuMu 等模拟器会忽略它，
                // 导致 Node 解析 package.json 失败并崩溃。真正 cwd 在 JNI 层 chdir()。
                val args = arrayOf("node", scriptPath)
                val code = androidStartNode(args, modulesPath, true, workDir)
                Log.w(TAG, "node::Start 退出，code=$code")
            } catch (e: Throwable) {
                Log.e(TAG, "启动 Node 失败", e)
                // JNI 层直接抛错时线程已结束，立即允许下次重试
                androidStarted.set(false)
            }
        }, "Android-NodeThread").apply { isDaemon = true }
        androidNodeThread = thread
        thread.start()
    }

    /** 轮询本机 8787，直到「本应用自己的服务」就绪；Node 线程提前退出则立即失败不再空等 */
    private fun androidWaitForServer(timeoutMs: Long): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (androidProbePort()) return true
            val thread = androidNodeThread
            if (thread != null && !thread.isAlive) {
                Log.e(TAG, "Node 线程已退出（启动报错或 8787 被占用），放弃等待")
                return false
            }
            try {
                Thread.sleep(300)
            } catch (_: InterruptedException) {
                return false
            }
        }
        Log.e(TAG, "等待 8787 超时（端口可能被其它应用占用，或 Node 启动异常）")
        return false
    }

    /**
     * 探测 /api/version：必须 200 且返回 JSON 带 bootId，才算「本应用的本地服务就绪」。
     *
     * 以前只要拿到任意 HTTP 响应就算就绪——8787 若被其它应用占用（对方通常对 / 返回
     * 404 Not Found），会被误判为就绪：WebView 打开的是别人的 404 白屏，而本应用 Node
     * 又因 EADDRINUSE 启动失败退出，表现为"进去 Not Found 然后秒退"。
     */
    private fun androidProbePort(): Boolean {
        var conn: HttpURLConnection? = null
        return try {
            conn = URL("http://127.0.0.1:$androidPort/api/version").openConnection() as HttpURLConnection
            conn.connectTimeout = 1000
            conn.readTimeout = 1000
            conn.requestMethod = "GET"
            if (conn.responseCode != 200) return false
            val body = conn.inputStream.bufferedReader().use { it.readText() }
            body.contains("\"bootId\"")
        } catch (_: Exception) {
            false
        } finally {
            conn?.disconnect()
        }
    }
}
