// This input-only worklet sends a volume level for each 40 ms of captured
// audio. Page timer throttling and gaps without input cannot count as silence.
class MicLevels extends AudioWorkletProcessor {
  constructor() {
    super();
    this.windowFrames = Math.round(sampleRate * 0.04);
    this.frames = 0;
    this.sum = 0;
    this.totalFrames = 0;
    this.stopped = false;
    this.port.onmessage = () => { this.stopped = true; };
  }

  process(inputs) {
    if (this.stopped) return false;
    const samples = inputs[0]?.[0];
    if (!samples) return true;
    for (const sample of samples) {
      this.sum += sample * sample;
      if (++this.frames === this.windowFrames) {
        this.totalFrames += this.frames;
        this.port.postMessage({
          rms: Math.sqrt(this.sum / this.frames),
          timeMs: this.totalFrames * 1000 / sampleRate,
        });
        this.frames = 0;
        this.sum = 0;
      }
    }
    return true;
  }
}

registerProcessor('svc-mic-levels', MicLevels);
