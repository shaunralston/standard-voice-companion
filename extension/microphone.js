const VoiceMic = (() => {
  class SilenceDetector {
    constructor() {
      this.noise = 0.003;
      this.onset = null;
      this.lastVoice = null;
    }

    sample(rms, now, silenceMs) {
      const threshold = Math.max(0.012, this.noise * 3);
      // A lower release threshold keeps soft endings within the utterance.
      if (rms >= threshold * (this.lastVoice === null ? 1 : 0.65)) {
        this.onset ??= now;
        if (this.lastVoice !== null || now - this.onset >= 140) this.lastVoice = now;
      } else {
        this.onset = null;
        this.noise = this.noise * 0.97 + Math.min(rms, 0.025) * 0.03;
      }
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

    async open(signal) {
      signal.throwIfAborted();
      const epoch = ++this.epoch;
      const limit = AbortSignal.any([signal, AbortSignal.timeout(45000)]);
      try {
        const permission = navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false,
        }).then(stream => {
          if (limit.aborted || epoch !== this.epoch) {
            stream.getTracks().forEach(track => track.stop());
            throw new DOMException('Capture cancelled', 'AbortError');
          }
          this.stream = stream;
        });
        await VoicePage.abortable(permission, limit);
        if (this.context.state !== 'running') await VoicePage.abortable(this.context.resume(), limit);
      } catch (error) {
        this.release();
        if (signal.aborted) throw signal.reason;
        if (error.name === 'NotAllowedError') throw new Error('Microphone access was declined. Allow it for ChatGPT in Chrome’s site settings.');
        if (error.name === 'NotFoundError') throw new Error('Chrome couldn’t find a microphone.');
        if (error.name === 'TimeoutError') throw new Error('Microphone access timed out. Choose Start to try again.');
        throw new Error('The microphone is unavailable. Check the input device and choose Start.');
      }
      try {
        this.workletReady ??= this.context.audioWorklet.addModule(chrome.runtime.getURL('mic-levels.js')).then(() => true, () => false);
        const useWorklet = await VoicePage.abortable(this.workletReady, limit);
        limit.throwIfAborted();
        this.source = this.context.createMediaStreamSource(this.stream);
        if (useWorklet) {
          this.levels = new AudioWorkletNode(this.context, 'svc-mic-levels', {
            numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit',
          });
        } else {
          // Some site policies block loading a worklet module. This local
          // Web Audio callback still follows captured frames in hidden tabs.
          this.levels = this.context.createScriptProcessor(2048, 1, 1);
          this.localSink = this.context.createMediaStreamDestination();
        }
      } catch {
        this.release();
        if (signal.aborted) throw signal.reason;
        throw new Error('Couldn’t start the local microphone meter. Reload ChatGPT and choose Start.');
      }
    }

    async waitForSilence(getThreshold, checkRecording, signal, onSpeech = () => {}) {
      signal.throwIfAborted();
      const detector = new SilenceDetector();
      const levels = this.levels;
      const listeners = new AbortController();
      const options = { signal: listeners.signal };
      const tracks = this.stream.getAudioTracks();
      let lastCheck = -Infinity;
      try {
        await new Promise((resolve, reject) => {
          const failed = () => reject(new Error('Microphone input stopped. Check the device and choose Start.'));
          const checkInput = () => {
            if (this.context.state !== 'running' || !tracks.some(t => t.readyState === 'live' && !t.muted)) failed();
          };
          signal.addEventListener('abort', () => reject(signal.reason), options);
          this.context.addEventListener('statechange', checkInput, options);
          for (const track of tracks) {
            track.addEventListener('ended', checkInput, options);
            track.addEventListener('mute', checkInput, options);
          }
          const sample = (rms, timeMs) => {
            try {
              if (timeMs - lastCheck >= 240) {
                checkRecording();
                lastCheck = timeMs;
              }
              const waiting = detector.lastVoice === null;
              const done = detector.sample(rms, timeMs, getThreshold());
              if (waiting && detector.lastVoice !== null) onSpeech();
              if (done) resolve();
            } catch (error) { reject(error); }
          };
          if (levels.port) {
            levels.addEventListener('processorerror', failed, options);
            levels.port.addEventListener('message', event => sample(event.data.rms, event.data.timeMs), options);
            levels.port.start();
          } else {
            let timeMs = 0;
            levels.addEventListener('audioprocess', ({ inputBuffer }) => {
              const frames = inputBuffer.getChannelData(0);
              let sum = 0;
              for (const value of frames) sum += value * value;
              timeMs += inputBuffer.duration * 1000;
              sample(Math.sqrt(sum / frames.length), timeMs);
            }, options);
            // The output stays silent and is connected only to an unused local stream.
            levels.connect(this.localSink);
          }
          this.source.connect(levels);
          checkInput();
        });
      } finally {
        listeners.abort();
      }
    }

    release() {
      this.epoch++;
      this.stream?.getTracks().forEach(track => track.stop());
      this.source?.disconnect();
      if (this.levels?.port) {
        this.levels.port.postMessage('stop');
        this.levels.port.close();
      }
      this.levels?.disconnect();
      this.localSink?.stream.getTracks().forEach(track => track.stop());
      this.stream = this.source = this.levels = this.localSink = null;
    }
  }
  return { Meter, SilenceDetector };
})();
