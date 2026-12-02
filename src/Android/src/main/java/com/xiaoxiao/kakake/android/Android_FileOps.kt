package com.xiaoxiao.kakake.android

import java.io.File

/**
 * Android 文件操作共享工具。
 *
 * 命名约定：全部以 Android_ 前缀。
 */
object Android_FileOps {

    /**
     * 递归删除目录，但绝不跟随符号链接。
     *
     * 背景：Kotlin 的 File.deleteRecursively() 在 Android 上会跟随软链删除目标目录内容。
     * kakake 的 <projectDir>/data 是指向公共数据目录 /storage/emulated/0/kakake/data 的软链，
     * 一旦对它或其父目录调用 deleteRecursively()，就会连带删光用户数据（配置/连接/插件）。
     *
     * 实测触发场景：App 运行时覆盖安装新 APK（版本戳变化触发资源目录重建），
     * deleteRecursively(projectDir) 跟随 data 软链清空了公共数据目录。
     *
     * 本实现对每个节点先判 isSymbolicLink：是链接则只删链接本身，不进入目标。
     */
    fun androidDeleteNoFollow(dir: File) {
        val isLink = try {
            java.nio.file.Files.isSymbolicLink(dir.toPath())
        } catch (_: Exception) {
            false
        }
        if (isLink) {
            try { java.nio.file.Files.delete(dir.toPath()) } catch (_: Exception) {}
            return
        }
        if (dir.isDirectory) {
            dir.listFiles()?.forEach { androidDeleteNoFollow(it) }
        }
        try { dir.delete() } catch (_: Exception) {}
    }
}
