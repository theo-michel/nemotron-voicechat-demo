// Jitter buffer for agent speech: a plain ring of float samples at the
// context's native rate, drained one render quantum at a time.
//
// The model emits a *continuous* audio stream (silence included), so any latency
// we accumulate during a network hiccup would never drain on its own. maxLag caps
// it: past that we skip forward, trading a glitch for bounded conversation delay.
class PlaybackProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.cap = options.processorOptions?.capacitySeconds
      ? Math.round(sampleRate * options.processorOptions.capacitySeconds)
      : sampleRate * 30;
    this.maxLag = Math.round(sampleRate * (options.processorOptions?.maxLagSeconds ?? 1.0));
    this.dropped = 0;
    this.ring = new Float32Array(this.cap);
    this.r = 0;
    this.w = 0;
    this.avail = 0;
    this.blocks = 0;
    this.peak = 0;
    this.port.onmessage = (e) => {
      const d = e.data;
      if (d?.type === 'push') this.push(d.frame);
      else if (d?.type === 'flush') this.r = this.w = this.avail = 0;
    };
  }

  push(f32) {
    for (let i = 0; i < f32.length; i++) {
      this.ring[this.w] = f32[i];
      this.w = (this.w + 1) % this.cap;
      if (this.avail < this.cap) this.avail++;
      else this.r = (this.r + 1) % this.cap;
    }
    if (this.avail > this.maxLag) {
      const skip = this.avail - this.maxLag;
      this.r = (this.r + skip) % this.cap;
      this.avail -= skip;
      this.dropped += skip;
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0][0];
    for (let i = 0; i < out.length; i++) {
      if (this.avail > 0) {
        const s = this.ring[this.r];
        this.r = (this.r + 1) % this.cap;
        this.avail--;
        out[i] = s;
        const a = s < 0 ? -s : s;
        if (a > this.peak) this.peak = a;
      } else {
        out[i] = 0;
      }
    }

    if ((this.blocks++ & 7) === 0) {
      this.port.postMessage({
        type: 'state',
        peak: this.peak,
        bufferedMs: (this.avail / sampleRate) * 1000,
        droppedMs: (this.dropped / sampleRate) * 1000,
      });
      this.peak = 0;
    }
    return true;
  }
}

registerProcessor('playback-processor', PlaybackProcessor);
