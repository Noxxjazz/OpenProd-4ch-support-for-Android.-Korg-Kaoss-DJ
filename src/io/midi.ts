// Web MIDI: note input, controller mapping with MIDI learn, button lights, clock in and out, and note output.
import { Controls } from "../core/controls.ts";
import { MidiMap, read, type Binding } from "./midi-map.ts";
import { native } from "../native.ts";

const STORE = "openprod-midi-map";

type PortLike = { id: string; name: string | null };
type OutputLike = PortLike & { send(data: number[] | Uint8Array, timestamp?: number): void };

function stored(): Binding[] {
  try {
    const b: Binding[] = JSON.parse(localStorage.getItem(STORE) ?? "[]");
    // Older versions kept a second copy when a mapping was imported twice, and every button then pressed twice.
    return [...new Map(b.map((x) => [JSON.stringify(x), x])).values()];
  } catch { return []; }
}

export class Midi {
  access: MIDIAccess | null = null;
  map = new MidiMap(stored(), Controls);
  onNote: ((pitch: number, vel: number, on: boolean) => void) | null = null;
  onCC: ((cc: number, value: number) => void) | null = null;
  onRawMessage: ((input: string, data: Uint8Array, at: number) => boolean) | null = null;
  onClock: ((bpm: number) => void) | null = null;
  onTransport: ((msg: "start" | "stop" | "continue") => void) | null = null;
  onChange: (() => void) | null = null;
  clockOutputs = new Set<string>();
  clockIn = false;
  error = "";
  private ticks: number[] = [];
  private lit = new Map<string, boolean>(); // what each controller light was last told
  private sent: { key: string; at: number }[] = [];
  private nativeInputs: PortLike[] = [];
  private nativeOutputs: OutputLike[] = [];
  private nativeWired = false;

  constructor() {
    this.map.onSave = () => {
      try { localStorage.setItem(STORE, JSON.stringify(this.map.bindings)); } catch { /* storage is full; the mapping lasts until the page closes */ }
      this.lit.clear();
      this.onChange?.();
    };
  }

  private syncNativePorts() {
    const s = native.getStatus();
    if (!s) return;
    this.nativeInputs = (s.midiInputs ?? []).map((name) => ({ id: `native-in:${name}`, name }));
    this.nativeOutputs = (s.midiOutputs ?? []).map((name) => ({
      id: `native-out:${name}`,
      name,
      send: (data: number[] | Uint8Array) => native.sendMidi(name, data),
    }));
  }

  async init() {
    if (native.available) {
      if (!this.nativeWired) {
        this.nativeWired = true;
        native.onMidi((port, bytes, at) => this.handleBytes(port, bytes, at));
        let lastMidiKey = "";
        native.onState((s) => {
          const key = JSON.stringify([s.midiInputs ?? [], s.midiOutputs ?? []]);
          if (key === lastMidiKey) return;
          lastMidiKey = key;
          this.syncNativePorts();
          this.lit.clear();
          this.onChange?.();
        });
      }
      this.syncNativePorts();
      this.error = "";
      this.lit.clear();
      this.onChange?.();
      return true;
    }
    if (!navigator.requestMIDIAccess) { this.error = "This browser has no Web MIDI. Chrome, Edge, Opera, Firefox and Android work."; return false; }
    try {
      this.access = await navigator.requestMIDIAccess({ sysex: false });
    } catch (e) {
      this.error = `MIDI access was refused (${e instanceof Error ? e.message : e})`;
      return false;
    }
    this.error = "";
    const wire = () => {
      for (const input of this.inputs) if ("onmidimessage" in input) (input as MIDIInput).onmidimessage = (e) => this.message(input as MIDIInput, e);
      this.lit.clear();
      this.onChange?.();
    };
    this.access.onstatechange = wire;
    wire();
    return true;
  }

  get inputs(): PortLike[] { return this.access ? [...this.access.inputs.values()] : this.nativeInputs; }
  get outputs(): OutputLike[] { return this.access ? [...this.access.outputs.values()] : this.nativeOutputs; }

  sendRaw(portName: string, data: number[] | Uint8Array) {
    const out = this.outputs.find((o) => o.name === portName || o.id === portName);
    out?.send(data);
  }

  private message(input: MIDIInput, e: MIDIMessageEvent) {
    const d = e.data;
    if (!d?.length) return;
    this.handleBytes(input.name ?? input.id, d, e.timeStamp);
  }

  private handleBytes(name: string, d: Uint8Array, at: number) {
    if (!d?.length) return;
    if (d[0] === 0xf8) return this.clockTick(at);
    // DJ mixers have their own start and stop buttons. They only run the studio when it follows the clock.
    if (d[0] >= 0xf0) { if (this.clockIn) this.onTransport?.(d[0] === 0xfa ? "start" : d[0] === 0xfb ? "continue" : "stop"); return; }
    if (this.echo(`${name}/${d.join()}`, at)) return;
    if (this.onRawMessage?.(name, d, at)) return;
    const m = read(name, d, at);
    if (!m || this.map.handle(m)) return;
    if (m.type === 0x90) this.onNote?.(m.data1, m.value / 127, m.value > 0);
    else if (m.type === 0xb0) this.onCC?.(m.data1, m.value / 127);
  }

  // ---------- lights ----------
  // Controllers light a button when they get its own message back: 127 for on, 0 for off.
  light(states: Record<string, boolean>) {
    if (!this.outputs.length) return;
    for (const b of this.map.bindings) {
      const on = states[b.control];
      if (on === undefined || b.mode !== "button") continue;
      for (const o of this.outputs) {
        // A mapping file fits any device, so it lights the outputs that have an input of the same name.
        if (b.input === "*" ? !this.inputs.some((i) => i.name === o.name) : o.name !== b.input) continue;
        const key = `${o.id}/${b.status}/${b.data1}`;
        if (this.lit.get(key) === on) continue;
        this.lit.set(key, on);
        const msg = [b.status, b.data1, on ? 127 : 0];
        this.sent.push({ key: `${o.name}/${msg.join()}`, at: performance.now() });
        o.send(msg);
      }
    }
  }

  // A virtual port hands our own light message straight back. It must not press the button again.
  private echo(key: string, at: number) {
    this.sent = this.sent.filter((s) => at - s.at < 30);
    const i = this.sent.findIndex((s) => s.key === key);
    if (i >= 0) this.sent.splice(i, 1);
    return i >= 0;
  }

  // ---------- clock and notes out ----------
  private clockTick(t: number) {
    if (!this.clockIn) return;
    this.ticks.push(t);
    if (this.ticks.length > 96) this.ticks.shift();
    if (this.ticks.length >= 48 && this.ticks.length % 24 === 0) {
      const span = this.ticks[this.ticks.length - 1] - this.ticks[0];
      const bpm = (60000 / (span / (this.ticks.length - 1))) / 24;
      this.onClock?.(Math.round(bpm * 10) / 10);
    }
  }

  // Convert an AudioContext time to a performance.now() timestamp for scheduled sends.
  private stamp(ctx: BaseAudioContext, time: number) {
    const ac = ctx as AudioContext;
    const ts = ac.getOutputTimestamp?.();
    const ctxNow = ts?.contextTime ?? ctx.currentTime, perfNow = ts?.performanceTime ?? performance.now();
    return perfNow + (time - ctxNow) * 1000;
  }

  noteOut(ctx: BaseAudioContext, port: string, ch: number, pitch: number, vel: number, time: number, dur: number) {
    const out = this.outputs.find((o) => o.name === port || o.id === port) ?? this.outputs[0];
    if (!out) return;
    const at = this.stamp(ctx, time);
    const c = (ch - 1) & 15;
    out.send([0x90 | c, pitch & 127, Math.max(1, Math.round(vel * 127))], at);
    out.send([0x80 | c, pitch & 127, 0], at + dur * 1000);
  }

  clockOut(ctx: BaseAudioContext, time: number) {
    if (!this.clockOutputs.size) return;
    const at = this.stamp(ctx, time);
    for (const o of this.outputs) if (this.clockOutputs.has(o.id)) o.send([0xf8], at);
  }

  transportOut(msg: "start" | "stop") {
    for (const o of this.outputs) if (this.clockOutputs.has(o.id)) o.send([msg === "start" ? 0xfa : 0xfc]);
  }
}

// Older Mixxx mappings name the EQ bands this way.
const RENAMED: Record<string, number> = { filterLow: 1, filterMid: 2, filterHigh: 3 };

// Import the plain (non-script) controls of a Mixxx .midi.xml mapping.
export function importMixxxMapping(xml: string): { bindings: Binding[]; skipped: number; name: string } {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const name = doc.querySelector("info > name")?.textContent?.trim() ?? "Mixxx mapping";
  const bindings: Binding[] = [];
  let skipped = 0;
  for (const c of Array.from(doc.querySelectorAll("controls > control"))) {
    const text = (tag: string) => c.querySelector(tag)?.textContent?.trim() ?? "";
    const group = text("group"), key = text("key"), status = Number(text("status") || NaN), bend = (status & 0xf0) === 0xe0, data1 = bend ? 0 : Number(text("midino") || NaN);
    const opts = c.querySelector("options"), has = (tag: string) => !!opts?.querySelector(tag);
    if (!group || !key || isNaN(status) || isNaN(data1) || has("script-binding") || key.includes(".")) { skipped++; continue; }
    const note = (status & 0xf0) === 0x90 || (status & 0xf0) === 0x80, band = RENAMED[key];
    const b: Binding = { input: "*", status: note ? 0x90 | (status & 15) : status, data1,
      control: band ? `[EqualizerRack1_${group}_Effect1].parameter${band}` : `${group}.${key}`,
      mode: has("selectknob") || has("diff") ? "rel" : has("rot64") || has("rot64inv") || has("rot64fast") ? "rel64" : has("switch") ? "switch" : note || has("button") ? "button" : "abs" };
    if (has("invert") || has("rot64inv")) b.invert = true;
    // Files list a press and its release, or the two halves of a fine fader, as separate controls. Here they are one.
    const twin = bindings.find((x) => x.control === b.control && x.status === b.status && (x.data1 === b.data1 || (has("fourteen-bit-lsb") && x.data1 === b.data1 - 32)));
    if (!twin) bindings.push(b);
    else if (twin.data1 !== b.data1) twin.lsb = b.data1;
  }
  return { bindings, skipped, name };
}
