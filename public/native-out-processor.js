// 4-channel interleaved capture sink for the Android Oboe WebView bridge.
// Receives up to 4 discrete input channels (0-1 Master L/R, 2-3 Cue/Headphones L/R),
// interleaves them into Float32Array chunks, and posts transferable ArrayBuffers to the main thread.

class NativeOutProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunkFrames = 512;
    this.active = false;
    this.offset = 0;
    this.pool = [];
    this.buf = new Float32Array(this.chunkFrames * 4);
    this.port.onmessage = (e) => {
      const m = e.data;
      if (!m) return;
      if (m.type === "active") this.active = !!m.on;
      else if (m.type === "chunk" && m.frames >= 128 && m.frames <= 2048) {
        this.chunkFrames = m.frames | 0;
        this.offset = 0;
        this.pool.length = 0;
        this.buf = new Float32Array(this.chunkFrames * 4);
      } else if (m.type === "recycle" && m.buffer instanceof ArrayBuffer) {
        if (m.buffer.byteLength === this.chunkFrames * 16 && this.pool.length < 16) {
          this.pool.push(new Float32Array(m.buffer));
        }
      }
    };
  }

  process(inputs, outputs) {
    // Always output silence so connecting to ctx.destination keeps the audio graph running without duplicating sound.
    const out = outputs[0];
    if (out) {
      for (let c = 0; c < out.length; c++) out[c].fill(0);
    }
    if (!this.active) return true;
    const inp = inputs[0];
    if (!inp || !inp.length) return true;
    const n = inp[0].length;
    const c0 = inp[0];
    const c1 = inp[1] || c0;
    const c2 = inp[2];
    const c3 = inp[3] || c2;

    let i = 0;
    while (i < n) {
      const remain = this.chunkFrames - this.offset;
      const take = Math.min(remain, n - i);
      const dst = this.buf;
      let o = this.offset * 4;
      for (let k = 0; k < take; k++) {
        const idx = i + k;
        dst[o++] = c0 ? c0[idx] : 0;
        dst[o++] = c1 ? c1[idx] : 0;
        dst[o++] = c2 ? c2[idx] : 0;
        dst[o++] = c3 ? c3[idx] : 0;
      }
      this.offset += take;
      i += take;
      if (this.offset >= this.chunkFrames) {
        const send = dst;
        this.port.postMessage({ buffer: send.buffer, frames: this.chunkFrames }, [send.buffer]);
        this.buf = this.pool.pop() || new Float32Array(this.chunkFrames * 4);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("native-out-processor", NativeOutProcessor);
