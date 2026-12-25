package com.openprod.kaossdj

import android.content.Context
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Handler
import android.os.Looper

data class SelectedOutput(
    val deviceId: Int,
    val name: String,
    val channels: Int,
    val sampleRate: Int,
    val isUsb: Boolean
)

class AudioDeviceMonitor(
    context: Context,
    private val onChanged: (SelectedOutput?) -> Unit
) {
    private val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private val handler = Handler(Looper.getMainLooper())
    private var registered = false

    private val callback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) {
            onChanged(findBest4ChOutput())
        }

        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) {
            onChanged(findBest4ChOutput())
        }
    }

    fun start() {
        if (registered) return
        registered = true
        audioManager.registerAudioDeviceCallback(callback, handler)
        onChanged(findBest4ChOutput())
    }

    fun stop() {
        if (!registered) return
        registered = false
        audioManager.unregisterAudioDeviceCallback(callback)
    }

    fun findBest4ChOutput(): SelectedOutput? {
        val devices = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        val candidates = devices.mapNotNull { info ->
            val isUsb = info.type == AudioDeviceInfo.TYPE_USB_DEVICE ||
                info.type == AudioDeviceInfo.TYPE_USB_HEADSET
            if (!isUsb) return@mapNotNull null

            val chCounts = info.channelCounts
            val maxCh = when {
                chCounts.contains(4) -> 4
                chCounts.isNotEmpty() -> chCounts.maxOrNull() ?: 2
                else -> 2
            }
            val rates = info.sampleRates
            val preferredSr = when {
                rates.contains(48000) -> 48000
                rates.isNotEmpty() -> rates.maxOrNull() ?: 48000
                else -> 48000
            }
            val name = info.productName?.toString()?.takeIf { it.isNotBlank() } ?: "USB Audio (${info.id})"
            SelectedOutput(
                deviceId = info.id,
                name = name,
                channels = maxCh,
                sampleRate = preferredSr,
                isUsb = true
            )
        }

        // Prefer a 4+ channel Korg KAOSS device, then any 4+ channel USB interface, then any USB output.
        return candidates.firstOrNull { it.channels >= 4 && it.name.contains("KAOSS", ignoreCase = true) }
            ?: candidates.firstOrNull { it.channels >= 4 }
            ?: candidates.firstOrNull()
    }
}
