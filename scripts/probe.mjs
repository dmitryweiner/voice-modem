// The channel probe: a known test signal that two devices play to each other
// over the channel being studied (the air of a room, a call), and an
// analysis of what each of them recorded. The page is probe.html on the dev
// server: `npm run dev:lan`, then https://<this computer>:5173/probe.html on
// both devices; the recordings land in recordings/ (gitignored).
//
//   node scripts/probe.mjs signal          # (re)build recordings/probe-signal.wav and probe-end.wav
//   node scripts/probe.mjs analyze         # every recording not analysed yet
//   node scripts/probe.mjs analyze recordings/2026-12-20-110507-phone.wav
//
// The signal, at 16 kHz and the peak level of the modem, after a marker
// chirp: silence (the noise of the room), a sweep 100 Hz – 7 kHz (the
// frequency response and the distortion of speaker and microphone), a
// steady tone and steady noise in the band of the modem (whether something
// on the way — a noise suppressor, an automatic gain — turns them down over
// seconds), a train of short chirps (the clock offset of the two devices,
// samples lost or repeated on the way, the echo of the room: the "direct"
// figure of `Reverb` in modem-sim), then frames of the modem, short and as
// long as a frame of each mode gets (`modem-cli decode --frames`). The
// analysis prints a report for every playing of the signal found in a
// recording, and writes it next to the recording (.txt). Needs ffmpeg and
// cargo.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { END_TEXT } from '../src/probe/signal.ts';

const RATE = 16_000;
/** The peak level of the modem's transmissions (`TxConfig::default`). */
const LEVEL = 0.5;
const DIR = 'recordings';
const SIGNAL = join(DIR, 'probe-signal.wav');
const END = join(DIR, 'probe-end.wav');
const LAYOUT = join(DIR, 'probe-signal.json');
const quiet = { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 1 << 30 };

// ---------------------------------------------------------------- signals

const seconds = (s) => Math.round(s * RATE);

/** Hann edges of `edge` samples, in place. */
function taper(samples, edge) {
  for (let n = 0; n < edge && n < samples.length; n++) {
    const w = 0.5 - 0.5 * Math.cos((Math.PI * n) / edge);
    samples[n] *= w;
    samples[samples.length - 1 - n] *= w;
  }
  return samples;
}

/** A linear chirp from f0 to f1 Hz. */
function chirp(len, f0, f1, edge) {
  const T = len / RATE;
  const out = new Float64Array(len);
  for (let n = 0; n < len; n++) {
    const t = n / RATE;
    out[n] = LEVEL * Math.sin(2 * Math.PI * (f0 * t + ((f1 - f0) * t * t) / (2 * T)));
  }
  return taper(out, edge);
}

/** An exponential sweep from f0 to f1 Hz; its frequency at t s is f0·(f1/f0)^(t/T). */
function sweep(len, f0, f1) {
  const T = len / RATE;
  const k = Math.log(f1 / f0);
  const out = new Float64Array(len);
  for (let n = 0; n < len; n++) out[n] = LEVEL * Math.sin(((2 * Math.PI * f0 * T) / k) * (Math.exp((k * n) / RATE / T) - 1));
  return taper(out, seconds(0.02));
}

function tone(len, hz) {
  const out = new Float64Array(len);
  for (let n = 0; n < len; n++) out[n] = LEVEL * Math.sin((2 * Math.PI * hz * n) / RATE);
  return taper(out, seconds(0.02));
}

/** Deterministic random numbers (xorshift32), uniform in [0, 1). */
function random(seed) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 2 ** 32;
  };
}

/** Steady noise with a flat spectrum from f0 to f1 Hz, its RMS that of the carriers of the fast modes. */
function bandNoise(len, f0, f1) {
  let size = 1;
  while (size < len) size <<= 1;
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const next = random(7);
  for (let k = 1; k < size / 2; k++) {
    const hz = (k * RATE) / size;
    if (hz < f0 || hz > f1) continue;
    const phase = 2 * Math.PI * next();
    re[k] = Math.cos(phase);
    im[k] = Math.sin(phase);
    re[size - k] = re[k];
    im[size - k] = -im[k];
  }
  fft(re, im, true);
  const out = re.slice(0, len);
  const scale = LEVEL / 2.8 / rms(out);
  for (let n = 0; n < len; n++) out[n] = Math.max(-LEVEL, Math.min(LEVEL, out[n] * scale));
  return taper(out, seconds(0.02));
}

const MARKER = { len: seconds(1), f0: 400, f1: 3600, edge: seconds(0.02) };
const CHIRP = { len: seconds(0.05), f0: 700, f1: 2800, edge: seconds(0.005) };
const markerWave = () => chirp(MARKER.len, MARKER.f0, MARKER.f1, MARKER.edge);
const chirpWave = () => chirp(CHIRP.len, CHIRP.f0, CHIRP.f1, CHIRP.edge);

// ---------------------------------------------------------------- numbers

function rms(x, from = 0, to = x.length) {
  let sum = 0;
  for (let n = from; n < to; n++) sum += x[n] * x[n];
  return Math.sqrt(sum / Math.max(1, to - from));
}

const dB = (power) => 10 * Math.log10(Math.max(power, 1e-20));
const fixed = (value, digits = 1) => (Number.isFinite(value) ? (value >= 0 ? '+' : '') + value.toFixed(digits) : '—');
const median = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : NaN;
};

/** In-place radix-2 FFT of a power-of-two length; the inverse divides by the length. */
function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = ((inverse ? 2 : -2) * Math.PI) / len;
    const half = len >> 1;
    for (let k = 0; k < half; k++) {
      const wr = Math.cos(angle * k);
      const wi = Math.sin(angle * k);
      for (let i = k; i < n; i += len) {
        const j = i + half;
        const br = re[j] * wr - im[j] * wi;
        const bi = re[j] * wi + im[j] * wr;
        re[j] = re[i] - br;
        im[j] = im[i] - bi;
        re[i] += br;
        im[i] += bi;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

/** c[n] = Σ x[n+k]·h[k] for every n where h fits in x (overlap-save). */
function correlate(x, h) {
  const m = h.length;
  let size = 1;
  while (size < 4 * m) size <<= 1;
  const step = size - m + 1;
  const hr = new Float64Array(size);
  const hi = new Float64Array(size);
  hr.set(h);
  fft(hr, hi);
  const out = new Float64Array(Math.max(0, x.length - m + 1));
  for (let start = 0; start < out.length; start += step) {
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    re.set(x.subarray(start, Math.min(x.length, start + size)));
    fft(re, im);
    for (let k = 0; k < size; k++) {
      const r = re[k] * hr[k] + im[k] * hi[k];
      im[k] = im[k] * hr[k] - re[k] * hi[k];
      re[k] = r;
    }
    fft(re, im, true);
    out.set(re.subarray(0, Math.min(step, out.length - start)), start);
  }
  return out;
}

/** The peak of a parabola through three neighbouring values, as an offset from the middle one. */
const vertex = (a, b, c) => (a - 2 * b + c === 0 ? 0 : (0.5 * (a - c)) / (a - 2 * b + c));

const hann = (len) => Float64Array.from({ length: len }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (n + 0.5)) / len));
const WINDOW = 1024;
const HANN = hann(WINDOW);
const HANN_POWER = HANN.reduce((sum, w) => sum + w * w, 0);

/** |X|² of a Hann-windowed piece of x from `at`. */
function spectrum(x, at) {
  const re = new Float64Array(WINDOW);
  const im = new Float64Array(WINDOW);
  for (let n = 0; n < WINDOW; n++) re[n] = (x[at + n] ?? 0) * HANN[n];
  fft(re, im);
  return Float64Array.from({ length: WINDOW / 2 }, (_, k) => re[k] * re[k] + im[k] * im[k]);
}

/** The mean power of x from `from` to `to` in each bin (Welch), scaled so that a band's sum is its power. */
function welch(x, from, to) {
  const sum = new Float64Array(WINDOW / 2);
  let count = 0;
  for (let at = from; at + WINDOW <= to; at += WINDOW / 2, count++) {
    const power = spectrum(x, at);
    for (let k = 0; k < power.length; k++) sum[k] += power[k];
  }
  return sum.map((value) => (2 * value) / Math.max(1, count) / WINDOW / HANN_POWER);
}

const BIN_HZ = RATE / WINDOW;
function bandPower(psd, f0, f1) {
  let sum = 0;
  for (let k = Math.ceil(f0 / BIN_HZ); k <= Math.floor(f1 / BIN_HZ) && k < psd.length; k++) sum += psd[k];
  return sum;
}

// ---------------------------------------------------------------- files

function readWav16(path) {
  const bytes = readFileSync(path);
  let at = 12;
  while (at + 8 <= bytes.length) {
    const id = bytes.toString('ascii', at, at + 4);
    const len = bytes.readUInt32LE(at + 4);
    if (id === 'data') {
      const data = bytes.subarray(at + 8, at + 8 + len);
      return Float64Array.from({ length: data.length >> 1 }, (_, n) => data.readInt16LE(2 * n) / 32_767);
    }
    at += 8 + len + (len & 1);
  }
  throw new Error(`${path}: no data`);
}

function writeWav16(path, samples) {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((x, n) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x)) * 32_767), 2 * n));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  writeFileSync(path, Buffer.concat([header, data]));
}

/** Any recording as 16 kHz mono float samples, by ffmpeg, and the same as a WAV file for modem-cli. */
function readRecording(path, wav) {
  execFileSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', '-i', path, '-ac', '1', '-ar', String(RATE), '-c:a', 'pcm_f32le', wav],
    quiet,
  );
  const bytes = readFileSync(wav);
  let at = 12;
  while (at + 8 <= bytes.length) {
    const id = bytes.toString('ascii', at, at + 4);
    const len = bytes.readUInt32LE(at + 4);
    if (id === 'data') {
      const data = bytes.subarray(at + 8, Math.min(bytes.length, at + 8 + len));
      return Float64Array.from({ length: data.length >> 2 }, (_, n) => data.readFloatLE(4 * n));
    }
    at += 8 + len + (len & 1);
  }
  throw new Error(`${path}: no data`);
}

function modemCli(...args) {
  execFileSync('cargo', ['build', '--release', '--quiet', '-p', 'modem-cli'], { stdio: 'inherit' });
  return execFileSync('target/release/modem-cli', args, quiet);
}

// ---------------------------------------------------------------- the signal

/** Bytes that do not deflate, so that a broadcast piece fills its frame. */
function randomBytes(len, seed) {
  const next = random(seed);
  return Buffer.from(Array.from({ length: len }, () => Math.floor(next() * 256)));
}

/** Frames of the modem: a short text and a frame as long as the mode gets (a broadcast piece of a file). */
const FRAMES = [
  ['r1', 59],
  ['r3', 250],
  ['f1', 2041],
  ['f2', 4087],
];
const TEXT = 'Probe: forty bytes of a short text frame';

function buildSignal() {
  mkdirSync(DIR, { recursive: true });
  const temp = mkdtempSync(join(tmpdir(), 'voice-modem-probe-'));
  const parts = [];
  let length = 0;
  const add = (samples) => {
    parts.push(samples);
    const start = length;
    length += samples.length;
    return { start, end: length };
  };
  const silence = (s) => add(new Float64Array(seconds(s)));

  silence(0.5);
  const marker = add(markerWave());
  const relative = ({ start, end }) => ({ start: start - marker.start, end: end - marker.start });
  const layout = { rate: RATE, level: LEVEL, markerAt: marker.start, marker: MARKER, chirp: CHIRP };
  layout.quiet = relative(silence(2));
  layout.sweep = { ...relative(add(sweep(seconds(6), 100, 7000))), f0: 100, f1: 7000 };
  silence(1);
  layout.tone = { ...relative(add(tone(seconds(6), 1517))), hz: 1517 };
  silence(1);
  layout.noise = { ...relative(add(bandNoise(seconds(6), 750, 2750))), f0: 750, f1: 2750 };
  silence(1);
  const period = seconds(0.4);
  const train = new Float64Array(40 * period);
  train.set(chirpWave(), 0);
  for (let k = 1; k < 40; k++) train.set(chirpWave(), k * period);
  layout.chirps = { ...relative(add(train)), count: 40, period };
  silence(1);
  layout.frames = [];
  for (const [mode, bytes] of FRAMES) {
    const text = join(temp, `${mode}-text.wav`);
    modemCli('encode', TEXT, '-o', text, '--mode', mode);
    layout.frames.push({ name: `${mode.toUpperCase()}, a short text`, ...relative(add(readWav16(text))) });
    silence(1);
    const file = join(temp, `probe-${mode}.bin`);
    writeFileSync(file, randomBytes(bytes, bytes));
    const full = join(temp, `${mode}-full.wav`);
    modemCli('encode', '--file', file, '--times', '1', '-o', full, '--mode', mode);
    layout.frames.push({ name: `${mode.toUpperCase()}, an announce and a full frame`, ...relative(add(readWav16(full))) });
    silence(1);
  }
  silence(1);
  const samples = new Float64Array(length);
  let at = 0;
  for (const part of parts) {
    samples.set(part, at);
    at += part.length;
  }
  writeWav16(SIGNAL, samples);
  writeFileSync(LAYOUT, JSON.stringify(layout, null, 2));
  // What ends the measurement of the receiver's speed on the device, a second of silence after
  // it. From a station of its own: from the signal's it would be taken for a repeat of its frame #0.
  modemCli('encode', END_TEXT, '-o', END, '--pause', '1', '--station', '2');
  rmSync(temp, { recursive: true });
  console.log(`${SIGNAL}: ${(length / RATE).toFixed(1)} s; its layout in ${LAYOUT}; ${END}`);
}

// ---------------------------------------------------------------- the analysis

/** Where the signal starts in a recording: the peaks of the marker, by normalised correlation. */
function findMarkers(x, signalLength) {
  const marker = markerWave();
  const norm = Math.sqrt(marker.reduce((sum, v) => sum + v * v, 0));
  const c = correlate(x, marker);
  const energy = new Float64Array(x.length + 1);
  for (let n = 0; n < x.length; n++) energy[n + 1] = energy[n] + x[n] * x[n];
  const score = (n) => c[n] / norm / Math.sqrt(Math.max(1e-12, energy[n + marker.length] - energy[n]));
  const found = [];
  for (let n = 0; n < c.length; n++) {
    const value = Math.abs(score(n));
    if (value < 0.1) continue;
    const last = found.at(-1);
    if (last && n - last.at < signalLength / 2) {
      if (value > last.score) Object.assign(last, { at: n, score: value });
    } else found.push({ at: n, score: value });
  }
  return found;
}

/** Arrival of each chirp of the train, from the position of the marker; the clock ratio and slips. */
function chirpTrain(x, at, layout) {
  const h = chirpWave();
  // A taper over the whole chirp is a taper of its spectrum: low sidelobes, a clean echo profile.
  const kernel = h.map((v, n) => v * (0.5 - 0.5 * Math.cos((2 * Math.PI * (n + 0.5)) / h.length)));
  const energy = kernel.reduce((sum, v, n) => sum + v * h[n], 0);
  const dot = (position) => {
    let sum = 0;
    for (let k = 0; k < kernel.length; k++) sum += (x[position + k] ?? 0) * kernel[k];
    return sum;
  };
  const { count, period } = layout.chirps;
  const arrivals = [];
  let expected = at + layout.chirps.start;
  for (let k = 0; k < count; k++) {
    const from = Math.round(expected) - 400;
    const values = Array.from({ length: 801 }, (_, i) => dot(from + i));
    const largest = Math.max(...values.map(Math.abs));
    // The first peak near the largest: the direct sound, not a stronger reflection.
    let best = values.findIndex(
      (v, i) =>
        Math.abs(v) >= 0.5 * largest &&
        i > 0 &&
        i < 800 &&
        Math.abs(v) >= Math.abs(values[i - 1]) &&
        Math.abs(v) >= Math.abs(values[i + 1]),
    );
    if (best < 0) best = values.findIndex((v) => Math.abs(v) === largest);
    const peak = from + best + vertex(Math.abs(values[best - 1] ?? 0), Math.abs(values[best]), Math.abs(values[best + 1] ?? 0));
    arrivals.push(peak);
    expected = peak + period;
  }
  const steps = arrivals.slice(1).map((a, k) => a - arrivals[k]);
  const step = median(steps);
  const ratio = step / period;
  // A buffer lost or added by a sound system moves every later chirp by its length, tens of
  // samples or more (128 at 48 kHz are 43 here). A few samples back and forth are two paths a
  // fraction of a millisecond apart, a table under the speaker, taking turns at being the peak.
  const late = arrivals.map((a, k) => a - arrivals[0] - k * step);
  const slips = [];
  for (let k = 3; k + 3 <= late.length; k++) {
    const shift = median(late.slice(k, k + 3)) - median(late.slice(k - 3, k));
    if (Math.abs(shift) >= 10 && !slips.some((slip) => k - slip.before < 3)) slips.push({ before: k, samples: shift });
  }
  const wander = Math.max(...late) - Math.min(...late);
  const jitter = rms(steps.map((s) => s - step).filter((d) => Math.abs(d) <= 3));

  // The echo profile: the squared correlation around each arrival, averaged.
  const before = 320;
  // Up to 375 ms, short of the next chirp.
  const after = 6000;
  const profile = new Float64Array(before + after);
  for (const arrival of arrivals) {
    const centre = Math.round(arrival);
    for (let lag = -before; lag < after; lag++) profile[lag + before] += (dot(centre + lag) / energy) ** 2 / arrivals.length;
  }
  const floor = profile.slice(0, before - 48).reduce((sum, v) => sum + v, 0) / (before - 48);
  const sum = (from, to) => {
    let total = 0;
    for (let lag = from; lag < to; lag++) total += profile[lag + before] - floor;
    return total;
  };
  // The correlation of the chirp with itself: how a single path spreads over the lags.
  const self = (lag) => {
    let c = 0;
    for (let k = 0; k < kernel.length; k++) c += (h[k + lag] ?? 0) * kernel[k];
    return (c / energy) ** 2;
  };
  const shape = Float64Array.from({ length: 2 * kernel.length + 1 }, (_, i) => self(i - kernel.length));
  const spread = shape.slice(kernel.length - 16, kernel.length + 17).reduce((total, v) => total + v, 0);
  const paths = sum(-16, 17) / spread;
  // The reflections: what is left after the direct path and its own sidelobes.
  let reflected = 0;
  for (let lag = 17; lag < after; lag++) reflected += profile[lag + before] - floor - paths * (shape[lag + kernel.length] ?? 0);
  const direct = paths * shape.reduce((total, v) => total + v, 0);
  // Reverberation time from the decay of the energy still to come (Schroeder), −5 to −20 dB.
  const tail = new Float64Array(after + 1);
  for (let lag = after - 1; lag >= 17; lag--) {
    tail[lag] = tail[lag + 1] + Math.max(0, profile[lag + before] - floor - paths * (shape[lag + kernel.length] ?? 0));
  }
  const level = (lag) => dB(tail[lag] / tail[17]);
  const t5 = tail.findIndex((_, lag) => lag >= 17 && level(lag) <= -5);
  const t20 = tail.findIndex((_, lag) => lag >= 17 && level(lag) <= -20);
  const rt60 = t5 > 0 && t20 > t5 && t20 - t5 > seconds(0.01) ? ((t20 - t5) / RATE) * 4 : NaN;
  return {
    arrivals,
    ratio,
    slips,
    wander,
    jitter,
    directDb: dB(direct / reflected),
    rt60,
    echoToNoise: dB(paths / floor),
    gain: Math.sqrt(Math.max(paths, 0)),
  };
}

/** Amplitude and phase of a tone in pieces of 0.1 s. */
function toneTrace(x, from, to, hz) {
  const piece = seconds(0.1);
  const out = [];
  for (let at = from; at + piece <= to; at += piece) {
    let re = 0;
    let im = 0;
    for (let n = at; n < at + piece; n++) {
      const angle = (2 * Math.PI * hz * n) / RATE;
      re += x[n] * Math.cos(angle);
      im -= x[n] * Math.sin(angle);
    }
    out.push({ amplitude: (2 * Math.hypot(re, im)) / piece, phase: Math.atan2(im, re) });
  }
  return out;
}

function analyse(path) {
  const notesPath = path.replace(/\.wav$/, '.json');
  const notes = existsSync(notesPath) ? JSON.parse(readFileSync(notesPath, 'utf8')) : null;
  const layout = JSON.parse(readFileSync(LAYOUT, 'utf8'));
  const temp = mkdtempSync(join(tmpdir(), 'voice-modem-probe-'));
  const wav16 = join(temp, '16k.wav');
  const x = readRecording(path, wav16);
  const lines = [];
  const say = (line = '') => lines.push(line);

  say(`# ${basename(path)}: ${(x.length / RATE).toFixed(1)} s`);
  if (notes) {
    const { settings, baseLatency, outputLatency } = notes.infoStart;
    say(`Device: ${notes.label}; ${notes.userAgent}`);
    say(
      `Audio: ${notes.sampleRate} Hz; latency ${(1000 * baseLatency).toFixed(0)} + ${(1000 * outputLatency).toFixed(0)} ms; microphone as opened: ` +
        ['echoCancellation', 'noiseSuppression', 'autoGainControl', 'sampleRate', 'channelCount', 'latency']
          .map((key) => `${key} ${JSON.stringify(settings[key])}`)
          .join(', '),
    );
    // The first seconds bring what the microphone had buffered before the recording started.
    const first = notes.clock[Math.min(5, notes.clock.length - 1)];
    const last = notes.clock.at(-1);
    if (first && last && last[0] > first[0]) {
      const micRate = ((last[1] - first[1]) / (last[0] - first[0])) * 1000;
      const sound = last[3] > first[3] ? (((last[2] - first[2]) * 1000) / (last[3] - first[3]) - 1) * 1e6 : NaN;
      say(
        `Clocks against the page's: the microphone delivers ${micRate.toFixed(0)} samples/s (${fixed((micRate / notes.sampleRate - 1) * 1e6, 0)} ppm, blocks of 2048 make this rough); the output ${fixed(sound, 0)} ppm`,
      );
    }
    const a = notes.infoStart.frames;
    const b = notes.infoEnd.frames;
    say(
      `Frames the browser dropped: ${a && b ? b.total - b.delivered - (a.total - a.delivered) + ` of ${b.total - a.total}` : 'not reported'}`,
    );
  }
  let peak = 0;
  let clipped = 0;
  for (const v of x) {
    peak = Math.max(peak, Math.abs(v));
    if (Math.abs(v) > 0.98) clipped++;
  }
  say(`Peak ${fixed(20 * Math.log10(peak))} dBFS, ${clipped} samples at full scale`);

  const signalLength = readWav16(SIGNAL).length;
  const markers = findMarkers(x, signalLength);
  if (markers.length === 0) say('\nThe signal was not heard in this recording.');
  const own = (at) =>
    notes?.plays.some(({ atSample }) => Math.abs((atSample / notes.sampleRate) * RATE + layout.markerAt - at) < seconds(1.5)) ?? false;

  const decoded = (() => {
    try {
      return modemCli('decode', wav16, '--frames');
    } catch (error) {
      return String(error.stdout ?? '') + String(error.stderr ?? '');
    }
  })()
    .split('\n')
    .map((line) => line.match(/^\s*([\d.]+) s\s+(\S+) dB\s+(\S+) Hz {2}(.*)$/))
    .filter(Boolean)
    .map(([, time, snr, shift, text]) => ({ at: Number(time) * RATE, snr: Number(snr), shift: Number(shift), text }));

  for (const { at, score } of markers) {
    const train = chirpTrain(x, at, layout);
    const r = train.ratio;
    const pos = (relative) => Math.round(at + relative * r);
    say(
      `\n## The signal at ${(at / RATE).toFixed(1)} s — ${own(at) ? 'played by this device' : 'from the other device'} (marker ${score.toFixed(2)})`,
    );

    // Noise, from the middle of the silence.
    const noise = welch(x, pos(layout.quiet.start + seconds(0.5)), pos(layout.quiet.end - seconds(0.1)));
    const noiseBand = bandPower(noise, 750, 2750);
    say(
      `Noise: ${fixed(dB(bandPower(noise, 50, 7950)))} dBFS over the whole band, ${fixed(dB(bandPower(noise, 50, 300)))} below 300 Hz, ${fixed(dB(noiseBand))} in the band of the modem (750–2750 Hz)`,
    );

    // The steady tone: its level over time, its frequency, the modem's kind of SNR.
    const trace = toneTrace(x, pos(layout.tone.start + seconds(0.2)), pos(layout.tone.end - seconds(0.2)), layout.tone.hz / r);
    const levels = trace.map(({ amplitude }) => 20 * Math.log10(Math.max(amplitude, 1e-9)));
    const turns = trace.slice(1).map((t, k) => {
      let d = t.phase - trace[k].phase;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      return d;
    });
    const turn = median(turns);
    const jumps = turns.map((d, k) => ({ at: (k + 1) * 0.1, d: d - turn })).filter(({ d }) => Math.abs(d) > 0.6);
    const tonePower = trace.reduce((sum, { amplitude }) => sum + (amplitude * amplitude) / 2, 0) / trace.length;
    const toneHz = layout.tone.hz / r + turn / (2 * Math.PI * 0.1);
    say(
      `Tone ${layout.tone.hz} Hz at ${fixed(20 * Math.log10(LEVEL))} dBFS sent: heard at ${fixed(dB(tonePower * 2))} dBFS (peak), ` +
        `at the start ${fixed(levels[0])}, after 1 s ${fixed(levels[10])}, 3 s ${fixed(levels[30])}, at the end ${fixed(levels.at(-1))}; ` +
        `as ${toneHz.toFixed(2)} Hz${jumps.length ? `; phase jumps at ${jumps.map(({ at: t, d }) => `${t.toFixed(1)} s (${d.toFixed(1)} rad)`).join(', ')}` : ''}`,
    );
    say(
      `SNR as the modem counts it (a tone at full level, the noise of the modem's band spread over 8 kHz): ${fixed(dB(tonePower / ((noiseBand / 2000) * 8000)))} dB; in the band itself ${fixed(dB(tonePower / noiseBand))} dB`,
    );

    // The steady noise of the modem's band: does something turn it down?
    const noiseTrace = [];
    for (let s = 0.25; s + 0.25 <= 5.75; s += 0.25) {
      const psd = welch(x, pos(layout.noise.start + seconds(s)), pos(layout.noise.start + seconds(s + 0.25)));
      noiseTrace.push(dB(bandPower(psd, 750, 2750)));
    }
    say(
      `Steady noise in the band, sent ${fixed(dB((LEVEL / 2.8) ** 2) - dB(LEVEL ** 2 / 2))} dB against the tone: heard ${fixed(median(noiseTrace) - dB(tonePower))} dB; ` +
        `its level over 6 s: ${noiseTrace
          .filter((_, i) => i % 4 === 0)
          .map((v) => fixed(v - noiseTrace[0]))
          .join(' ')} dB`,
    );

    // The sweep: response and distortion in third octaves.
    const { start, end, f0, f1 } = layout.sweep;
    const T = (end - start) / RATE;
    const bands = new Map();
    for (let at2 = pos(start); at2 + WINDOW <= pos(end); at2 += WINDOW / 4) {
      const t = (at2 + WINDOW / 2 - pos(start)) / r / RATE;
      if (t < 0.05 || t > T - 0.05) continue;
      const hz = f0 * (f1 / f0) ** (t / T);
      const power = spectrum(x, at2);
      const peakAt = (f) => {
        const k = Math.round(f / r / BIN_HZ);
        let best = 0;
        for (let j = k - 2; j <= k + 2; j++) best = Math.max(best, power[j] ?? 0);
        return best;
      };
      const band = Math.round(3 * Math.log2(hz / 1000));
      const entry = bands.get(band) ?? { fundamental: 0, harmonics: 0, count: 0 };
      entry.fundamental += peakAt(hz);
      entry.harmonics += 2 * hz < 7900 ? peakAt(2 * hz) + (3 * hz < 7900 ? peakAt(3 * hz) : 0) : NaN;
      entry.count++;
      bands.set(band, entry);
    }
    const sine = (LEVEL * HANN.reduce((sum, w) => sum + w, 0)) ** 2 / 4;
    say('Response to the sweep, dB against what was sent, and the 2nd and 3rd harmonics against it:');
    say(
      [...bands.entries()]
        .toSorted(([a], [b]) => a - b)
        .map(([band, { fundamental, harmonics, count }]) => {
          const hz = 1000 * 2 ** (band / 3);
          const name = hz >= 1000 ? `${(hz / 1000).toFixed(1)}k` : hz.toFixed(0);
          return `  ${name.padStart(4)} Hz ${fixed(dB(fundamental / count / sine)).padStart(6)} dB, harmonics ${fixed(dB(harmonics / fundamental)).padStart(6)} dB`;
        })
        .join('\n'),
    );

    // The chirp train.
    say(
      `Clocks: the recording runs ${fixed((r - 1) * 1e6, 0)} ppm against the player (from 40 chirps over 16 s); timing jitter ${train.jitter.toFixed(2)} samples; ` +
        (train.slips.length
          ? `SAMPLES LOST OR ADDED: ${train.slips.map(({ before: k, samples }) => `${fixed(samples, 0)} before chirp ${k}`).join(', ')}`
          : 'no samples lost or added') +
        `; the arrivals wander by ${train.wander.toFixed(1)} samples in all`,
    );
    say(
      `Room: the direct sound against all reflections (as "direct" of Reverb in modem-sim) ${fixed(train.directDb)} dB; reverberation time about ${Number.isFinite(train.rt60) ? train.rt60.toFixed(2) : '—'} s; ` +
        `the direct sound ${fixed(20 * Math.log10(train.gain))} dB against what was sent, ${fixed(train.echoToNoise)} dB above the floor of the measurement`,
    );

    // The frames.
    say('Frames of the modem (modem-cli decode --frames):');
    for (const frame of layout.frames) {
      const from = pos(frame.start) - seconds(0.3);
      const to = pos(frame.end);
      const heard = decoded.filter(({ at: t }) => t >= from && t < to);
      say(`  ${frame.name} (${((frame.end - frame.start) / RATE).toFixed(1)} s):`);
      if (heard.length === 0) say('      nothing');
      for (const { at: t, snr, text } of heard)
        say(`      ${((t - at) / RATE / r).toFixed(1).padStart(6)} s  ${fixed(snr).padStart(6)} dB  ${text}`);
    }
  }
  const unplaced = decoded.filter(({ at: t }) => !markers.some(({ at: m }) => t >= m - seconds(1) && t < m + signalLength));
  if (unplaced.length) {
    say('\nFrames outside the signal:');
    for (const { at: t, snr, text } of unplaced) say(`  ${(t / RATE).toFixed(1).padStart(7)} s  ${fixed(snr).padStart(6)} dB  ${text}`);
  }
  rmSync(temp, { recursive: true });
  const report = lines.join('\n') + '\n';
  writeFileSync(path.replace(/\.wav$/, '.txt'), report);
  console.log(report);
}

// ---------------------------------------------------------------- command line

const [command, ...paths] = process.argv.slice(2);
if (command === 'signal') buildSignal();
else if (command === 'analyze') {
  if (!existsSync(LAYOUT)) buildSignal();
  const all = readdirSync(DIR)
    .filter((name) => name.endsWith('.wav') && !name.startsWith('probe-') && !existsSync(join(DIR, name.replace(/\.wav$/, '.txt'))))
    .map((name) => join(DIR, name));
  const chosen = paths.length ? paths : all;
  if (chosen.length === 0) console.log(`Nothing new in ${DIR}/.`);
  for (const path of chosen) analyse(path);
} else {
  console.log('node scripts/probe.mjs signal | analyze [recording.wav ...]');
  process.exitCode = 1;
}
