package com.openprod.kaossdj

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import org.json.JSONArray
import org.json.JSONObject

class NativeAudioBridge(
    context: Context,
    private val midiBridge: KaossMidiBridge,
    private val onKeepScreenOn: (Boolean) -> Unit,
    private val onStateChanged: (String) -> Unit
) {
    private val tag = "OpenProdBridge"
    private val handler = Handler(Looper.getMainLooper())
    private var selected: SelectedOutput? = null
    private var chunkFrames = 512
    private var tryExclusive = false
    private var targetLatencyMs = 50
    private var audioActive = false
    private var nativeLoaded = false

    private val deviceMonitor = AudioDeviceMonitor(context) { output ->
        handleOutputChange(output)
    }

    init {
        try {
            System.loadLibrary("openprod_audio")
            nativeLoaded = true
            nativeInit()
        } catch (e: UnsatisfiedLinkError) {
            Log.e(tag, "Failed to load native Oboe library", e)
        }
    }

    fun start() {
        deviceMonitor.start()
    }

    fun stop() {
        deviceMonitor.stop()
        if (nativeLoaded) nativeStop()
    }

    fun release() {
        deviceMonitor.stop()
        if (nativeLoaded) nativeRelease()
    }

    fun pushBinaryPcm(bytes: ByteArray) {
        if (!nativeLoaded || bytes.isEmpty()) return
        nativePushPcmBytes(bytes, bytes.size)
    }

    private fun handleOutputChange(output: SelectedOutput?) {
        selected = output
        if (nativeLoaded) {
            if (output != null && output.channels >= 4) {
                nativeStart(output.deviceId, output.sampleRate, tryExclusive, targetLatencyMs)
                nativeSetActive(audioActive)
            } else {
                nativeStop()
            }
        }
        notifyState()
    }

    @Suppress("unused")
    private fun onNativeStreamError(error: String) {
        Log.w(tag, "Native audio stream error: $error")
        handler.postDelayed({
            handleOutputChange(deviceMonitor.findBest4ChOutput())
        }, 400)
        notifyState()
    }

    fun notifyState() {
        onStateChanged(getStatusJson())
    }

    @JavascriptInterface
    fun isNative(): Boolean = true

    @JavascriptInterface
    fun getOutputChannels(): Int {
        val out = selected ?: return 0
        return if (nativeLoaded && out.channels >= 4) 4 else out.channels
    }

    @JavascriptInterface
    fun getSampleRate(): Int {
        return selected?.sampleRate ?: 48000
    }

    @JavascriptInterface
    fun getStatusJson(): String {
        val base = try {
            if (nativeLoaded) JSONObject(nativeGetStatusJson()) else JSONObject()
        } catch (_: Exception) {
            JSONObject()
        }
        val out = selected
        base.put("connected", out != null && out.channels >= 4)
        base.put("deviceName", out?.name ?: "No 4ch USB audio device")
        base.put("channels", if (out != null && out.channels >= 4) 4 else (out?.channels ?: 0))
        if (!base.has("sampleRate") || base.optInt("sampleRate") <= 0) {
            base.put("sampleRate", out?.sampleRate ?: 48000)
        }
        base.put("chunkFrames", chunkFrames)
        base.put("backend", if (nativeLoaded) "Oboe C++" else "Unavailable")
        base.put("midiInputs", JSONArray(midiBridge.inputNames()))
        base.put("midiOutputs", JSONArray(midiBridge.outputNames()))
        return base.toString()
    }

    @JavascriptInterface
    fun setConfig(json: String) {
        try {
            val obj = JSONObject(json)
            var restart = false
            if (obj.has("chunkFrames")) {
                val c = obj.getInt("chunkFrames")
                if (c in 128..2048) chunkFrames = c
            }
            if (obj.has("exclusive")) {
                val ex = obj.getBoolean("exclusive")
                if (ex != tryExclusive) {
                    tryExclusive = ex
                    restart = true
                }
            }
            if (obj.has("targetLatencyMs")) {
                val lat = obj.getInt("targetLatencyMs")
                if (lat in 20..250 && lat != targetLatencyMs) {
                    targetLatencyMs = lat
                    restart = true
                }
            }
            if (restart) {
                handler.post { handleOutputChange(deviceMonitor.findBest4ChOutput()) }
            } else {
                notifyState()
            }
        } catch (e: Exception) {
            Log.w(tag, "Bad config JSON: $json", e)
        }
    }

    @JavascriptInterface
    fun setNativeAudioActive(on: Boolean) {
        audioActive = on
        if (nativeLoaded) nativeSetActive(on)
    }

    @JavascriptInterface
    fun testTone(pair: Int) {
        if (!nativeLoaded) return
        val out = selected
        if (out != null && out.channels >= 4) {
            nativeTestTone(pair)
        }
    }

    @JavascriptInterface
    fun sendMidi(portName: String, csvBytes: String) {
        if (csvBytes.isBlank()) return
        val parts = csvBytes.split(',')
        val bytes = ByteArray(parts.size)
        for (i in parts.indices) {
            bytes[i] = (parts[i].trim().toIntOrNull() ?: 0).and(0xff).toByte()
        }
        midiBridge.send(portName, bytes)
    }

    @JavascriptInterface
    fun setKeepScreenOn(on: Boolean) {
        handler.post { onKeepScreenOn(on) }
    }

    @JavascriptInterface
    fun pushAudioBase64(b64: String, frames: Int) {
        if (!nativeLoaded || frames <= 0 || b64.isEmpty()) return
        val bytes = Base64.decode(b64, Base64.NO_WRAP)
        nativePushPcmBytes(bytes, bytes.size)
    }

    private external fun nativeInit()
    private external fun nativeStart(deviceId: Int, sampleRate: Int, tryExclusive: Boolean, targetLatencyMs: Int): Boolean
    private external fun nativeStop()
    private external fun nativeSetActive(active: Boolean)
    private external fun nativePushPcmBytes(data: ByteArray, length: Int)
    private external fun nativeTestTone(pair: Int)
    private external fun nativeGetStatusJson(): String
    private external fun nativeRelease()
}
