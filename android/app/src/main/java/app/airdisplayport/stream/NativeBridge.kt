package app.airdisplayport.stream

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import app.airdisplayport.stream.net.Discovery
import org.json.JSONArray
import org.json.JSONObject

/**
 * The `window.AirBridge` object inside the WebView.
 *
 * This is intentionally a *plain* WebView JS interface rather than a Capacitor
 * plugin: the phone side only needs a dozen native calls, and keeping them on
 * one small object avoids loading the whole Capacitor plugin machinery at
 * startup (measurably faster cold start on mid-range phones).
 *
 * All heavy lifting happens off the JS thread in StreamService/SessionClient.
 */
class NativeBridge(
    private val activity: Activity,
    private val webView: WebView,
) : BridgeBus.Listener {
    private var discovery: DiscoveryRunner? = null
    private var pendingProjection: ((Boolean) -> Unit)? = null
    private var serviceBound: StreamService? = null

    init {
        BridgeBus.register(this)
    }

    fun release() {
        BridgeBus.unregister(this)
        discovery?.stop()
        discovery = null
        serviceBound = null
    }

    /* ---------------- identity & environment ---------------- */

    @JavascriptInterface
    fun platform(): String = "android"

    @JavascriptInterface
    fun info(): String {
        val app = activity.application as AirApp
        val res = activity.resources.displayMetrics
        return JSONObject()
            .put("platform", "android")
            .put("version", BuildConfig.VERSION_NAME)
            .put("sdk", Build.VERSION.SDK_INT)
            .put("model", Build.MODEL)
            .put("deviceId", app.identity.deviceId)
            .put("deviceName", app.identity.deviceName)
            .put("encryptedStore", app.secureStore.encrypted)
            .put("lanAddress", DiscoveryRunner.lanAddress(activity))
            .put("screenWidth", res.widthPixels)
            .put("screenHeight", res.heightPixels)
            .put("density", res.densityDpi)
            .put("codecs", JSONObject().put("video", JSONArray(listOf("avc1.42E028", "vp8")))
                .put("audio", JSONArray(listOf("opus")))
                .put("hardware", true))
            .toString()
    }

    @JavascriptInterface
    fun rename(name: String): String {
        val app = activity.application as AirApp
        val clean = name.trim().take(60).ifBlank { Build.MODEL }
        app.secureStore.put("device.name", clean)
        app.renameTo(clean)
        return clean
    }

    @JavascriptInterface
    fun hasPermission(permission: String): Boolean {
        val p = if (permission == "audio") Manifest.permission.RECORD_AUDIO else Manifest.permission.CAMERA
        return ContextCompat.checkSelfPermission(activity, p) == PackageManager.PERMISSION_GRANTED
    }

    @JavascriptInterface
    fun requestPermission(permission: String): Boolean {
        val p = if (permission == "audio") Manifest.permission.RECORD_AUDIO else Manifest.permission.CAMERA
        if (ContextCompat.checkSelfPermission(activity, p) == PackageManager.PERMISSION_GRANTED) return true
        ActivityCompat.requestPermissions(activity, arrayOf(p), REQUEST_PERMISSION)
        return false
    }

    @JavascriptInterface
    fun requestNotifications(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        if (ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return true
        ActivityCompat.requestPermissions(
            activity,
            arrayOf(Manifest.permission.POST_NOTIFICATIONS),
            REQUEST_NOTIFICATIONS,
        )
        return false
    }

    /* ---------------- discovery ---------------- */

    @JavascriptInterface
    fun startDiscovery(): Boolean {
        val app = activity.application as AirApp
        val runner = discovery ?: DiscoveryRunner(
            context = activity,
            deviceId = app.identity.deviceId,
            deviceName = app.identity.deviceName,
            onPeers = { peers -> emitPeers(peers) },
            onInvite = { peer ->
                // A paired desktop is asking for this phone's screen. Start
                // immediately, with no tap: the token is already stored.
                val app = activity.application as AirApp
                val token = app.secureStore.tokenFor(peer.id)
                if (!token.isNullOrBlank() && hasProjection()) {
                    emitJs("invite", JSONObject().put("from", peer.name).put("id", peer.id))
                    startStreaming(peer.address, peer.port ?: 47841, null, token, "auto", false, false)
                }
            },
        ).also { discovery = it }
        runner.start()
        return true
    }

    @JavascriptInterface
    fun stopDiscovery() {
        discovery?.stop()
    }

    @JavascriptInterface
    fun peers(): String = discovery?.peersJson() ?: "[]"

    /* ---------------- session (phone as sender) ---------------- */

    /**
     * Ask Android for screen-capture permission. The result comes back through
     * MainActivity.onActivityResult -> onProjectionResult().
     */
    @JavascriptInterface
    fun requestScreenCapture(): Boolean {
        val manager = activity.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        val intent = manager.createScreenCaptureIntent()
        activity.startActivityForResult(intent, REQUEST_MEDIA_PROJECTION)
        return true
    }

    fun onProjectionResult(resultCode: Int, data: Intent?) {
        val ok = resultCode == Activity.RESULT_OK && data != null
        if (ok && data != null) storeProjection(resultCode, data)
        emitJs("projection", JSONObject().put("granted", ok))
    }

    /**
     * Start streaming the phone screen to a desktop address. Requires a prior
     * successful requestScreenCapture().
     */
    @JavascriptInterface
    fun startStreaming(host: String, port: Int, code: String?, token: String?, quality: String, audio: Boolean, mic: Boolean): Boolean =
        startStreamingTo(host, port, null, code, token, quality, audio, mic)

    /** Same, but with the peer's device id (needed for token storage). */
    @JavascriptInterface
    fun startStreamingTo(host: String, port: Int, peerId: String?, code: String?, token: String?, quality: String, audio: Boolean, mic: Boolean): Boolean {
        // The projection consent Intent cannot be re-created, so it has to ride
        // in the start intent: the service builds the MediaProjection itself.
        val granted = takeProjection() ?: return false
        val intent = Intent(activity, StreamService::class.java).apply {
            action = StreamService.ACTION_START
            putExtra(StreamService.EXTRA_HOST, host)
            putExtra(StreamService.EXTRA_PORT, port)
            if (code != null) putExtra(StreamService.EXTRA_CODE, code)
            if (token != null) putExtra(StreamService.EXTRA_TOKEN, token)
            putExtra(StreamService.EXTRA_QUALITY, quality)
            putExtra(StreamService.EXTRA_AUDIO, audio)
            putExtra(StreamService.EXTRA_MIC, mic)
            putExtra(StreamService.EXTRA_PEER_ID, peerId ?: "")
            putExtra(StreamService.EXTRA_PROJECTION_CODE, granted.first)
            putExtra(StreamService.EXTRA_PROJECTION_DATA, granted.second)
        }
        ContextCompat.startForegroundService(activity, intent)
        return true
    }

    /**
     * Watch a desktop's screen on this phone. Runs in the same foreground
     * service as the sender, because Android requires the socket to live in a
     * foreground service to survive the screen turning off.
     */
    @JavascriptInterface
    fun startViewing(host: String, port: Int, token: String?, quality: String): Boolean =
        startViewingPeer(host, port, null, token, quality)

    /** Same, but with the desktop's device id (needed for token storage). */
    @JavascriptInterface
    fun startViewingPeer(host: String, port: Int, peerId: String?, token: String?, quality: String): Boolean {
        val intent = Intent(activity, StreamService::class.java).apply {
            action = StreamService.ACTION_VIEW
            putExtra(StreamService.EXTRA_HOST, host)
            putExtra(StreamService.EXTRA_PORT, port)
            putExtra(StreamService.EXTRA_PEER_ID, peerId ?: "")
            if (token != null) putExtra(StreamService.EXTRA_TOKEN, token)
            putExtra(StreamService.EXTRA_QUALITY, quality)
        }
        ContextCompat.startForegroundService(activity, intent)
        return true
    }

    /** Ask the desktop to send an IDR (the phone's decoder lost sync). */
    @JavascriptInterface
    fun viewerKeyframe() {
        if (!StreamService.isRunning) return
        activity.startService(
            Intent(activity, StreamService::class.java).setAction(StreamService.ACTION_KEYFRAME),
        )
    }

    @JavascriptInterface
    fun stopStreaming() {
        if (!StreamService.isRunning) return
        activity.startService(
            Intent(activity, StreamService::class.java).setAction(StreamService.ACTION_STOP),
        )
    }

    @JavascriptInterface
    fun pairToken(desktopId: String): String? {
        val app = activity.application as AirApp
        return app.secureStore.tokenFor(desktopId)
    }

    @JavascriptInterface
    fun savePairToken(desktopId: String, token: String, peerName: String? = null) {
        val app = activity.application as AirApp
        app.secureStore.saveToken(desktopId, token)
        if (!peerName.isNullOrBlank()) app.secureStore.put("peer.name.$desktopId", peerName)
    }

    @JavascriptInterface
    fun forgetPeer(desktopId: String) {
        val app = activity.application as AirApp
        app.secureStore.forget(desktopId)
    }

    @JavascriptInterface
    fun listPaired(): String {
        val app = activity.application as AirApp
        return JSONArray().apply {
            for (entry in app.secureStore.keys()) {
                if (entry.startsWith("token.")) {
                    val id = entry.removePrefix("token.")
                    put(
                        JSONObject()
                            .put("id", id)
                            .put("name", app.secureStore.get("peer.name.$id") ?: "Компьютер")
                            .put("platform", "desktop"),
                    )
                }
            }
        }.toString()
    }

    @JavascriptInterface
    fun keepScreenOn(enabled: Boolean) {
        activity.runOnUiThread {
            if (enabled) activity.window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            else activity.window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    @JavascriptInterface
    fun openWifiSettings() {
        activity.startActivity(Intent(Settings.ACTION_WIFI_SETTINGS))
    }

    @JavascriptInterface
    fun toast(message: String) {
        activity.runOnUiThread {
            android.widget.Toast.makeText(activity, message, android.widget.Toast.LENGTH_SHORT).show()
        }
    }

    @JavascriptInterface
    fun vibrate() {
        try {
            val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val manager = activity.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as android.os.VibratorManager
                manager.defaultVibrator
            } else {
                @Suppress("DEPRECATION")
                activity.getSystemService(Context.VIBRATOR_SERVICE) as android.os.Vibrator
            }
            vibrator.vibrate(android.os.VibrationEffect.createOneShot(18, 90))
        } catch (_: Exception) {
        }
    }

    /* ---------------- callbacks ---------------- */

    override fun onEvent(event: String, payload: JSONObject?) {
        emitJs(event, payload)
    }

    /** The peer list is an array; the JS bridge takes an object envelope. */
    private fun emitPeers(peers: JSONArray) {
        emitRaw("peers", peers.toString(), true)
    }

    private fun emitJs(event: String, payload: JSONObject?) =
        emitRaw(event, payload?.toString() ?: "null", false)

    private fun emitRaw(event: String, json: String, isArray: Boolean) {
        // The peers channel is an array; wrap it in an envelope so the JS side
        // always receives an object.
        val payload = if (isArray) "{\"peers\":$json}" else json
        activity.runOnUiThread {
            val js = "window.AirBridge&&window.AirBridge._on(${JSONObject.quote(event)},$payload)"
            webView.evaluateJavascript(js, null)
        }
    }

    companion object {
        private const val REQUEST_PERMISSION = 1001
        private const val REQUEST_NOTIFICATIONS = 1002
        const val REQUEST_MEDIA_PROJECTION = 1003

        /**
         * The MediaProjection consent captured by MainActivity. It cannot be
         * re-created, and the activity may be recreated (rotation, theme
         * change) between the system dialog and the user pressing start, so it
         * is kept here rather than on the activity-scoped bridge instance.
         */
        @Volatile
        private var grantedCode: Int = 0

        @Volatile
        private var grantedData: Intent? = null

        fun storeProjection(resultCode: Int, data: Intent) {
            grantedCode = resultCode
            grantedData = data
        }

        fun peekProjection(): Pair<Int, Intent>? {
            val data = grantedData ?: return null
            return grantedCode to data
        }

        fun takeProjection(): Pair<Int, Intent>? {
            val data = grantedData ?: return null
            val code = grantedCode
            grantedData = null
            grantedCode = 0
            return code to data
        }

        fun hasProjection(): Boolean = grantedData != null
    }
}

/** Runs the UDP discovery off the JS thread and marshals results back. */
class DiscoveryRunner(
    private val context: Context,
    private val deviceId: String,
    private val deviceName: String,
    private val onPeers: (JSONArray) -> Unit,
    onInvite: ((Discovery.Peer) -> Unit)? = null,
) {
    private val discovery = Discovery(
        context = context,
        deviceId = deviceId,
        deviceName = deviceName,
        sessionPort = null,
        onPeer = { publish() },
        onGone = { publish() },
    ).apply { onInvite?.let { this.onInvite = it } }
    private var started = false

    fun start() {
        if (started) return
        started = true
        Thread({
            try {
                discovery.run()
            } catch (e: Exception) {
                Log.w("AirDiscovery", "discovery stopped: ${e.message}")
            }
            started = false
        }, "airdp-discovery").apply { isDaemon = true }.start()
    }

    fun stop() {
        discovery.stop()
        started = false
    }

    fun peersJson(): String = toJson(discovery.list()).toString()

    private fun publish() {
        onPeers(toJson(discovery.list()))
    }

    private fun toJson(peers: List<Discovery.Peer>): JSONArray = JSONArray().apply {
        for (p in peers) {
            put(
                JSONObject()
                    .put("id", p.id)
                    .put("name", p.name)
                    .put("platform", p.platform)
                    .put("address", p.address)
                    .put("port", p.port ?: 47841)
                    .put("lastSeen", p.lastSeen),
            )
        }
    }

    companion object {
        fun lanAddress(context: Context): String? {
            return try {
                for (iface in java.net.NetworkInterface.getNetworkInterfaces()) {
                    if (!iface.isUp || iface.isLoopback) continue
                    for (addr in iface.interfaceAddresses) {
                        if (addr.address is java.net.Inet4Address) return addr.address.hostAddress
                    }
                }
                null
            } catch (_: Exception) {
                null
            }
        }
    }
}
