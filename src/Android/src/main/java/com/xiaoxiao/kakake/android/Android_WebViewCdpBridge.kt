package com.xiaoxiao.kakake.android

import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.os.Process
import android.util.Log
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * WebView CDP 桥接：把 WebView 的 CDP abstract unix socket 暴露为 127.0.0.1 上的普通 TCP 端口。
 *
 * 背景：Android WebView 开启 setWebContentsDebuggingEnabled(true) 后，会在本进程内暴露
 * abstract socket @webview_devtools_remote_<pid>。该 socket 上的协议与 Chrome DevTools 一致
 * （HTTP /json/version + WebSocket）。Node 侧 net/fetch 无法可靠连接 abstract socket，
 * 因此这里用 LocalSocket 连 abstract socket，再开一个仅本机可见的 TCP ServerSocket，
 * 把两个方向的字节流原样转发。Node/插件只需连 http://127.0.0.1:<port> 即可拿到 CDP。
 *
 * 只在 127.0.0.1 监听，不暴露到局域网；仅在本 App 进程内桥接，不涉及外部网络。
 */
object Android_WebViewCdpBridge {
    private const val TAG = "Android_CdpBridge"
    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    @Volatile var boundPort: Int = 0
        private set

    /** 启动桥接，返回实际监听端口；失败返回 0 */
    @Synchronized
    fun androidStart(preferredPort: Int = 9333): Int {
        if (running.get() && boundPort > 0) return boundPort
        return try {
            val server = ServerSocket(preferredPort, 50, InetAddress.getByName("127.0.0.1"))
            serverSocket = server
            boundPort = server.localPort
            running.set(true)
            Log.i(TAG, "CDP 桥接已监听 127.0.0.1:$boundPort → @webview_devtools_remote_${Process.myPid()}")
            thread(name = "Android_CdpAccept", isDaemon = true) {
                while (running.get()) {
                    try {
                        val client = server.accept()
                        thread(name = "Android_CdpPipe", isDaemon = true) { androidPipe(client) }
                    } catch (e: IOException) {
                        if (running.get()) Log.w(TAG, "accept 失败: ${e.message}")
                        break
                    }
                }
            }
            boundPort
        } catch (e: Exception) {
            Log.e(TAG, "启动 CDP 桥接失败: ${e.message}", e)
            0
        }
    }

    /** 把一条 TCP 连接接到 WebView 的 abstract socket，双向原样转发 */
    private fun androidPipe(client: Socket) {
        var local: LocalSocket? = null
        try {
            val sock = LocalSocket()
            sock.connect(LocalSocketAddress(
                "webview_devtools_remote_${Process.myPid()}",
                LocalSocketAddress.Namespace.ABSTRACT,
            ))
            local = sock
            val cin = client.getInputStream()
            val cout = client.getOutputStream()
            val lin = sock.inputStream
            val lout = sock.outputStream

            // Node→WebView
            thread(name = "Android_CdpC2W", isDaemon = true) {
                try {
                    val buf = ByteArray(16384)
                    while (true) {
                        val n = cin.read(buf)
                        if (n < 0) break
                        lout.write(buf, 0, n)
                        lout.flush()
                    }
                } catch (_: Exception) {
                } finally {
                    try { sock.close() } catch (_: Exception) {}
                    try { client.close() } catch (_: Exception) {}
                }
            }
            // WebView→Node（本线程阻塞）
            val buf = ByteArray(16384)
            while (true) {
                val n = lin.read(buf)
                if (n < 0) break
                cout.write(buf, 0, n)
                cout.flush()
            }
        } catch (e: Exception) {
            Log.w(TAG, "CDP pipe 断开: ${e.message}")
        } finally {
            try { local?.close() } catch (_: Exception) {}
            try { client.close() } catch (_: Exception) {}
        }
    }

    @Synchronized
    fun androidStop() {
        running.set(false)
        try { serverSocket?.close() } catch (_: Exception) {}
        serverSocket = null
        boundPort = 0
    }
}
