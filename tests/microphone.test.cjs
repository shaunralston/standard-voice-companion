const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const extension = process.env.SVC_EXTENSION_DIR || path.join(__dirname, '../extension');
const source = ['page.js', 'microphone.js'].map(file => fs.readFileSync(path.join(extension, file), 'utf8')).join('\n');
function load(extra = {}) {
  return vm.runInNewContext(source + '\nVoiceMic;', { AbortSignal, DOMException, ...extra });
}

test('initial silence and an isolated noise spike do not submit a turn', () => {
  const detector = new (load().SilenceDetector)();
  for (let t = 0; t < 20000; t += 40) {
    assert.equal(detector.sample(t === 400 ? 0.15 : 0.002, t, 500), false);
  }
});

test('the configured trailing silence starts again after speech resumes', () => {
  for (const threshold of [500, 1200, 4000]) {
    const detector = new (load().SilenceDetector)();
    for (const time of [0, 50, 100, 150, 200]) detector.sample(0.1, time, threshold);
    assert.equal(detector.sample(0.001, 200 + threshold - 10, threshold), false);
    detector.sample(0.06, 200 + threshold, threshold);
    assert.equal(detector.sample(0.001, 200 + threshold * 2 - 1, threshold), false);
    assert.equal(detector.sample(0.001, 200 + threshold * 2, threshold), true);
  }
});

class TestAudioContext {
  state = 'running';
  resume() { return Promise.resolve(); }
  close() { this.state = 'closed'; return Promise.resolve(); }
}

test('a permission grant arriving after Stop releases every late audio track', async () => {
  let grant;
  const getUserMedia = () => new Promise(resolve => { grant = resolve; });
  const mic = load({ AudioContext: TestAudioContext, navigator: { mediaDevices: { getUserMedia } } });
  const meter = new mic.Meter(new TestAudioContext());
  const control = new AbortController();
  const pending = meter.open(control.signal);
  await new Promise(resolve => setImmediate(resolve));
  control.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  meter.release();
  let stopped = 0;
  grant({ getTracks: () => [{ stop: () => stopped++ }, { stop: () => stopped++ }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, 2);
  assert.equal(meter.stream, null);
});

test('microphone permission denial gives a recoverable paused reason', async () => {
  const getUserMedia = async () => { throw new DOMException('Denied', 'NotAllowedError'); };
  const { Meter } = load({ AudioContext: TestAudioContext, navigator: { mediaDevices: { getUserMedia } } });
  const meter = new Meter(new TestAudioContext());
  await assert.rejects(meter.open(new AbortController().signal), /Microphone access was declined/);
  assert.equal(meter.stream, null);
  meter.release();
});

function rig({ verify, recording = () => true, threshold = () => 500 } = {}) {
  let now = 0;
  let check;
  let ready = 0;
  const context = Object.assign(new EventTarget(), { state: 'running' });
  const track = Object.assign(new EventTarget(), { readyState: 'live', enabled: true, muted: false, stop() {} });
  const port = Object.assign(new EventTarget(), { start() {}, postMessage() {}, close() {} });
  const levels = Object.assign(new EventTarget(), { port, disconnect() {} });
  const { Meter } = load({
    AbortController, performance: { now: () => now },
    setInterval(fn) { check = fn; return 1; },
    clearInterval() { check = null; },
  });
  const meter = new Meter(context);
  meter.source = { connect() {}, disconnect() {} };
  meter.stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  meter.levels = levels;
  const controller = new AbortController();
  const wait = meter.waitForSilence(threshold, recording, controller.signal, () => ready++, verify);
  return { track, context, controller, levels, meter, wait, ready: () => ready, watching: () => !!check,
    tick(ms) { now += ms; check?.(); },
    sample(timeMs, rms = .001) {
      port.dispatchEvent(new MessageEvent('message', { data: { timeMs, rms, regularity: rms > .01 ? 2 : 0 } }));
    },
  };
}

test('a word spoken during a pending audio check earns another full silence interval', async () => {
  let checks = 0;
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const mic = rig({ verify() { if (++checks === 1) return pending; } });
  let done = false;
  const outcome = mic.wait.then(() => { done = true; });
  for (let t = 40; t <= 1040; t += 40) mic.sample(t, t <= 320 || t >= 880 ? .04 : .001);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  assert.equal(checks, 1);
  for (let t = 1080; t <= 1520; t += 40) mic.sample(t);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  mic.sample(1560);
  await outcome;
  assert.equal(checks, 2);
  assert.equal(mic.watching(), false);
});

test('an endpoint must remain valid through the final asynchronous check', async () => {
  for (const cause of ['control', 'input', 'threshold', 'stalled']) {
    let finish;
    let recording = true, threshold = 500;
    const mic = rig({ verify: () => new Promise(resolve => { finish = resolve; }),
      recording: () => recording, threshold: () => threshold });
    let done = false;
    const outcome = mic.wait.then(() => { done = true; });
    for (let t = 40; t <= 840; t += 40) mic.sample(t, t <= 320 ? .04 : .001);
    if (cause === 'control') recording = false;
    if (cause === 'input') mic.track.muted = true;
    if (cause === 'threshold') threshold = 850;
    if (cause === 'stalled') mic.tick(600);
    finish();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false, cause);
    mic.controller.abort();
    await assert.rejects(outcome, { name: 'AbortError' });
  }
});

test('lost audio guard at the endpoint stops verification without a completion', async () => {
  const mic = rig({ verify: async () => { throw new Error('audio check unavailable'); } });
  for (let t = 40; t <= 840; t += 40) mic.sample(t, t <= 320 ? .04 : .001);
  await assert.rejects(mic.wait, /audio check unavailable/);
  assert.equal(mic.watching(), false);
});

for (const reason of ['mute', 'suspend']) {
  test('a brief ' + reason + ' resumes without counting lost input as silence', async () => {
    const mic = rig();
    let finished = false;
    const done = mic.wait.then(() => { finished = true; });
    assert.equal(mic.ready(), 0);
    for (let i = 1; i <= 8; i++) mic.sample(i * 40, .05);
    assert.equal(mic.ready(), 1);
    if (reason === 'mute') {
      mic.track.muted = true;
      mic.track.dispatchEvent(new Event('mute'));
    } else {
      mic.context.state = 'suspended';
      mic.context.dispatchEvent(new Event('statechange'));
    }
    mic.tick(1800);
    for (let t = 360; t <= 2120; t += 40) mic.sample(t);
    mic.track.muted = false;
    mic.context.state = 'running';
    for (let t = 2160; t <= 2640; t += 40) mic.sample(t);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    mic.sample(2680);
    await done;
    assert.equal(mic.ready(), 1);
    assert.equal(mic.watching(), false);
    mic.meter.release();
  });
}

for (const reason of ['stalled processor', 'ended', 'processorerror', 'cancel', 'invalid input']) {
  test(reason + ' ends the wait without producing a silence endpoint', async () => {
    const mic = rig();
    if (reason === 'stalled processor') mic.tick(5000);
    if (reason === 'ended') {
      mic.track.readyState = 'ended';
      mic.track.dispatchEvent(new Event('ended'));
    }
    if (reason === 'processorerror') mic.levels.dispatchEvent(new Event('processorerror'));
    if (reason === 'cancel') mic.controller.abort();
    if (reason === 'invalid input') mic.sample(40, NaN);
    await assert.rejects(mic.wait, reason === 'cancel' ? { name: 'AbortError' } : /Microphone input stopped/);
    assert.equal(mic.watching(), false);
    mic.sample(80);
    assert.equal(mic.ready(), 0);
    mic.meter.release();
    mic.meter.release();
  });
}

function inputFixture(errors = [], audioWorklet) {
  const events = [];
  const stream = label => {
    const track = { readyState: 'live', stop() { events.push('stop ' + label); } };
    return { getAudioTracks: () => [track], getTracks: () => [track] };
  };
  const navigator = { mediaDevices: { async getUserMedia() {
    events.push('request');
    if (errors.length) throw new DOMException('Device error', errors.shift());
    return stream('input');
  } } };
  const { Meter } = load({ navigator, setTimeout, clearTimeout, chrome: { runtime: { getURL: name => name } } });
  const context = {
    state: 'running', audioWorklet,
    createMediaStreamSource() { return { disconnect() {} }; },
    createScriptProcessor() { events.push('fallback'); return { disconnect() {} }; },
    createMediaStreamDestination() { return { stream: stream('sink') }; },
  };
  return { meter: new Meter(context), events };
}

test('a busy device gets one chance to recover before native dictation', async () => {
  const { meter, events } = inputFixture(['NotReadableError']);
  await meter.open(new AbortController().signal);
  meter.release();
  meter.release();
  assert.deepEqual(events, ['request', 'request', 'fallback', 'stop input', 'stop sink']);
});

test('a broken audio graph cannot strand the remaining tracks on release', async () => {
  const { Meter } = load();
  const meter = new Meter({});
  const fail = () => { throw new DOMException('already gone', 'InvalidStateError'); };
  const device = { enabled: true, stop: fail };
  const events = [];
  meter.stream = { getTracks: () => [device, { stop() { events.push('other input'); } }] };
  meter.source = { disconnect: fail };
  meter.levels = { disconnect: fail, port: { postMessage: fail, close() { events.push('close'); } } };
  meter.localSink = { stream: { getTracks: () => [{ stop() { events.push('sink'); } }] } };
  meter.release();
  meter.release();
  assert.equal(device.enabled, false);
  assert.deepEqual(events, ['other input', 'sink', 'close']);
  assert.equal(meter.stream, null);
  assert.equal(meter.source, null);
  assert.equal(meter.levels, null);
  assert.equal(meter.localSink, null);
});

test('device retry is bounded, cancellable, and never repeats permission denial', async () => {
  for (const error of ['NotReadableError', 'NotFoundError', 'NotAllowedError']) {
    const { meter, events } = inputFixture([error, error]);
    await assert.rejects(meter.open(new AbortController().signal));
    assert.equal(events.length, error === 'NotReadableError' ? 2 : 1);
    assert.equal(meter.stream, null);
  }
  const { meter, events } = inputFixture(['NotReadableError']);
  const controller = new AbortController();
  const pending = meter.open(controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(events, ['request']);
});

test('a missing, blocked or unconstructable worklet uses a local fallback and frees both tracks', async () => {
  for (const audioWorklet of [undefined, { addModule() { throw new Error('blocked'); } },
    { async addModule() { throw new Error('blocked'); } }, { async addModule() {} }]) {
    const { meter, events } = inputFixture([], audioWorklet);
    await meter.open(new AbortController().signal);
    meter.release();
    assert.deepEqual(events, ['request', 'fallback', 'stop input', 'stop sink']);
    assert.equal(meter.stream, null);
    assert.equal(meter.localSink, null);
  }
});
