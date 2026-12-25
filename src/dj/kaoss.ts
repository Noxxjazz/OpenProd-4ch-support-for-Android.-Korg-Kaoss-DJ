// Hardware MIDI handler for the Korg KAOSS DJ controller.
// Written cleanly from the controller's documented MIDI protocol (MIT license).
// Covers transport, mixer, EQs, hot cues, loops, jog wheel scratch/bend, FX touchpad,
// library browse/load, sampler pads, init SysEx, and button/knob LED feedback.

import type { Deck, DeckFx } from "./deck.ts";
import type { DjTrack } from "./library.ts";
import { Controls } from "../core/controls.ts";

export type KaossHost = {
  decks(): Deck[];
  tracks(): DjTrack[];
  loadTrack(track: DjTrack, deckIndex: number): void;
  togglePlay(d: Deck): void;
  toggleSync(d: Deck): void;
  setMaster(index: number): void;
  toggleCue(d: Deck): void;
  setFilter(index: number, value: number): void;
  refresh(): void;
  notify(msg: string): void;
  send(portName: string, data: number[]): void;
  outputs(): { name: string | null }[];
};

const KAOSS_INIT_SYSEX = [0xf0, 0x42, 0x40, 0x00, 0x01, 0x28, 0x00, 0x1f, 0x70, 0x01, 0xf7];
const FX_LIST: DeckFx[] = ["echo", "reverb", "flanger", "phaser", "gate", "crush"];
const MAIN_KNOB_LEDS = [0x14, 0x15, 0x16];
const DECK_KNOB_LEDS = [0x1a, 0x1b, 0x1c, 0x1d];

const isKaossName = (name: string | null | undefined) => !!name && /kaoss/i.test(name);
const signed7 = (v: number) => (v < 64 ? v : v - 128);

export class KaossController {
  private shift = [false, false];
  private scratchMode = [true, true];
  private touching = [false, false];
  private scratchTimers = [0, 0];
  private bendTimers = [0, 0];
  private fxArmed = [false, false];
  private fxTouching = [false, false];
  private loopIn: [number | null, number | null] = [null, null];
  private browseIdx = 0;
  private initializedPorts = new Set<string>();
  private ledCache = new Map<string, number>();
  private host: KaossHost;

  constructor(host: KaossHost) { this.host = host; }

  syncOutputs() {
    for (const o of this.host.outputs()) {
      const name = o.name;
      if (!name || !isKaossName(name) || this.initializedPorts.has(name)) continue;
      this.initializedPorts.add(name);
      this.ledCache.clear();
      this.host.send(name, KAOSS_INIT_SYSEX);
      for (const cc of MAIN_KNOB_LEDS) this.host.send(name, [0xb6, cc, 0x7f]);
      for (const st of [0xb7, 0xb8]) {
        for (const cc of DECK_KNOB_LEDS) this.host.send(name, [st, cc, 0x7f]);
      }
      this.updateLeds();
    }
    // Clean up disconnected ports so re-plugging re-sends initialization.
    const live = new Set(this.host.outputs().map((o) => o.name).filter((n): n is string => !!n));
    for (const p of [...this.initializedPorts]) if (!live.has(p)) this.initializedPorts.delete(p);
  }

  private setLed(port: string, status: number, note: number, on: boolean) {
    const val = on ? 0x7f : 0x00;
    const key = `${port}/${status}/${note}`;
    if (this.ledCache.get(key) === val) return;
    this.ledCache.set(key, val);
    this.host.send(port, [status, note, val]);
  }

  updateLeds() {
    const decks = this.host.decks();
    for (const o of this.host.outputs()) {
      const name = o.name;
      if (!name || !isKaossName(name)) continue;
      for (let i = 0; i < 2; i++) {
        const d = decks[i];
        if (!d) continue;
        const st = 0x97 + i;
        this.setLed(name, st, 0x1b, d.playing);
        this.setLed(name, st, 0x1e, d.playing || Math.abs(d.posNow() - d.cuePoint) < 0.05);
        this.setLed(name, st, 0x1d, d.syncLock);
        this.setLed(name, st, 0x19, d.cue);
        this.setLed(name, st, 0x10, !!d.loop);
        this.setLed(name, st, 0x12, !!d.track?.cues.some((c) => c.n === 0));
        this.setLed(name, st, 0x13, !!d.track?.cues.some((c) => c.n === 1));
        this.setLed(name, st, 0x14, !!d.track?.cues.some((c) => c.n === 2));
      }
    }
  }

  handle(inputName: string, data: Uint8Array): boolean {
    if (!isKaossName(inputName) || data.length < 2) return false;
    this.syncOutputs();

    const status = data[0];
    const type = status & 0xf0;
    const ch = status & 0x0f; // Korg uses ch 6 (global), 7 (Deck A), 8 (Deck B)
    const d1 = data[1];
    const d2 = data.length > 2 ? data[2] : 0;

    if (ch === 6) return this.handleGlobal(type, d1, d2);
    if (ch === 7 || ch === 8) return this.handleDeck(ch - 7, type, d1, d2);
    return false;
  }

  private handleGlobal(type: number, d1: number, d2: number): boolean {
    const decks = this.host.decks();
    if (type === 0xb0) {
      switch (d1) {
        case 0x17: // Crossfader
          Controls.set("[Master].crossfader", d2 / 127);
          return true;
        case 0x14: // Headphone level
          Controls.set("[Master].headGain", d2 / 127);
          return true;
        case 0x15: // Headphone mix
          Controls.set("[Master].headMix", d2 / 127);
          return true;
        case 0x1e: { // Browse encoder
          const tracks = this.host.tracks();
          if (!tracks.length) return true;
          const step = d2 > 63 ? -1 : 1;
          this.browseIdx = (this.browseIdx + step + tracks.length) % tracks.length;
          const t = tracks[this.browseIdx];
          this.host.notify(`Browse: ${t.title}${t.artist ? ` - ${t.artist}` : ""} (${t.bpm.toFixed(1)} BPM)`);
          return true;
        }
        case 0x1f: { // FX select knob
          const dir = d2 > 63 ? -1 : 1;
          const targets = decks.slice(0, 2).filter((_, i) => this.fxArmed[i] || this.shift[i]);
          const list = targets.length ? targets : decks.slice(0, 2);
          for (const d of list) {
            const idx = (FX_LIST.indexOf(d.fx) + dir + FX_LIST.length) % FX_LIST.length;
            d.setFx({ type: FX_LIST[idx] });
          }
          if (list[0]) this.host.notify(`FX: ${list[0].fx}`);
          this.host.refresh();
          return true;
        }
        case 0x11: // Shift + Touchpad Y -> Deck A filter
          this.host.setFilter(0, (d2 / 127) * 2 - 1);
          return true;
        case 0x12: // Shift + Touchpad X -> Deck B filter
          this.host.setFilter(1, (d2 / 127) * 2 - 1);
          return true;
      }
    }
    if (type === 0x90 || type === 0x80) {
      const pressed = type === 0x90 && d2 > 0;
      if (!pressed) return true;
      if (d1 >= 0x4a && d1 <= 0x4d) {
        const pad = d1 - 0x4a + 1;
        Controls.set(`[Sampler${pad}].start_play`, 1);
        return true;
      }
      if (d1 === 0x0b) {
        this.host.notify("Tap BPM");
        return true;
      }
    }
    return false;
  }

  private handleDeck(i: number, type: number, d1: number, d2: number): boolean {
    const decks = this.host.decks();
    const d = decks[i];
    if (!d) return false;
    const g = `[Channel${i + 1}]`;
    const eqG = `[EqualizerRack1_[Channel${i + 1}]_Effect1]`;

    if (type === 0x90 || type === 0x80) {
      const on = type === 0x90 && d2 > 0;
      switch (d1) {
        case 0x1a: // Shift
          this.shift[i] = on;
          return true;
        case 0x1e: // CUE (hold preview / jump back)
          if (on) d.cueDown(); else d.cueUp();
          this.host.refresh();
          return true;
        case 0x1f: // Jog wheel touch
          this.touching[i] = on;
          if (on && (this.scratchMode[i] || !d.playing)) {
            clearTimeout(this.scratchTimers[i]);
            d.scratch(0);
          } else if (!on) {
            clearTimeout(this.scratchTimers[i]);
            d.scratch(null);
          }
          return true;
        case 0x15: // Pitch bend -
          d.bend(on ? -0.04 : 0);
          return true;
        case 0x17: // Pitch bend +
          d.bend(on ? 0.04 : 0);
          return true;
        case 0x18: // FX toggle button
          this.fxArmed[i] = on;
          d.setFx({ on, amount: on ? (d.fxAmount || 0.5) : d.fxAmount });
          this.host.refresh();
          return true;
        case 0x20: // FX touchpad touch / release
          this.fxTouching[i] = on;
          if (!on) {
            d.setFx({ on: false, amount: 0 });
            this.host.refresh();
          }
          return true;
        case 0x16: // Scratch mode toggle
          this.scratchMode[i] = on;
          return true;
      }

      if (!on) return true; // remaining buttons act on press

      switch (d1) {
        case 0x1b: // Play / pause
          this.host.togglePlay(d);
          return true;
        case 0x1d: // Sync (Shift+Sync = Master)
          if (this.shift[i]) this.host.setMaster(i);
          else this.host.toggleSync(d);
          return true;
        case 0x19: // Headphones PFL
          this.host.toggleCue(d);
          return true;
        case 0x0e: { // Load selected track
          const tracks = this.host.tracks();
          const t = tracks[this.browseIdx];
          if (t) {
            this.host.loadTrack(t, i);
            this.host.notify(`Loaded ${t.title} to Deck ${i === 0 ? "A" : "B"}`);
          } else {
            this.host.notify("No tracks in library yet");
          }
          return true;
        }
        case 0x12: case 0x13: case 0x14: // Hot cues 1-3
          d.hotcue(d1 - 0x12);
          return true;
        case 0x2b: case 0x2c: case 0x2d: // Clear hot cues 1-3 (shift)
          d.hotcue(d1 - 0x2b, true);
          return true;
        case 0x10: // Loop toggle (4 beat)
          d.beatloop(d.loop ? null : 4);
          return true;
        case 0x0f: // Loop halve
          if (d.loop) {
            const beats = Math.max(0.25, Math.round(((d.loop[1] - d.loop[0]) / d.beatLen) * 2) / 4);
            d.beatloop(beats);
          } else {
            d.beatloop(2);
          }
          return true;
        case 0x11: // Loop double
          if (d.loop) {
            const beats = Math.min(32, Math.round(((d.loop[1] - d.loop[0]) / d.beatLen) * 2));
            d.beatloop(beats);
          } else {
            d.beatloop(8);
          }
          return true;
        case 0x28: // Loop in
          this.loopIn[i] = d.snap(d.posNow());
          this.host.notify(`Deck ${i === 0 ? "A" : "B"} loop in`);
          return true;
        case 0x2a: { // Loop out
          const a = this.loopIn[i];
          const b = d.snap(d.posNow());
          if (a !== null && b > a + 0.05) {
            const beats = Math.max(0.5, Math.round((b - a) / d.beatLen));
            d.beatloop(beats);
          }
          return true;
        }
        case 0x29: // Reloop exit / toggle
          d.beatloop(d.loop ? null : 4);
          return true;
      }
      return true;
    }

    if (type === 0xb0) {
      switch (d1) {
        case 0x18: // Channel fader
          Controls.set(`${g}.volume`, d2 / 127);
          return true;
        case 0x19: // Pitch / tempo fader
          Controls.set(`${g}.rate`, d2 / 127);
          return true;
        case 0x1a: // Gain knob mapped to Filter (-1..1 LP/HP sweep, center = off)
          this.host.setFilter(i, (d2 / 127) * 2 - 1);
          return true;
        case 0x1b: // EQ High
          Controls.set(`${eqG}.parameter3`, d2 / 127);
          return true;
        case 0x1c: // EQ Mid
          Controls.set(`${eqG}.parameter2`, d2 / 127);
          return true;
        case 0x1d: // EQ Low
          Controls.set(`${eqG}.parameter1`, d2 / 127);
          return true;
        case 0x21: // Track seek
          if (d.track) d.seek((d2 / 127) * d.track.duration);
          return true;
        case 0x0e: // Jog wheel turn (nudge / scratch)
        case 0x10: // Jog wheel turn (scratch)
        case 0x0f: { // Jog wheel turn (shift)
          const delta = signed7(d2);
          if (!delta || !d.track) return true;
          if (d1 === 0x0f && !this.scratchMode[i]) {
            d.seek(Math.max(0, d.posNow() + delta * 0.25));
            return true;
          }
          const mult = d1 === 0x0f ? 2.5 : 1;
          if (this.touching[i] && (this.scratchMode[i] || !d.playing)) {
            d.scratch(Math.max(-6, Math.min(6, delta * 0.22 * mult)));
            clearTimeout(this.scratchTimers[i]);
            this.scratchTimers[i] = window.setTimeout(() => {
              if (this.touching[i]) d.scratch(0);
            }, 60);
          } else if (d.playing) {
            d.bend(Math.max(-0.12, Math.min(0.12, delta * 0.015 * mult)));
            clearTimeout(this.bendTimers[i]);
            this.bendTimers[i] = window.setTimeout(() => d.bend(0), 120);
          } else {
            d.seek(Math.max(0, d.posNow() + delta * 0.02 * mult));
          }
          return true;
        }
        case 0x0d: { // FX Touchpad vertical -> amount (wet/dry)
          const targets = decks.slice(0, 2).filter((_, k) => this.fxArmed[k]);
          const list = targets.length ? targets : [d];
          const val = d2 / 127;
          for (const t of list) t.setFx({ on: val > 0.02, amount: val });
          this.host.refresh();
          return true;
        }
        case 0x0c: { // FX Touchpad horizontal -> filter sweep (-1..1)
          const targets = [0, 1].filter((k) => this.fxArmed[k]);
          const list = targets.length ? targets : [i];
          const val = (d2 / 127) * 2 - 1;
          for (const k of list) this.host.setFilter(k, val);
          return true;
        }
      }
    }
    return false;
  }
}
