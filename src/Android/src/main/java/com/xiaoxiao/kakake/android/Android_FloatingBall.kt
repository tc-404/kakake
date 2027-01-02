package com.xiaoxiao.kakake.android

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.ImageView

/**
 * 悬浮窗保活：退出 App 后保留一个系统悬浮窗，让进程被视为「有可见窗口」而降低被回收概率。
 *
 * 两种形态（二选一，互斥，共用同一个「显示在其他应用上层」授权）：
 *  1. 悬浮球：屏幕上可见、可拖动的圆形窗口，点一下回到控制台；
 *  2. 隐形悬浮窗：1×1 像素、全透明、不可点也不可拖的系统窗口——肉眼完全看不见，
 *     但系统仍把它当作进程的可见覆盖层（overlay UI）计入优先级，保活效果等价，
 *     适合不想在屏幕上看到任何悬浮球的用户。
 * 同一时刻只存在一种：开启隐形悬浮窗会关闭并移除可见悬浮球，反之亦然。
 *
 * 为什么需要：保活服务（Android_KeepAliveService）靠前台服务 + WakeLock，但在
 * 内存吃紧的旧设备与厂商 ROM 上，退后台/划掉任务卡后进程仍可能被清理。只要还有
 * 一个系统悬浮窗，进程就带「可见窗口」属性、优先级更高，LMK 与清理器更不容易回收。
 *
 * 约束：
 *  - 仅在用户在「系统设置 → Android 版专区」手动开启后才显示；
 *  - 依赖 SYSTEM_ALERT_WINDOW（显示在其他应用上层），未授权时自动隐藏；
 *  - 只在本应用退到后台/其它应用里时才出现；正在用本软件（App 在前台）时不显示，
 *    避免挡住自己的界面——保活要的是离开软件后进程仍带可见窗口；
 *  - 开关与位置存 SharedPreferences，进程被回收重建后由保活服务自动恢复。
 *
 * 命名约定：与其它 Android 原生类一致，全部以 Android_ 前缀。
 */
object Android_FloatingBall {
    private const val TAG = "Android_FloatingBall"
    private const val PREFS = "kakake_android_ui"
    private const val KEY_ENABLED = "floating_ball_enabled"
    private const val KEY_STEALTH = "stealth_overlay_enabled"
    /** 用户点了开启但当时未授权：记下要开哪一种，授权返回后自动打开 */
    private const val KEY_PENDING = "floating_ball_pending"
    private const val KEY_X = "floating_ball_x"
    private const val KEY_Y = "floating_ball_y"
    private const val BALL_DP = 46

    private val mainHandler = Handler(Looper.getMainLooper())

    @Volatile private var ballView: View? = null
    @Volatile private var ballWindowManager: WindowManager? = null
    @Volatile private var stealthView: View? = null
    @Volatile private var stealthWindowManager: WindowManager? = null
    /** 本应用是否处于前台：在前台时不挂任何保活悬浮窗，离开软件后才显示 */
    @Volatile private var appInForeground: Boolean = false

    /**
     * 由 MainActivity 生命周期调用：onCreate/onResume 置 true（同步隐藏悬浮窗），
     * onStop 置 false（同步按开关显示）。进程被系统单独重建保活服务时默认 false，正常恢复悬浮窗。
     */
    fun setAppInForeground(context: Context, foreground: Boolean) {
        appInForeground = foreground
        sync(context)
    }

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun dp(context: Context, value: Int): Int =
        (value * context.resources.displayMetrics.density + 0.5f).toInt()

    /** 用户是否勾选了悬浮球（不代表已获授权） */
    fun isEnabled(context: Context): Boolean = prefs(context).getBoolean(KEY_ENABLED, false)

    /** 用户是否勾选了隐形悬浮窗（不代表已获授权） */
    fun isStealthEnabled(context: Context): Boolean = prefs(context).getBoolean(KEY_STEALTH, false)

    /** 是否已授予「显示在其他应用上层」 */
    fun hasPermission(context: Context): Boolean =
        Settings.canDrawOverlays(context.applicationContext)

    /**
     * 保存悬浮球开关并立即生效。已开启但未授权时不落盘、返回 false，由调用方先引导授权。
     * 与隐形悬浮窗互斥：开启悬浮球会自动关闭并移除隐形悬浮窗。
     */
    fun setEnabled(context: Context, enabled: Boolean): Boolean {
        val app = context.applicationContext
        if (enabled && !hasPermission(app)) return false
        val editor = prefs(app).edit().putBoolean(KEY_ENABLED, enabled)
        if (enabled) editor.putBoolean(KEY_STEALTH, false)
        editor.apply()
        mainHandler.post {
            if (enabled) {
                removeStealth()
                show(app)
            } else {
                remove(app)
            }
        }
        return true
    }

    /**
     * 保存隐形悬浮窗开关并立即生效。与悬浮球共用「显示在其他应用上层」权限。
     * 与悬浮球互斥：开启隐形悬浮窗会自动关闭并移除可见悬浮球。
     */
    fun setStealthEnabled(context: Context, enabled: Boolean): Boolean {
        val app = context.applicationContext
        if (enabled && !hasPermission(app)) return false
        val editor = prefs(app).edit().putBoolean(KEY_STEALTH, enabled)
        if (enabled) editor.putBoolean(KEY_ENABLED, false)
        editor.apply()
        mainHandler.post {
            if (enabled) {
                remove(app)
                showStealth(app)
            } else {
                removeStealth()
            }
        }
        return true
    }

    /** 记录「点了开启但未授权」的目标（"ball" / "stealth"），授权返回后由 sync() 自动打开 */
    fun markPending(context: Context, target: String) {
        prefs(context).edit().putString(KEY_PENDING, target).apply()
    }

    /** 放弃待授权的开启动作（用户关掉开关或授权后已处理） */
    fun clearPending(context: Context) {
        prefs(context).edit().remove(KEY_PENDING).apply()
    }

    /**
     * 按持久化开关与当前权限同步显示状态（onResume / 保活服务重建 / 授权返回时调用）。
     * 若此前用户点过开启并因此跳到授权页，授权通过后在这里先落盘开关再显示；
     * 这样即使页面在跳转期间被系统回收重建，回来也能自动生效，不依赖网页状态。
     */
    fun sync(context: Context) {
        val app = context.applicationContext
        val granted = hasPermission(app)
        val p = prefs(app)
        if (granted) {
            when (p.getString(KEY_PENDING, null)) {
                "ball" -> p.edit()
                    .putBoolean(KEY_ENABLED, true).putBoolean(KEY_STEALTH, false)
                    .remove(KEY_PENDING).apply()
                "stealth" -> p.edit()
                    .putBoolean(KEY_STEALTH, true).putBoolean(KEY_ENABLED, false)
                    .remove(KEY_PENDING).apply()
                null -> { /* 没有待处理动作 */ }
                else -> p.edit().remove(KEY_PENDING).apply()
            }
        }
        // 历史版本允许两个开关同时打开（曾按两个独立悬浮窗实现）；这里收敛为互斥，
        // 两者都为 true 时保留隐形悬浮窗并关掉可见悬浮球——用户既然开了隐形就是不想看到球。
        if (p.getBoolean(KEY_ENABLED, false) && p.getBoolean(KEY_STEALTH, false)) {
            p.edit().putBoolean(KEY_ENABLED, false).apply()
        }
        // 只有「已授权 + 不在软件前台」才真正挂窗口：正在用软件时两个开关都不出窗
        val visible = granted && !appInForeground
        val wantBall = isEnabled(app) && visible
        val wantStealth = isStealthEnabled(app) && visible
        mainHandler.post {
            if (wantBall) show(app) else remove(app)
            if (wantStealth) showStealth(app) else removeStealth()
        }
    }

    /**
     * 跳系统「显示在其他应用上层」授权页：按包名直达本应用开关，
     * 部分厂商 ROM 不认按包名的 intent 时依次退回总开关页、应用详情页，尽量保证一定能打开。
     * @return 是否成功发起跳转
     */
    fun openPermissionSettings(context: Context): Boolean {
        val pkg = context.packageName
        val activity = context as? Activity
        val candidates = listOf(
            Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$pkg")),
            Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION),
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$pkg")),
        )
        var last: Exception? = null
        for (base in candidates) {
            try {
                val intent = Intent(base)
                if (activity != null && !activity.isFinishing && !activity.isDestroyed) {
                    // 从 Activity 发起：进系统页后按返回直接回到 App 当前页面
                    activity.startActivity(intent)
                } else {
                    // 没有 Activity 时（理论上不会走到）用应用上下文，必须带 NEW_TASK
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    context.applicationContext.startActivity(intent)
                }
                return true
            } catch (e: Exception) {
                last = e
                Log.w(TAG, "打开授权页失败：${base.action}（${base.data}）", e)
            }
        }
        Log.w(TAG, "无法打开悬浮窗权限设置", last)
        return false
    }

    private fun show(context: Context) {
        if (ballView != null) return
        if (!hasPermission(context)) return
        try {
            val wm = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
            val size = dp(context, BALL_DP)
            val metrics = context.resources.displayMetrics
            val maxX = (metrics.widthPixels - size).coerceAtLeast(0)
            val maxY = (metrics.heightPixels - size).coerceAtLeast(0)

            // 以软件自身图标为原型：圆形裁切 + 品牌绿细描边，位置与交互与旧版一致
            val appIcon = try {
                context.packageManager.getApplicationIcon(context.applicationInfo)
            } catch (e: Exception) {
                Log.w(TAG, "读取应用图标失败，悬浮球退化为纯色圆点", e)
                null
            }
            val view = ImageView(context).apply {
                if (appIcon != null) setImageDrawable(appIcon)
                scaleType = ImageView.ScaleType.CENTER_INSIDE
                val ring = dp(context, 4)
                setPadding(ring, ring, ring, ring)
                background = GradientDrawable().apply {
                    shape = GradientDrawable.OVAL
                    setColor(Color.WHITE)
                    setStroke(dp(context, 2), Color.parseColor("#2DC478"))
                }
                clipToOutline = true
                elevation = dp(context, 6).toFloat()
                alpha = 0.95f
                contentDescription = "${Android_Brand.title()}悬浮球，点击返回应用"
            }

            val p = prefs(context)
            val params = WindowManager.LayoutParams(
                size,
                size,
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                    or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                    or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT,
            ).apply {
                gravity = Gravity.TOP or Gravity.START
                x = p.getInt(KEY_X, -1).takeIf { it >= 0 }?.coerceAtMost(maxX)
                    ?: (maxX - dp(context, 8)).coerceAtLeast(0)
                y = p.getInt(KEY_Y, -1).takeIf { it >= 0 }?.coerceAtMost(maxY)
                    ?: (metrics.heightPixels * 0.62f).toInt().coerceIn(0, maxY)
            }

            val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
            var downRawX = 0f
            var downRawY = 0f
            var startX = 0
            var startY = 0
            var moved = false

            view.setOnClickListener { bringAppToFront(context) }
            view.setOnTouchListener { v, ev ->
                when (ev.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        downRawX = ev.rawX
                        downRawY = ev.rawY
                        startX = params.x
                        startY = params.y
                        moved = false
                        true
                    }
                    MotionEvent.ACTION_MOVE -> {
                        val dx = ev.rawX - downRawX
                        val dy = ev.rawY - downRawY
                        if (!moved && (Math.abs(dx) > touchSlop || Math.abs(dy) > touchSlop)) moved = true
                        if (moved) {
                            params.x = (startX + dx.toInt()).coerceIn(0, maxX)
                            params.y = (startY + dy.toInt()).coerceIn(0, maxY)
                            try { wm.updateViewLayout(v, params) } catch (_: Exception) { /* 窗口已移除 */ }
                        }
                        true
                    }
                    MotionEvent.ACTION_UP -> {
                        if (moved) {
                            prefs(context).edit()
                                .putInt(KEY_X, params.x)
                                .putInt(KEY_Y, params.y)
                                .apply()
                        } else {
                            v.performClick()
                        }
                        true
                    }
                    MotionEvent.ACTION_CANCEL -> true
                    else -> false
                }
            }

            wm.addView(view, params)
            ballView = view
            ballWindowManager = wm
            Log.i(TAG, "悬浮球已显示 (${params.x}, ${params.y})")
        } catch (e: Exception) {
            Log.w(TAG, "显示悬浮球失败", e)
        }
    }

    private fun remove(context: Context) {
        val v = ballView ?: return
        ballView = null
        val wm = ballWindowManager
        ballWindowManager = null
        try {
            wm?.removeView(v)
            Log.i(TAG, "悬浮球已移除")
        } catch (e: Exception) {
            Log.w(TAG, "移除悬浮球失败", e)
        }
    }

    /**
     * 显示隐形悬浮窗：1×1 像素、全透明、不可点不可拖。
     * 看不见也点不到，但 WindowManager 里真实存在一个属于本进程的 overlay 窗口，
     * 系统据此把进程当作「有可见覆盖层」提升优先级（与可见悬浮球同一套机制）。
     * 不设 FLAG_NOT_TOUCHABLE 以外的触摸属性：NOT_TOUCHABLE 保证所有触摸事件穿透到下层应用。
     */
    private fun showStealth(context: Context) {
        if (stealthView != null) return
        if (!hasPermission(context)) return
        try {
            val wm = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
            val params = WindowManager.LayoutParams(
                1,
                1,
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                    or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                    or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                    or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
                    or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT,
            ).apply {
                gravity = Gravity.TOP or Gravity.START
                x = 0
                y = 0
            }
            val view = View(context).apply {
                setBackgroundColor(Color.TRANSPARENT)
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                isFocusable = false
                isClickable = false
                isLongClickable = false
            }
            wm.addView(view, params)
            stealthView = view
            stealthWindowManager = wm
            Log.i(TAG, "隐形悬浮窗已显示（1x1 透明、不可触摸）")
        } catch (e: Exception) {
            Log.w(TAG, "显示隐形悬浮窗失败", e)
        }
    }

    private fun removeStealth() {
        val v = stealthView ?: return
        stealthView = null
        val wm = stealthWindowManager
        stealthWindowManager = null
        try {
            wm?.removeView(v)
            Log.i(TAG, "隐形悬浮窗已移除")
        } catch (e: Exception) {
            Log.w(TAG, "移除隐形悬浮窗失败", e)
        }
    }

    private fun bringAppToFront(context: Context) {
        try {
            val intent = Intent(context, Android_MainActivity::class.java).apply {
                addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK
                        or Intent.FLAG_ACTIVITY_SINGLE_TOP
                        or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
                )
            }
            context.startActivity(intent)
        } catch (e: Exception) {
            Log.w(TAG, "悬浮球回到应用失败", e)
        }
    }
}
