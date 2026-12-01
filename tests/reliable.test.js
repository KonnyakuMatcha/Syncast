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
      setTimeout, clearTimeout,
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

  // 6. MSE append jumps tiny gaps, uses smooth playbackRate catch-up, and recovers from QuotaExceededError.
  {
    const { sandbox } = makeSandbox();
    const video = sandbox.elements.stageVideo;
    video.paused = false;
    video.playbackRate = 1;
    const viewer = vm.runInContext("new ReliableBroadcast(false)", sandbox);
    viewer.rebuffering = false;
    let ranges = [[10.0, 15.1], [15.16, 18.0]];
    let quotaOnce = true;
    let removed = [];
    const listeners = new Map();
    const fakeBuffer = {
      get buffered() {
        return {
          length: ranges.length,
          start: (i) => ranges[i][0],
          end: (i) => ranges[i][1],
        };
      },
      addEventListener(type, fn) { listeners.set(type, fn); },
      removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
      appendBuffer() {
        if (quotaOnce) {
          quotaOnce = false;
          const err = new Error("quota");
          err.name = "QuotaExceededError";
          throw err;
        }
        queueMicrotask(() => listeners.get("updateend")?.());
      },
      remove(start, end) {
        removed.push([start, end]);
        queueMicrotask(() => listeners.get("updateend")?.());
      },
    };
    viewer.buffer = fakeBuffer;
    video.currentTime = 15.1;
    await viewer.append(new Uint8Array([1]));
    assert.equal(removed.length, 1, "QuotaExceededError should trim old buffer and retry in-place");
    assert.ok(video.currentTime >= 15.16 && video.currentTime < 15.2, "Should jump cleanly over 60ms MSE gap");
    assert.equal(viewer.seekCount, 1);

    // Gradual backlog (4.5s behind) uses 1.06x smooth catch-up instead of a hard seek.
    ranges = [[10.0, 20.0]];
    video.currentTime = 15.5;
    await viewer.append(new Uint8Array([2]));
    assert.equal(video.playbackRate, 1.06);
    assert.equal(viewer.seekCount, 1, "Smooth catch-up must not hard-seek");

    // Once caught up (<= 2.2s behind), playbackRate returns to 1.0.
    video.currentTime = 18.0;
    await viewer.append(new Uint8Array([3]));
    assert.equal(video.playbackRate, 1);
  }

  // 7. Viewer without H.264 support requests host VP8 fallback instead of immediately giving up.
  {
    const signals = [];
    const { sandbox } = makeSandbox({
      state: { roomCode: "ROOM", clientId: "guest", hostId: "host", sessionToken: "session", sharedSoundEnabled: true },
      MediaSource: Object.assign(function MediaSource() {}, {
        isTypeSupported: (mime) => mime.startsWith("video/webm"),
      }),
      sendSignal: (to, data) => signals.push({ to, data }),
    });
    const viewer = vm.runInContext("new ReliableBroadcast(false)", sandbox);
    await assert.rejects(() => viewer.resetPlayer("video/mp4;codecs=avc1.4d002a,mp4a.40.2", "gen-h264"), /兼容编码/);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].to, "host");
    assert.equal(signals[0].data.channel, "reliable-fallback");
  }

  console.log("reliable broadcast tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
