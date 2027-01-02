package com.xiaoxiao.kakake.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.pm.PackageManager
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.ActionMode
import android.view.View
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.CookieManager
import android.widget.FrameLayout
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import android.widget.TextView
import android.widget.Toast
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * 咔咔珂 Android 主界面。
 *
 * 启动流程：
 *  1. 校验/解压内置资源（Android_ResourceManager），带进度浮层
 *  2. 启动 Node 服务（Android_NodeRuntime），轮询 8787 就绪
 *  3. WebView 加载 http://127.0.0.1:8787 —— 与浏览器版同一份界面，零差异
 *
 * 命名约定：全部以 Android_ 前缀。
 */
class Android_MainActivity : Activity() {

    private lateinit var androidWebView: WebView
    private lateinit var androidOverlay: Android_DownloadOverlay
    private lateinit var androidSplash: TextView
    private val androidScope = MainScope()
    private var androidBootStarted = false
    private var androidRevealed = false
    // 启动页状态：CSS splash 可能比第一次进度回调晚就绪，onPageFinished 时要补推一次
    private var androidSplashPct = 0
    private var androidSplashText = "正在准备启动…"
    // 权限请求各只弹一次：用户拒绝后不再反复弹，避免卡在设置页循环。
    private var androidStorageAsked = false
    private var androidBatteryAsked = false

    companion object {
        private const val TAG = "Android_MainActivity"
        private const val REQ_NOTIF = 1001
        // 与 src/Android/auth-key.android.json 的哈希对应；Android 版免输入登录
        private const val ANDROID_PASSWORD = "kakake-android"
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // 软件启动即处于前台：先登记，避免保活服务启动时把悬浮球闪现在自己界面上
        Android_FloatingBall.setAppInForeground(this, true)

        // 与 splash.html 的底色一致，WebView 首帧接管时不会闪一下白
        val root = FrameLayout(this).apply { setBackgroundColor(Color.rgb(244, 250, 247)) }

        androidSplash = TextView(this).apply {
            text = "正在准备启动…"
            textSize = 16f
            setTextColor(Color.rgb(45, 196, 120))
            // 不透明底：WebView 现在全程可见（见下方），splash 必须盖住它，
            // 否则加载中的白板会透出来，首帧优化就白做了。
            setBackgroundColor(Color.rgb(244, 250, 247))
            gravity = android.view.Gravity.CENTER
        }
        root.addView(androidSplash, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))

        // 长按文字必须走系统原生选择流程：选区手柄 + 手机厂商自己的复制/翻译/搜索菜单。
        // 早期版本把 startActionMode 直接返回 null 来规避主题下空白菜单，结果是整个
        // ActionMode 被吃掉——用户既选不了字，也看不到任何系统菜单。现在恢复默认实现，
        // 空白菜单改用 Android_Theme 里的 actionMode 配色修正（见 res/values/styles.xml）。
        androidWebView = WebView(this).apply {
            // 必须保持可见（View 默认值）：WebView 不可见时不产帧，
            // postVisualStateCallback 永远不会回调，首帧优化形同虚设。
            // 加载期间的白板由上层 splash 盖住，用户看不到。
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
        }
        root.addView(androidWebView)

        androidOverlay = Android_DownloadOverlay(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT).apply {
                gravity = android.view.Gravity.BOTTOM
            }
        }
        root.addView(androidOverlay)
        // splash 必须在最上层：它先于 WebView 加入，不提到前面会被 WebView 盖住
        androidSplash.bringToFront()

        setContentView(root)
        androidConfigureWebView()
        // 启动页：先用主 WebView 加载内置的 CSS 动画页（assets/splash.html）。
        // 它不依赖 Node，WebView 初始化完就能画；进度由 androidUpdateSplash() 通过 JS 推过去。
        // 原生 TextView 只在 WebView 首帧之前兜底，首帧一到就被 androidRevealWebView() 收走。
        androidWebView.loadUrl("file:///android_asset/splash.html")
        androidOverlay.androidStartListening()
        androidRequestNotificationPermission()

        // 后台保活：前台服务 + WakeLock，离开前台不掉线
        Android_KeepAliveService.androidStart(this)

        // 文件管理权限 + 电池优化白名单：数据要落到 /storage/emulated/0/kakake/
        androidEnsureAndStart()
    }

    /** 统一启动入口：逐项确认权限 → 校验资源 → 软链数据 → 启动 Node → 自动登录 */
    private fun androidEnsureAndStart() {
        if (androidBootStarted) return

        // 权限逐项串行请求：一次只跳一个系统设置页，用户返回一次即可继续下一项。
        // 早期版本在同一轮里连跳「所有文件权限」+「电池优化」，两个页面叠在返回栈，
        // 用户授完权要连按两次返回才回 App——已拆开。
        if (!Android_PermissionManager.androidHasStoragePermission(this)) {
            if (!androidStorageAsked) {
                androidStorageAsked = true
                Android_PermissionManager.androidEnsurePermissions(this)
            }
            androidUpdateSplash(0, "需要「所有文件访问权限」才能继续，请在系统设置中开启")
            return   // 未授权不启动；用户拒绝后停留提示，不再反复弹窗
        }
        if (!androidBatteryAsked && !Android_PermissionManager.androidHasBatteryWhitelist(this)) {
            androidBatteryAsked = true
            Android_PermissionManager.androidEnsureBatteryWhitelist(this)
            androidUpdateSplash(0, "请将本 App 加入电池优化白名单，返回后会自动继续")
            return
        }

        androidBootStarted = true
        androidUpdateSplash(0, "正在校验资源…")
        androidScope.launch {
            val ready = withContext(Dispatchers.IO) { androidBootstrap() }
            if (!ready) {
                androidBootStarted = false
                androidUpdateSplash(0, "启动失败：本地服务未就绪（8787 端口可能被其它应用占用，或数据目录异常），请重试")
                return@launch
            }
            withContext(Dispatchers.IO) { androidAutoLogin() }
            // 渲染引擎：启动 WebView CDP 桥接（127.0.0.1:9333 → WebView abstract socket）。
            // Node 侧 browser.service 在 Android 上直接连这个端口，插件契约不变。
            val cdpPort = Android_WebViewCdpBridge.androidStart(9333)
            androidUpdateSplash(100, "正在进入控制台…")
            // 首帧回调改在 onPageStarted 里注册（见 androidWaitFirstPaint）：
            // 必须在目标文档开始加载之后注册，否则监听的是上一张空白页。
            androidWebView.loadUrl("http://127.0.0.1:${Android_NodeRuntime.androidPort}/")
        }
    }

    /**
     * 更新启动页：原生 TextView 兜底 + CSS splash 同步。
     *
     * evaluateJavascript 在 splash.html 还没加载完时会静默失败，所以 onPageFinished
     * 里会按这里缓存的最新状态补推一次；进度只增不减由页面脚本自己保证。
     */
    private fun androidUpdateSplash(pct: Int, text: String) {
        androidSplashPct = pct.coerceIn(0, 100)
        androidSplashText = text
        androidSplash.text = text
        val js = "window.KakakeSplash&&KakakeSplash.update(" +
            "$androidSplashPct,${JSONObject.quote(text)})"
        androidWebView.evaluateJavascript(js, null)
    }

    /**
     * WebView 首帧真正画完再显示，避免冷启动中间那一两秒纯白。
     * 必须在 onPageStarted 之后调用：postVisualStateCallback 绑定的是「当前文档」，
     * 在 loadUrl 之前注册监听到的是上一张空白页，回调要么立刻触发、要么永不到来。
     */
    private fun androidWaitFirstPaint() {
        androidWebView.postVisualStateCallback(1, object : WebView.VisualStateCallback() {
            override fun onComplete(requestId: Long) {
                runOnUiThread { androidRevealWebView() }
            }
        })
        // 另一个兜底在 WebViewClient.onPageFinished；不设 blind 定时器，
        // 免得页面还没画出来就把白板亮给用户。
    }

    private fun androidRevealWebView() {
        if (androidRevealed) return
        androidRevealed = true
        androidWebView.visibility = View.VISIBLE
        androidSplash.visibility = View.GONE
    }

    /**
     * 用固定密钥调 /api/auth/login，把返回的 session cookie 注入 WebView。
     * 成功则 WebView 加载首页时已是登录态，直接进控制台。
     */
    private fun androidAutoLogin(): Boolean {
        val body = JSONObject().put("token", ANDROID_PASSWORD).toString()
        var conn: HttpURLConnection? = null
        return try {
            conn = URL("http://127.0.0.1:${Android_NodeRuntime.androidPort}/api/auth/login")
                .openConnection() as HttpURLConnection
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.connectTimeout = 5000
            conn.readTimeout = 5000
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            if (conn.responseCode !in 200..299) {
                Log.w(TAG, "自动登录 HTTP ${conn.responseCode}")
                return false
            }
            // 提取 Set-Cookie 里的 kakake_session，注入 WebView CookieManager
            val cookies = conn.headerFields["Set-Cookie"].orEmpty()
            val sessionCookie = cookies.firstOrNull { it.contains("kakake_session=") }
                ?: return false
            val cookieValue = sessionCookie.substringAfter("kakake_session=")
                .substringBefore(";")
            val cm = CookieManager.getInstance()
            cm.setCookie("http://127.0.0.1:${Android_NodeRuntime.androidPort}",
                "kakake_session=$cookieValue; Path=/")
            cm.flush()
            Log.i(TAG, "自动登录成功，session 已注入 WebView")
            true
        } catch (e: Exception) {
            Log.e(TAG, "自动登录失败", e)
            false
        } finally {
            conn?.disconnect()
        }
    }

    private fun androidRequestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(
                this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIF)
        }
    }

    /** 校验资源 → 启动 Node → 等待端口，全程在 IO 线程 */
    private fun androidBootstrap(): Boolean {
        val ok = Android_ResourceManager.androidEnsureResources(this) { pct, name ->
            runOnUiThread {
                // 资源校验占总进度的 0–88%，剩下留给 Node 启动与页面加载
                androidUpdateSplash((pct * 0.88f).toInt(), "正在校验资源 · $name")
            }
        }
        if (!ok) return false

        val projectDir = Android_ResourceManager.androidProjectDir(this)
        // 数据目录软链到 /storage/emulated/0/kakake/，卸载/更新/重启都不丢
        Android_PermissionManager.androidLinkDataDir(this, projectDir)

        // 把内置「使用教程」（含用户协议）镜像到公共目录，逐字节比对，变动/缺失才覆盖。
        // 无权限或目录不可写时内部自行跳过，不影响启动。
        Android_ResourceManager.androidSyncPublicTutorials(this)

        runOnUiThread { androidUpdateSplash(92, "正在启动本地服务…") }
        return Android_NodeRuntime.androidStart(this, projectDir)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun androidConfigureWebView() {
        // 渲染引擎：开启 WebView 的 CDP 调试开关。开启后 WebView 在本进程内暴露
        // abstract unix socket @webview_devtools_remote_<pid>，Node 侧桥接层可直接连接，
        // 让插件/渲染工具在 Android 上用系统 WebView（本身即 Chromium）作为浏览器引擎，
        // 无需下载无法在 Android 运行的桌面 Chrome（依赖 glibc + X11）。
        // 该开关不受 manifest debuggable 影响，仅开放本机 socket，不监听外部网络。
        WebView.setWebContentsDebuggingEnabled(true)
        androidWebView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = true
            loadsImagesAutomatically = true
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            cacheMode = WebSettings.LOAD_NO_CACHE
            useWideViewPort = true
            loadWithOverviewMode = true
            setSupportZoom(false)
            userAgentString = "$userAgentString KakakeAndroid/1.0"
        }
        // JS→Kotlin 下载桥：工具界面的 Blob 下载（blob: URL 走不了 DownloadListener）。
        androidWebView.addJavascriptInterface(Android_DownloadBridge(this), "KakakeDownload")
        androidWebView.addJavascriptInterface(Android_ExternalBridge(this), "KakakeExternal")
        // JS→Kotlin 重启桥：Android 版没有桌面启动器接收退出码 86，设置页重启必须走这里
        androidWebView.addJavascriptInterface(Android_RuntimeBridge(this, androidWebView), "KakakeRuntime")
        // 下载接管：日志导出 / 工具结果等附件下载统一落到公共目录
        // /storage/emulated/0/kakake/downloads/，否则 WebView 默认塞进私有目录用户找不到。
        androidWebView.setDownloadListener { url, userAgent, contentDisposition, mimeType, contentLength ->
            Android_DownloadManager.androidHandleDownload(
                this, url, userAgent, contentDisposition, mimeType, contentLength)
        }
        // 文件选择：<input type="file"> 必须靠 WebChromeClient 拉起系统文件选择器
        androidWebView.webChromeClient = Android_FileChooser.androidCreateChromeClient(this)
        androidWebView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val url = request?.url?.toString().orEmpty()
                // 只允许本机地址，防止控制台内的链接把 WebView 带到外部浏览器上下文
                return !(url.startsWith("http://127.0.0.1") || url.startsWith("http://localhost"))
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                // 目标文档开始加载，此时注册首帧回调才绑在正确的文档上
                androidWaitFirstPaint()
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                runOnUiThread {
                    // splash.html 就绪：补推一次最新进度（首次回调可能早于页面脚本加载）
                    if (url?.contains("splash.html") == true) {
                        androidUpdateSplash(androidSplashPct, androidSplashText)
                    }
                    androidRevealWebView()
                }
            }

            override fun onReceivedError(
                view: WebView?,
                errorCode: Int,
                description: String?,
                failingUrl: String?
            ) {
                Log.e(TAG, "WebView error $errorCode: $description")
            }

            /**
             * Android 8+：WebView 渲染进程崩溃 / 被系统回收（老设备内存紧张时常见），
             * 不接管的话系统会直接把整个 App 进程杀掉 —— 用户看到的就是"闪退"。
             * 返回 true 表示已接管：重建 Activity，Node 线程仍在，重建后会直接重新加载控制台。
             */
            override fun onRenderProcessGone(view: WebView?, detail: android.webkit.RenderProcessGoneDetail?): Boolean {
                Log.e(TAG, "WebView 渲染进程异常退出 didCrash=${detail?.didCrash()}")
                if (!isFinishing && !isDestroyed) {
                    runOnUiThread {
                        try {
                            recreate()
                        } catch (e: Exception) {
                            Log.w(TAG, "重建 Activity 失败", e)
                        }
                    }
                }
                return true
            }
        }
        // 保持 WebView 在应用内，不跳外部浏览器
        androidWebView.setBackgroundColor(Color.WHITE)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        Android_FileChooser.androidHandleResult(this, requestCode, resultCode, data)
    }

    /** 从系统设置页授权返回后，自动继续启动流程（无需用户手动重开 App） */
    /**
     * WebView 的浮动选择菜单（LocalFloatingToolbarPopup）在部分 ROM 上会给整个
     * 弹窗刷一层白底，菜单项只占上半部分，于是菜单下方露出一块同宽的纯白矩形。
     * 主题属性管不到这个内部弹窗，只能在它出现后把它的背景直接清掉。
     */
    private var androidActionModeClearRunnable: Runnable? = null
    private var androidClearedPopupOnce = false

    override fun onActionModeStarted(mode: ActionMode?) {
        super.onActionModeStarted(mode)
        // 菜单弹窗和两个选区手柄弹窗都是异步 attach 的，且拖动手柄时可能重建，
        // 所以整个 ActionMode 期间周期性清理，而不是只清一次。
        val runnable = object : Runnable {
            override fun run() {
                androidClearFloatingToolbarBg()
                androidWebView.postDelayed(this, 300)
            }
        }
        androidActionModeClearRunnable = runnable
        androidWebView.postDelayed(runnable, 50)
    }

    override fun onActionModeFinished(mode: ActionMode?) {
        super.onActionModeFinished(mode)
        androidActionModeClearRunnable?.let { androidWebView.removeCallbacks(it) }
        androidActionModeClearRunnable = null
        androidClearedPopupOnce = false
    }

    private fun androidClearFloatingToolbarBg() {
        try {
            val wmg = Class.forName("android.view.WindowManagerGlobal")
            val instance = wmg.getDeclaredMethod("getInstance").invoke(null)
            val viewsField = wmg.getDeclaredField("mViews").apply { isAccessible = true }
            @Suppress("UNCHECKED_CAST")
            val roots = viewsField.get(instance) as? ArrayList<View> ?: return
            for (root in roots) {
                if (root is ViewGroup && androidHasFloatingToolbar(root)) {
                    androidStripBackgrounds(root)
                    if (!androidClearedPopupOnce) {
                        androidClearedPopupOnce = true
                        Log.i(TAG, "已清除文字选择菜单/手柄弹窗白底")
                    }
                }
            }
        } catch (e: Throwable) {
            Log.w(TAG, "清除选择菜单白底失败: ${e.message}")
        }
    }

    private fun androidHasFloatingToolbar(view: View): Boolean {
        val name = view.javaClass.name
        if (name.contains("LocalFloatingToolbarPopup") ||
            name.contains("FloatingToolbar") ||
            name.contains("PopupTouchHandleDrawable")) return true
        if (view.id == resources.getIdentifier("floating_popup_container", "id", "android")) return true
        return view is ViewGroup && (0 until view.childCount).any { androidHasFloatingToolbar(view.getChildAt(it)) }
    }

    private fun androidStripBackgrounds(view: View) {
        val name = view.javaClass.name
        // 只给真正放菜单项的那一层留一块紧凑的半透明底，避免文字直接压在页面上；
        // 弹窗外框/背景层的白底全部清掉，就不会在菜单下方多出一截白块。
        if (name.contains("LocalFloatingToolbarPopup$") && view is ViewGroup && view.childCount > 0) {
            view.background = GradientDrawable().apply {
                setColor(Color.argb(238, 255, 255, 255))
                cornerRadius = 20f
            }
        } else {
            view.background = null
        }
        if (view is ViewGroup) {
            for (i in 0 until view.childCount) androidStripBackgrounds(view.getChildAt(i))
        }
    }

    override fun onResume() {
        super.onResume()
        // 回到前台：恢复 WebView 渲染与页面定时器（后台期间在 onPause 里暂停）
        if (::androidWebView.isInitialized) {
            try { androidWebView.resumeTimers() } catch (_: Exception) { }
            androidWebView.onResume()
        }
        // 悬浮窗保活：在前台不显示；从系统授权页返回后按最新权限同步（若已授权则仍保持隐藏）
        Android_FloatingBall.setAppInForeground(this, true)
        androidEnsureAndStart()
    }

    override fun onStop() {
        super.onStop()
        // 离开软件（切到桌面/其它应用/熄屏）才显示保活悬浮窗，实现「软件内不出现」
        Android_FloatingBall.setAppInForeground(this, false)
    }

    override fun onPause() {
        super.onPause()
        // 退后台时暂停 WebView 渲染与页面定时器：控制台页面的动画/轮询不再占用 CPU/GPU，
        // 避免保活期间切去玩游戏等场景时和前台应用抢资源导致掉帧（Node 服务端不受影响，仍在保活）。
        if (::androidWebView.isInitialized) {
            try { androidWebView.onPause() } catch (_: Exception) { }
            try { androidWebView.pauseTimers() } catch (_: Exception) { }
        }
    }

    override fun onBackPressed() {
        if (androidWebView.canGoBack()) androidWebView.goBack() else super.onBackPressed()
    }

    override fun onDestroy() {
        androidOverlay.androidStopListening()
        super.onDestroy()
    }
}
