// Vocal booth, live tune: pulls the microphone to the nearest note of the chosen key as you sing.
// Pitch: YIN on a decimated copy every 256 samples. Shift: two-tap delay-line pitch shifter with
// pitch-synchronous window length. Tight mode adds about 22 ms so each correction lands on the
// stretch of voice it was measured on (low-delay mode about 8 ms, but looser on vibrato and slides).
class BoothLive extends AudioWorkletProcessor {
  constructor() {
    super();
    this.N = 16384; this.buf = new Float32Array(this.N); this.w = 0;
    this.D = Math.max(1, Math.round(sampleRate / 11025)); this.fs = sampleRate / this.D;
    this.dN = 2048; this.dbuf = new Float32Array(this.dN); this.dw = 0; this.acc = 0; this.accN = 0;
    this.W = 256; this.maxL = Math.min(this.W - 2, Math.ceil(this.fs / 70)); this.minL = Math.max(2, Math.floor(this.fs / 1000));
    this.seg = new Float32Array(this.W + this.maxL + 2); this.d = new Float32Array(this.maxL + 2);
    this.scale = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]; this.amount = 1; this.tau = 0.02;
    this.c = 0; this.prevT = NaN; this.midi = NaN; this.tm = NaN; this.ratio = 1; this.rr = 1;
    this.win = Math.round(sampleRate * 0.015); this.nextWin = this.win; this.phi = 0;
    this.since = 0; this.sent = 0; this.lat = Math.round(0.022 * sampleRate); // lines the correction up with the voice it was measured on this.peak = 0.01; this.hold = 0;
    this.port.onmessage = e => { const q = e.data || {}; if (Array.isArray(q.scale) && q.scale.length) this.scale = q.scale; if (q.amount >= 0) this.amount = q.amount; if (q.tau > 0) this.tau = q.tau; if (q.lat >= 0) this.lat = Math.max(2, Math.round(q.lat / 1000 * sampleRate)); };
  }
  inS(v) { return this.scale.includes(((Math.round(v) % 12) + 12) % 12); }
  detect() {
    const W = this.W, maxL = this.maxL, n = W + maxL + 1, seg = this.seg, d = this.d;
    let j = (this.dw - n + this.dN) % this.dN, e = 0;
    for (let i = 0; i < n; i++) { seg[i] = this.dbuf[j]; j = (j + 1) % this.dN; }
    for (let i = 0; i < W; i++) e += seg[i] * seg[i];
    const rms = Math.sqrt(e / W);
    let f0 = 0;
    this.peak = Math.max(rms, this.peak * 0.9995);
    if (rms > Math.max(0.0006, this.peak * 0.02)) {
      let run = 0, best = -1; d[0] = 1;
      for (let L = 1; L <= maxL; L++) { let s = 0; for (let i = 0; i < W; i++) { const t = seg[i] - seg[i + L]; s += t * t; } run += s; d[L] = run > 0 ? s * L / run : 1; }
      for (let L = this.minL; L < maxL; L++) { if (d[L] < 0.2) { while (L + 1 < maxL && d[L + 1] < d[L]) L++; best = L; break; } }
      if (best < 0) { let mn = 1e9, bi = -1; for (let L = this.minL; L < maxL; L++) if (d[L] < mn) { mn = d[L]; bi = L; } if (mn < 0.4) best = bi; }
      if (best > 0 && best < maxL) { const a = d[best - 1], b = d[best], c = d[best + 1], den = a - 2 * b + c; f0 = this.fs / (best + (den ? 0.5 * (a - c) / den : 0)); }
    }
    const hop = 256 / sampleRate, al = 1 - Math.exp(-hop / Math.max(0.001, this.tau));
    if (f0 > 70 && f0 < 1100) {
      let m = 69 + 12 * Math.log2(f0 / 440);
      if (this.midi === this.midi && Math.abs(m - this.midi) > 9) m -= 12 * Math.round((m - this.midi) / 12); // octave slips
      this.midi = m; this.hold = Math.round(0.12 * sampleRate / 256);
      let T = NaN;
      if (this.prevT === this.prevT && Math.abs(m - this.prevT) < 0.7 && this.inS(this.prevT)) T = this.prevT;
      else { let bd = 99; for (let c = Math.floor(m) - 2; c <= Math.ceil(m) + 2; c++) { if (!this.inS(c)) continue; const dd = Math.abs(c - m); if (dd < bd) { bd = dd; T = c; } } }
      if (T !== T) T = Math.round(m);
      if (this.prevT !== this.prevT) this.c = 0;
      this.prevT = T;
      this.c += (T - m - this.c) * al;
      const sh = this.amount * this.c;
      this.ratio = Math.pow(2, sh / 12); this.tm = m + sh;
      const P = sampleRate / f0, k = Math.max(1, Math.round(0.015 * sampleRate / P));
      this.nextWin = Math.max(Math.round(0.008 * sampleRate), Math.min(Math.round(0.025 * sampleRate), Math.round(k * P)));
    } else if (this.hold > 0 && rms > 0.0006) {
      this.hold--;
    } else {
      this.hold = 0;
      this.c *= (1 - al); this.ratio = Math.pow(2, this.amount * this.c / 12); this.prevT = NaN; this.midi = NaN; this.tm = NaN;
    }
    if (++this.sent % 4 === 0) this.port.postMessage({ m: this.midi, t: this.tm, at: currentTime });
  }
  read(dl) { // linear-interpolated read dl samples in the past
    const p = this.w - dl, i = Math.floor(p), f = p - i, N = this.N;
    const a = this.buf[((i % N) + N) % N], b = this.buf[(((i + 1) % N) + N) % N];
    return a + (b - a) * f;
  }
  process(inputs, outputs) {
    const inp = inputs[0] && inputs[0][0], out = outputs[0];
    const n = out[0].length;
    for (let i = 0; i < n; i++) {
      const x = inp ? inp[i] : 0;
      this.buf[this.w % this.N] = x;
      this.acc += x; if (++this.accN === this.D) { this.dbuf[this.dw] = this.acc / this.D; this.dw = (this.dw + 1) % this.dN; this.acc = 0; this.accN = 0; }
      if (++this.since >= 256) { this.since = 0; this.detect(); }
      this.rr += (this.ratio - this.rr) * 0.004;
      if (Math.abs(1 - this.rr) < 0.002) this.phi += (this.phi < 0.5 ? -1 : 1) * (0.5 / sampleRate); // settle where one tap carries it all
      this.phi += (1 - this.rr) / this.win;
      if (this.phi >= 1 || this.phi < 0) { this.phi -= Math.floor(this.phi); this.win = this.nextWin; }
      const s1 = Math.sin(Math.PI * this.phi), g1 = s1 * s1, g2 = 1 - g1;
      const ph2 = this.phi + 0.5 >= 1 ? this.phi - 0.5 : this.phi + 0.5;
      const y = this.read(this.phi * this.win + this.lat) * g1 + this.read(ph2 * this.win + this.lat) * g2;
      this.w++;
      for (let c = 0; c < out.length; c++) out[c][i] = y * 1.18;
    }
    if (this.w > 1e9) this.w = this.w % this.N + this.N; // keep the counter small, same position mod N
    return true;
  }
}
registerProcessor('booth-live', BoothLive);
