const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const extension = process.env.SVC_EXTENSION_DIR || path.join(__dirname, '../extension');
const source = ['mic-levels.js', 'microphone.js'].map(file => fs.readFileSync(path.join(extension, file), 'utf8')).join('\n');
const { VoiceLevels, SilenceDetector } = vm.runInNewContext(source + '\n({ VoiceLevels, ...VoiceMic })');

function replay(levels, silence = 1200) {
  const detector = new SilenceDetector();
  for (const [i, [rms, regularity, band, tone]] of levels.entries()) {
    if (detector.sample(rms, 40 * (i + 1), silence, regularity, band, tone)) return 40 * (i + 1);
  }
  return null;
}

const frames = (n, rms = .001, regularity = 0) => Array(n).fill([rms, regularity]);
const spoken = frames(9, .045, 2);

test('the worklet and fallback frame 40 ms windows regardless of callback size', () => {
  for (const rate of [8000, 16000, 44100, 48000, 96000]) {
    const samples = Float32Array.from({ length: rate }, (_, i) => .05 * Math.sin(i * 2 * Math.PI * 210 / rate));
    for (const quantum of [128, 2048]) {
      const result = [];
      const levels = new VoiceLevels(rate, data => result.push(data));
      for (let i = 0; i < samples.length; i += quantum) levels.push(samples.subarray(i, i + quantum));
      assert.equal(result.length, 25);
      result.forEach((frame, i) => {
        assert.deepEqual(Object.keys(frame).sort(), ['band', 'regularity', 'rms', 'timeMs']);
        assert.equal(frame.band, 0);
        assert.equal(frame.timeMs, (i + 1) * 40);
        assert.ok(frame.rms > .03 && frame.rms < .04);
        assert.equal(frame.regularity, 1, 'a single pure tone is weaker evidence than a voiced vowel');
      });
    }
  }
});

test('a vowel with a second harmonic provides strong onset evidence even at low volume', () => {
  for (const rate of [8000, 16000, 44100, 48000, 96000]) {
    const result = [];
    new VoiceLevels(rate, frame => result.push(frame)).push(Float32Array.from({ length: rate }, (_, i) => {
      const phase = 2 * Math.PI * 210 * i / rate;
      return .009 * Math.sin(phase) + .007 * Math.sin(2 * phase);
    }));
    assert.equal(result.length, 25);
    assert.ok(result.every(frame => frame.regularity === 2));
  }
});

test('broadband noise, clicks, and a pair of loud frames cannot establish speech', () => {
  const values = [];
  let seed = 7;
  const meter = new VoiceLevels(48000, frame => values.push([frame.rms, frame.regularity, frame.band]));
  meter.push(Float32Array.from({ length: 48000 * 2 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return .2 * (seed / 2 ** 32 - .5);
  }));
  assert.equal(replay([...values, ...frames(60)]), null);
  assert.equal(replay([...frames(5), ...frames(2, .2, 2), ...frames(60)]), null);
  assert.equal(replay([...frames(5), ...frames(1, .3, 2), ...frames(60)]), null);
  for (const level of [.004, .006, .008, .01]) {
    assert.equal(replay([...frames(5), ...frames(150, level, 2), ...frames(60)]), null);
  }
});

test('a single click on top of a faint hum is insufficient evidence of speech', () => {
  const rate = 48000;
  for (const hz of [145, 233, 280]) {
    const frames = [];
    const signal = Float32Array.from({ length: rate * 3 }, (_, i) => {
      const t = i / rate;
      if (t < .32 || t >= 1.36) return 0;
      const hum = .007 * Math.SQRT2 * Math.sin(2 * Math.PI * hz * t);
      return hum + (t >= .84 && t < .88 ? .009 * Math.sin(2 * Math.PI * 5000 * t) : 0);
    });
    new VoiceLevels(rate, f => frames.push([f.rms, f.regularity, f.band])).push(signal);
    assert.equal(replay(frames), null, 'hum at ' + hz + ' Hz');
  }
});

test('a soft onset that turns into a hum is ignored without delaying the next short word', () => {
  // A few taps on a quiet desk can temporarily make the background sound
  // periodic enough to resemble the start of a word.
  const keys = [[.009, 0], [.008, 2], [.0074, 2]];
  const hum = frames(13, .007, 1);
  const word = [[.012, 2], [.009, 2], [.008, 0]];
  for (const pause of [500, 1200, 4000]) {
    const silence = frames(110);
    assert.equal(replay([...keys, ...hum, ...silence], pause), null);
    const phrase = [...keys, ...hum, ...frames(15), ...word];
    assert.equal(replay([...phrase, ...silence], pause), phrase.length * 40 + Math.ceil(pause / 40) * 40);
    const realWord = [...keys, ...hum.slice(0, 5), ...spoken];
    assert.equal(replay([...realWord, ...silence], pause), realWord.length * 40 + Math.ceil(pause / 40) * 40);
  }
});

test('one ringing frame among five loud frames is too little evidence of speech', () => {
  const onset = grades => replay([...grades.map(grade => [.025, grade]), ...frames(40)]);
  assert.equal(onset([0, 0, 1, 0, 0]), null);
  assert.equal(onset([0, 1, 0, 1, 0]), 1400);
  assert.equal(onset([0, 0, 2, 0, 0]), 1400);
});

test('a short loud word can end in a sharp drop without a long steady vowel', () => {
  const word = [[.14, 0], [.24, 1], [.12, 0], [.06, 0], [.018, 0]];
  assert.equal(replay([...word, ...frames(40)]), 1400);
  for (const noise of [
    word.map(([level]) => [level, 0]),
    word.map(([level, grade]) => [level, grade, grade ? 0 : -1]),
    [...word.slice(0, 4), [.08, 0]],
    [...word.slice(0, 2), ...frames(2), word.at(-1)],
  ]) assert.equal(replay([...noise, ...frames(40)]), null);
});

test('a sustained vowel above the hum range survives the confirmation window', () => {
  for (const length of [15, 30, 45, 60]) {
    assert.equal(replay([...frames(length, .013, 1), ...frames(60)]), 40 * length + 1200);
  }
});

test('a faint word in a quiet room and a second soft word receive the full selected pause', () => {
  const word = [[.0026, 1], [.0053, 2], [.0037, 2], [.003, 1]];
  for (const pause of [500, 1200, 4000]) {
    const speech = [...frames(15), ...word];
    const again = [...speech, ...frames(Math.floor(pause / 40) - 2), ...word];
    for (const phrase of [speech, again, [...again, ...spoken]]) {
      assert.equal(replay([...phrase, ...frames(110)], pause), phrase.length * 40 + Math.ceil(pause / 40) * 40);
    }
  }
  for (const falseStart of [
    word.slice(1, 3), frames(4, .0053, 2), word.map(([rms]) => [rms, 0]),
    [...frames(15, .003), ...word], [...word, ...frames(60, .0035, 1)],
  ]) assert.equal(replay([...frames(15), ...falseStart, ...frames(60)]), null);
  const detector = new SilenceDetector();
  for (const [i, [level, grade]] of [...frames(15), ...word].entries()) {
    detector.sample(level, (i + 1) * 40, 1200, grade);
  }
  detector.resume(1200);
  assert.ok(frames(40).every(([level, grade], i) => !detector.sample(level, 1240 + i * 40, 1200, grade)));
});

test('faint voiced samples can be distinguished from the quiet preceding them', () => {
  for (const rate of [8000, 16000, 44100, 48000, 96000]) {
    const sequence = [];
    const meter = new VoiceLevels(rate, f => sequence.push([f.rms, f.regularity, f.band]));
    for (const gain of [...Array(15).fill(0), .003, .006, .004, .003, ...Array(50).fill(0)]) {
      meter.push(Float32Array.from({ length: meter.windowFrames }, (_, i) => {
        const phase = 2 * Math.PI * 200 * i / rate;
        return gain * (Math.sin(phase) + .8 * Math.sin(2 * phase));
      }));
    }
    assert.equal(replay(sequence), 1960, 'sample rate ' + rate);
  }
});

test('a fading word after a faint start can renew the pause, but a continuing hum cannot hold it forever', () => {
  const start = [...frames(15), [.0026, 1], [.0053, 2], [.0037, 2], [.003, 1]];
  const more = [...start, ...frames(23), [.0017, 0], [.0016, 0], [.0014, 0]];
  assert.equal(replay([...more, ...frames(60)]), more.length * 40 + 1200);
  for (const level of [.0016, .002, .003, .004, .006]) {
    const hum = Array.from({ length: 150 }, (_, i) => [level * (1 + .1 * Math.sin(i * .37)), 1]);
    const time = replay([...start, ...frames(3), ...hum]);
    assert.ok(time >= start.length * 40 + 1200 && time <= start.length * 40 + 3620, String(level));
  }
});

test('unvoiced speech needs changing energy and volume, and single taps cannot extend it in a known room', () => {
  const whisper = [[.007, 0, 1], [.014, 0, 1], [.010, 0, -1]];
  assert.equal(replay([...whisper, ...frames(40)]), 1320);
  for (const band of [-1, 1]) {
    assert.equal(replay([...whisper.map(([rms]) => [rms, 0, band]), ...frames(40)]), null);
  }
  // A subsequent fall to silence is itself a change of volume.
  const steady = new SilenceDetector();
  for (let i = 1; i <= 6; i++) steady.sample(.012, i * 40, 1200, 0, i % 2 ? -1 : 1);
  assert.equal(steady.lastVoice, null);
  const room = frames(20, .005, 1);
  const speech = [...room, ...spoken];
  const tap = [.011, 0, -1];
  assert.equal(replay([...speech, ...room, tap, ...room]), speech.length * 40 + 1200);
  const more = [...speech, ...room, [.010, 0, 1], tap];
  assert.equal(replay([...more, ...room, ...room]), more.length * 40 + 1200);
});

test('alternating resonance and hiss can start a whisper without a voiced vowel', () => {
  for (const rate of [16000, 44100, 48000, 96000]) {
    const sequence = [];
    let seed = 7;
    const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32 - .5);
    const meter = new VoiceLevels(rate, f => sequence.push([f.rms, f.regularity, f.band]));
    // Approximate a hiss with white noise. Filter white noise at the bin
    // rate to synthesize a nonperiodic resonance near 1 kHz.
    for (let i = 0; i < 6; i++) {
      const noise = Float32Array.from({ length: meter.bins.length + 3 }, random);
      meter.push(Float32Array.from({ length: meter.windowFrames }, (_, j) => {
        const k = Math.floor(j / meter.stride);
        return i % 2 ? random() * .03 : (noise[k] - .75 * noise[k + 2]) * .06;
      }));
    }
    assert.ok(sequence.every(([, grade]) => grade === 0));
    assert.ok(sequence.some(([, , band]) => band > 0));
    assert.ok(sequence.some(([, , band]) => band < 0));
    assert.equal(replay([...sequence, ...frames(40)]), 1440, 'sample rate ' + rate);
  }
});

test('repeated short taps over a steady quiet room do not start an utterance', () => {
  for (const grade of [0, 1, 2]) {
    for (const quiet of [.0035, .005, .006, .007]) {
      for (const peak of [.01, .012, .016, .022]) {
        for (const width of [1, 2]) {
          for (const interval of [5, 7, 10, 13]) {
            const taps = Array.from({ length: 100 }, (_, i) => i % interval < width ? [peak, 0] : [quiet, grade]);
            assert.equal(replay([...frames(15), ...frames(24, quiet, grade), ...taps, ...frames(60)]), null);
          }
        }
      }
    }
  }
});

test('brief gaps in a short word and a quiet continuation renew the selected silence', () => {
  for (let ms = 500; ms <= 4000; ms += 100) {
    const short = [[.013, 2], [.008, 2], [.001, 0], [.009, 0]];
    const tail = [[.006, 2], [.0045, 0], [.007, 1], [.005, 0]];
    const speech = [...short, ...frames(Math.floor(ms / 40) - 2), ...tail];
    assert.equal(replay([...speech, ...frames(110)], ms), speech.length * 40 + Math.ceil(ms / 40) * 40);
  }
});

test('a steady noise floor after an immediate first word cannot hold capture indefinitely', () => {
  for (const pre of [0, 6, 12, 24, 48]) {
    for (const level of [.001, .003, .004, .005, .006, .007, .008, .01]) {
      const time = replay([...frames(pre, level), ...spoken, ...frames(80, level)]);
      const end = (pre + spoken.length) * 40;
      assert.ok(time >= end + 1200 && time <= end + 1440, JSON.stringify({ pre, level, time }));
    }
  }
});

test('a fading notification tone cannot start a short word', () => {
  for (const rate of [16000, 44100, 48000]) {
    for (const hz of [215, 330, 440, 523.25, 900, 1000]) {
      for (const offset of [0, .013]) {
        const sound = [];
        const meter = new VoiceLevels(rate, f => sound.push([f.rms, f.regularity, f.band, f.tone]));
        meter.push(Float32Array.from({ length: rate }, (_, i) => {
          const t = i / rate - offset;
          return t >= 0 && t < .16 ? .014 * Math.sin(2 * Math.PI * hz * t) * Math.exp(-7 * t) : 0;
        }));
        assert.equal(replay([...frames(15), ...sound, ...frames(60)]), null, [rate, hz, offset].join('/'));
      }
    }
  }
});

test('a single steady tone after an immediate word does not add two seconds to the pause', () => {
  const tone = Array(120).fill([.006, 1, 0, true]);
  for (let pause = 500; pause <= 4000; pause += 100) {
    const delay = Math.max(1000, Math.ceil(pause / 40) * 40);
    assert.equal(replay([...spoken, ...tone], pause), spoken.length * 40 + delay);
  }
  // An interruption in the input must invalidate the earlier tone estimate.
  const detector = new SilenceDetector();
  let now = 0;
  const sample = ([rms, grade, band, single]) => detector.sample(rms, now += 40, 1200, grade, band, single);
  assert.ok(![...spoken, ...tone.slice(0, 29)].some(sample));
  detector.resume(now);
  assert.ok(!tone.slice(0, 29).some(sample));
  assert.ok(sample(tone[29]));
});

test('a soft word breaking a room tone gets the full pause even at the boundary', () => {
  const tone = Array(120).fill([.009, 0, 0, true]);
  for (const before of [0, 4, 20]) {
    for (const pause of [1200, 2000, 4000]) {
      const lead = tone.slice(0, before);
      const gap = tone.slice(0, pause / 40 - 1);
      const more = [[.0034, 1], [.008, 1], [.009, 2], [.005, 1]];
      const phrase = [...lead, ...spoken, ...gap, ...more];
      assert.equal(replay([...phrase, ...tone], pause), phrase.length * 40 + pause);
    }
  }
});

test('a slowly changing low vowel is distinct from a constant tone', () => {
  const vowel = Array.from({ length: 43 }, (_, i) => [.006 * (1 + .09 * Math.sin(i * .33)), 0]);
  const input = [...spoken, ...vowel];
  assert.equal(replay([...input, ...frames(45)]), input.length * 40 + 1200);
});

test('a sustained soft vowel with small natural level changes is not learned as background', () => {
  const vowel = Array.from({ length: 40 }, (_, i) => [i % 2 ? .009 : .0098, 2]);
  const utterance = [...spoken, ...frames(18), ...vowel];
  assert.equal(replay([...utterance, ...frames(40)]), utterance.length * 40 + 1200);
});

test('a quiet hum after an immediate first word cannot keep the microphone open indefinitely', () => {
  for (const pre of [0, 4, 20]) {
    for (const level of [.005, .006, .007, .010]) {
      const hum = Array.from({ length: 150 }, (_, i) => [level * (1 + .1 * Math.sin(i * .37)), 2]);
      const utterance = [...hum.slice(0, pre), ...spoken];
      const time = replay([...utterance, ...hum]);
      assert.ok(time >= utterance.length * 40 + 1200 && time <= utterance.length * 40 + 3440,
        JSON.stringify({ pre, level, time }));
    }
  }
});

test('a changed level or a short input loss invalidates the accumulated room estimate', () => {
  const tone = frames(45, .006, 2);
  const phrase = [...spoken, ...tone, ...frames(2, .011, 2), ...tone];
  assert.equal(replay([...phrase, ...frames(50)]), phrase.length * 40 + 1200);
  const detector = new SilenceDetector();
  let now = 0;
  const sample = ([rms, grade]) => detector.sample(rms, now += 40, 1200, grade);
  assert.ok(![...spoken, ...tone].some(sample));
  detector.resume(now);
  assert.ok(!tone.some(sample));
  assert.ok(!frames(29).some(sample));
  assert.equal(sample([.001, 0]), true);
});

test('a fluctuating tonal room sound below a louder word cannot hold the recorder open', () => {
  const room = Array.from({ length: 100 }, (_, i) => [[.009, .011, .012, .010][i % 4], 2]);
  const phrase = [...room.slice(0, 24), ...spoken];
  assert.equal(replay([...phrase, ...room]), phrase.length * 40 + 1200);
  // The room can also become quiet again. Do not permanently raise the
  // release threshold and lose a subsequent, much softer continuation.
  const again = [...phrase, ...frames(18), ...frames(6, .0055, 1)];
  assert.equal(replay([...again, ...frames(60)]), again.length * 40 + 1200);
});

test('a quiet first word alone is not enough to raise the release threshold', () => {
  const word = Array.from({ length: 60 }, (_, i) => [[.008, .010, .009, .010][i % 4], 2]);
  assert.equal(replay([...word, ...frames(60)]), word.length * 40 + 1200);
});

test('a quiet phrase over a known room sound cannot become the new noise floor', () => {
  for (const [level, soft] of [[.005, .009], [.006, .010], [.007, .011], [.007, .012]]) {
    const room = frames(20, level, 1);
    const words = Array.from({ length: 50 }, (_, i) => i % 5 > 1 ? [soft, 2] : [level, 1]);
    const phrase = [...room, ...spoken, ...words];
    assert.equal(replay([...phrase, ...frames(50, level, 1)]), phrase.length * 40 + 1200);
  }
});

test('weak taps in a known room do not mask the pause, but a softer vowel renews it', () => {
  const lead = frames(20, .005, 1);
  const phrase = [...lead, ...spoken];
  const taps = Array.from({ length: 50 }, (_, i) => i % 10 === 0 ? [.012, 0] : [.005, 1]);
  assert.equal(replay([...phrase, ...taps]), phrase.length * 40 + 1200);
  const more = [...phrase, ...taps.slice(0, 20), ...frames(6, .009, 2)];
  assert.equal(replay([...more, ...taps]), more.length * 40 + 1200);
});

test('sporadic taps in an uneven room after a loud word cannot prevent the next turn', () => {
  const room = [.003, .003, .0028, .003, .005, .006, .006, .006, .008, .009, .009, .006];
  const start = [...room.map(level => [level, 0]), ...frames(8, .11, 2)];
  const taps = Array.from({ length: 45 }, (_, i) => i % 9 === 8 ? [.009, 0] : [.0025, 0]);
  assert.equal(replay([...start, ...taps]), start.length * 40 + 1200);
  const again = [...start, ...taps.slice(0, 18), ...frames(6, .007, 2)];
  assert.equal(replay([...again, ...taps]), again.length * 40 + 1200);
  const quiet = [...start, ...frames(16), ...frames(4, .005, 1)];
  assert.equal(replay([...quiet, ...frames(50)]), quiet.length * 40 + 1200);
  // A short crescendo out of silence is not a room estimate.
  const rising = [...frames(15), ...room.slice(-6).map(level => [level, 0]), ...frames(8, .11, 2)];
  const soft = [...rising, ...frames(16, .002), ...frames(4, .006, 0)];
  assert.equal(replay([...soft, ...frames(50)]), soft.length * 40 + 1200);
});

test('a noisy consonant cannot raise the room estimate above the following voiced word', () => {
  const initial = frames(10, .055, 0);
  const vowel = [[.014, 2], [.016, 2], [.014, 1], [.018, 2], [.017, 2]];
  assert.equal(replay([...initial, ...frames(60)]), null);
  assert.equal(replay([...initial, ...vowel, ...frames(60)]), (initial.length + vowel.length) * 40 + 1200);
});

test('an unconnected worklet produces no levels, and a stopped worklet cannot emit again', () => {
  let Processor;
  const messages = [];
  class Worklet {
    port = { postMessage: data => messages.push(data) };
  }
  vm.runInNewContext(source, {
    AudioWorkletProcessor: Worklet, sampleRate: 48000,
    registerProcessor(name, implementation) { assert.equal(name, 'svc-mic-levels'); Processor = implementation; },
  });
  const worklet = new Processor();
  assert.equal(worklet.process([[]]), true);
  assert.equal(messages.length, 0);
  worklet.process([[new Float32Array(1920)]]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].timeMs, 40);
  worklet.port.onmessage();
  assert.equal(worklet.process([[new Float32Array(1920)]]), false);
  assert.equal(messages.length, 1);
});
