import test from "node:test";
import assert from "node:assert/strict";
import { KaossController } from "../src/dj/kaoss.ts";
import { Controls } from "../src/core/controls.ts";

function fakeDeck(index) {
  const calls = [];
  return {
    calls,
    index,
    track: { id: `t${index}`, title: `Track ${index}`, artist: "Test", bpm: 120, cues: [] },
    playing: false,
    cue: false,
    syncLock: false,
    loop: null,
    cuePoint: 0,
    beatLen: 0.5,
    fx: "echo",
    fxAmount: 0,
    fxOn: false,
    posNow: () => 2,
    snap: (s) => s,
    play() { this.playing = true; calls.push(["play"]); },
    pause() { this.playing = false; calls.push(["pause"]); },
    cueDown() { calls.push(["cueDown"]); },
    cueUp() { calls.push(["cueUp"]); },
    hotcue(n, clear) { calls.push(["hotcue", n, !!clear]); if (!clear) this.track.cues.push({ n, sec: 1 }); else this.track.cues = this.track.cues.filter((c) => c.n !== n); },
    beatloop(b) { this.loop = b ? [0, b * 0.5] : null; calls.push(["loop", b]); },
    scratch(r) { calls.push(["scratch", r]); },
    bend(b) { calls.push(["bend", b]); },
    seek(s) { calls.push(["seek", s]); },
    setFx(opts) { Object.assign(this, { fx: opts.type ?? this.fx, fxAmount: opts.amount ?? this.fxAmount, fxOn: opts.on ?? this.fxOn }); calls.push(["fx", opts]); },
  };
}

test("KaossController sends init SysEx and maps transport, mixer, browse/load, jog, FX, and LEDs", () => {
  const decks = [fakeDeck(0), fakeDeck(1)];
  const tracks = [
    { id: "a", title: "One", artist: "A", bpm: 124 },
    { id: "b", title: "Two", artist: "B", bpm: 128 },
  ];
  const sent = [];
  const loaded = [];
  const filters = [];
  const controlValues = {};
  Controls.registerBase("[Master].crossfader", { kind: "knob", set: (v) => { controlValues.xf = v; } });
  Controls.registerBase("[Channel1].volume", { kind: "knob", set: (v) => { controlValues.vol1 = v; } });
  Controls.registerBase("[EqualizerRack1_[Channel2]_Effect1].parameter1", { kind: "knob", set: (v) => { controlValues.low2 = v; } });
  Controls.registerBase("[Sampler1].start_play", { kind: "button", set: (v) => { controlValues.pad1 = v; } });

  const k = new KaossController({
    decks: () => decks,
    tracks: () => tracks,
    loadTrack: (t, i) => loaded.push([t.id, i]),
    togglePlay: (d) => (d.playing ? d.pause() : d.play()),
    toggleSync: (d) => { d.syncLock = !d.syncLock; },
    setMaster: () => {},
    toggleCue: (d) => { d.cue = !d.cue; },
    setFilter: (i, v) => filters.push([i, v]),
    refresh: () => {},
    notify: () => {},
    send: (port, data) => sent.push([port, data]),
    outputs: () => [{ name: "Korg KAOSS DJ" }],
  });

  // First message initializes controller with Korg SysEx and knob LEDs.
  assert.equal(k.handle("Korg KAOSS DJ", new Uint8Array([0x97, 0x1b, 0x7f])), true);
  assert.equal(sent[0][1][0], 0xf0);
  assert.equal(sent[0][1][sent[0][1].length - 1], 0xf7);
  assert.equal(decks[0].playing, true);

  // Crossfader, volume, EQ, sampler pad.
  assert.equal(k.handle("Korg KAOSS DJ", new Uint8Array([0xb6, 0x17, 127])), true);
  assert.equal(controlValues.xf, 1);
  assert.equal(k.handle("Korg KAOSS DJ", new Uint8Array([0xb7, 0x18, 64])), true);
  assert.ok(Math.abs(controlValues.vol1 - 64 / 127) < 1e-6);
  assert.equal(k.handle("Korg KAOSS DJ", new Uint8Array([0xb8, 0x1d, 0])), true);
  assert.equal(controlValues.low2, 0);
  assert.equal(k.handle("Korg KAOSS DJ", new Uint8Array([0x96, 0x4a, 127])), true);
  assert.equal(controlValues.pad1, 1);

  // Browse next track and load onto Deck B.
  k.handle("Korg KAOSS DJ", new Uint8Array([0xb6, 0x1e, 1]));
  k.handle("Korg KAOSS DJ", new Uint8Array([0x98, 0x0e, 127]));
  assert.deepEqual(loaded, [["b", 1]]);

  // Hot cue set and clear on Deck A.
  k.handle("Korg KAOSS DJ", new Uint8Array([0x97, 0x12, 127]));
  assert.equal(decks[0].track.cues.length, 1);
  k.handle("Korg KAOSS DJ", new Uint8Array([0x97, 0x2b, 127]));
  assert.equal(decks[0].track.cues.length, 0);

  // FX arm & touchpad Y/X.
  k.handle("Korg KAOSS DJ", new Uint8Array([0x97, 0x18, 127]));
  k.handle("Korg KAOSS DJ", new Uint8Array([0xb7, 0x0d, 100]));
  assert.ok(decks[0].fxOn && Math.abs(decks[0].fxAmount - 100 / 127) < 1e-6);
  k.handle("Korg KAOSS DJ", new Uint8Array([0xb7, 0x0c, 0]));
  assert.deepEqual(filters[0], [0, -1]);

  // Gain knob (CC 0x1A) controls Filter on both Deck A and Deck B.
  k.handle("Korg KAOSS DJ", new Uint8Array([0xb7, 0x1a, 0]));
  k.handle("Korg KAOSS DJ", new Uint8Array([0xb8, 0x1a, 127]));
  assert.deepEqual(filters[1], [0, -1]);
  assert.deepEqual(filters[2], [1, 1]);

  // LED feedback reflects Deck A playing state.
  k.updateLeds();
  assert.ok(sent.some(([, m]) => m[0] === 0x97 && m[1] === 0x1b && m[2] === 0x7f));
});
