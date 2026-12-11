package app.airdisplayport.stream

import android.app.Activity
import android.content.Intent
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.webkit.JavascriptInterface

/**
 * The `window.AirBridgeNative` surface: plain `@JavascriptInterface` methods
 * returning JSON strings. Android's JS bridge cannot return objects, so
 * everything is JSON-encoded — parsing on the JS side costs microseconds.
 *
 * Kept in its own class so the JS shim can be unit-tested against a fake.
 */
class BridgeApi(private val activity: Activity) {
    @JavascriptInterface
    fun call(method: String, argsJson: String): String {
        val bridge = MainActivity.NativeBridgeHolder.bridge
            ?: return error("bridge not ready")
        return try {
            when (method) {
                "info" -> okJson(bridge.info())
                "platform" -> okString(bridge.platform())
                "rename" -> okString(bridge.rename(org.json.JSONObject(argsJson).optString("name")))
                "peers" -> okJson(bridge.peers())
                "startDiscovery" -> okBool(bridge.startDiscovery())
                "stopDiscovery" -> {
                    bridge.stopDiscovery()
                    okBool(true)
                }
                "requestScreenCapture" -> okBool(bridge.requestScreenCapture())
                "startStreaming", "startStreamingTo" -> {
                    val a = org.json.JSONObject(argsJson)
                    okJson(
                        bridge.startStreamingTo(
                            a.getString("host"),
                            a.optInt("port", 47841),
                            a.optString("peerId").takeIf { it.isNotBlank() },
                            a.optString("code").takeIf { it.isNotBlank() },
                            a.optString("token").takeIf { it.isNotBlank() },
                            a.optString("quality", "auto"),
                            a.optBoolean("audio", false),
                            a.optBoolean("mic", false),
                        ).toString(),
                    )
                }
                "viewerKeyframe" -> {
                    bridge.viewerKeyframe()
                    okBool(true)
                }
                "startViewing", "startViewingPeer" -> {
                    val a = org.json.JSONObject(argsJson)
                    okBool(
                        bridge.startViewingPeer(
                            a.getString("host"),
                            a.optInt("port", 47841),
                            a.optString("peerId").takeIf { it.isNotBlank() },
                            a.optString("token").takeIf { it.isNotBlank() },
                            a.optString("quality", "auto"),
                        ),
                    )
                }
                "stopStreaming" -> {
                    bridge.stopStreaming()
                    okBool(true)
                }
                "pairToken" ->
                    okString(bridge.pairToken(org.json.JSONObject(argsJson).getString("desktopId")) ?: "")
                "savePairToken" -> {
                    val a = org.json.JSONObject(argsJson)
                    bridge.savePairToken(a.getString("desktopId"), a.getString("token"), a.optString("name"))
                    okBool(true)
                }
                "forgetPeer" -> {
                    bridge.forgetPeer(org.json.JSONObject(argsJson).getString("desktopId"))
                    okBool(true)
                }
                "listPaired" -> okJson(bridge.listPaired())
                "hasPermission" ->
                    okBool(bridge.hasPermission(org.json.JSONObject(argsJson).optString("kind")))
                "requestPermission" ->
                    okBool(bridge.requestPermission(org.json.JSONObject(argsJson).optString("kind")))
                "requestNotifications" -> okBool(bridge.requestNotifications())
                "keepScreenOn" -> {
                    bridge.keepScreenOn(org.json.JSONObject(argsJson).optBoolean("enabled", true))
                    okBool(true)
                }
                "openWifiSettings" -> {
                    bridge.openWifiSettings()
                    okBool(true)
                }
                "toast" -> {
                    bridge.toast(org.json.JSONObject(argsJson).optString("message"))
                    okBool(true)
                }
                "vibrate" -> {
                    bridge.vibrate()
                    okBool(true)
                }
                "setFullscreen" -> {
                    (activity as? MainActivity)?.setFullscreen(
                        org.json.JSONObject(argsJson).optBoolean("enabled", true),
                    )
                    okBool(true)
                }
                "openAppSettings" -> {
                    val intent = Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                        .setData(Uri.parse("package:${activity.packageName}"))
                    activity.startActivity(intent)
                    okBool(true)
                }
                else -> error("unknown method $method")
            }
        } catch (e: Exception) {
            error(e.message ?: "native error")
        }
    }

    /**
     * `value` must be JSON already (an object, an array or a boolean).
     * A bare string would produce invalid JSON, which is why string results
     * go through [okString] instead.
     */
    private fun okJson(payload: String): String = "{\"ok\":true,\"value\":$payload}"

    private fun okString(value: String): String =
        "{\"ok\":true,\"value\":${org.json.JSONObject.quote(value)}}"

    private fun okBool(value: Boolean): String = if (value) "{\"ok\":true,\"value\":true}" else "{\"ok\":true,\"value\":false}"

    private fun error(message: String): String =
        "{\"ok\":false,\"error\":${org.json.JSONObject.quote(message)}}"
}
