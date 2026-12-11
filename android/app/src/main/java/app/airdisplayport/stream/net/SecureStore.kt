package app.airdisplayport.stream.net

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/**
 * Key/value storage for pair tokens and the device identity.
 *
 * Tokens are bearer credentials for a trusted peer: store them with the
 * Android Keystore-backed EncryptedSharedPreferences. If the keystore is
 * broken (rare ROM bugs), fall back to a private-mode file and surface a
 * warning to the UI rather than crashing.
 */
class SecureStore(context: Context) {
    private val prefs: SharedPreferences
    var encrypted: Boolean = false
        private set

    init {
        prefs = try {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            val p = EncryptedSharedPreferences.create(
                context,
                "airdp_secure",
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
            )
            encrypted = true
            p
        } catch (e: Exception) {
            Log.w(TAG, "EncryptedSharedPreferences unavailable, using private prefs", e)
            context.getSharedPreferences("airdp_plain", Context.MODE_PRIVATE)
        }
    }

    fun get(key: String): String? = prefs.getString(key, null)

    fun put(key: String, value: String) {
        prefs.edit().putString(key, value).apply()
    }

    fun remove(key: String) {
        prefs.edit().remove(key).apply()
    }

    fun tokenFor(deviceId: String): String? = get("token.$deviceId")

    fun saveToken(deviceId: String, token: String) = put("token.$deviceId", token)

    fun forget(deviceId: String) = remove("token.$deviceId")

    /** All stored keys (used to list paired devices). */
    fun keys(): Set<String> = prefs.all.keys.toSet()

    companion object {
        private const val TAG = "AirSecureStore"
    }
}
