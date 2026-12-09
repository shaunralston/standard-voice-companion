const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = ['page.js', 'microphone.js'].map(file => fs.readFileSync(path.join(__dirname, '../extension', file), 'utf8')).join('\n');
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
