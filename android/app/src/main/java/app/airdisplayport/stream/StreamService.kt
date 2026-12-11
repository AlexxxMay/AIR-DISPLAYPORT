package app.airdisplayport.stream

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Binder
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import app.airdisplayport.stream.capture.Frames
import app.airdisplayport.stream.capture.Quality
import app.airdisplayport.stream.capture.ScreenEncoder
import app.airdisplayport.stream.net.SessionClient
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Foreground service that owns the projection, encoder and socket while the
 * phone streams its screen. Running it as a foreground service keeps Android
 * from freezing the WebSocket when the user leaves the app, and shows the
 * mandatory "screen is being captured" notification.
 */
class StreamService : Service() {
    private val binder = LocalBinder()
    private var projection: MediaProjection? = null
    private var encoder: ScreenEncoder? = null
    private var client: SessionClient? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    private val frameNo = java.util.concurrent.atomic.AtomicInteger(0)
    private val stopRequested = AtomicBoolean(false)
    private var targetHost = ""
    private var targetPort = 47841
    private var targetId = ""

    /** The desktop's device id as advertised in hello-ack. */
    private var peerId = ""
    private var pairCode: String? = null
    private var token: String? = null
    private var qualityId = "auto"
    private var wantAudio = false
    private var wantMic = false
    private var isStreaming = false
    private var viewerMode = false

    inner class LocalBinder : Binder() {
        fun service(): StreamService = this@StreamService
    }

    override fun onCreate() {
        super.onCreate()
        isRunning = true
    }

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                targetHost = intent.getStringExtra(EXTRA_HOST) ?: return START_NOT_STICKY
                targetPort = intent.getIntExtra(EXTRA_PORT, 47841)
                targetId = intent.getStringExtra(EXTRA_PEER_ID) ?: ""
                pairCode = intent.getStringExtra(EXTRA_CODE)
                token = intent.getStringExtra(EXTRA_TOKEN)
                qualityId = intent.getStringExtra(EXTRA_QUALITY) ?: "auto"
                wantAudio = intent.getBooleanExtra(EXTRA_AUDIO, false)
                wantMic = intent.getBooleanExtra(EXTRA_MIC, false)
                viewerMode = false
                // The activity hands over the one-shot consent intent: this is
                // the only place a MediaProjection may be created.
                val code = intent.getIntExtra(EXTRA_PROJECTION_CODE, 0)
                val data: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(EXTRA_PROJECTION_DATA, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(EXTRA_PROJECTION_DATA)
                }
                if (data != null) {
                    attachProjection(code, data)
                } else if (projection == null) {
                    notifyUi("error", JSONObject().put("message", "Нет разрешения на захват экрана"))
                    stopEverything()
                    return START_NOT_STICKY
                }
                startForegroundWithNotification(getString(R.string.stream_notification_waiting))
                connect()
            }
            ACTION_VIEW -> {
                targetHost = intent.getStringExtra(EXTRA_HOST) ?: return START_NOT_STICKY
                targetPort = intent.getIntExtra(EXTRA_PORT, 47841)
                targetId = intent.getStringExtra(EXTRA_PEER_ID) ?: ""
                token = intent.getStringExtra(EXTRA_TOKEN)
                pairCode = intent.getStringExtra(EXTRA_CODE)
                qualityId = intent.getStringExtra(EXTRA_QUALITY) ?: "auto"
                viewerMode = true
                startForegroundWithNotification(getString(R.string.stream_notification_watching))
                connect()
            }
            ACTION_KEYFRAME -> {
                client?.sendControl(JSONObject().put("t", "keyframe"))
            }
            ACTION_STOP -> {
                stopEverything()
            }
        }
        return START_NOT_STICKY
    }

    private fun startForegroundWithNotification(text: String) {
        val pending = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val notification: Notification = NotificationCompat.Builder(this, AirApp.CHANNEL_STREAM)
            .setSmallIcon(R.drawable.ic_stat_stream)
            .setContentTitle(getString(R.string.stream_notification_title))
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(pending)
            .addAction(0, "Остановить", stopIntent())
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun stopIntent(): PendingIntent = PendingIntent.getService(
        this,
        1,
        Intent(this, StreamService::class.java).setAction(ACTION_STOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    /** Inject the MediaProjection permission result granted by MainActivity. */
    fun attachProjection(resultCode: Int, data: Intent) {
        // A previous projection must be released first: Android only grants one
        // active MediaProjection per consent token.
        try {
            projection?.stop()
        } catch (_: Exception) {
        }
        val manager = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        projection = manager.getMediaProjection(resultCode, data)
        projection?.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() {
                notifyUi("projection-stopped", null)
                stopEverything()
            }
        }, Handler(mainLooper))
    }

    private fun connect() {
        val app = application as AirApp
        val client = SessionClient(app.identity.deviceId, app.identity.deviceName, object : SessionClient.Callbacks {
            override fun onSecured(peerName: String) {
                Log.i(TAG, "secured with $peerName")
                if (viewerMode) {
                    // Ask the desktop to start sending its screen to us.
                    client?.sendControl(
                        JSONObject()
                            .put("t", "start")
                            .put("mode", "pull")
                            .put("quality", qualityId)
                            .put("wantAudio", wantAudio)
                            .put("source", "screen"),
                    )
                    notifyUi("viewer", JSONObject().put("peer", peerName))
                } else {
                    startEncoder()
                    notifyUi("secured", JSONObject().put("peer", peerName))
                    updateNotification(getString(R.string.stream_notification_text))
                }
            }

            override fun onToken(deviceId: String, token: String) {
                // Store under the *desktop's* id, otherwise the next session
                // cannot find it. The id comes from the hello-ack peer block.
                val key = peerId.ifBlank { targetHost }
                if (token.isNotBlank()) {
                    app.secureStore.saveToken(key, token)
                    notifyUi("token", JSONObject().put("token", token).put("desktopId", key))
                }
            }

            override fun onControl(json: JSONObject) {
                when (json.optString("t")) {
                    "stop" -> stopEverything()
                    "keyframe" -> encoder?.requestKeyframe()
                    "vcfg" -> BridgeBus.emit("control", json)
                    "acfg" -> BridgeBus.emit("control", json)
                    "stats" -> BridgeBus.emit("stats", json)
                    "start" -> {
                        // Desktop asked the phone for its screen (pull mode).
                        if (!isStreaming) startEncoder()
                    }
                    else -> notifyUi("control", json)
                }
            }

            /** hello-ack tells us whether the desktop still knows us. */
            override fun onHelloId(id: String) {
                peerId = id
            }

            override fun onHello(paired: Boolean) {
                if (!paired && token != null) {
                    // Stale token (the desktop forgot this phone): fall back to
                    // the pairing code instead of failing the session.
                    token = null
                    notifyUi("discovery:trusted-reset", null)
                }
            }

            override fun onClosed(reason: String) {
                notifyUi("closed", JSONObject().put("reason", reason))
                if (!stopRequested.get()) stopSelf()
            }

            override fun onError(message: String) {
                notifyUi("error", JSONObject().put("message", message))
            }

            override fun onBinary(bytes: ByteArray) {
                // Desktop -> phone viewer path. The WebView owns frame
                // reassembly and VideoDecoder, so the fragment is forwarded
                // as-is (base64 keeps the JSON bridge simple and is ~33%
                // overhead on an already-compressed H.264 payload).
                if (viewerMode) {
                    BridgeBus.emitRaw(
                        "media",
                        JSONObject()
                            .put("b64", android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP))
                            .put("n", bytes.size),
                    )
                }
            }
        })
        this.client = client
        // Tokens are keyed by the desktop's device id. We learn it from its
        // discovery beacon ("targetId"); fall back to the host address.
        val stored = app.secureStore.tokenFor(targetId.ifBlank { targetHost })
        client.connect(targetHost, targetPort, pairCode, token ?: stored, targetId)
    }

    private fun startEncoder() {
        if (isStreaming) return
        val p = projection ?: run {
            notifyUi("error", JSONObject().put("message", "Нет разрешения на захват экрана"))
            return
        }
        val metrics = resources.displayMetrics
        val preset = Quality.forId(qualityId, metrics.widthPixels, metrics.heightPixels)
        val th = HandlerThread("airdp-tx").apply { start() }
        thread = th
        handler = Handler(th.looper)
        stopRequested.set(false)
        val encoder = ScreenEncoder(
            projection = p,
            width = preset.width,
            height = preset.height,
            fps = preset.fps,
            bitrate = preset.bitrate,
            onSample = { data, isKey, ptsUs ->
                val flags = if (isKey) Frames.FLAG_KEYFRAME else 0
                val parts = Frames.fragment(
                    payload = data,
                    type = Frames.TYPE_VIDEO,
                    flags = flags,
                    frameNo = frameNo.incrementAndGet(),
                    captureTs = (ptsUs / 1000L).toInt(),
                    width = preset.width,
                    height = preset.height,
                )
                for (part in parts) client?.sendBinary(part)
            },
            onConfig = { sps, pps ->
                client?.sendControl(
                    JSONObject()
                        .put("t", "vcfg")
                        .put("codec", "avc1.42E02A")
                        .put("width", preset.width)
                        .put("height", preset.height)
                        .put("fps", preset.fps)
                        .put("bitrate", preset.bitrate)
                        .put("annexb", true),
                )
                notifyUi("encoder", JSONObject().put("codec", "H.264 (MediaCodec)").put("hardware", true))
            },
            onError = { message ->
                notifyUi("error", JSONObject().put("message", message))
            },
        )
        this.encoder = encoder
        encoder.start()
        isStreaming = true
        acquireWakeLock()
        notifyUi("streaming", JSONObject().put("width", preset.width).put("height", preset.height).put("fps", preset.fps))
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val power = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "airdp:stream").apply {
            setReferenceCounted(false)
            acquire(6 * 60 * 60 * 1000L)
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) {
        }
        wakeLock = null
    }

    fun stopEverything() {
        stopRequested.set(true)
        isStreaming = false
        viewerMode = false
        encoder?.stop()
        encoder = null
        client?.close()
        client = null
        try {
            projection?.stop()
        } catch (_: Exception) {
        }
        projection = null
        releaseWakeLock()
        thread?.quitSafely()
        thread = null
        handler = null
        notifyUi("stopped", null)
        stopForeground(STOP_FOREGROUND_REMOVE)
        isRunning = false
        stopSelf()
    }

    fun setBitrate(bps: Int) {
        encoder?.updateBitrate(bps)
    }

    fun requestKeyframe() {
        encoder?.requestKeyframe()
    }

    fun isAlive(): Boolean = isStreaming

    private fun updateNotification(text: String) {
        startForegroundWithNotification(text)
    }

    private fun notifyUi(event: String, payload: JSONObject?) {
        BridgeBus.emit(event, payload)
    }

    override fun onDestroy() {
        isRunning = false
        stopRequested.set(true)
        encoder?.stop()
        client?.close()
        releaseWakeLock()
        thread?.quitSafely()
        super.onDestroy()
    }

    companion object {
        private const val TAG = "AirStreamService"
        const val NOTIFICATION_ID = 4102
        const val ACTION_START = "app.airdisplayport.stream.START"
        const val ACTION_VIEW = "app.airdisplayport.stream.VIEW"
        const val ACTION_KEYFRAME = "app.airdisplayport.stream.KEYFRAME"
        const val ACTION_STOP = "app.airdisplayport.stream.STOP"
        const val EXTRA_HOST = "host"
        const val EXTRA_PEER_ID = "peerId"
        const val EXTRA_PROJECTION_CODE = "projectionCode"
        const val EXTRA_PROJECTION_DATA = "projectionData"

        /** True while the service instance exists; the bridge checks it before
         *  sending control intents (a background start to a dead service is
         *  refused on Android 8+ and would throw). */
        @Volatile
        var isRunning: Boolean = false
            private set

        const val EXTRA_PORT = "port"
        const val EXTRA_CODE = "code"
        const val EXTRA_TOKEN = "token"
        const val EXTRA_QUALITY = "quality"
        const val EXTRA_AUDIO = "audio"
        const val EXTRA_MIC = "mic"
    }
}

/**
 * Tiny event bus between the service and the WebView bridge. The bridge
 * subscribes on the main thread; events are delivered as JS-visible calls.
 */
object BridgeBus {
    interface Listener {
        fun onEvent(event: String, payload: JSONObject?)
    }

    private val listeners = java.util.concurrent.CopyOnWriteArrayList<Listener>()

    fun register(listener: Listener) {
        listeners.add(listener)
    }

    fun unregister(listener: Listener) {
        listeners.remove(listener)
    }

    /** Same as [emit], but for events with a large string payload. */
    fun emitRaw(event: String, payload: JSONObject?) {
        emit(event, payload)
    }

    fun emit(event: String, payload: JSONObject?) {
        for (listener in listeners) {
            try {
                listener.onEvent(event, payload)
            } catch (_: Exception) {
            }
        }
    }
}
