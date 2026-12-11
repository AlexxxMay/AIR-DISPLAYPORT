package app.airdisplayport.stream.net

import android.annotation.SuppressLint
import android.content.Context
import android.net.wifi.WifiManager
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.NetworkInterface
import java.util.concurrent.ConcurrentHashMap

/**
 * UDP discovery, mirroring core/src/discovery.ts byte for byte.
 *
 * The phone sends `airdp1?` to the subnet broadcast and the multicast group,
 * and answers the desktop's probes with `airdp1!`. A desktop answer carries its
 * TCP port, which is what the phone dials next.
 */
class Discovery(
    private val context: Context,
    private val deviceId: String,
    private val deviceName: String,
    private val sessionPort: Int?,
    private val onPeer: (Peer) -> Unit,
    private val onGone: (String) -> Unit,
) {
    data class Peer(
        val id: String,
        val name: String,
        val platform: String,
        val address: String,
        val port: Int?,
        val lastSeen: Long,
    )

    /** Called for every invite: the desktop is asking this phone to dial it. */
    var onInvite: ((Peer) -> Unit)? = null

    private val peers = ConcurrentHashMap<String, Peer>()
    private var socket: DatagramSocket? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private var running = false

    /** Blocking receive/probe loop; call from a worker thread. */
    @SuppressLint("WakelockTimeout")
    fun run() {
        running = true
        val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
        multicastLock = wifi.createMulticastLock("airdp").apply {
            setReferenceCounted(false)
            acquire()
        }
        try {
            val s = DatagramSocket(null).apply {
                reuseAddress = true
                broadcast = true
                bind(java.net.InetSocketAddress(PORT))
            }
            socket = s
            Thread({ receiveLoop(s) }, "airdp-udp-rx").apply { isDaemon = true }.start()
            while (running) {
                sendProbe(s)
                prune()
                Thread.sleep(1100)
            }
        } catch (e: Exception) {
            if (running) stop()
        } finally {
            stop()
        }
    }

    fun stop() {
        running = false
        try {
            socket?.close()
        } catch (_: Exception) {
        }
        socket = null
        try {
            multicastLock?.release()
        } catch (_: Exception) {
        }
        multicastLock = null
    }

    fun list(): List<Peer> = peers.values.sortedByDescending { it.lastSeen }

    private fun sendProbe(socket: DatagramSocket) {
        val payload = JSONObject()
            .put("m", "airdp1?")
            .put("id", (Math.random() * 0xffffffffL).toInt())
            .put("dev", deviceJson())
            .toString()
            .toByteArray()
        for (target in targets()) {
            try {
                socket.send(DatagramPacket(payload, payload.size, InetAddress.getByName(target), PORT))
            } catch (_: Exception) {
            }
        }
    }

    private fun deviceJson(): JSONObject = JSONObject().apply {
        put("id", deviceId)
        put("name", deviceName)
        put("platform", "android")
        put("proto", 1)
        if (sessionPort != null) put("port", sessionPort)
    }

    private fun targets(): List<String> {
        val out = LinkedHashSet<String>()
        out.add("255.255.255.255")
        out.add("239.255.42.99")
        try {
            for (iface in NetworkInterface.getNetworkInterfaces()) {
                if (!iface.isUp || iface.isLoopback) continue
                for (addr in iface.interfaceAddresses) {
                    if (addr.broadcast != null && addr.address is java.net.Inet4Address) {
                        out.add(addr.broadcast.hostAddress ?: continue)
                    }
                }
            }
        } catch (_: Exception) {
        }
        return out.toList()
    }

    private fun receiveLoop(socket: DatagramSocket) {
        val buf = ByteArray(2048)
        while (running) {
            try {
                val packet = DatagramPacket(buf, buf.size)
                socket.receive(packet)
                val text = String(packet.data, 0, packet.length)
                handle(text, packet.address.hostAddress ?: continue)
            } catch (_: Exception) {
                if (!running) break
            }
        }
    }

    private fun send(dest: String, text: String) {
        val socket = socket ?: return
        val payload = text.toByteArray()
        try {
            socket.send(DatagramPacket(payload, payload.size, InetAddress.getByName(dest), PORT))
        } catch (_: Exception) {
        }
    }

    /** "Dial me" message, so the other side can start the session without UI. */
    fun invite(address: String) {
        val msg = JSONObject()
            .put("m", "airdp1>")
            .put("dev", deviceJson())
            .toString()
        send(address, msg)
    }

    private fun handle(text: String, address: String) {
        val json = try {
            JSONObject(text)
        } catch (_: Exception) {
            return
        }
        val magic = json.optString("m")
        val dev = json.optJSONObject("dev") ?: return
        val id = dev.optString("id")
        if (id.isBlank() || id == deviceId) return
        if (magic == "airdp1>") {
            // The desktop wants to view this phone's screen.
            if (!peerSeen(id)) {
                val peer = Peer(
                    id = id,
                    name = dev.optString("name", "Компьютер"),
                    platform = dev.optString("platform", "desktop"),
                    address = address,
                    port = if (dev.has("port")) dev.optInt("port") else null,
                    lastSeen = System.currentTimeMillis(),
                )
                peers[id] = peer
                onPeer(peer)
            }
            onInvite?.invoke(peers[id] ?: return)
            return
        }
        if (magic == "airdp1?") {
            // Answer probes so the desktop can find us even when only it sends.
            val reply = JSONObject()
                .put("m", "airdp1!")
                .put("id", json.optInt("id"))
                .put("dev", deviceJson())
                .toString()
                .toByteArray()
            try {
                socket?.send(DatagramPacket(reply, reply.size, InetAddress.getByName(address), PORT))
            } catch (_: Exception) {
            }
        }
        if (magic == "airdp1-" ) {
            if (peers.remove(id) != null) onGone(id)
            return
        }
        if (magic == "airdp1?" || magic == "airdp1!" || magic == "airdp1>") {
            val peer = Peer(
                id = id,
                name = dev.optString("name", "Устройство"),
                platform = dev.optString("platform", "desktop"),
                address = address,
                port = if (dev.has("port")) dev.optInt("port") else null,
                lastSeen = System.currentTimeMillis(),
            )
            val isNew = peers.put(id, peer) == null
            if (isNew || magic == "airdp1!") onPeer(peer)
        }
    }

    private fun peerSeen(id: String): Boolean = peers.containsKey(id)

    private fun prune() {
        val cutoff = System.currentTimeMillis() - 5000
        val gone = peers.values.filter { it.lastSeen < cutoff }.map { it.id }
        for (id in gone) {
            peers.remove(id)
            onGone(id)
        }
    }

    companion object {
        const val PORT = 47840
    }
}
