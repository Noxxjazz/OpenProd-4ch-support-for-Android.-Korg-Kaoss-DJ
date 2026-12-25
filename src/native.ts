// Bridge to the optional Android WebView wrapper (native 4-channel Oboe audio and MidiManager).
// In a normal browser or Electron, every call here is a no-op.

export type NativeAudioStatus = {
  connected: boolean;
  running: boolean;
  deviceId: number;
  deviceName: string;
  channels: number;
  sampleRate: number;
  requestedSampleRate: number;
  api: string;
  sharingMode: string;
  performanceMode: string;
  framesPerBurst: number;
  bufferSizeFrames: number;
  ringFillFrames: number;
  ringCapacityFrames: number;
  xRuns: number;
  latencyMs: number;
  chunkFrames: number;
  midiInputs: string[];
  midiOutputs: string[];
  backend: string;
  lastError: string;
};

export type NativeBridgeApi = {
  isNative(): boolean;
  getOutputChannels(): number;
  getSampleRate(): number;
  getStatusJson(): string;
  setConfig(json: string): void;
  testTone(pair: number): void;
  sendMidi(portName: string, csvBytes: string): void;
  setKeepScreenOn(on: boolean): void;
  pushAudioBase64(b64: string, frames: number): void;
  openAudioSettings?(): void;
  setNativeAudioActive?(on: boolean): void;
};

type AudioPort = {
  postMessage(data: ArrayBuffer | string): void;
};

type NativeWindow = Window & {
  OpenProdNative?: NativeBridgeApi;
  OpenProdAudioPort?: AudioPort;
  __openprodNativeMidi?: (portName: string, bytes: number[], timestampMs: number) => void;
  __openprodNativeState?: (json: string) => void;
};

const win = (): NativeWindow | undefined => (typeof window === "undefined" ? undefined : (window as NativeWindow));

const listeners = new Set<(status: NativeAudioStatus) => void>();
const telemetryListeners = new Set<(status: NativeAudioStatus) => void>();
const midiListeners = new Set<(portName: string, bytes: Uint8Array, timestampMs: number) => void>();
let lastStatus: NativeAudioStatus | null = null;
let lastTopologyKey = "";
let wired = false;

function topologyKey(s: NativeAudioStatus): string {
  return JSON.stringify([
    s.connected,
    s.deviceId,
    s.channels,
    s.sampleRate,
    s.chunkFrames,
    s.midiInputs ?? [],
    s.midiOutputs ?? [],
  ]);
}

function ensureCallbacks() {
  const w = win();
  if (!w || wired) return;
  wired = true;
  w.__openprodNativeMidi = (portName: string, bytes: number[], timestampMs: number) => {
    const arr = new Uint8Array(bytes);
    for (const f of midiListeners) f(portName, arr, timestampMs || performance.now());
  };
  w.__openprodNativeState = (json: string) => {
    try {
      const next = JSON.parse(json) as NativeAudioStatus;
      lastStatus = next;
      // Always notify lightweight telemetry listeners (e.g. open audio status dialog).
      for (const f of telemetryListeners) f(next);
      // Only trigger structural re-routes / re-renders when devices or config actually change.
      const key = topologyKey(next);
      if (key !== lastTopologyKey) {
        lastTopologyKey = key;
        for (const f of listeners) f(next);
      }
    } catch { /* ignore malformed status */ }
  };
}

function bytesToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export const native = {
  get api(): NativeBridgeApi | undefined {
    const a = win()?.OpenProdNative;
    if (a) ensureCallbacks();
    return a;
  },
  get available(): boolean {
    return !!this.api;
  },
  get channels(): number {
    const a = this.api;
    if (!a) return 0;
    try { return Math.max(0, a.getOutputChannels() | 0); } catch { return 0; }
  },
  get sampleRate(): number {
    const a = this.api;
    if (!a) return 48000;
    try { return a.getSampleRate() || 48000; } catch { return 48000; }
  },
  get active4Ch(): boolean {
    return this.channels >= 4;
  },
  getStatus(): NativeAudioStatus | null {
    const a = this.api;
    if (!a) return null;
    try {
      lastStatus = JSON.parse(a.getStatusJson()) as NativeAudioStatus;
      return lastStatus;
    } catch {
      return lastStatus;
    }
  },
  setConfig(cfg: { chunkFrames?: number; exclusive?: boolean; targetLatencyMs?: number; forceDeviceId?: number }) {
    this.api?.setConfig(JSON.stringify(cfg));
  },
  testTone(pair: 0 | 1) {
    this.api?.testTone(pair);
  },
  setActive(on: boolean) {
    this.api?.setNativeAudioActive?.(on);
  },
  setKeepScreenOn(on: boolean) {
    this.api?.setKeepScreenOn(on);
  },
  sendMidi(portName: string, data: ArrayLike<number>) {
    const a = this.api;
    if (!a) return;
    let csv = "";
    for (let i = 0; i < data.length; i++) {
      if (i) csv += ",";
      csv += String(data[i] & 0xff);
    }
    a.sendMidi(portName, csv);
  },
  pushAudio(buf: ArrayBuffer, frames: number) {
    const w = win();
    if (!w) return;
    const port = w.OpenProdAudioPort;
    if (port) {
      port.postMessage(buf);
      return;
    }
    const a = w.OpenProdNative;
    if (a) a.pushAudioBase64(bytesToBase64(buf), frames);
  },
  onState(f: (s: NativeAudioStatus) => void) {
    ensureCallbacks();
    listeners.add(f);
    return () => { listeners.delete(f); };
  },
  onTelemetry(f: (s: NativeAudioStatus) => void) {
    ensureCallbacks();
    telemetryListeners.add(f);
    return () => { telemetryListeners.delete(f); };
  },
  onMidi(f: (portName: string, bytes: Uint8Array, timestampMs: number) => void) {
    ensureCallbacks();
    midiListeners.add(f);
    return () => { midiListeners.delete(f); };
  },
};
