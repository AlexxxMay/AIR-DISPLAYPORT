package app.airdisplayport.stream

import android.annotation.SuppressLint
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.View
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import java.io.InputStreamReader

/**
 * Single-activity shell. The WebView hosts the bundled React-less UI
 * (ui/dist) from app assets, and NativeBridge exposes the phone-only powers.
 *
 * Assets are served through WebViewAssetLoader-like interception on
 * https://localhost so that:
 *   - the page is a secure context (needed for WebCrypto/HMAC),
 *   - the WebSocket to the desktop (ws:// LAN address) is not blocked by
 *     mixed-content rules (cleartext is allowed in the manifest).
 */
class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private lateinit var bridge: NativeBridge
    private var isFullscreen = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(true)
        }
        window.statusBarColor = Color.parseColor("#070A12")
        window.navigationBarColor = Color.parseColor("#070A12")
        window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        val root = FrameLayout(this)
        root.setBackgroundColor(Color.parseColor("#070A12"))
        webView = WebView(this)
        root.addView(
            webView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )
        setContentView(root)
        configureWebView()
        bridge = NativeBridge(this, webView)
        webView.addJavascriptInterface(BridgeApi(this), "AirBridgeNative")
        webView.addJavascriptInterface(this, "AirBridgeHost")
        NativeBridgeHolder.bridge = bridge
        webView.loadUrl("https://localhost/index.html")

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript(
                    "window.AirBridge&&window.AirBridge._back&&window.AirBridge._back()",
                ) { handled ->
                    if (handled != "true") {
                        if (isFullscreen) {
                            setFullscreen(false)
                        } else {
                            isEnabled = false
                            onBackPressedDispatcher.onBackPressed()
                        }
                    }
                }
            }
        })
    }

    private fun configureWebView() {
        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.cacheMode = WebSettings.LOAD_NO_CACHE
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        settings.setSupportZoom(false)
        settings.builtInZoomControls = false
        settings.textZoom = 100
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            settings.safeBrowsingEnabled = true
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        webView.setBackgroundColor(Color.parseColor("#070A12"))
        webView.overScrollMode = View.OVER_SCROLL_NEVER
        webView.isVerticalScrollBarEnabled = false
        webView.isHorizontalScrollBarEnabled = false

        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                if (BuildConfig.DEBUG) Log.d("AirWebView", "${message.message()} @${message.lineNumber()}")
                return true
            }
        }
        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest,
            ): WebResourceResponse? {
                val url = request.url
                if (url.host != "localhost") {
                    // Never let the embedded page reach the internet.
                    return WebResourceResponse("text/plain", "utf-8", 403, "blocked", emptyMap(), null)
                }
                val path = url.path?.removePrefix("/")?.ifBlank { "index.html" } ?: "index.html"
                return serveAsset(path)
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean = request.url.host != "localhost"
        }
    }

    /** Serve a file out of APK assets with a correct MIME type. */
    private fun serveAsset(path: String): WebResourceResponse? {
        val mime = when {
            path.endsWith(".html") -> "text/html"
            path.endsWith(".js") || path.endsWith(".mjs") -> "application/javascript"
            path.endsWith(".css") -> "text/css"
            path.endsWith(".json") -> "application/json"
            path.endsWith(".png") -> "image/png"
            path.endsWith(".svg") -> "image/svg+xml"
            path.endsWith(".woff2") -> "font/woff2"
            else -> "application/octet-stream"
        }
        return try {
            val stream = assets.open("public/$path")
            WebResourceResponse(mime, "utf-8", 200, "OK", mapOf(
                "Cache-Control" to "no-cache",
                "Access-Control-Allow-Origin" to "*",
            ), stream)
        } catch (e: Exception) {
            WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), null)
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == NativeBridge.REQUEST_MEDIA_PROJECTION) {
            if (resultCode == RESULT_OK && data != null) {
                // Kept in a companion object: the consent survives an activity
                // recreation between the system dialog and pressing "start".
                NativeBridge.storeProjection(resultCode, data)
            }
            NativeBridgeHolder.bridge?.onProjectionResult(resultCode, data)
        }
    }

    fun setFullscreen(enabled: Boolean) {
        isFullscreen = enabled
        runOnUiThread {
            if (enabled) {
                window.decorView.systemUiVisibility = (
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                        or View.SYSTEM_UI_FLAG_FULLSCREEN
                        or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    )
            } else {
                window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LAYOUT_STABLE
            }
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        webView.evaluateJavascript("window.AirBridge&&window.AirBridge._rotate&&window.AirBridge._rotate()", null)
    }

    override fun onDestroy() {
        NativeBridgeHolder.bridge = null
        bridge.release()
        webView.destroy()
        super.onDestroy()
    }

    /**
     * Holder so NativeBridge (which is created after the WebView) is reachable
     * from the JS interface and from onActivityResult.
     */
    object NativeBridgeHolder {
        var bridge: NativeBridge? = null
    }
}
