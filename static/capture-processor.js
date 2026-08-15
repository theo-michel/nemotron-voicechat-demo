// Accumulates mic audio into ~80 ms frames at the context's native rate.
// Rate conversion, Int16 packing and base64 all happen on the main thread so
// there is exactly one resampler per direction.
class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const frameMs = options.processorOptions?.frameMs ?? 80;
    this.size = Math.round((sampleRate * frameMs) / 1000);
    this.buf = new Float32Array(this.size);
    this.n = 0;
    this.muted = false;
    this.peak = 0;
    this.blocks = 0;
    this.port.onmessage = (e) => {
      if (e.data?.type === 'mute') this.muted = !!e.data.value;
    };
  }

  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch) return true;

    for (let i = 0; i < ch.length; i++) {
      const s = this.muted ? 0 : ch[i];
      const a = s < 0 ? -s : s;
      if (a > this.peak) this.peak = a;
      this.buf[this.n++] = s;
      if (this.n === this.size) {
        const frame = this.buf.slice(0);
        this.port.postMessage({ type: 'audio', frame }, [frame.buffer]);
        this.n = 0;
      }
    }

    if ((this.blocks++ & 7) === 0) {
      this.port.postMessage({ type: 'level', peak: this.peak });
      this.peak = 0;
    }
    return true;
  }
}

registerProcessor('capture-processor', CaptureProcessor);
