// Vocal booth worker: pitch tracking (YIN), tuning targets, and pitch shifting (TD-PSOLA).
// Messages in: {id,type:'guide'|'take'|'tune'|'sync',...}; out: {id,...} or {id,err}.
const S = { take: null, g: {}, takes: {} };
const takeOf = p => (p && p.tkey ? S.takes[p.tkey] : S.take);

function decim(x, D) {
  const n = Math.floor(x.length / D), y = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < D; j++) s += x[i * D + j]; y[i] = s / D; }
  return y;
}

// Pitch track of a mono signal. Returns frame times (t0 + f*hop, seconds), midi (NaN = no pitch) and Hz (0 = none).
function track(x, sr) {
  const D = Math.max(1, Math.round(sr / 11025)), y = D > 1 ? decim(x, D) : x, fs = sr / D;
  const W = 512, H = 128, minL = Math.max(2, Math.floor(fs / 1000)), maxL = Math.min(W - 2, Math.ceil(fs / 70));
  const nF = Math.max(0, Math.floor((y.length - W - maxL) / H));
  const f0 = new Float32Array(nF), rms = new Float32Array(nF), d = new Float32Array(maxL + 2);
  let mx = 0;
  for (let f = 0; f < nF; f++) {
    const o = f * H; let e = 0;
    for (let i = 0; i < W; i++) { const v = y[o + i]; e += v * v; }
    rms[f] = Math.sqrt(e / W); if (rms[f] > mx) mx = rms[f];
  }
  const thr = Math.max(0.0015, mx * 0.018); // about -35 dB under the loudest moment
  for (let f = 0; f < nF; f++) {
    if (rms[f] < thr) { f0[f] = 0; continue; }
    const o = f * H; let run = 0, best = -1; d[0] = 1;
    for (let L = 1; L <= maxL; L++) {
      let s = 0;
      for (let i = 0; i < W; i++) { const t = y[o + i] - y[o + i + L]; s += t * t; }
      run += s; d[L] = run > 0 ? s * L / run : 1;
    }
    for (let L = minL; L < maxL; L++) { if (d[L] < 0.15) { while (L + 1 < maxL && d[L + 1] < d[L]) L++; best = L; break; } }
    if (best < 0) { let m = 1e9, bi = -1; for (let L = minL; L < maxL; L++) if (d[L] < m) { m = d[L]; bi = L; } if (m < 0.3) best = bi; }
    if (best > 0 && best < maxL) {
      const a = d[best - 1], b = d[best], c = d[best + 1], den = a - 2 * b + c;
      f0[f] = fs / (best + (den ? 0.5 * (a - c) / den : 0));
    } else f0[f] = 0;
  }
  const m = new Float32Array(nF);
  for (let f = 0; f < nF; f++) m[f] = f0[f] > 60 && f0[f] < 1100 ? 69 + 12 * Math.log2(f0[f] / 440) : NaN;
  const out = new Float32Array(nF);
  for (let f = 0; f < nF; f++) {
    if (m[f] !== m[f]) { out[f] = NaN; continue; }
    const w = [];
    for (let k = -3; k <= 3; k++) { const j = f + k; if (j >= 0 && j < nF && m[j] === m[j]) w.push(m[j]); }
    w.sort((a, b) => a - b);
    const med = w[w.length >> 1]; let v = m[f]; const dd = v - med;
    if (Math.abs(dd) > 9) v -= 12 * Math.round(dd / 12); // octave slips
    out[f] = v;
  }
  for (let f = 0; f < nF;) { // drop blips shorter than 3 frames
    if (out[f] !== out[f]) { f++; continue; }
    let g = f; while (g < nF && out[g] === out[g]) g++;
    if (g - f < 3) for (let k = f; k < g; k++) out[k] = NaN;
    f = g;
  }
  const hz = new Float32Array(nF);
  for (let f = 0; f < nF; f++) hz[f] = out[f] === out[f] ? 440 * Math.pow(2, (out[f] - 69) / 12) : 0;
  return { t0: W / 2 / fs, hop: H / fs, midi: out, f0: hz };
}

function at(tr, t) { const f = Math.round((t - tr.t0) / tr.hop); return f >= 0 && f < tr.midi.length ? tr.midi[f] : NaN; }

function scaleOf(tr) { // the 7 pitch classes the guide uses most
  const h = new Float64Array(12);
  for (const v of tr.midi) if (v === v) h[((Math.round(v) % 12) + 12) % 12]++;
  const total = h.reduce((a, b) => a + b, 0);
  if (!total) return [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  return [...h.keys()].sort((a, b) => h[b] - h[a]).slice(0, 7).filter(k => h[k] > 0).sort((a, b) => a - b);
}

// Pitch-synchronous overlap-add: shifts pitch by ratio per frame, keeps timing.
function psola(x, sr, tr) {
  const n = x.length, out = new Float32Array(n), ws = new Float32Array(n), nf = tr.f0.length;
  const fr = i => { const f = Math.round((i / sr - tr.t0) / tr.hop); return f < 0 ? 0 : f >= nf ? nf - 1 : f; };
  const uP = Math.round(0.005 * sr), M = [], P = [];
  let i = 0, pv = false;
  while (i < n) {
    const F = nf ? tr.f0[fr(i)] : 0, p = F > 0 ? Math.round(sr / F) : uP;
    if (F > 0 && pv && M.length) { // keep each mark at the same point of the cycle as the last
      const q = M[M.length - 1], h = p >> 1, r = Math.max(1, Math.round(p * 0.2));
      if (q - h >= 0) {
        let bj = i, bs = -Infinity;
        for (let j = i - r; j <= i + r; j++) {
          if (j - h < 0 || j + h >= n) continue;
          let s = 0; for (let k = -h; k < h; k++) s += x[q + k] * x[j + k];
          if (s > bs) { bs = s; bj = j; }
        }
        i = bj;
      }
    }
    M.push(i); P.push(p); pv = F > 0; i += p;
  }
  let k = 0, s = M.length ? M[0] : n;
  while (s < n) {
    const si = Math.round(s);
    while (k + 1 < M.length && Math.abs(M[k + 1] - si) <= Math.abs(M[k] - si)) k++;
    const t = M[k], L = P[k], f = fr(si), r = tr.f0[f] > 0 ? tr.ratio[f] : 1;
    for (let j = -L; j < L; j++) {
      const a = t + j, b = si + j;
      if (a < 0 || a >= n || b < 0 || b >= n) continue;
      const w = 0.5 - 0.5 * Math.cos(Math.PI * (j + L) / L);
      out[b] += x[a] * w; ws[b] += w;
    }
    s += L / (r > 0 ? r : 1);
  }
  for (let j = 0; j < n; j++) out[j] = ws[j] > 1e-3 ? out[j] / Math.max(ws[j], 0.6) : 0;
  return out;
}

function tune(p) {
  const T = takeOf(p); if (!T) throw new Error('No take yet');
  const tr = T.tr, n = tr.midi.length, G = p.key ? S.g[p.key] : null;
  const scale = Array.isArray(p.scale) && p.scale.length ? p.scale : G ? G.scale : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  const inS = v => scale.includes(((Math.round(v) % 12) + 12) % 12);
  const snap = (m, prev) => {
    if (prev === prev && Math.abs(m - prev) < 0.7 && inS(prev)) return prev; // don't flicker between two notes
    let best = Math.round(m), bd = 99;
    for (let c = Math.floor(m) - 2; c <= Math.ceil(m) + 2; c++) { if (!inS(c)) continue; const dd = Math.abs(c - m); if (dd < bd) { bd = dd; best = c; } }
    return best;
  };
  const ratio = new Float32Array(n), tm = new Float32Array(n), a = 1 - Math.exp(-tr.hop / Math.max(0.001, p.tau));
  let c = 0, prevT = NaN;
  // a pitch dropout of up to ~80 ms inside a note keeps the last correction, so no raw blips get through
  const gapEnd = new Int32Array(n).fill(-1), maxGap = Math.round(0.08 / tr.hop);
  for (let f = 0; f < n;) {
    if (tr.midi[f] === tr.midi[f]) { f++; continue; }
    let g = f; while (g < n && tr.midi[g] !== tr.midi[g]) g++;
    if (f > 0 && g < n && g - f <= maxGap) for (let k = f; k < g; k++) gapEnd[k] = g;
    f = g;
  }
  let lastR = 1;
  for (let f = 0; f < n; f++) {
    const m = tr.midi[f];
    if (m !== m) {
      if (gapEnd[f] >= 0) { ratio[f] = lastR; tm[f] = NaN; continue; }
      ratio[f] = 1; tm[f] = NaN; prevT = NaN; c = 0; lastR = 1; continue;
    }
    let T_ = NaN;
    if (p.mode === 'guide' && G) {
      const ts = p.start + tr.t0 + f * tr.hop; let g = NaN;
      for (const dt of [0, -0.03, 0.03, -0.06, 0.06]) { g = at(G, ts + dt); if (g === g) break; }
      if (g === g) { const gr = Math.round(g); T_ = gr + 12 * Math.round((m - gr) / 12); }
    }
    if (T_ !== T_) T_ = snap(m, prevT);
    prevT = T_;
    c += (T_ - m - c) * a;
    const sh = p.amount * c;
    ratio[f] = Math.pow(2, sh / 12); tm[f] = m + sh; lastR = ratio[f];
  }
  const f0 = tr.f0.slice(); // bridge short dropouts so the shifter keeps its pitch marks through them
  for (let f = 0; f < n;) {
    if (gapEnd[f] < 0) { f++; continue; }
    const g = gapEnd[f], a0 = f0[f - 1], a1 = f0[g];
    for (let k = f; k < g; k++) f0[k] = a0 + (a1 - a0) * (k - f + 1) / (g - f + 1);
    f = g;
  }
  const y = psola(T.x, T.sr, { t0: tr.t0, hop: tr.hop, f0, ratio });
  return { y, tm };
}

function sync(p) { // where in the song does the take sit? Match its notes against the guide's.
  const T = takeOf(p), G = S.g[p.key]; if (!T || !G) throw new Error('Needs a take and a guide');
  const tr = T.tr, hop = G.hop, nT = Math.floor(tr.midi.length * tr.hop / hop), tk = new Float32Array(nT);
  for (let i = 0; i < nT; i++) tk[i] = at(tr, tr.t0 + i * hop);
  const gm = G.midi, nG = gm.length;
  const score = (L, step) => {
    let sc = 0;
    for (let i = 0; i < nT; i += step) {
      const v = tk[i]; if (v !== v) continue;
      const j = i + L; if (j < 0 || j >= nG) continue;
      const g = gm[j]; if (g !== g) continue;
      let e = ((v - g) % 12 + 12) % 12; if (e > 6) e = 12 - e;
      sc += e < 1 ? 1 : -0.3;
    }
    return sc;
  };
  let best = -Infinity, bl = 0, La = -nT + 20, Lb = nG - 20;
  if (p.lo != null) La = Math.max(La, Math.floor((p.lo - G.t0 + tr.t0) / hop));
  if (p.hi != null) Lb = Math.min(Lb, Math.ceil((p.hi - G.t0 + tr.t0) / hop));
  for (let L = La; L < Lb; L += 3) { const s = score(L, 3); if (s > best) { best = s; bl = L; } }
  let b1 = -Infinity, l1 = bl;
  for (let L = bl - 4; L <= bl + 4; L++) { const s = score(L, 1); if (s > b1) { b1 = s; l1 = L; } }
  best = b1; bl = l1;
  let voiced = 0; for (let i = 0; i < nT; i++) if (tk[i] === tk[i]) voiced++;
  return { start: G.t0 - tr.t0 + bl * hop, score: voiced ? best / voiced : 0 };
}

self.onmessage = e => {
  const q = e.data;
  try {
    if (q.type === 'guide') {
      const tr = track(q.x, q.sr); tr.scale = scaleOf(tr); S.g[q.key] = tr;
      self.postMessage({ id: q.id, t0: tr.t0, hop: tr.hop, midi: tr.midi.slice(), scale: tr.scale });
    } else if (q.type === 'take') {
      const tr = track(q.x, q.sr), T = { x: q.x, sr: q.sr, tr }; if (q.tkey) S.takes[q.tkey] = T; else S.take = T;
      self.postMessage({ id: q.id, t0: tr.t0, hop: tr.hop, midi: tr.midi.slice() });
    } else if (q.type === 'tune') {
      const r = tune(q); self.postMessage({ id: q.id, y: r.y, tm: r.tm }, [r.y.buffer, r.tm.buffer]);
    } else if (q.type === 'drop') {
      delete S.takes[q.tkey]; self.postMessage({ id: q.id });
    } else if (q.type === 'rename') {
      if (S.takes[q.from]) { S.takes[q.tkey] = S.takes[q.from]; delete S.takes[q.from]; } self.postMessage({ id: q.id });
    } else if (q.type === 'has') {
      self.postMessage({ id: q.id, has: !!S.takes[q.tkey] });
    } else if (q.type === 'sync') {
      self.postMessage({ id: q.id, ...sync(q) });
    }
  } catch (err) { self.postMessage({ id: q.id, err: String(err && err.message || err) }); }
};
