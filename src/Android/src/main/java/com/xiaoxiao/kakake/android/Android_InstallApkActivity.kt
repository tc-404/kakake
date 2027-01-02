package com.xiaoxiao.kakake.android

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.widget.Toast
import androidx.core.content.FileProvider
import java.io.File

/**
 * 下载完成通知的点击目标：只在用户点击时才检查/索取安装未知应用的权限。
 *
 * 没有提前申请 REQUEST_INSTALL_PACKAGES 的运行权限；若系统尚未授权，
 * 先跳到「安装未知应用」设置页，用户返回后重新点通知即可安装。
 */
class Android_InstallApkActivity : Activity() {

    companion object {
        const val EXTRA_PATH = "Android_apk_path"
        const val EXTRA_VERSION = "Android_apk_version"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val path = intent.getStringExtra(EXTRA_PATH)
        val file = path?.let { File(it) }
        if (file == null || !file.exists()) {
            Toast.makeText(this, "安装包已不存在：$path", Toast.LENGTH_LONG).show()
            finish()
            return
        }

        if (!packageManager.canRequestPackageInstalls()) {
            Toast.makeText(this, "请允许${Android_Brand.title()}安装未知应用，返回后再次点击「安装」", Toast.LENGTH_LONG).show()
            val uri = Uri.parse("package:$packageName")
            startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, uri)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            finish()
            return
        }

        try {
            val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
            val install = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    putExtra(Intent.EXTRA_NOT_UNKNOWN_SOURCE, true)
                }
            }
            startActivity(install)
        } catch (e: Exception) {
            Toast.makeText(this, "无法打开安装程序：${e.message}", Toast.LENGTH_LONG).show()
        }
        finish()
    }
}
