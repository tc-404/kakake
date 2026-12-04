package com.xiaoxiao.kakake.android

import android.content.Context
import android.util.Log
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest

/**
 * Android 资源管理器。
 *
 * APK assets/nodejs-project/ 内置核心资源（server bundle + web dist + config）。
 * 首次启动或版本升级时解压到 App 私有目录 filesDir/Android_project/，并按
 * Android_manifest.sha256 清单逐文件校验完整性——防止解压中断、存储损坏或篡改。
 *
 * 命名约定：全部以 Android_ 前缀。
 */
object Android_ResourceManager {

    private const val TAG = "Android_ResourceManager"
    private const val ASSETS_DIR = "nodejs-project"
    private const val MANIFEST_NAME = "Android_manifest.sha256"
    private const val VERSION_STAMP = "Android_asset-version.txt"
    private const val TUTORIALS_DIR = "使用教程"

    // 单飞锁：保活服务/Activity 回调链可能同时触发资源准备，
    // 并发解压会互相删除临时目录导致"复制失败/解压失败"。
    private val androidEnsureLock = Any()

    fun androidProjectDir(context: Context): File =
        File(context.filesDir, "Android_project")

    /**
     * 确保资源就绪。返回 true 表示全部校验通过。
     * @param onProgress 进度回调 (百分比 0-100, 当前文件名)
     */
    fun androidEnsureResources(
        context: Context,
        onProgress: (Int, String) -> Unit = { _, _ -> }
    ): Boolean = synchronized(androidEnsureLock) {
        androidEnsureLocked(context, onProgress)
    }

    private fun androidEnsureLocked(
        context: Context,
        onProgress: (Int, String) -> Unit
    ): Boolean {
        val projectDir = androidProjectDir(context)
        val stamp = File(projectDir, VERSION_STAMP)
        val buildVersion = androidReadAsset(context, "$ASSETS_DIR/Android_asset-version.txt")?.trim().orEmpty()

        // 版本一致且校验通过 → 跳过解压
        if (stamp.exists() && stamp.readText().trim() == buildVersion && androidVerifyManifest(projectDir, context)) {
            Log.i(TAG, "资源已是最新且校验通过，跳过解压")
            return true
        }

        Log.i(TAG, "开始解压资源（版本 $buildVersion）")
        val assetFiles = androidListAssets(context, ASSETS_DIR)
        if (assetFiles.isEmpty()) {
            Log.e(TAG, "assets/$ASSETS_DIR 为空，打包脚本未注入资源")
            return false
        }

        // 解压到临时目录，全部成功并校验后再原子切换，避免半包污染
        val tmpDir = File(context.filesDir, "Android_project_tmp")
        if (tmpDir.exists()) tmpDir.deleteRecursively()
        tmpDir.mkdirs()

        for ((index, rel) in assetFiles.withIndex()) {
            val out = File(tmpDir, rel)
            out.parentFile?.mkdirs()
            val ok = androidCopyAsset(context, "$ASSETS_DIR/$rel", out)
            if (!ok) {
                Log.e(TAG, "解压失败: $rel")
                tmpDir.deleteRecursively()
                return false
            }
            onProgress(((index + 1) * 100 / assetFiles.size).coerceIn(0, 100), rel)
        }

        if (!androidVerifyManifest(tmpDir, context, assetFiles)) {
            Log.e(TAG, "资源完整性校验失败")
            tmpDir.deleteRecursively()
            return false
        }

        // 原子切换。
        // 关键：projectDir/data 可能是指向 /storage/emulated/0/kakake/data 的软链，
        // 而 File.deleteRecursively() 在部分 Android/API 上会「跟随软链」删除目标目录内容。
        // 实测：App 运行中执行 install -r 更新 APK（版本戳变化触发重建）时，
        // deleteRecursively(projectDir) 把公共数据目录里的 config/连接/插件全删光了。
        // 必须用不跟随软链的版本：遇到软链只删链接本身，绝不进去删目标。
        if (projectDir.exists()) Android_FileOps.androidDeleteNoFollow(projectDir)
        if (!tmpDir.renameTo(projectDir)) {
            Log.e(TAG, "资源目录切换失败")
            return false
        }
        File(projectDir, VERSION_STAMP).writeText(buildVersion)
        Log.i(TAG, "资源解压并校验完成，共 ${assetFiles.size} 个文件")
        return true
    }

    /** 按 SHA256 清单校验；清单本身来自 APK assets，不信任私有目录里的副本 */
    private fun androidVerifyManifest(
        dir: File,
        context: Context,
        onlyFiles: List<String>? = null
    ): Boolean {
        val manifestText = androidReadAsset(context, "$ASSETS_DIR/$MANIFEST_NAME")
            ?: run {
                Log.w(TAG, "无 $MANIFEST_NAME，跳过校验（开发模式）")
                return true
            }
        val targets = onlyFiles ?: manifestText.lineSequence()
            .map { it.trim() }
            .filter { it.isNotEmpty() && !it.startsWith("#") }
            .map { it.substringAfterLast("  ").trim() }
            .toList()

        for (rel in targets) {
            if (rel.isEmpty() || rel == MANIFEST_NAME) continue
            // 只校验核心程序文件：server bundle + web dist + package.json。
            // node_modules 里的文档/点文件会被 aapt 丢弃，data/ 是运行时数据会被改写，
            // 把它们纳入校验会导致每次启动都判定失败、整目录重置、用户数据全丢。
            if (!rel.startsWith("packages/") && rel != "package.json") continue
            val expected = androidParseHash(manifestText, rel) ?: continue
            val file = File(dir, rel)
            // APK 打包时 aapt 会丢弃 .npmignore / .DS_Store 等点文件，
            // 清单里却可能含它们；这类无关文件缺失不算完整性失败。
            if (!file.exists()) {
                if (!rel.contains("/.")) {
                    Log.e(TAG, "校验缺文件: $rel")
                    return false
                }
                continue
            }
            if (androidSha256(file) != expected) {
                Log.e(TAG, "校验哈希不符: $rel")
                return false
            }
        }
        return true
    }

    private fun androidParseHash(manifest: String, rel: String): String? =
        manifest.lineSequence().map { it.trim() }.firstOrNull { line ->
            line.isNotEmpty() && !line.startsWith("#") && line.substringAfterLast("  ").trim() == rel
        }?.substringBefore("  ")?.trim()?.lowercase()

    fun androidSha256(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    private fun androidReadAsset(context: Context, path: String): String? = try {
        context.assets.open(path).bufferedReader().use { it.readText() }
    } catch (_: Exception) {
        null
    }

    /** 递归列出 assets 子目录下所有文件（相对路径），不依赖 dir.list —— 兼容压缩后的 assets */
    private fun androidListAssets(context: Context, prefix: String): List<String> {
        val result = mutableListOf<String>()
        fun walk(path: String) {
            val children = try {
                context.assets.list(path) ?: emptyArray()
            } catch (_: Exception) {
                emptyArray()
            }
            if (children.isEmpty()) {
            // data/ 是运行时持久化数据，不参与 assets 解压/校验，由 Android_PermissionManager 软链到公共目录
            if (path.isNotBlank()
                && !path.endsWith(MANIFEST_NAME)
                && !path.endsWith("Android_asset-version.txt")
                && !path.removePrefix("$prefix/").startsWith("data/")) {
                result.add(path.removePrefix("$prefix/"))
            }
                return
            }
            for (child in children) walk("$path/$child")
        }
        walk(prefix)
        return result.sorted()
    }

    private fun androidCopyAsset(context: Context, assetPath: String, dest: File): Boolean = try {
        dest.parentFile?.mkdirs()
        context.assets.open(assetPath).use { input ->
            FileOutputStream(dest).use { output -> input.copyTo(output, 64 * 1024) }
        }
        true
    } catch (e: Exception) {
        Log.e(TAG, "复制失败 $assetPath: ${e.message}")
        false
    }

    // ── 公共目录「使用教程」镜像 ────────────────────────────────
    // 把 APK assets 里的「使用教程」整份（含并入的用户协议）同步到公共目录
    // /storage/emulated/0/kakake/使用教程/，供用户在文件管理器里离线查阅。
    //
    // 采用「锁定目录检查」：只比对这批内置文件本身——
    //   · 目标文件缺失，或 SHA-256 与内置副本不一致（被改动/损坏）→ 重新覆盖一份；
    //   · 字节完全一致 → 不动，保留用户可能附加的其它文件；
    //   · 目录里用户自己放的额外文件一律不理会、不删除。
    // 无权限访问 / 不可读不可写等异常 → 记日志跳过，绝不影响 App 正常启动。

    /** 公共目录教程镜像的根：/storage/emulated/0/kakake/使用教程 */
    private fun androidPublicTutorialsDir(): File =
        File(Android_PermissionManager.androidPublicDataDir(), TUTORIALS_DIR)

    /**
     * 同步内置教程到公共目录。返回是否至少完成了一次成功检查。
     * 任何权限/IO 异常都被吞掉并记日志——这是锦上添花的镜像，不是启动必需项。
     */
    fun androidSyncPublicTutorials(context: Context): Boolean = synchronized(androidEnsureLock) {
        try {
            val entries = androidListAssetsUnder(context, "$ASSETS_DIR/$TUTORIALS_DIR")
            if (entries.isEmpty()) {
                Log.w(TAG, "assets 内无「$TUTORIALS_DIR」资源，跳过公共目录镜像")
                return@synchronized false
            }

            val destRoot = androidPublicTutorialsDir()
            // 探测可写：目录建不出来就整体跳过（无权限 / 存储不可写）
            if (!destRoot.exists() && !destRoot.mkdirs()) {
                Log.w(TAG, "公共目录不可创建（${destRoot.absolutePath}），跳过教程镜像")
                return@synchronized false
            }
            if (!destRoot.isDirectory || !destRoot.canWrite()) {
                Log.w(TAG, "公共目录不可写（${destRoot.absolutePath}），跳过教程镜像")
                return@synchronized false
            }

            var copied = 0
            var kept = 0
            var failed = 0

            // 先建目录骨架：空目录也要原样落到公共目录，否则用户看到的就是「只剩几个文件」
            for (rel in entries.filter { it.isDirectory }.map { it.rel }) {
                val dir = File(destRoot, rel)
                try {
                    if (!dir.exists() && !dir.mkdirs()) {
                        failed += 1
                        Log.w(TAG, "教程镜像建目录失败 $rel")
                    }
                } catch (e: Exception) {
                    failed += 1
                    Log.w(TAG, "教程镜像建目录失败 $rel: ${e.message}")
                }
            }

            for (rel in entries.filter { !it.isDirectory }.map { it.rel }) {
                val assetPath = "$ASSETS_DIR/$TUTORIALS_DIR/$rel"
                val dest = File(destRoot, rel)
                try {
                    dest.parentFile?.let { parent ->
                        if (!parent.exists() && !parent.mkdirs()) {
                            throw java.io.IOException("无法创建父目录 ${parent.absolutePath}")
                        }
                    }
                    if (dest.exists() && androidSha256(dest) == androidAssetSha256(context, assetPath)) {
                        kept += 1          // 字节一致，保持不动
                        continue
                    }
                    if (androidCopyAsset(context, assetPath, dest)) copied += 1 else failed += 1
                } catch (e: Exception) {
                    // 单个文件无权限/被占用 → 跳过它，继续其余文件
                    failed += 1
                    Log.w(TAG, "教程镜像跳过 $rel: ${e.message}")
                }
            }
            Log.i(TAG, "教程镜像完成：新增/覆盖 $copied，未变 $kept，跳过 $failed")
            true
        } catch (e: Exception) {
            // 外层兜底：整个公共目录不可访问时不影响主流程
            Log.w(TAG, "教程镜像跳过（目录不可访问）：${e.message}")
            false
        }
    }

    /** 对 assets 里的单个文件算 SHA-256，作为字节比对基准 */
    private fun androidAssetSha256(context: Context, assetPath: String): String? = try {
        val md = MessageDigest.getInstance("SHA-256")
        context.assets.open(assetPath).use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                md.update(buf, 0, n)
            }
        }
        md.digest().joinToString("") { "%02x".format(it) }
    } catch (_: Exception) {
        null
    }

    private data class AssetEntry(val rel: String, val isDirectory: Boolean)

    /**
     * 递归列出 assets 指定前缀下的文件和目录（相对该前缀）。
     * Android AssetManager 的 list() 对「文件」和「空目录」都返回空数组，
     * 必须再试一次 open() 才能区分；否则空目录会被当文件复制，嵌套目录下的文件
     * 又因为父目录没建而全部失败——这正是公共「使用教程」只剩几个顶层文件的原因。
     */
    private fun androidListAssetsUnder(context: Context, prefix: String): List<AssetEntry> {
        val result = mutableListOf<AssetEntry>()
        fun walk(path: String, relDir: String) {
            val children = try {
                context.assets.list(path) ?: emptyArray()
            } catch (_: Exception) {
                emptyArray()
            }
            for (child in children) {
                val childPath = "$path/$child"
                val rel = if (relDir.isEmpty()) child else "$relDir/$child"
                val isFile = try {
                    context.assets.open(childPath).use { }
                    true
                } catch (_: Exception) {
                    false
                }
                if (isFile) {
                    result.add(AssetEntry(rel, false))
                } else {
                    result.add(AssetEntry(rel, true))
                    walk(childPath, rel)
                }
            }
        }
        walk(prefix, "")
        return result.sortedBy { it.rel }
    }

}
