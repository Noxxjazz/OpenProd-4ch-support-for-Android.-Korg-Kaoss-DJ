package com.openprod.kaossdj

import android.content.Context
import android.content.pm.PackageManager
import android.media.midi.MidiDevice
import android.media.midi.MidiDeviceInfo
import android.media.midi.MidiInputPort
import android.media.midi.MidiManager
import android.media.midi.MidiOutputPort
import android.media.midi.MidiReceiver
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.util.concurrent.ConcurrentHashMap

class KaossMidiBridge(
    private val context: Context,
    private val onMidiMessage: (portName: String, bytes: ByteArray, timestampMs: Long) -> Unit,
    private val onPortsChanged: () -> Unit
) {
    private val tag = "OpenProdMidi"
    private val handler = Handler(Looper.getMainLooper())
    private val midiManager: MidiManager? =
        if (context.packageManager.hasSystemFeature(PackageManager.FEATURE_MIDI)) {
            context.getSystemService(Context.MIDI_SERVICE) as? MidiManager
        } else {
            null
        }

    private data class OpenPort(
        val id: Int,
        val name: String,
        val device: MidiDevice,
        val outputPort: MidiOutputPort?,
        val inputPort: MidiInputPort?
    )

    private val openDevices = ConcurrentHashMap<Int, OpenPort>()
    private var started = false

    private val deviceCallback = object : MidiManager.DeviceCallback() {
        override fun onDeviceAdded(device: MidiDeviceInfo) {
            openDeviceIfNeeded(device)
        }

        override fun onDeviceRemoved(device: MidiDeviceInfo) {
            closeDevice(device.id)
            onPortsChanged()
        }
    }

    fun start() {
        val mm = midiManager ?: return
        if (started) return
        started = true
        mm.registerDeviceCallback(deviceCallback, handler)
        @Suppress("DEPRECATION")
        mm.devices.forEach { openDeviceIfNeeded(it) }
    }

    fun stop() {
        val mm = midiManager ?: return
        if (!started) return
        started = false
        mm.unregisterDeviceCallback(deviceCallback)
        openDevices.keys.toList().forEach { closeDevice(it) }
    }

    fun inputNames(): List<String> = openDevices.values.filter { it.outputPort != null }.map { it.name }.sorted()
    fun outputNames(): List<String> = openDevices.values.filter { it.inputPort != null }.map { it.name }.sorted()

    fun send(portName: String, bytes: ByteArray) {
        if (bytes.isEmpty()) return
        val targets = if (portName.isBlank()) {
            openDevices.values.filter { it.inputPort != null }
        } else {
            openDevices.values.filter { it.inputPort != null && it.name == portName }
        }
        for (target in targets) {
            try {
                target.inputPort?.send(bytes, 0, bytes.size)
            } catch (e: Exception) {
                Log.w(tag, "MIDI send failed to ${target.name}: ${e.message}")
            }
        }
    }

    private fun deviceName(info: MidiDeviceInfo): String {
        val props = info.properties
        val product = props.getString(MidiDeviceInfo.PROPERTY_PRODUCT)
        val name = props.getString(MidiDeviceInfo.PROPERTY_NAME)
        val mfg = props.getString(MidiDeviceInfo.PROPERTY_MANUFACTURER)
        return listOfNotNull(name, product, mfg)
            .firstOrNull { !it.isNullOrBlank() }
            ?: "MIDI Device ${info.id}"
    }

    private fun openDeviceIfNeeded(info: MidiDeviceInfo) {
        val mm = midiManager ?: return
        if (openDevices.containsKey(info.id)) return
        val name = deviceName(info)
        if (info.outputPortCount == 0 && info.inputPortCount == 0) return

        mm.openDevice(info, { device ->
            if (device == null) {
                Log.w(tag, "Failed to open MIDI device: $name")
                return@openDevice
            }
            var outPort: MidiOutputPort? = null
            var inPort: MidiInputPort? = null
            if (info.outputPortCount > 0) {
                outPort = device.openOutputPort(0)
                outPort?.connect(ParsingReceiver(name, onMidiMessage))
            }
            if (info.inputPortCount > 0) {
                inPort = device.openInputPort(0)
            }
            openDevices[info.id] = OpenPort(info.id, name, device, outPort, inPort)
            Log.i(tag, "Opened MIDI device: $name (in=${outPort != null}, out=${inPort != null})")
            onPortsChanged()
        }, handler)
    }

    private fun closeDevice(id: Int) {
        val entry = openDevices.remove(id) ?: return
        try { entry.outputPort?.close() } catch (_: Exception) {}
        try { entry.inputPort?.close() } catch (_: Exception) {}
        try { entry.device.close() } catch (_: Exception) {}
        Log.i(tag, "Closed MIDI device: ${entry.name}")
    }

    private class ParsingReceiver(
        private val portName: String,
        private val onMessage: (String, ByteArray, Long) -> Unit
    ) : MidiReceiver() {
        private var runningStatus = 0
        private var inSysEx = false
        private val sysexBuf = ArrayList<Byte>(32)

        override fun onSend(msg: ByteArray, offset: Int, count: Int, timestamp: Long) {
            val tsMs = if (timestamp > 0) timestamp / 1_000_000L else System.currentTimeMillis()
            var i = offset
            val end = offset + count
            while (i < end) {
                val b = msg[i].toInt() and 0xff
                if (b >= 0xf8) {
                    onMessage(portName, byteArrayOf(b.toByte()), tsMs)
                    i++
                    continue
                }
                if (b == 0xf0) {
                    inSysEx = true
                    sysexBuf.clear()
                    sysexBuf.add(b.toByte())
                    i++
                    continue
                }
                if (inSysEx) {
                    sysexBuf.add(b.toByte())
                    i++
                    if (b == 0xf7) {
                        inSysEx = false
                        onMessage(portName, sysexBuf.toByteArray(), tsMs)
                        sysexBuf.clear()
                    }
                    continue
                }
                val status: Int
                if (b >= 0x80) {
                    status = b
                    if (b < 0xf0) runningStatus = b
                    i++
                } else if (runningStatus >= 0x80) {
                    status = runningStatus
                } else {
                    i++
                    continue
                }
                val need = when (status and 0xf0) {
                    0xc0, 0xd0 -> 1
                    0x80, 0x90, 0xa0, 0xb0, 0xe0 -> 2
                    else -> 0
                }
                if (need == 0) continue
                if (i + need > end) break
                val pkt = ByteArray(1 + need)
                pkt[0] = status.toByte()
                for (k in 0 until need) pkt[1 + k] = msg[i + k]
                i += need
                onMessage(portName, pkt, tsMs)
            }
        }
    }
}
