package com.openprod.kaossdj

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.WindowManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject

class MainActivity : AppCompatActivity() {
    private val tag = "OpenProdMain"
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var webView: WebView
    private lateinit var midiBridge: KaossMidiBridge
    private lateinit var audioBridge: NativeAudioBridge
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var pageReady = false

    private val statusTicker = object : Runnable {
        override fun run() {
            if (pageReady) {
                pushStateToJs(audioBridge.getStatusJson())
            }
            handler.postDelayed(this, 1000)
        }
    }

    private val filePicker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val cb = fileCallback ?: return@registerForActivityResult
        fileCallback = null
        val data = result.data
        val uris = if (result.resultCode == RESULT_OK && data != null) {
            val clip = data.clipData
            when {
                clip != null -> Array(clip.itemCount) { i -> clip.getItemAt(i).uri }
                data.data != null -> arrayOf(data.data!!)
                else -> emptyArray()
            }
        } else {
            emptyArray()
        }
        cb.onReceiveValue(uris)
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        hideSystemBars()

        webView = WebView(this)
        webView.overScrollMode = WebView.OVER_SCROLL_NEVER
        setContentView(webView)

        midiBridge = KaossMidiBridge(
            context = this,
            onMidiMessage = { portName, bytes, timestampMs ->
                pushMidiToJs(portName, bytes, timestampMs)
            },
            onPortsChanged = {
                if (::audioBridge.isInitialized) audioBridge.notifyState()
            }
        )

        audioBridge = NativeAudioBridge(
            context = this,
            midiBridge = midiBridge,
            onKeepScreenOn = { on ->
                if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            },
            onStateChanged = { json -> pushStateToJs(json) }
        )

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            @Suppress("DEPRECATION")
            databaseEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            useWideViewPort = true
            loadWithOverviewMode = true
        }

        webView.addJavascriptInterface(audioBridge, "OpenProdNative")

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)
        ) {
            WebViewCompat.addWebMessageListener(
                webView,
                "OpenProdAudioPort",
                setOf("https://appassets.androidplatform.net")
            ) { _, message, _, _, _ ->
                if (message.type == WebMessageCompat.TYPE_ARRAY_BUFFER) {
                    val buf = message.arrayBuffer
                    if (buf != null && buf.isNotEmpty()) {
                        audioBridge.pushBinaryPcm(buf)
                    }
                }
            }
            Log.i(tag, "Registered binary ArrayBuffer WebMessageListener for 4ch audio")
        } else {
            Log.w(tag, "WebMessage ArrayBuffer unavailable; falling back to Base64 bridge")
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                val res = assetLoader.shouldInterceptRequest(request.url)
                if (res != null && request.url.path?.endsWith(".js") == true) {
                    res.mimeType = "text/javascript"
                }
                return res
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                pageReady = true
                pushStateToJs(audioBridge.getStatusJson())
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = filePathCallback
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                    val mimes = fileChooserParams.acceptTypes
                        .filter { it.contains("/") }
                        .toTypedArray()
                    if (mimes.isNotEmpty()) {
                        putExtra(Intent.EXTRA_MIME_TYPES, mimes)
                    }
                }
                return try {
                    filePicker.launch(intent)
                    true
                } catch (e: Exception) {
                    Log.w(tag, "File picker launch failed", e)
                    fileCallback = null
                    false
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) webView.goBack() else moveTaskToBack(true)
            }
        })

        midiBridge.start()
        audioBridge.start()
        webView.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")
        handler.postDelayed(statusTicker, 1000)
    }

    override fun onResume() {
        super.onResume()
        hideSystemBars()
        midiBridge.start()
        audioBridge.start()
    }

    override fun onDestroy() {
        handler.removeCallbacks(statusTicker)
        midiBridge.stop()
        audioBridge.release()
        webView.destroy()
        super.onDestroy()
    }

    private fun hideSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsetsCompat.Type.systemBars())
    }

    private fun pushMidiToJs(portName: String, bytes: ByteArray, timestampMs: Long) {
        if (!pageReady) return
        val sb = StringBuilder(bytes.size * 4 + 2)
        sb.append('[')
        for (i in bytes.indices) {
            if (i > 0) sb.append(',')
            sb.append(bytes[i].toInt() and 0xff)
        }
        sb.append(']')
        val quotedPort = JSONObject.quote(portName)
        val js = "window.__openprodNativeMidi&&window.__openprodNativeMidi($quotedPort,$sb,$timestampMs)"
        handler.post {
            if (pageReady) webView.evaluateJavascript(js, null)
        }
    }

    private fun pushStateToJs(json: String) {
        if (!pageReady) return
        val quoted = JSONObject.quote(json)
        val js = "window.__openprodNativeState&&window.__openprodNativeState($quoted)"
        handler.post {
            if (pageReady) webView.evaluateJavascript(js, null)
        }
    }
}
