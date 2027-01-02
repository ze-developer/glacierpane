package __ID__

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  private var page: WebView? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // Android draws apps underneath the status and gesture bars. The page gets only the free area; the same while the
    // on-screen keyboard is open.
    ViewCompat.setOnApplyWindowInsetsListener(findViewById<View>(android.R.id.content)) { v, insets ->
      val margin = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
      )
      v.setPadding(margin.left, margin.top, margin.right, margin.bottom)
      WindowInsetsCompat.CONSUMED
    }
    // Back: the host closes the menu or dialog, or asks the app (back.ts). If the page is not running (yet), the app
    // goes to the background.
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val s = page ?: return background()
        s.evaluateJavascript("!!window.__glacierpaneBack && (window.__glacierpaneBack(), true)") { if (it != "true") background() }
      }
    })
  }

  /**
   * If Android has ended the app in the background, a shared file arrives here before the shell is loaded.
   * Remembered as the intent, the shell then fetches it itself (Shell.kt, `load`).
   */
  override fun onNewIntent(intent: Intent) {
    setIntent(intent)
    super.onNewIntent(intent)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    page = webView
    webView.overScrollMode = View.OVER_SCROLL_NEVER // no bouncing of the whole page
  }

  private fun background() {
    moveTaskToBack(true)
  }
}
