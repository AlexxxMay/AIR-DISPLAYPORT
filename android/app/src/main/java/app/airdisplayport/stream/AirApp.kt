package app.airdisplayport.stream

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Build
import app.airdisplayport.stream.net.SecureStore

/**
 * Process-wide singletons. Kept deliberately small: the heavy work lives in
 * StreamService / ScreenEncoder and dies with the service.
 */
class AirApp : Application() {
    lateinit var secureStore: SecureStore
        private set

    lateinit var identity: Identity
        private set

    /** Display name is user-editable; the device id is stable for life. */
    fun renameTo(name: String) {
        identity = Identity(identity.deviceId, name)
    }

    override fun onCreate() {
        super.onCreate()
        secureStore = SecureStore(this)
        identity = Identity.load(this, secureStore)
        createChannels()
    }

    private fun createChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java)
        val channel = NotificationChannel(
            CHANNEL_STREAM,
            getString(R.string.stream_channel),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = getString(R.string.stream_channel_desc)
            setShowBadge(false)
            enableVibration(false)
        }
        manager.createNotificationChannel(channel)
    }

    companion object {
        const val CHANNEL_STREAM = "airdp_stream"
    }
}

/** Stable device identity: id + display name. */
class Identity(val deviceId: String, val deviceName: String) {
    companion object {
        fun load(app: Application, store: SecureStore): Identity {
            var id = store.get("device.id")
            if (id.isNullOrBlank()) {
                id = java.lang.Long.toHexString(java.security.SecureRandom().nextLong())
                store.put("device.id", id)
            }
            var name = store.get("device.name")
            if (name.isNullOrBlank()) {
                name = Build.MODEL.replaceFirstChar { it.uppercase() }
                store.put("device.name", name)
            }
            return Identity(id, name)
        }
    }
}
