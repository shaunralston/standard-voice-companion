const VoiceMic = (() => {
  class SilenceDetector {
    constructor() {
      this.noise = 0.002;
      this.recent = [];
      this.lead = [];
      this.shortLead = false;
      this.roomThreshold = 0;
      this.roomMedian = 0;
      this.peak = 0;
      this.lastVoice = null;
      this.softStart = null;
      this.faint = false;
      this.steadyTail = null;
    }

    // An input gap is neither an onset nor part of a trailing pause.
    resume(now) {
      this.recent.length = 0;
      this.softStart = null;
      this.steadyTail = null;
      if (this.lead) this.lead.length = 0;
      if (this.lastVoice !== null) this.lastVoice = now;
    }

    // Estimate a running appliance's level from the 480 ms *before* the
    // first clear rise. A quiet first word alone cannot raise this threshold.
    trackRoom(rms) {
      if (this.lead) {
        if (rms < 0.018) {
          this.lead.push(rms);
          if (this.lead.length > 12) this.lead.shift();
          return;
        }
        const levels = this.lead.sort((a, b) => a - b);
        this.lead = null;
        this.shortLead = levels.length < 12;
        // A narrow middle half tolerates a few clicks or quiet gaps.
        if (levels.length === 12 && levels[3] > 0.0025) {
          this.roomMedian = levels[6];
          if (levels[9] < levels[3] * 2) this.roomThreshold = Math.min(0.017, levels[3] * 1.5);
        }
      }
      // If the room quiets down, restore sensitivity to soft continuations.
      if (rms < this.roomThreshold * 0.4) this.roomThreshold *= 0.9;
      if (rms < this.roomMedian * 0.3) this.roomMedian *= 0.9;
      this.peak = Math.max(this.peak, rms);
    }

    // In a louder, uneven room one isolated fluctuation can keep the mic
    // open for another full pause. Only discount it after much louder
    // speech. Repeated vowels or a second clear rise still renew the pause.
    isolatedTap(rms) {
      const floor = this.roomMedian;
      if (floor < 0.003 || this.peak < Math.max(0.08, 10 * floor) ||
          rms >= Math.min(0.012, 2 * floor)) return false;
      return this.recent.filter(frame => frame.regularity === 2).length < 2 &&
        this.recent.filter(frame => frame.rms > 1.5 * floor).length < 2;
    }

    // A steady background can sound like a never-ending vowel. A change
    // of pitch or a second harmonic breaks the run of single-tone frames.
    // Less certain sounds need two seconds at a similar level before the
    // noise floor can rise, followed by the full selected pause.
    trackTail(rms, now, tone) {
      if (rms < (this.faint ? 0.0013 : 0.0035) || rms >= 0.012) { this.steadyTail = null; return false; }
      const tail = this.steadyTail ??= { since: now, min: rms, max: rms, toneStart: null };
      // now is the end of the current 40 ms window. Never count time
      // before a device resumed, even if a tone spans that gap.
      if (tone && rms >= 0.004) tail.toneStart ??= Math.max(this.lastVoice, now - 40);
      else tail.toneStart = null;
      tail.confirmed = false;
      tail.min = Math.min(rms, tail.min);
      tail.max = Math.max(rms, tail.max);
      if (tail.min < tail.max * 0.68) { this.steadyTail = null; return false; }
      // After a clear drop, one second of an uninterrupted single tone
      // can count toward the selected pause. Restore sensitivity so a
      // soft word starting during that pause can still invalidate it.
      if (tail.toneStart !== null && now - tail.toneStart >= 1000 && this.peak >= 4 * tail.max) {
        tail.confirmed = true;
        this.roomThreshold = 0;
        this.noise = 0.002;
        this.lastVoice = tail.toneStart;
        this.recent.length = 0;
        tail.since = now;
        return true;
      }
      if (now - tail.since >= 2000) {
        this.faint = false;
        this.roomThreshold = Math.max(this.roomThreshold, tail.max * 1.2);
      }
      return false;
    }

    releaseThreshold(regularity) {
      // With no clear room estimate, keep unvoiced endings and quiet
      // continuations. Otherwise use the level heard before speech. An
      // estimate that follows the current phrase can erase its softer words.
      if (this.roomThreshold <= 0.004) return Math.max(0.004, this.noise * 1.8);
      // Roughly 1.5, 2 or 3 times the room level. A repeating vowel
      // needs less contrast with the room than an isolated tap.
      if (regularity === 2) return this.roomThreshold;
      return this.roomThreshold * (regularity === 1 ? 4 / 3 : 2);
    }

    // Whispers can lack a repeating vowel. Require both a change in
    // loudness and a change of energy band within the same short phrase.
    whispered(minimum, maximum) {
      if (maximum < 0.01 || minimum >= maximum * 0.6 ||
          this.recent.filter(frame => frame.regularity).length > 1) return false;
      const audible = this.recent.filter(frame => frame.rms >= 0.006);
      return audible.length >= 3 && audible.some(frame => frame.band > 0) && audible.some(frame => frame.band < 0);
    }

    // A tap over a hum can briefly look like a soft vowel. If the next
    // 400 ms stay at low volume with repeated tonal frames, discard this
    // tentative start. This fits inside even the shortest selectable pause.
    // A drop to quiet or a louder syllable confirms the word immediately.
    returnedToHum(rms, now, regularity) {
      const start = this.softStart;
      if (!start) return false;
      if (rms < 0.004 || rms >= 0.016) {
        this.softStart = null;
        return false;
      }
      if (regularity === 1) start.tones++;
      if (now - start.at < 400) return false;
      this.softStart = null;
      return start.tones >= 3;
    }

    // For a very quiet word, wait for a return to quiet. Require a quiet
    // lead-in before the last five frames and at least three frames with
    // some periodicity and a changing envelope. A flat tone isn't enough.
    faintWord(rms, maximum) {
      if (rms >= 0.002 || maximum < 0.005 || maximum >= 0.012 || this.lead?.length !== 12) return false;
      const syllable = this.recent.filter(frame => frame.rms >= 0.0025);
      return syllable.filter(frame => frame.periodic).length >= 3 &&
        syllable.some(frame => frame.rms < maximum * 0.8) &&
        this.lead.slice(0, 7).filter(level => level <= 0.0012).length >= 5;
    }

    sample(rms, now, silenceMs, regularity = 2, band = 0, tone = false) {
      const periodic = regularity > 0 && !tone;
      // Only use these very soft frames in the quiet-room check.
      if (rms < 0.004) regularity = 0;
      if (rms >= 0.018) this.faint = false;
      if (this.returnedToHum(rms, now, regularity)) {
        this.lastVoice = null;
        this.steadyTail = null;
        this.recent.length = 0;
        return false;
      }
      this.trackRoom(rms);
      const leftTone = this.steadyTail?.confirmed && !tone;
      if (!this.lead && this.lastVoice !== null && this.trackTail(rms, now, tone)) {
        return now - this.lastVoice >= silenceMs;
      }
      const active = !tone && rms >= Math.max(0.006, this.noise * (this.roomThreshold ? 2.3 : 2.6));
      this.recent.push({ active, rms, regularity, band, periodic });
      if (this.recent.length > 5) this.recent.shift();
      const levels = this.recent.map(frame => frame.rms);
      const minimum = Math.min(...levels);
      const maximum = Math.max(...levels);
      // A soft vowel can stay at a similar volume across several frames.
      // Require a much flatter envelope to classify tonal sound as a hum.
      const regularityPeak = Math.max(...this.recent.map(frame => frame.regularity));
      const steady = minimum > maximum * (regularityPeak === 2 || this.lastVoice !== null ? 0.96 : 0.84);
      // Starting immediately leaves no time to learn the room floor. A
      // weak, constant tone after speech might still be a held vowel.
      const flatNoise = !regularityPeak && (!this.shortLead || minimum > maximum * 0.995);
      if (!tone && this.recent.length === 5 && steady && maximum < 0.012 && (this.lastVoice === null || flatNoise)) {
        this.noise = Math.max(this.noise, minimum);
      }
      if (this.lastVoice === null) {
        if (this.faintWord(rms, maximum)) {
          this.faint = true;
          this.lead = null;
          this.lastVoice = now - 40; // The current 40 ms frame was already quiet.
          this.recent.length = 0;
          return false;
        }
        if (this.whispered(minimum, maximum)) {
          // The quiet start of a whisper may have looked like room noise.
          this.noise = 0.002;
          this.lead = null;
          this.roomThreshold = 0;
          this.lastVoice = now;
          this.recent.length = 0;
          return false;
        }
        // Allow a brief consonant or dropout. Short/soft words need stronger
        // evidence of voiced sound than sustained, louder speech.
        if (active) {
          const audible = this.recent.filter(frame => frame.active);
          const varied = audible.some(frame => frame.rms < maximum * 0.84);
          const voiced = (maximum >= 0.012 || varied) && audible.length >= 3 &&
            audible.filter(frame => frame.regularity === 2).length >= 2;
          // One weakly ringing frame among five noisy frames is insufficient.
          const sustained = audible.length === 5 && minimum >= 0.012 &&
            audible.reduce((sum, frame) => sum + frame.regularity, 0) >= 2;
          // A short, loud word can have just one voiced frame. Look for
          // four strong frames and a 20 dB fall, without a burst of hiss.
          const falling = maximum >= 0.09 && rms < maximum * 0.1 &&
            audible.filter(frame => frame.rms >= 0.012).length >= 4 &&
            audible.some(frame => frame.rms >= 0.05 && frame.regularity) &&
            audible.every(frame => frame.band >= 0);
          if (voiced || sustained || falling) {
            // A held vowel already sustained above the hum range should
            // not be discarded when the confirmation window expires.
            if (maximum < 0.016 && (!sustained || varied)) this.softStart = { at: now, tones: 0 };
            this.lastVoice = now;
            this.recent.length = 0;
            return false;
          }
          if (regularity) return false;
        }
      } else if (!this.isolatedTap(rms) && (
        (leftTone && rms >= 0.003) || (this.faint && !steady && rms >= 0.0013) ||
        rms >= this.releaseThreshold(regularity) ||
        (band && this.recent.at(-2)?.rms >= 0.007 && rms >= Math.max(0.006, this.roomThreshold)))) {
        // Renew the full selected pause, including for unvoiced consonants.
        this.lastVoice = now;
        return false;
      }
      // A machine tone should not raise the threshold for a first word.
      if (tone && this.lastVoice === null) return false;
      // Unvoiced consonants can be much louder than the first vowel.
      // Clip outliers relative to the previous estimate before smoothing.
      const clipped = Math.min(rms, 0.025, Math.max(0.006, this.noise * 4));
      this.noise = this.noise * 0.97 + clipped * 0.03;
      return this.lastVoice !== null && now - this.lastVoice >= silenceMs;
    }
  }

  class Meter {
    constructor(context) {
      this.context = context;
      this.stream = null;
      this.source = null;
      this.levels = null;
      this.workletReady = null;
      this.localSink = null;
      this.epoch = 0;
    }

    prepare() {
      // Loading code needs no microphone. Overlap it with the cue/quiet check.
      this.workletReady ??= (async () => {
        try {
          const url = chrome.runtime.getURL('mic-levels.js');
          await VoicePage.abortable(this.context.audioWorklet.addModule(url), AbortSignal.timeout(2000));
          return true;
        } catch { return false; }
      })();
      return this.workletReady;
    }

    async open(signal) {
      signal.throwIfAborted();
      const epoch = ++this.epoch;
      const limit = AbortSignal.any([signal, AbortSignal.timeout(45000)]);
      this.prepare();
      try {
        const request = () => navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false,
        });
        const permission = request().catch(async error => {
          // A just-released device can still be busy. Only retry that hardware
          // failure, once, before any click on ChatGPT's microphone.
          if (error.name !== 'NotReadableError') throw error;
          await VoicePage.delay(250, limit);
          if (epoch !== this.epoch) throw error;
          limit.throwIfAborted();
          return request();
        }).then(stream => {
          if (limit.aborted || epoch !== this.epoch) {
            stream.getTracks().forEach(track => track.stop());
            throw new DOMException('Capture cancelled', 'AbortError');
          }
          this.stream = stream;
        });
        await VoicePage.abortable(permission, limit);
        if (this.context.state !== 'running') await VoicePage.abortable(this.context.resume(), limit);
        if (!this.stream.getAudioTracks().some(track => track.readyState === 'live')) throw new Error();
      } catch (error) {
        this.release();
        if (signal.aborted) throw signal.reason;
        if (error.name === 'NotAllowedError') throw new Error('Microphone access was declined. Allow it for ChatGPT in Chrome’s site settings.');
        if (error.name === 'NotFoundError') throw new Error('Chrome couldn’t find a microphone.');
        if (error.name === 'TimeoutError') throw new Error('Microphone access timed out. Choose Start to try again.');
        throw new Error('The microphone is unavailable. Check the input device and choose Start.');
      }
      try {
        const useWorklet = await VoicePage.abortable(this.workletReady, limit);
        limit.throwIfAborted();
        this.source = this.context.createMediaStreamSource(this.stream);
        if (useWorklet) {
          try {
            this.levels = new AudioWorkletNode(this.context, 'svc-mic-levels', {
              numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit',
            });
          } catch { this.workletReady = Promise.resolve(false); }
        }
        if (!this.levels) {
          this.levels = this.context.createScriptProcessor(2048, 1, 1);
          this.localSink = this.context.createMediaStreamDestination();
        }
      } catch {
        this.release();
        if (signal.aborted) throw signal.reason;
        throw new Error('Couldn’t start the local microphone meter. Reload ChatGPT and choose Start.');
      }
    }

    async waitForSilence(getThreshold, checkRecording, signal, onReady, verify) {
      signal.throwIfAborted();
      const detector = new SilenceDetector();
      const levels = this.levels;
      const listeners = new AbortController();
      const options = { signal: listeners.signal };
      const tracks = this.stream.getAudioTracks();
      let lastCheck = -Infinity;
      let lastInput = performance.now();
      let interrupted = false;
      let ready = false;
      let verifying = false;
      let latestMs = 0;
      let watchdog;
      try {
        await new Promise((resolve, reject) => {
          const failed = () => reject(new Error('Microphone input stopped. Check the device and choose Start.'));
          const live = () => this.context.state === 'running' &&
            tracks.some(t => t.readyState === 'live' && t.enabled && !t.muted);
          const checkInput = () => {
            if (this.context.state === 'closed' || !tracks.some(t => t.readyState === 'live')) failed();
            if (!live()) interrupted = true;
          };
          signal.addEventListener('abort', () => reject(signal.reason), options);
          this.context.addEventListener('statechange', checkInput, options);
          for (const track of tracks) {
            track.addEventListener('ended', checkInput, options);
            track.addEventListener('mute', checkInput, options);
          }
          // A hung processor or muted input can otherwise leave the session
          // listening forever. Wall time is only a failure signal, never silence.
          watchdog = setInterval(() => {
            if (performance.now() - lastInput >= 4000) failed();
          }, 1000);
          // Keep following the microphone while the last tab-audio check
          // is in flight. A word, a lost device or a longer slider setting
          // can invalidate the pause before Chrome replies.
          const confirm = async () => {
            verifying = true;
            await verify(listeners.signal);
            verifying = false;
            if (listeners.signal.aborted || interrupted || !live() || performance.now() - lastInput > 200) return;
            if (latestMs - detector.lastVoice >= getThreshold() && checkRecording() !== false) resolve();
          };
          const sample = ({ rms, regularity, band, tone, timeMs }) => {
            try {
              if (!live()) { interrupted = true; return; }
              if (!Number.isFinite(rms) || !Number.isFinite(timeMs)) return failed();
              latestMs = timeMs;
              lastInput = performance.now();
              if (interrupted) {
                detector.resume(timeMs);
                interrupted = false;
                lastCheck = -Infinity;
              }
              const ended = detector.sample(rms, timeMs, getThreshold(), regularity, band, tone);
              if ((ended && !verifying) || timeMs - lastCheck >= 200) {
                lastCheck = timeMs;
                if (checkRecording() === false) return;
                if (!ready) { ready = true; onReady?.(); }
                if (ended && !verifying) {
                  if (verify) confirm().catch(reject);
                  else resolve();
                }
              }
            } catch (error) { reject(error); }
          };
          if (levels.port) {
            levels.addEventListener('processorerror', failed, options);
            levels.port.addEventListener('message', event => sample(event.data), options);
            levels.port.start();
          } else {
            const frames = new VoiceLevels(this.context.sampleRate, sample);
            levels.addEventListener('audioprocess', ({ inputBuffer }) => frames.push(inputBuffer.getChannelData(0)), options);
            // The output stays silent and is connected only to an unused local stream.
            levels.connect(this.localSink);
          }
          this.source.connect(levels);
          checkInput();
        });
      } finally {
        clearInterval(watchdog);
        listeners.abort();
      }
    }

    release() {
      this.epoch++;
      const { stream, source, levels, localSink } = this;
      this.stream = this.source = this.levels = this.localSink = null;
      // An already-disconnected node or closed port must not prevent the
      // remaining tracks from stopping, or strand the UI in Stopping.
      for (const input of [stream, localSink?.stream]) {
        for (const track of input?.getTracks() || []) {
          try { track.stop(); } catch { track.enabled = false; }
        }
      }
      for (const node of [source, levels]) {
        try { node?.disconnect(); } catch { /* Already disconnected. */ }
      }
      if (levels?.port) {
        try { levels.port.postMessage('stop'); } catch { /* Processor already gone. */ }
        levels.port.close();
      }
    }
  }
  return { Meter, SilenceDetector };
})();
