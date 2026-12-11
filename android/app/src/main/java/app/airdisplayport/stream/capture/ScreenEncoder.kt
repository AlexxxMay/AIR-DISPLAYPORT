package app.airdisplayport.stream.capture

import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.projection.MediaProjection
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import android.view.Surface
import java.nio.ByteBuffer

/**
 * Screen capture + hardware H.264 encoder.
 *
 * The whole reason for doing this in native code instead of WebView +
 * WebCodecs is latency and battery: MediaProjection renders straight into a
 * Surface owned by MediaCodec, so frames never cross into JavaScript. The
 * encoder is configured for the lowest practical latency:
 *
 *  - baseline profile, level 4.2 (broad hardware decoder support)
 *  - bitrate mode CBR, 1-second intra interval for quick recovery
 *  - KEY_LATENCY + PRIORITY_REALTIME (0 = best effort) where available
 *  - zero B-frames (profile forces it), no vendor look-ahead
 *
 * Output is Annex-B with SPS/PPS in-band on every IDR, so the receiver can
 * join at any keyframe without a separate avcC exchange. The 24-byte frame
 * header (see protocol.ts) is written by StreamService, not here.
 */
class ScreenEncoder(
    private val projection: MediaProjection,
    private val width: Int,
    private val height: Int,
    private val fps: Int,
    private val bitrate: Int,
    private val onSample: (data: ByteArray, isKeyFrame: Boolean, presentationTimeUs: Long) -> Unit,
    private val onConfig: (sps: ByteArray, pps: ByteArray) -> Unit,
    private val onError: (String) -> Unit,
) {
    private var codec: MediaCodec? = null
    private var inputSurface: Surface? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var thread: HandlerThread? = null
    private var handler: Handler? = null

    val codecName: String
        get() = try {
            codec?.name ?: "unknown"
        } catch (_: Exception) {
            "unknown"
        }

    fun start() {
        if (codec != null) return
        // One long-lived thread for the codec callbacks and the drain loop;
        // stop() quits it, otherwise every start would leak a thread and the
        // MediaCodec would outlive its owner.
        val thread = HandlerThread("airdp-encode").apply { start() }
        this.thread = thread
        val handler = Handler(thread.looper)
        this.handler = handler
        try {
            val format = MediaFormat.createVideoFormat(MIME, width, height).apply {
                setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
                setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
                setInteger(MediaFormat.KEY_FRAME_RATE, fps)
                setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
                setInteger(MediaFormat.KEY_BITRATE_MODE, MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR)
                setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline)
                setInteger(MediaFormat.KEY_LEVEL, MediaCodecInfo.CodecProfileLevel.AVCLevel42)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0)
                    setInteger(MediaFormat.KEY_PRIORITY, 0) // realtime
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    setInteger(MediaFormat.KEY_LATENCY, 0)
                }
            }
            val codec = MediaCodec.createEncoderByType(MIME)
            codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            inputSurface = codec.createInputSurface()
            codec.start()
            this.codec = codec

            // A dedicated VirtualDisplay makes window rotation black-bar-free
            // and lets the OS composite at our target resolution directly.
            virtualDisplay = projection.createVirtualDisplay(
                "airdp-display",
                width,
                height,
                densityDpi(),
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR or
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_PUBLIC,
                inputSurface,
                null,
                handler,
            )
            drainLoop(handler)
            Log.i(TAG, "encoder started ${width}x$height@$fps $bitrate bps")
        } catch (e: Exception) {
            onError("Кодек не запустился: ${e.message}")
            stop()
        }
    }

    private fun drainLoop(handler: Handler) {
        val codec = this.codec ?: return
        val bufferInfo = MediaCodec.BufferInfo()
        handler.post(object : Runnable {
            override fun run() {
                val c = this@ScreenEncoder.codec ?: return
                try {
                    while (true) {
                        val index = c.dequeueOutputBuffer(bufferInfo, DEQUEUE_TIMEOUT_US)
                        if (index == MediaCodec.INFO_TRY_AGAIN_LATER) break
                        if (index == MediaCodec.INFO_OUTPUT_BUFFERS_CHANGED) continue
                        if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) continue
                        if (index >= 0) {
                            // `continue` cannot cross an inline lambda, so the
                            // buffer path is a plain block.
                            val buf = c.getOutputBuffer(index)
                            if (buf != null) {
                                buf.position(bufferInfo.offset)
                                buf.limit(bufferInfo.offset + bufferInfo.size)
                                val bytes = ByteArray(bufferInfo.size)
                                buf.get(bytes)
                                val key = bufferInfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0
                                val isKey = bufferInfo.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0 || key
                                if (key) {
                                    // Extract SPS/PPS out of the config buffer for vcfg.
                                    extractSpsPps(bytes)?.let { (sps, pps) -> onConfig(sps, pps) }
                                } else if (bytes.isNotEmpty()) {
                                    onSample(bytes, isKey, bufferInfo.presentationTimeUs)
                                }
                            }
                            c.releaseOutputBuffer(index, false)
                        }
                    }
                } catch (e: IllegalStateException) {
                    return
                } catch (e: Exception) {
                    onError("Ошибка энкодера: ${e.message}")
                    return
                }
                // Re-arm with a short delay: an immediate re-post turns the
                // drain loop into a spin that costs a full core on mid-range
                // phones, which is exactly the battery we are trying to save.
                if (this@ScreenEncoder.codec === c) handler.postDelayed(this, REARM_MS)
            }
        })
    }

    fun requestKeyframe() {
        try {
            val params = android.os.Bundle().apply {
                putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0)
            }
            codec?.setParameters(params)
        } catch (_: Exception) {
        }
    }

    fun updateBitrate(bps: Int) {
        try {
            val params = android.os.Bundle().apply {
                putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, bps)
            }
            codec?.setParameters(params)
        } catch (_: Exception) {
        }
    }

    fun stop() {
        // Detach the drain loop first: the runnable re-posts itself while
        // `codec` is non-null, so clear it before tearing the codec down.
        val c = codec
        codec = null
        try {
            virtualDisplay?.release()
        } catch (_: Exception) {
        }
        virtualDisplay = null
        try {
            inputSurface?.release()
        } catch (_: Exception) {
        }
        inputSurface = null
        try {
            c?.stop()
        } catch (_: Exception) {
        }
        try {
            c?.release()
        } catch (_: Exception) {
        }
        handler?.removeCallbacksAndMessages(null)
        handler = null
        try {
            thread?.quitSafely()
        } catch (_: Exception) {
        }
        thread = null
    }

    private fun densityDpi(): Int {
        val metrics = android.content.res.Resources.getSystem().displayMetrics
        return metrics.densityDpi
    }

    private fun extractSpsPps(annexb: ByteArray): Pair<ByteArray, ByteArray>? {
        var sps: ByteArray? = null
        var pps: ByteArray? = null
        var i = 0
        var start = -1
        while (i + 3 < annexb.size) {
            if (annexb[i].toInt() == 0 && annexb[i + 1].toInt() == 0 &&
                (annexb[i + 2].toInt() == 1 || (annexb[i + 2].toInt() == 0 && annexb[i + 3].toInt() == 1))
            ) {
                val hdr = if (annexb[i + 2].toInt() == 1) 3 else 4
                if (start >= 0) {
                    val type = annexb[start].toInt() and 0x1f
                    if (type == 7 && sps == null) sps = annexb.copyOfRange(start, i)
                    if (type == 8 && pps == null) pps = annexb.copyOfRange(start, i)
                }
                i += hdr
                start = i
            } else {
                i++
            }
        }
        if (start >= 0 && start < annexb.size) {
            val type = annexb[start].toInt() and 0x1f
            if (type == 7 && sps == null) sps = annexb.copyOfRange(start, annexb.size)
            if (type == 8 && pps == null) pps = annexb.copyOfRange(start, annexb.size)
        }
        return if (sps != null && pps != null) sps!! to pps!! else null
    }

    companion object {
        private const val TAG = "AirScreenEncoder"
        private const val MIME = "video/avc"
        /** 8 ms: drains a full pipeline burst, then yields to the codec. */
        private const val DEQUEUE_TIMEOUT_US = 8_000L
        private const val REARM_MS = 2L
    }
}
