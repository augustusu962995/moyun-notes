package com.inknote.app

import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import android.view.View
import android.view.ViewGroup
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import org.json.JSONObject

class MainActivity : TauriActivity() {
  // 自己接管系统返回键/边缘返回手势：不再依赖 WebView.canGoBack()
  // （JS pushState 产生的历史条目在部分 WebView 上 canGoBack() 判定不可靠，
  //   表现为「一滑就退出应用」）。改为直接询问前端能否在应用内逐级返回。
  override val handleBackNavigation: Boolean = false

  private fun findWebView(v: View?): WebView? {
    if (v is WebView) return v
    if (v is ViewGroup) {
      for (i in 0 until v.childCount) {
        val r = findWebView(v.getChildAt(i))
        if (r != null) return r
      }
    }
    return null
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val wv = findWebView(window.decorView)
        if (wv == null) { finish(); return }
        // 前端返回 "1" 表示已在应用内返回（编辑→页面→笔记本）；否则退出应用
        wv.evaluateJavascript("(function(){try{return window.__inknoteBack&&window.__inknoteBack()?1:0}catch(e){return 0}})()") { result ->
          val handled = result != null && result.contains("1")
          if (!handled) {
            isEnabled = false
            onBackPressed()
            isEnabled = true
          }
        }
      }
    })
    handleShareIntent(intent, 0)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleShareIntent(intent, 0)
  }

  /** 系统分享「文字」到墨云笔记：把分享文本交给前端生成新页面（WebView 未就绪时自动重试）。 */
  private fun handleShareIntent(intent: Intent?, attempt: Int) {
    if (intent == null || intent.action != Intent.ACTION_SEND) return
    val type = intent.type ?: return
    if (!type.startsWith("text/")) return
    val text = intent.getStringExtra(Intent.EXTRA_TEXT) ?: return
    if (text.isBlank()) return
    val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT) ?: ""
    val wv = findWebView(window.decorView)
    if (wv == null) {
      if (attempt < 40) Handler(Looper.getMainLooper()).postDelayed({ handleShareIntent(intent, attempt + 1) }, 150)
      return
    }
    val js = "(function(){try{return window.__inknoteShare&&window.__inknoteShare(" +
      JSONObject.quote(text) + "," + JSONObject.quote(subject) + ")?1:0}catch(e){return 0}})()"
    wv.evaluateJavascript(js) { result ->
      if (result != null && result.contains("1")) {
        // 已创建页面：消费掉这次 Intent，避免旋转屏幕/切回应用时重复导入
        intent.removeExtra(Intent.EXTRA_TEXT)
      } else if (attempt < 40) {
        Handler(Looper.getMainLooper()).postDelayed({ handleShareIntent(intent, attempt + 1) }, 150)
      }
    }
  }
}
