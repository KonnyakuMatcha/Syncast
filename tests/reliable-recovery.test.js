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

function makeReliableSandbox(overrides = {}) {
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

(async () => {
  // 1. Host recovers after failure when lowering bitrate, and non-JSON 502 error is handled cleanly.
  {
    let failNext = true;
    const seenSignals = [];
    const { sandbox, toasts } = makeReliableSandbox({
      fetch: async (url, options) => {
        seenSignals.push(options.signal);
        if (failNext) {
          return {
            ok: false,
            status: 502,
            json: async () => { throw new SyntaxError("Unexpected token <"); },
          };
        }
        return { ok: true };
      },
    });
    const client = vm.runInContext("new ReliableBroadcast(true)", sandbox);
    const track = { clone() { return { ...this }; }, stop() {}, applyConstraints: async () => {} };
    const source = { active: true, getTracks: () => [track], getAudioTracks: () => [] };
    await client.publish(source, "quality", 20);
    client.recorder.ondataavailable({ data: new Blob([Buffer.from("chunk-1")]) });
    while (client.uploading || client.queue.length) await new Promise((r) => setImmediate(r));
    assert.equal(client.status, "failed");
    assert.ok(toasts.some((msg) => msg.includes("502")), "Non-JSON proxy error should produce status error");

    failNext = false;
    await client.publish(source, "quality", 12);
    client.recorder.ondataavailable({ data: new Blob([Buffer.from("chunk-2")]) });
    while (client.uploading || client.queue.length) await new Promise((r) => setImmediate(r));
    assert.equal(client.status, "connected", "Lowering bitrate after failure must recover with a fresh AbortController");
    assert.ok(seenSignals.at(-1) && !seenSignals.at(-1).aborted);
    client.close();
  }

  // 2. Viewer stops immediately on unsupported codec instead of looping forever.
  {
    let fetches = 0;
    const frame = encodeFrame({ generation: "g1", cursor: 10, mime: "video/mp4;codecs=avc1.4d002a", reset: true }, Buffer.from("0123456789"));
    const { sandbox, toasts } = makeReliableSandbox({
      MediaSource: Object.assign(function MediaSource() {}, { isTypeSupported: () => false }),
      fetch: async () => {
        fetches++;
        let sent = false;
        return {
          ok: true,
          status: 200,
          body: {
            getReader: () => ({
              async read() {
                if (sent) return { done: true };
                sent = true;
                return { done: false, value: new Uint8Array(frame) };
              },
              async cancel() {},
            }),
          },
        };
      },
    });
    const viewer = vm.runInContext("new ReliableBroadcast(false)", sandbox);
    await viewer.watch();
    assert.equal(fetches, 1, "Unsupported codec must not trigger an infinite reconnect loop");
    assert.equal(viewer.status, "failed");
    assert.ok(toasts.some((msg) => msg.includes("不支持房主广播编码")));
  }

  // 3. Viewer stops immediately on 401 Unauthorized.
  {
    let fetches = 0;
    const { sandbox } = makeReliableSandbox({
      fetch: async () => {
        fetches++;
        return { ok: false, status: 401 };
      },
    });
    const viewer = vm.runInContext("new ReliableBroadcast(false)", sandbox);
    await viewer.watch();
    assert.equal(fetches, 1);
    assert.equal(viewer.status, "failed");
  }

  // 4. ByteQueue parses frames split at 1-byte boundaries without corruption.
  {
    const { sandbox } = makeReliableSandbox();
    const received = [];
    const frameA = encodeFrame({ generation: "g", cursor: 5, mime: "video/webm;codecs=vp8", reset: true }, Buffer.from("hello"));
    const frameB = encodeFrame({ generation: "g", cursor: 11, mime: "video/webm;codecs=vp8", reset: false }, Buffer.from("world!"));
    const combined = Buffer.concat([frameA, frameB]);
    // Split into tiny chunks including 1-byte/2-byte pieces across the 4-byte length prefix.
    const pieces = [combined.subarray(0, 2), combined.subarray(2, 3), combined.subarray(3, 17), combined.subarray(17)];
    let idx = 0;
    sandbox.fetch = async () => ({
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          async read() {
            if (idx < pieces.length) return { done: false, value: new Uint8Array(pieces[idx++]) };
            viewer.close();
            return { done: true };
          },
          async cancel() {},
        }),
      },
    });
    const viewer = vm.runInContext("new ReliableBroadcast(false)", sandbox);
    viewer.resetPlayer = async () => {};
    viewer.append = async (payload) => { received.push(Buffer.from(payload).toString()); };
    await viewer.watch();
    assert.deepEqual(received, ["hello", "world!"]);
  }

  // 5. SyncastBroadcast.connect() clears failed opening promise so a subsequent retry can succeed.
  {
    let attempts = 0;
    let connected = false;
    class FakeRoom {
      on() {}
      async connect() { connected = true; }
      async disconnect() {}
    }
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
      hostId: "h", isHost: false,
      credentials: () => nextCredentials(),
      onStream() {}, onVoice() {}, onStatus() {}
    })`, sandbox);
    await assert.rejects(() => client.connect(), /transient/);
    await client.connect();
    assert.equal(attempts, 2);
    assert.ok(connected, "Second connect() after transient failure must retry and succeed");
  }

  console.log("reliable and broadcast recovery tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
