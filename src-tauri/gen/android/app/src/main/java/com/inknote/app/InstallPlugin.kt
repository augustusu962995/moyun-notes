package com.inknote.app

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.io.File
import java.security.MessageDigest

@InvokeArg
class InstallArgs {
  lateinit var path: String
}

/** 取签名证书的 SHA-256，用来判断能否覆盖安装 */
private fun sigDigest(info: PackageInfo?): String {
  if (info == null) return ""
  val sigs = try {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      val si = info.signingInfo
      if (si?.hasMultipleSigners() == true) si.apkContentsSigners else si?.signingCertificateHistory
    } else {
      @Suppress("DEPRECATION")
      info.signatures
    }
  } catch (_: Exception) {
    null
  } ?: return ""
  if (sigs.isEmpty()) return ""
  val md = MessageDigest.getInstance("SHA-256")
  md.update(sigs[0].toByteArray())
  return md.digest().joinToString("") { "%02x".format(it) }
}

/** 应用内更新：把已下载校验的 APK 交给系统安装器。 */
@TauriPlugin
class InstallPlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun install(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(InstallArgs::class.java)
      val apk = File(args.path)
      if (!apk.exists() || !apk.isFile) {
        invoke.reject("安装包不存在：${args.path}")
        return
      }

      // 装不上最常见的两个原因：不是同一个应用 / 签名不一致（系统直接拒绝覆盖安装）。
      // 提前判出来给明确提示，而不是让用户面对「应用未安装」再回来无限重弹更新。
      val pm = activity.packageManager
      val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
        PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
      val archive = try { pm.getPackageArchiveInfo(args.path, flags) } catch (_: Exception) { null }
      if (archive != null && archive.packageName != activity.packageName) {
        invoke.reject("更新包与当前应用不是同一个应用，无法安装")
        return
      }
      val installed = try { pm.getPackageInfo(activity.packageName, flags) } catch (_: Exception) { null }
      val curSig = sigDigest(installed)
      val newSig = sigDigest(archive)
      if (curSig.isNotEmpty() && newSig.isNotEmpty() && curSig != newSig) {
        invoke.reject("新版与已安装版本签名不一致，系统不允许覆盖安装。请先卸载旧版，再安装新版。")
        return
      }

      // Android 8+ 需要「安装未知应用」权限；没有就引导去设置页开启
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
          !activity.packageManager.canRequestPackageInstalls()) {
        try {
          val settings = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:${activity.packageName}")
          )
          settings.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          activity.applicationContext.startActivity(settings)
          invoke.reject("请先允许「安装未知应用」权限，开启后返回本页再点一次安装")
        } catch (_: Exception) {
          invoke.reject("需要「安装未知应用」权限：请在系统设置中为本应用开启后重试")
        }
        return
      }

      // 关键：私有目录文件必须用 FileProvider 的 content:// URI 交给外部安装器，
      // 直接传 file:// 路径会被系统安装器拒绝读取。
      val uri: Uri = FileProvider.getUriForFile(
        activity.applicationContext,
        "${activity.packageName}.fileprovider",
        apk
      )

      val intent = Intent(Intent.ACTION_VIEW)
      intent.setDataAndType(uri, "application/vnd.android.package-archive")
      intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      activity.applicationContext.startActivity(intent)
      invoke.resolve()
    } catch (ex: Exception) {
      invoke.reject(ex.message ?: "调起安装失败")
    }
  }
}
