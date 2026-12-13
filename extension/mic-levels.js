// Shared by the input-only worklet and the local ScriptProcessor fallback.
// Keep only one 40 ms window of downsampled values. Only time, volume and
// coarse indicators of repetition, frequency band and a steady tone leave it.
class VoiceLevels {
  constructor(rate, emit) {
    this.rate = rate;
    this.emit = emit;
    this.windowFrames = Math.round(rate * 0.04);
    this.stride = Math.max(1, Math.round(rate / 4000));
    this.bins = new Float32Array(Math.floor(this.windowFrames / this.stride));
    this.frames = this.total = this.energy = this.partial = 0;
    this.toneReference = null;
  }

  // A short voiced vowel is more regular than most taps or bursts of noise.
  // Normalized autocorrelation over speech periods. The comparison needs
  // only ~160 bins per window. No pitch or samples leave this function.
  classify(frame) {
    const bins = this.bins;
    let mean = 0;
    for (let i = 0; i < bins.length; i++) mean += bins[i];
    mean /= bins.length;
    let power = 0, adjacent = 0, second = 0;
    for (let i = 0; i < bins.length; i++) {
      bins[i] -= mean;
      power += bins[i] * bins[i];
      if (i) adjacent += bins[i] * bins[i - 1];
      if (i > 1) second += bins[i] * bins[i - 2];
    }
    // Ignore mostly high-frequency clicks and very slow fluctuations.
    // The bins are averages at about 4 kHz. Compare their energy with
    // the full input and reject extreme correlations of adjacent bins.
    if (power * this.stride < this.energy * 0.45 ||
        adjacent < -0.3 * power || adjacent > 0.97 * power) {
      frame.band = this.spectralBand(power, adjacent, second);
      return;
    }
    let sum = power * 2;
    let best = 0, lowest = 0, shortLag = false;
    const rate = this.rate / this.stride;
    for (let lag = 1; lag < rate / 70; lag++) {
      sum -= bins[bins.length - lag] ** 2 + bins[lag - 1] ** 2;
      if (lag < Math.floor(rate / 400) || sum < 1e-8) continue;
      let dot = 0;
      for (let j = lag; j < bins.length; j++) dot += bins[j] * bins[j - lag];
      const similarity = 2 * dot / sum;
      if (similarity < lowest) lowest = similarity;
      if (similarity > best) {
        best = similarity;
        shortLag = lag < rate / 320;
      }
    }
    // A repeating tone mixed with a tap should not look like a whisper.
    if (best < 0.43) {
      frame.band = this.spectralBand(power, adjacent, second);
      return;
    }
    // Near the shortest lag a smooth noise burst can resemble a cycle.
    if (shortLag && best < 0.95) return;
    // A single tone repeats almost as well with its sign reversed half a
    // cycle later. Count it and very smooth low-frequency rumble as weaker
    // evidence. A tap over a faint hum should not sound like a short word.
    frame.regularity = best >= 0.65 && best + lowest >= 0.05 && adjacent <= 0.9 * power ? 2 : 1;
  }

  // Whispered speech has little periodicity. Look for transitions between
  // lower resonances (+1) and hiss (-1). The energy left after averaging
  // and the first two autocorrelations approximate the shape of the band.
  spectralBand(power, adjacent, second) {
    if (power < 1e-10) return 0;
    const fraction = power * this.stride / this.energy;
    const low = fraction >= 0.5 && adjacent < 0.8 * power && (adjacent / power) ** 2 - second / power >= 0.15;
    if (!low && fraction > 0.3) return 0;
    // Require energy throughout the window to exclude brief impulses.
    const size = Math.floor(this.bins.length / 4);
    for (let start = 0; start < size * 4; start += size) {
      let part = 0;
      for (let i = start; i < start + size; i++) part += this.bins[i] ** 2;
      if (part < 0.05 * power) return 0;
    }
    return low ? 1 : -1;
  }

  // For a single sine wave, the sum of samples equidistant on either
  // side of a point is proportional to the sample at that point. Check
  // this across the frame at a spacing of about 0.75 ms. Harmonics of a
  // held vowel usually break that relationship. Keep the fit local.
  toneFit() {
    const bins = this.bins;
    let xx = 0, yy = 0, xy = 0;
    for (let i = 3; i < bins.length - 3; i++) {
      const x = bins[i], y = bins[i - 3] + bins[i + 3];
      xx += x * x;
      yy += y * y;
      xy += x * y;
    }
    if (!xx) return null;
    const slope = xy / xx;
    // Require the residual energy to be within 0.1% of the input.
    return yy - xy * slope <= 0.001 * xx ? slope / 2 : null;
  }

  push(samples) {
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i];
      this.energy += sample * sample;
      this.partial += sample;
      if (++this.frames % this.stride === 0) {
        this.bins[this.frames / this.stride - 1] = this.partial / this.stride;
        this.partial = 0;
      }
      if (this.frames !== this.windowFrames) continue;
      this.total += this.frames;
      const rms = Math.sqrt(this.energy / this.frames);
      const frame = { rms, regularity: 0, band: 0, timeMs: this.total * 1000 / this.rate };
      // Fit the unmodified bins before classify() removes their mean.
      const fit = rms >= 0.002 && rms < 0.012 ? this.toneFit() : null;
      if (rms >= 0.002) this.classify(frame);
      // A change in the fit breaks the run, even when each window alone
      // looks tonal. Compare with the first window to catch slow glides.
      if (fit === null || frame.band || frame.regularity === 2) {
        this.toneReference = null;
      } else if (this.toneReference !== null && Math.abs(fit - this.toneReference) > 0.005) {
        this.toneReference = fit;
      } else {
        this.toneReference ??= fit;
        frame.tone = true;
      }
      this.bins.fill(0);
      this.frames = this.energy = this.partial = 0;
      this.emit(frame);
    }
  }
}

if (typeof AudioWorkletProcessor !== 'undefined') {
  class MicLevels extends AudioWorkletProcessor {
    constructor() {
      super();
      this.levels = new VoiceLevels(sampleRate, frame => this.port.postMessage(frame));
      this.port.onmessage = () => { this.levels = null; };
    }

    process(inputs) {
      if (!this.levels) return false;
      const samples = inputs[0]?.[0];
      if (samples) this.levels.push(samples);
      return true;
    }
  }
  registerProcessor('svc-mic-levels', MicLevels);
}
