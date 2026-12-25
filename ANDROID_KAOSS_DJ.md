# OpenProd Android (4-Channel USB Audio + Korg KAOSS DJ)

This fork extends [OpenProd](https://github.com/torinvdb/OpenProd) with an Android wrapper (`android/`) so DJ decks run with **4-channel USB audio output** (Master + Headphones cue) and full **Korg KAOSS DJ** MIDI controller support on Android phones and tablets.

## Why a native Android wrapper?

Chrome's Web Audio API on Android clamps USB audio output streams to stereo (2 channels). However, Android's native audio stack (AAudio / OpenSL ES via [Oboe](https://github.com/google/oboe)) exposes all 4 hardware channels (`48000 Hz`, Master Ch 1-2, Headphones Ch 3-4) directly without needing a custom `libusb` driver.

Verified with OboeTester on hardware:
- `HW: #ch=4, SR=48000, format=I24`
- Output channels `0, 1, 2, 3` active, `xRun# = 0`

## What this fork adds

### 1. 4-channel Oboe audio engine (`android/app/src/main/cpp/`)
- OpenProd's existing multichannel router (`src/io/output.ts`) already separates Master (`ch:0`, Ch 1-2) and Headphones (`ch:2`, Ch 3-4) into a discrete 4-channel `ChannelMergerNode`.
- `public/native-out-processor.js` interleaves all 4 discrete channels into `Float32Array` chunks (default `512` frames, selectable `128-1024`) and sends raw binary `ArrayBuffer` payloads over `WebViewCompat.addWebMessageListener` (`TYPE_ARRAY_BUFFER`, with Base64 fallback for older WebViews).
- `OboeAudioEngine.cpp` feeds a lock-free SPSC ring buffer (32,768 frames capacity, ~50 ms default prefill, consumer-side drift trimming) into a 4-channel `48000 Hz` `Float` `LowLatency` Oboe stream with automatic `Exclusive -> Shared` fallback.
- `AudioDeviceMonitor.kt` auto-detects connected 4+ channel USB audio interfaces (preferring names containing `KAOSS`).
- `src/ui/djOutputs.ts` automatically routes Headphones to **Channels 3 and 4** (`ch:2`) when a 4-channel USB interface is connected, and adds a live **Android USB Audio** status panel inside **Headphones and outputs**:
  - Device name, channel count, sample rate
  - Audio API (`AAudio` / `OpenSLES`), sharing mode, burst, buffer size, latency, xRuns, ring fill
  - Bridge chunk selector (`128` / `256` / `512` / `1024` frames)
  - `Exclusive` / `Shared` toggle
  - Native test-beep buttons for **Ch 1-2 (Master)** and **Ch 3-4 (Headphones)**

### 2. Android `MidiManager` bridge & Korg KAOSS DJ mapping
- `KaossMidiBridge.kt` bridges Android's `MidiManager` bidirectionally into `src/io/midi.ts`, including running-status and SysEx parsing.
- `src/dj/kaoss.ts` (MIT, written cleanly from the controller's MIDI protocol) implements:
  - Korg init SysEx (`F0 42 40 00 01 28 00 1F 70 01 F7`) and LED feedback (knob LEDs, Play, Cue, Sync, PFL, Loop, Hot Cues 1-3)
  - Transport: Play, Cue (CDJ hold preview), Sync (`Shift + Sync` = Master), PFL
  - Mixer: Channel faders, Pitch faders, Filter (mapped on the Gain knob, CC `0x1A`), 3-band EQ, Crossfader, Headphone mix & level
  - Performance: Hot Cues 1-3 (`Shift` to clear), Loop toggle/halve/double/in/out/reloop, Sampler pads 1-4
  - Jog wheel: touch/scratch mode, pitch bend when playing, seek when paused, nudge `-`/`+`, track seek strip
  - Kaoss FX touchpad: X/Y filter & wet/dry amount, FX toggle & FX select knob, `Shift` + touchpad filters
  - Library: browse encoder and Load A / Load B

### 3. Smartphone 21:9 landscape layout
- `src/mobile-dj.css` adds a compact landscape layout (`@media (max-height: 540px) and (orientation: landscape)`):
  - Single slim `40px` top bar and `42px` left icon-only rail
  - Side-by-side `Deck A | Mixer | Deck B` sized for modern ~21:9 phones (e.g. `844x390` / `915x412`)
  - Dual `34px` waveforms, `72px` jog wheels, visible pitch faders, compact hot cues/loops, scaled mixer knobs
  - Scrollable FX, Library, and Sampler below with `main` scroll position preserved across re-renders
  - 5-column compact welcome screen so **DJ** is immediately reachable
- `MainActivity.kt` uses `WebViewAssetLoader` (`https://appassets.androidplatform.net/assets/www/index.html`) for AudioWorklet/Worker/IndexedDB support, landscape lock, `FLAG_KEEP_SCREEN_ON`, `LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES` safe-area support, and multi-file audio import via `ACTION_OPEN_DOCUMENT`.

## Key changed and added files

| Path | Purpose |
| --- | --- |
| `src/native.ts` | Typed JS bridge for native audio, MIDI, and telemetry (`onState` vs `onTelemetry`) |
| `public/native-out-processor.js` | 4-channel interleaved `AudioWorkletProcessor` capture sink |
| `src/io/output.ts` | Routes discrete 4-channel merger output to the native sink when active |
| `src/io/midi.ts` | Adds native `MidiManager` port support and `onRawMessage` hook |
| `src/dj/kaoss.ts` | Korg KAOSS DJ MIDI handler, init SysEx, and LED feedback |
| `src/ui/app.ts` | Boots `AudioContext` at native sample rate and wires the 4ch worklet sink |
| `src/ui/dj.ts` | Connects `KaossController` to decks, library, and LED updates |
| `src/ui/djOutputs.ts` | Auto-selects `ch:2` headphones and renders the Android USB Audio panel |
| `src/mobile-dj.css` | Compact 21:9 smartphone landscape UI |
| `src/main.ts` | Imports `mobile-dj.css` and preserves `main` / `.view-dj` scroll positions |
| `test/kaoss.test.mjs` | Unit tests for `KaossController` |
| `android/` | Android Gradle project (Kotlin + C++ Oboe 1.9.3 + `WebViewAssetLoader`) |

## Build from source

Requirements: Node.js >= 20, JDK 17, Android SDK (`platforms;android-36`, `build-tools;34.0.0`, NDK 27, CMake 3.22.1; AGP downloads NDK/CMake automatically when licenses are accepted).

```powershell
# 1. Build the OpenProd web bundle
npm install
npm test
npm run build

# 2. Build the Android debug APK (syncs ../dist into app/src/main/assets/www automatically)
cd android
$env:JAVA_HOME = "C:\jdk17"
.\gradlew.bat assembleDebug
```

The APK is output to:
`android/app/build/outputs/apk/debug/app-debug.apk`

*(Desktop/browser builds remain unaffected: all native hooks are no-ops outside the Android WebView.)*

## Hardware test checklist

1. Install the APK on your Android device and connect the Korg KAOSS DJ via USB OTG.
2. Open **DJ → Headphones and outputs**.
3. Verify the Korg KAOSS DJ appears at `4 ch @ 48000 Hz` along with its MIDI input/output ports.
4. Tap **Native beep Ch 1-2 (Master)** and **Native beep Ch 3-4 (Headphones)** to confirm discrete 4-channel routing.
5. Check `api`, `sharingMode`, `latency`, `xRuns`, and `ringFill`. Adjust **Bridge chunk** or toggle **Exclusive mode** if needed.
6. Import local audio tracks and verify pitch fader polarity, jog wheel scratch direction/sensitivity, FX touchpad X/Y, and LED feedback.

## License

Same as upstream OpenProd: MIT. The Korg KAOSS DJ handler is written from the hardware MIDI protocol specification without copying GPL/AGPL code.
