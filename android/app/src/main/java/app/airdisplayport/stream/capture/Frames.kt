package app.airdisplayport.stream.capture

import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Binary media framing — the exact contract of core/src/protocol.ts.
 *
 *   0  u16 magic  0xA1D5
 *   2  u8  type   1 = video, 2 = audio (opus), 3 = raw pcm f32le
 *   3  u8  flags  bit0 keyframe, bit1 config, bit2 flush
 *   4  u32 frameNo
 *   8  u32 captureTs (ms, sender monotonic)
 *  12  u16 fragIndex
 *  14  u16 fragCount
 *  16  u32 totalSize
 *  20  u16 width
 *  22  u16 height
 *
 * Fragments are ≤ 64 KiB so a single frame always fits one TCP segment burst
 * and the receiver can reassemble without unbounded buffering.
 */
object Frames {
    const val HEADER_SIZE = 24
    const val MAX_PAYLOAD = 64 * 1024
    const val MAGIC = 0xA1D5

    const val TYPE_VIDEO = 1
    const val TYPE_AUDIO = 2
    const val TYPE_PCM = 3

    const val FLAG_KEYFRAME = 1
    const val FLAG_CONFIG = 1 shl 1
    const val FLAG_FLUSH = 1 shl 2

    /** Returns the list of ready-to-send fragments for one encoded access unit. */
    fun fragment(
        payload: ByteArray,
        type: Int,
        flags: Int,
        frameNo: Int,
        captureTs: Int,
        width: Int,
        height: Int,
    ): List<ByteArray> {
        val count = maxOf(1, (payload.size + MAX_PAYLOAD - 1) / MAX_PAYLOAD)
        val out = ArrayList<ByteArray>(count)
        for (i in 0 until count) {
            val start = i * MAX_PAYLOAD
            val end = minOf(payload.size, start + MAX_PAYLOAD)
            val chunk = payload.copyOfRange(start, end)
            val header = ByteBuffer.allocate(HEADER_SIZE).order(ByteOrder.LITTLE_ENDIAN)
            header.putShort(MAGIC.toShort())
            header.put(type.toByte())
            header.put(flags.toByte())
            header.putInt(frameNo)
            header.putInt(captureTs)
            header.putShort(i.toShort())
            header.putShort(count.toShort())
            header.putInt(payload.size)
            header.putShort(width.toShort())
            header.putShort(height.toShort())
            out.add(header.array() + chunk)
        }
        return out
    }
}

/** Bitrate ladder for one of the five quality presets (AUTO decided by ABR). */
object Quality {
    class Preset(val width: Int, val height: Int, val fps: Int, val bitrate: Int)

    fun forId(id: String, screenW: Int, screenH: Int): Preset {
        val landscape = screenW >= screenH
        val w = if (landscape) screenW else screenH
        val h = if (landscape) screenH else screenW
        fun scaled(targetW: Int, fps: Int, bps: Int): Preset {
            if (w <= targetW) return Preset(even(w), even(h), fps, bps)
            val k = targetW.toDouble() / w
            return Preset(even((w * k).toInt()), even((h * k).toInt()), fps, bps)
        }
        return when (id) {
            "low" -> scaled(854, 15, 800_000)
            "medium" -> scaled(1280, 30, 2_200_000)
            "high" -> scaled(1920, 30, 4_500_000)
            "ultra" -> scaled(2560, 60, 9_000_000)
            else -> scaled(1280, 30, 2_800_000)
        }
    }

    private fun even(v: Int): Int = if (v % 2 == 0) v else v - 1
}
