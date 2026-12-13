const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const extension = process.env.SVC_EXTENSION_DIR || path.join(__dirname, '../extension');
const source = ['page.js', 'read-aloud.js']
  .map(name => fs.readFileSync(path.join(extension, name), 'utf8')).join('\n');

function cue(play) {
  const events = [];
  const controller = new AbortController();
  const stream = { getTracks: () => [{ stop() { events.push('track stopped'); } }] };
  class Audio {
    play() { assert.equal(this.srcObject, stream); return play(); }
    pause() { events.push('paused'); }
  }
  const tone = {
    frequency: {}, connect(gain) { return gain; }, disconnect() {},
    start(at) { events.push(['start', this.frequency.value, at]); },
    stop(at) { events.push(['end', at]); queueMicrotask(() => this.onended()); },
  };
  const context = {
    currentTime: 0, destination: { name: 'direct' },
    createOscillator: () => tone,
    createMediaStreamDestination: () => ({ name: 'media', stream }),
    createGain: () => ({
      gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
      connect(destination) { events.push(destination.name); }, disconnect() {},
    }),
  };
  const reader = vm.runInNewContext(source + '\nVoiceRead;', { Audio, AbortSignal });
  const pending = reader.playStartCue(context, Promise.resolve(), controller.signal);
  return { events, controller, pending };
}

for (const target of ['media', 'direct']) {
  test('one original tone and no leftover output track through ' + target + ' playback', async () => {
    const { events, pending } = cue(async () => {
      if (target === 'direct') throw new Error('media play blocked');
    });
    await pending;
    assert.deepEqual(events, [target, ['start', 523.25, 0], ['end', .17], 'paused', 'track stopped']);
  });
}

test('Stop cancels a stuck cue without starting either signal or leaking a track', async () => {
  const { events, controller, pending } = cue(() => new Promise(() => {}));
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(events, ['paused', 'track stopped']);
});
