package app.airdisplayport.stream.net

import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Native WebSocket client for the phone → desktop direction.
 *
 * This is the hot path: when the phone is the sender, MediaCodec output is
 * written straight to the socket from native code and the WebView is not
 * involved in any per-frame work. The handshake mirrors core/src/client.ts:
 *
 *   hello  -> hello-ack (nonce, server time)
 *   auth   -> auth-ok    (paired device, HMAC of the stored token)
 *   verify -> verify-ok  (first-time pairing, HMAC of the typed code)
 *
 * Frame layout is core/src/protocol.ts (24-byte header, little endian).
 */
class SessionClient(
    private val deviceId: String,
    private val deviceName: String,
    private val callbacks: Callbacks,
) {
    interface Callbacks {
        fun onSecured(peerName: String)
        fun onControl(json: JSONObject)
        fun onClosed(reason: String)
        fun onError(message: String)
        /** Called with a fresh token after a successful first-time pairing. */
        fun onToken(deviceId: String, token: String) {}

        /** hello-ack verdict: does the desktop still recognise our token? */
        fun onHello(paired: Boolean) {}

        /** The desktop's device id, as advertised in hello-ack. */
        fun onHelloId(id: String) {}
        /** Raw binary media from the peer (desktop -> phone viewer). */
        fun onBinary(bytes: ByteArray) {}
    }

    val buffered: Long get() = 0L

    private val http = OkHttpClient.Builder()
        .connectTimeout(4, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .writeTimeout(6, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    private var socket: WebSocket? = null
    private var nonce: String = ""
    private var offsetMs: Long = 0
    private var token: String? = null
    private var pairCode: String? = null
    private var secured = false
    private var expectedPeerId: String? = null
    private var peerName: String = ""

    fun connect(address: String, port: Int, pairCode: String?, token: String?, peerId: String?) {
        this.pairCode = pairCode
        this.token = token
        this.expectedPeerId = peerId
        val request = Request.Builder()
            .url("ws://$address:$port/airdp")
            .build()
        socket = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                sendHello(webSocket)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                handleControl(webSocket, text)
            }

            override fun onMessage(webSocket: WebSocket, bytes: okio.ByteString) {
                if (!secured) return
                callbacks.onBinary(bytes.toByteArray())
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                secured = false
                callbacks.onClosed(reason.ifBlank { "closed $code" })
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                secured = false
                callbacks.onError(t.message ?: "network error")
            }
        })
    }

    fun sendControl(json: JSONObject) {
        if (!secured) return
        socket?.send(json.toString())
    }

    fun sendBinary(bytes: ByteArray) {
        if (!secured) return
        socket?.send(okio.ByteString.of(*bytes))
    }

    fun close() {
        secured = false
        socket?.close(1000, "bye")
        socket = null
    }

    val isSecured: Boolean get() = secured

    /* ---------------- handshake ---------------- */

    private fun sendHello(webSocket: WebSocket) {
        val hello = JSONObject()
            .put("t", "hello")
            .put("proto", 1)
            .put(
                "dev",
                JSONObject()
                    .put("id", deviceId)
                    .put("name", deviceName)
                    .put("platform", "android")
                    .put("proto", 1),
            )
            .put("caps", JSONObject().put("video", org.json.JSONArray(listOf("avc1.42E028"))).put("audio", org.json.JSONArray(listOf("opus"))))
        webSocket.send(hello.toString())
    }

    private fun handleControl(webSocket: WebSocket, text: String) {
        val msg = try {
            JSONObject(text)
        } catch (_: Exception) {
            return
        }
        when (msg.optString("t")) {
            "hello-ack" -> {
                nonce = msg.optString("nonce")
                offsetMs = System.currentTimeMillis() - msg.optLong("time")
                val peer = msg.optJSONObject("dev")
                peerName = peer?.optString("name") ?: "Компьютер"
                if (peer != null) callbacks.onHelloId(peer.optString("id"))
                val paired = msg.optBoolean("paired", false)
                callbacks.onHello(paired)
                if (paired && !token.isNullOrBlank()) {
                    val time = System.currentTimeMillis() - offsetMs
                    val mac = hmac(token!!, "airdp-auth|1|$deviceId|$nonce|$time")
                    webSocket.send(
                        JSONObject()
                            .put("t", "auth")
                            .put("deviceId", deviceId)
                            .put("nonce", nonce)
                            .put("time", time)
                            .put("mac", mac)
                            .toString(),
                    )
                } else if (!pairCode.isNullOrBlank()) {
                    sendVerify(webSocket)
                } else {
                    callbacks.onError("PAIR_REQUIRED")
                }
            }
            "verify-ok" -> {
                val newToken = msg.optString("token")
                if (newToken.isNotBlank()) token = newToken
                secured = true
                callbacks.onSecured(peerName)
                callbacks.onToken(deviceId, newToken)
            }
            "auth-ok" -> {
                // The server signs the nonce IT issued in hello-ack (the one our
                // auth proof was bound to). msg.nonce is a fresh value for the
                // next exchange and must not be used here.
                val ok = verifyToken(nonce, msg.optLong("time"), msg.optString("mac"))
                if (!ok) {
                    callbacks.onError("SERVER_AUTH_FAILED")
                    webSocket.close(4003, "auth-ok mac failed")
                    return
                }
                secured = true
                callbacks.onSecured(peerName)
            }
            "auth-fail" -> {
                callbacks.onError("AUTH_FAILED")
                webSocket.close(4003, msg.optString("reason"))
            }
            "verify-fail" -> {
                callbacks.onError("WRONG_CODE:${msg.optInt("attemptsLeft")}")
                webSocket.close(4003, "pair failed")
            }
            else -> if (secured) callbacks.onControl(msg)
        }
    }

    private fun sendVerify(webSocket: WebSocket) {
        val code = pairCode ?: return
        val time = System.currentTimeMillis() - offsetMs
        val mac = hmac("pair:$code:$PAIR_KDF_ITERATIONS", "airdp-pair|1|$deviceId|$nonce|$time")
        webSocket.send(
            JSONObject()
                .put("t", "verify")
                .put("deviceId", deviceId)
                .put("nonce", nonce)
                .put("time", time)
                .put("mac", mac)
                .toString(),
        )
    }

    private fun verifyToken(serverNonce: String, time: Long, mac: String): Boolean {
        val expected = hmac(token ?: return false, "airdp-auth-ok|1|$serverNonce|$time")
        return MessageDigest.isEqual(expected.toByteArray(), mac.toByteArray())
    }

    /** HMAC-SHA256 with the key material hashed first — matches pairing.ts. */
    private fun hmac(keyMaterial: String, message: String): String {
        val keyBytes = MessageDigest.getInstance("SHA-256").digest(keyMaterial.toByteArray())
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(keyBytes, "HmacSHA256"))
        val out = mac.doFinal(message.toByteArray())
        return out.joinToString("") { "%02x".format(it) }
    }

    companion object {
        private const val TAG = "AirSession"

        /** Must match core/src/pairing.ts (PAIR_KDF_ITERATIONS). */
        private const val PAIR_KDF_ITERATIONS = 4000
    }
}
