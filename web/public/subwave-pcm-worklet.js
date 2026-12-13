class PcmMixSender extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufSize = 1024;
    this.bufL = new Float32Array(this.bufSize);
    this.bufR = new Float32Array(this.bufSize);
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const chL = input[0];
    const chR = input[1] || chL;
    if (!chL) return true;
    for (let i = 0; i < chL.length; i++) {
      this.bufL[this.offset] = chL[i];
      this.bufR[this.offset] = chR ? chR[i] : chL[i];
      this.offset++;
      if (this.offset >= this.bufSize) {
        const out = new Int16Array(this.bufSize * 2);
        for (let j = 0; j < this.bufSize; j++) {
          const l = Math.max(-1, Math.min(1, this.bufL[j]));
          const r = Math.max(-1, Math.min(1, this.bufR[j]));
          out[j * 2] = l < 0 ? l * 0x8000 : l * 0x7fff;
          out[j * 2 + 1] = r < 0 ? r * 0x8000 : r * 0x7fff;
        }
        this.port.postMessage(out.buffer, [out.buffer]);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('subwave-pcm-sender', PcmMixSender);
