"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const crypto = require("node:crypto");

function encodeFrame(metadata, payload) {
  const header = Buffer.from(JSON.stringify({ ...metadata, bytes: payload.length }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length, 0);
  return Buffer.concat([length, header, payload]);
}

function makeSandbox(overrides = {}) {
  const toasts = [];
  const timers = new Set();
  class Recorder {
    static isTypeSupported() { return true; }
    constructor(stream, options) { this.mimeType = options.mimeType; this.state = "inactive"; }
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; }
  }
  const sandbox = {
    Blob, Uint8Array, DataView, TextDecoder, AbortController, AbortSignal, performance, crypto,
    setTimeout, clearTimeout,
    MediaRecorder: Recorder,
    MediaSource: Object.assign(function MediaSource() {}, { isTypeSupported: () => true }),
    MediaStream: class {
      constructor(tracks) { this.tracks = tracks; }
      getTracks() { return this.tracks; }
      getVideoTracks() { return this.tracks; }
    },
    URL: { createObjectURL: () => "blob:test", revokeObjectURL() {} },
    elements: { stageVideo: { srcObject: null, src: "", muted: false, currentTime: 0, play: async () => {} } },
    state: { roomCode: "ROOM", clientId: "host", sessionToken: "session", sharedSoundEnabled: true },
    appPath: (path) => path,
    setInterval: (fn) => { timers.add(fn); return fn; },
    clearInterval: (fn) => timers.delete(fn),
    showToast: (msg) => toasts.push(msg),
    showStage() {},
    updateMediaControls() {},
    renderConnectionStatus() {},
    console: { warn() {}, error() {}, log() {} },
    fetch: async () => ({ ok: true }),
    ...overrides,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(require.resolve("../static/reliable.js"), "utf8"), sandbox);
  return { sandbox, toasts, timers };
}

function fakeSource(audio = false) {
  const track = { clone() { return { ...this }; }, stop() {}, applyConstraints: async () => {} };
  return { active: true, getTracks: () => [track], getAudioTracks: () => (audio ? [track] : []) };
}

async function flushUploads(client) {
  while (client.uploading || client.queue.length) await new Promise((r) => setImmediate(r));
}

(async () => {
  // 1. Oversized blob splitting preserves exact byte order and stops timers on close.
  {
    const requests = [];
    const { sandbox, timers } = makeSandbox({
      fetch: async (url, options) => { requests.push(options); return { ok: true }; },
    });
    const client = vm.runInContext("new ReliableBroadcast(true)", sandbox);
    await client.publish(fakeSource(), "quality", 12);
    const original = crypto.randomBytes(7 * 1024 * 1024 + 157);
    client.recorder.ondataavailable({ data: new Blob([original]) });
    await flushUploads(client);
    assert.equal(requests.length, 3);
    assert.deepEqual(requests.map((r) => r.headers["X-Broadcast-Sequence"]), ["0", "1", "2"]);
    assert.ok(requests.every((r) => r.body.size <= 3 * 1024 * 1024));
    const uploaded = Buffer.concat(await Promise.all(requests.map(async (r) => Buffer.from(await r.body.arrayBuffer()))));
    assert.deepEqual(uploaded, original);
    assert.equal(client.status, "connected");
    client.close();
    assert.equal(timers.size, 0);
  }

  // 2. Host H.264 encoder failures (constructor/start/error/stop) fall back once to VP8, then fail cleanly.
  for (const mode of ["constructor", "start", "error", "stop"]) {
    class FlakyRecorder {
      static isTypeSupported() { return true; }
      constructor(stream, options) {
        if (mode === "constructor" && options.mimeType.startsWith("video/mp4")) throw new Error("no h264");
        this.mimeType = options.mimeType;
        this.state = "inactive";
      }
      start() {
        if (mode === "start" && this.mimeType.startsWith("video/mp4")) throw new Error("start failed");
        this.state = "recording";
      }
      stop() { this.state = "inactive"; }
    }
    const { sandbox } = makeSandbox({ MediaRecorder: FlakyRecorder });
    const client = vm.runInContext("new ReliableBroadcast(true)", sandbox);
    await client.publish(fakeSource(), "quality", 12);
    if (mode === "error") client.recorder.onerror();
    if (mode === "stop") client.recorder.onstop();
    await new Promise((r) => setImmediate(r));
    assert.equal(client.encoderFallbacks, 1, `mode=${mode}`);
    assert.ok(client.mime.startsWith("video/webm;codecs=vp8"), `mode=${mode}`);
    client.recorder.onerror();
    assert.equal(client.status, "failed", `second failure must stop retrying (mode=${mode})`);
    client.close();
  }

  // 3. Upload failure (including non-JSON 502) recovers when lowering bitrate.
  {
    let failNext = true;
    const { sandbox, toasts } = makeSandbox({
      fetch: async () => (failNext
        ? { ok: false, status: 502, json: async () => { throw new SyntaxError("html"); } }
        : { ok: true }),
    });
    const client = vm.runInContext("new ReliableBroadcast(true)", sandbox);
    const source = fakeSource();
    await client.publish(source, "quality", 20);
    client.recorder.ondataavailable({ data: new Blob([Buffer.from("a")]) });
    await flushUploads(client);
    assert.equal(client.status, "failed");
    assert.ok(toasts.some((msg) => msg.includes("502")));

    failNext = false;
    await client.publish(source, "quality", 12);
    client.recorder.ondataavailable({ data: new Blob([Buffer.from("b")]) });
    await flushUploads(client);
    assert.equal(client.status, "connected");
    client.close();
  }

  // 4. Viewer stops immediately on unsupported codec or 401, and parses 1-byte split frames.
  {
    let fetches = 0;
    const frame = encodeFrame({ generation: "g1", cursor: 4, mime: "video/mp4;codecs=avc1.4d002a", reset: true }, Buffer.from("data"));
    const { sandbox } = makeSandbox({
      MediaSource: Object.assign(function MediaSource() {}, { isTypeSupported: () => false }),
      fetch: async () => {
        fetches++;
        let sent = false;
        return {
          ok: true, status: 200,
          body: { getReader: () => ({ read: async () => (sent ? { done: true } : ((sent = true), { done: false, value: new Uint8Array(frame) })), cancel: async () => {} }) },
        };
      },
    });
    const viewer = vm.runInContext("new ReliableBroadcast(false)", sandbox);
    await viewer.watch();
    assert.equal(fetches, 1);
    assert.equal(viewer.status, "failed");
  }
  {
    let fetches = 0;
    const { sandbox } = makeSandbox({ fetch: async () => { fetches++; return { ok: false, status: 401 }; } });
    const viewer = vm.runInContext("new ReliableBroadcast(false)", sandbox);
    await viewer.watch();
    assert.equal(fetches, 1);
    assert.equal(viewer.status, "failed");
  }
  {
    const { sandbox } = makeSandbox();
    const received = [];
    const combined = Buffer.concat([
      encodeFrame({ generation: "g", cursor: 5, mime: "video/webm;codecs=vp8", reset: true }, Buffer.from("hello")),
      encodeFrame({ generation: "g", cursor: 11, mime: "video/webm;codecs=vp8", reset: false }, Buffer.from("world!")),
    ]);
    const pieces = [combined.subarray(0, 2), combined.subarray(2, 3), combined.subarray(3, 17), combined.subarray(17)];
    let idx = 0;
    sandbox.fetch = async () => ({
      ok: true, status: 200,
      body: {
        getReader: () => ({
          read: async () => (idx < pieces.length ? { done: false, value: new Uint8Array(pieces[idx++]) } : (viewer.close(), { done: true })),
          cancel: async () => {},
        }),
      },
    });
    const viewer = vm.runInContext("new ReliableBroadcast(false)", sandbox);
    viewer.resetPlayer = async () => {};
    viewer.append = async (payload) => { received.push(Buffer.from(payload).toString()); };
    await viewer.watch();
    assert.deepEqual(received, ["hello", "world!"]);
  }

  // 5. SyncastBroadcast.connect() clears failed opening promise so retry can succeed.
  {
    let attempts = 0, connected = false;
    class FakeRoom { on() {} async connect() { connected = true; } async disconnect() {} }
    const sandbox = {
      MediaStream: class {},
      LivekitClient: { Room: FakeRoom, RoomEvent: {}, Track: { Source: {} } },
      console: { warn() {} },
      nextCredentials: async () => {
        if (++attempts === 1) throw new Error("transient");
        return { url: "ws://local", token: "tok" };
      },
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(require.resolve("../static/broadcast.js"), "utf8"), sandbox);
    const client = vm.runInContext(`new SyncastBroadcast({
      hostId: "h", isHost: false, credentials: () => nextCredentials(),
      onStream() {}, onVoice() {}, onStatus() {}
    })`, sandbox);
    await assert.rejects(() => client.connect(), /transient/);
    await client.connect();
    assert.equal(attempts, 2);
    assert.ok(connected);
  }

  console.log("reliable broadcast tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
