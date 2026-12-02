package com.xiaoxiao.kakake.android

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import java.io.File

/**
 * Android 权限与数据目录管理。
 *
 * 目标：kakake 的全部配置/插件/日志数据落在 /storage/emulated/0/kakake/，
 * 更新 APK、卸载重装、重启都不清理（除非用户手动删目录）。
 *
 * 做法：拿到 MANAGE_EXTERNAL_STORAGE 后，把 App 私有目录 filesDir/Android_project/data
 * 做成指向公共目录 /storage/emulated/0/kakake/ 的符号链接。Node 侧零改动——
 * 它仍旧往 <project>/data/ 写，实际落到公共目录。
 */
object Android_PermissionManager {

    private const val TAG = "Android_Permissions"
    const val REQ_STORAGE = 2001

    /** 公共数据目录（用户可见、卸载不清） */
    fun androidPublicDataDir(): File = File(
        Environment.getExternalStorageDirectory(), "kakake"
    )

    /** 是否已拿到全部文件管理权限 */
    fun androidHasStoragePermission(context: Context): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            ContextCompat.checkSelfPermission(
                context, Manifest.permission.WRITE_EXTERNAL_STORAGE
            ) == PackageManager.PERMISSION_GRANTED
        }

    /**
     * 只请求「所有文件访问权限」，返回是否已有该权限。
     *
     * 必须一次只跳一个系统设置页：早期版本把本权限与电池优化白名单在同一函数里
     * 连续 startActivity，两个设置页会叠在返回栈里，用户授完权要连按两次返回才回 App。
     * 现在拆开串行——MainActivity 在 onResume 里逐项确认、逐项请求。
     */
    fun androidEnsurePermissions(activity: Activity): Boolean {
        if (androidHasStoragePermission(activity)) return true
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            // Android 11+：跳系统设置页开启"允许管理所有文件"
            try {
                val intent = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION)
                intent.data = Uri.parse("package:${activity.packageName}")
                activity.startActivity(intent)
            } catch (_: Exception) {
                activity.startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
            }
        } else {
            ActivityCompat.requestPermissions(
                activity,
                arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE,
                    Manifest.permission.READ_EXTERNAL_STORAGE),
                REQ_STORAGE,
            )
        }
        return false
    }

    /** 是否已在电池优化白名单（不需要则返回 true） */
    fun androidHasBatteryWhitelist(activity: Activity): Boolean {
        val pm = activity.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return true
        return pm.isIgnoringBatteryOptimizations(activity.packageName)
    }

    /**
     * 只请求电池优化白名单，返回是否已就绪。
     * 与文件权限分开跳，避免两个设置页叠栈。
     */
    fun androidEnsureBatteryWhitelist(activity: Activity): Boolean {
        if (androidHasBatteryWhitelist(activity)) return true
        try {
            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
            intent.data = Uri.parse("package:${activity.packageName}")
            activity.startActivity(intent)
        } catch (_: Exception) {
            Log.w(TAG, "无法请求电池优化白名单")
            return true   // 系统不支持/被拒也不阻塞启动
        }
        return false
    }

    /**
     * 把所有持久化目录软链到公共存储。必须在 Node 启动前调用。
     *
     * 曾有的 bug：只软链了 data/ 一个，且在 data 已是软链时提前 return，
     * 导致 plugins / plugins_two / log 等目录永远留在 App 私有目录——
     * 用户在 /storage/emulated/0/kakake/ 下看到空文件夹，卸载 App 数据全丢。
     * 现在改为逐个目录独立处理，互不阻塞。
     *
     * @param projectDir assets 解压后的项目根 filesDir/Android_project
     */
    fun androidLinkDataDir(context: android.content.Context, projectDir: File): Boolean {
        if (!androidHasStoragePermissionGlobal()) {
            Log.w(TAG, "无文件管理权限，跳过数据目录软链")
            return false
        }
        return try {
            val publicDir = androidPublicDataDir()
            if (!publicDir.exists() && !publicDir.mkdirs()) {
                Log.e(TAG, "创建公共目录失败: ${publicDir.absolutePath}")
                return false
            }
            // 需要持久化的目录：与 PATHS 中 ROOT_DIR 下的运行时数据目录一一对应。
            // data 承载配置/连接/插件状态；plugins / plugins_two 是插件安装与运行副本；
            // log 是日志；GF_plugins 是旧版迁移源。src/packages/使用教程 是程序资源，不链。
            val linkDirs = listOf("data", "plugins", "plugins_two", "log", "GF_plugins")
            var allOk = true
            for (name in linkDirs) {
                if (!androidLinkOneDir(context, projectDir, publicDir, name)) allOk = false
            }
            allOk
        } catch (e: Exception) {
            Log.e(TAG, "软链数据目录失败", e)
            false
        }
    }

    /** 软链单个目录：已是软链则跳过；否则搬已有数据→删实体目录→建软链 */
    private fun androidLinkOneDir(
        context: android.content.Context,
        projectDir: File,
        publicDir: File,
        name: String,
    ): Boolean {
        return try {
            val privateDir = File(projectDir, name)
            val publicTarget = File(publicDir, name)
            if (!publicTarget.exists() && !publicTarget.mkdirs()) {
                Log.e(TAG, "创建公共目录失败: ${publicTarget.absolutePath}")
                return false
            }
            // 已是软链 → 跳过，绝不能 deleteRecursively（会跟随软链删光公共目录数据）。
            if (java.nio.file.Files.isSymbolicLink(privateDir.toPath())) {
                Log.i(TAG, "$name 软链已存在，保留用户数据")
                return true
            }
            if (privateDir.exists() && !privateDir.isDirectory) privateDir.delete()
            if (privateDir.exists() && privateDir.isDirectory) {
                // 把私有目录里已有的数据搬到公共目录；只复制不存在的，绝不覆盖用户数据。
                privateDir.listFiles()?.forEach { child ->
                    val dest = File(publicTarget, child.name)
                    if (!dest.exists()) {
                        if (child.isDirectory) androidCopyDir(child, dest) else child.copyTo(dest, true)
                    }
                }
                Android_FileOps.androidDeleteNoFollow(privateDir)
            }
            // 首次安装：data 目录注入固定密码的 auth-key.json（自动登录用）。
            // 之后绝不覆盖——用户改过的密码/配置必须保留。
            if (name == "data") {
                val authDest = File(publicTarget, "auth-key.json")
                if (!authDest.exists()) {
                    try {
                        context.assets.open("nodejs-project/data/auth-key.json").use { input ->
                            authDest.outputStream().use { output -> input.copyTo(output) }
                        }
                        Log.i(TAG, "已注入初始 auth-key.json")
                    } catch (e: Exception) {
                        Log.w(TAG, "注入 auth-key.json 失败（Node 将生成随机密钥）: ${e.message}")
                    }
                }
            }
            androidSymlink(publicTarget, privateDir)
            Log.i(TAG, "$name 已软链 → ${publicTarget.absolutePath}")
            true
        } catch (e: Exception) {
            Log.e(TAG, "软链 $name 失败: ${e.message}", e)
            false
        }
    }

    /** 静态方法无法拿 Context 时用；检查 MANAGE_EXTERNAL_STORAGE 的全局状态 */
    private fun androidHasStoragePermissionGlobal(): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            // 旧版本一般在 Manifest 声明后即授予
            true
        }

    private fun androidCopyDir(src: File, dest: File) {
        dest.mkdirs()
        src.listFiles()?.forEach { child ->
            val d = File(dest, child.name)
            if (child.isDirectory) androidCopyDir(child, d) else child.copyTo(d, true)
        }
    }

    /** 创建符号链接：先试 java.nio.file.Files.createSymbolicLink，失败回退 exec ln -s */
    private fun androidSymlink(target: File, link: File) {
        try {
            java.nio.file.Files.createSymbolicLink(
                link.toPath(), target.toPath()
            )
        } catch (e: Exception) {
            Log.w(TAG, "NIO 软链失败，回退 ln -s: ${e.message}")
            try {
                Runtime.getRuntime().exec(
                    arrayOf("ln", "-s", target.absolutePath, link.absolutePath)
                ).waitFor()
            } catch (e2: Exception) {
                Log.e(TAG, "ln -s 也失败", e2)
                throw e2
            }
        }
    }
}
