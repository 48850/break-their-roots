// Vocal booth recorder: hands the microphone's samples to the page, stamped with the context frame they started at.
class BoothRec extends AudioWorkletProcessor {
  constructor() { super(); this.on = true; this.port.onmessage = e => { if (e.data === 'stop') this.on = false; }; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && this.on) this.port.postMessage({ f: currentFrame, d: ch.slice(0) });
    return this.on;
  }
}
registerProcessor('booth-rec', BoothRec);
