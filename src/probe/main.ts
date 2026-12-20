// The channel probe (probe.html, dev server only): records the microphone
// through the same audio path as the modem — engine.ts and its AudioWorklet,
// the same constraints, the same blocks — plays a known test signal into it
// the way the modem plays a transmission, and sends the recording with notes
// on the device to the dev server for `node scripts/probe.mjs analyze`.
// Afterwards it can feed the recording through the modem worker as fast as
// the device allows: how much faster than real time the receiver is there.
import { startAudio, type AudioInfo, type AudioSession } from '../audio/engine';
import { coreClient } from '../worker/client';
import { fileBase, Recording } from './recording';
import { END_TEXT } from './signal';

function element<T extends HTMLElement>(id: string, kind: new () => T): T {
  const found = document.getElementById(id);
  if (!(found instanceof kind)) throw new Error(`#${id} is missing`);
  return found;
}

const label = element('label', HTMLInputElement);
const startButton = element('start', HTMLButtonElement);
const playButton = element('play', HTMLButtonElement);
const stopButton = element('stop', HTMLButtonElement);
const measureButton = element('measure', HTMLButtonElement);
const status = element('status', HTMLParagraphElement);
label.value = /Android|iPhone|iPad/.test(navigator.userAgent) ? 'phone' : 'laptop';

interface Probe {
  audio: AudioSession;
  recording: Recording;
  /** The test signal at the rate of the device. */
  signal: Float32Array<ArrayBuffer>;
  started: Date;
  infoStart: AudioInfo;
  /** Every second: performance.now(), samples recorded, the clock of the sound against the page's. */
  clock: number[][];
  /** Where in the recording this device started to play the signal, samples. */
  plays: { atSample: number; samples: number }[];
  playing: boolean;
  wakeLock: WakeLockSentinel | null;
  timers: number[];
}

let probe: Probe | null = null;
/** The recording sent last, for the measurement of the receiver. */
let last: { recording: Recording; sampleRate: number; base: string } | null = null;
/** Samples per block, as the worklet hands them to the worker. */
const BLOCK = 2048;

/** A sound of the probe from the dev server, resampled by the browser to the rate of the device. */
async function loadSound(name: string, sampleRate: number): Promise<Float32Array<ArrayBuffer>> {
  const response = await fetch(`/__probe/${name}`);
  if (!response.ok) throw new Error(await response.text());
  const decoder = new OfflineAudioContext(1, 1, sampleRate);
  const buffer = await decoder.decodeAudioData(await response.arrayBuffer());
  return buffer.getChannelData(0).slice();
}

const onOff = (value: unknown) => (value === true ? 'on' : value === false ? 'off' : 'unknown');

function render(): void {
  if (!probe) return;
  const { audio, recording, plays, playing, infoStart } = probe;
  const seconds = recording.length / audio.sampleRate;
  const level = 20 * Math.log10(Math.max(audio.meter().peak, 1e-5));
  const { settings, frames } = audio.info();
  const dropped =
    frames && infoStart.frames ? frames.total - frames.delivered - (infoStart.frames.total - infoStart.frames.delivered) : null;
  status.textContent = [
    `Recording: ${seconds.toFixed(1)} s at ${audio.sampleRate} Hz, level ${level.toFixed(0)} dB`,
    `Played here: ${plays.length}${playing ? ', playing…' : ''}`,
    `Microphone as opened: echo cancellation ${onOff(settings.echoCancellation)}, noise suppression ${onOff(settings.noiseSuppression)}, auto gain ${onOff(settings.autoGainControl)}`,
    `Frames the browser dropped: ${dropped ?? 'not reported'}`,
  ].join('\n');
}

async function start(): Promise<void> {
  startButton.disabled = true;
  measureButton.disabled = true;
  last = null;
  status.textContent = 'Starting…';
  const audio = await startAudio();
  const recording = new Recording();
  const signal = await loadSound('probe-signal.wav', audio.sampleRate);
  const wakeLock = 'wakeLock' in navigator ? await navigator.wakeLock.request('screen').catch(() => null) : null;
  const current: Probe = {
    audio,
    recording,
    signal,
    started: new Date(),
    infoStart: audio.info(),
    clock: [],
    plays: [],
    playing: false,
    wakeLock,
    timers: [],
  };
  audio.port.onmessage = (event: MessageEvent<unknown>) => {
    if (event.data instanceof Float32Array) recording.add(event.data);
    else if (event.data === 'idle') current.playing = false;
  };
  const tick = () => {
    const info = audio.info();
    current.clock.push([performance.now(), recording.length, info.contextTime, info.performanceTime]);
  };
  tick();
  current.timers.push(window.setInterval(tick, 1000), window.setInterval(render, 250));
  probe = current;
  playButton.disabled = false;
  stopButton.disabled = false;
}

function play(): void {
  if (!probe || probe.playing) return;
  // The whole signal at once, as the modem hands over a transmission.
  const samples = probe.signal.slice();
  probe.plays.push({ atSample: probe.recording.length, samples: samples.length });
  probe.playing = true;
  probe.audio.port.postMessage(samples, [samples.buffer]);
}

async function upload(name: string, body: Blob): Promise<void> {
  const response = await fetch(`/__probe/upload?name=${encodeURIComponent(name)}`, { method: 'POST', body });
  if (!response.ok) throw new Error(`${name}: ${await response.text()}`);
}

async function stop(): Promise<void> {
  if (!probe) return;
  const { audio, recording, started, plays, clock, infoStart, wakeLock, timers } = probe;
  probe = null;
  for (const timer of timers) window.clearInterval(timer);
  playButton.disabled = true;
  stopButton.disabled = true;
  const infoEnd = audio.info();
  audio.stop();
  await wakeLock?.release();
  const base = fileBase(label.value, started);
  const seconds = recording.length / audio.sampleRate;
  status.textContent = `Sending ${seconds.toFixed(0)} s…`;
  const notes = {
    label: label.value,
    userAgent: navigator.userAgent,
    sampleRate: audio.sampleRate,
    startedAt: started.toISOString(),
    samples: recording.length,
    plays,
    infoStart,
    infoEnd,
    clock,
  };
  await upload(`${base}.wav`, new Blob([recording.wav(audio.sampleRate)], { type: 'audio/wav' }));
  await upload(`${base}.json`, new Blob([JSON.stringify(notes, null, 2)], { type: 'application/json' }));
  status.textContent = `Sent: recordings/${base}.wav, ${seconds.toFixed(0)} s.`;
  last = { recording, sampleRate: audio.sampleRate, base };
  startButton.disabled = false;
  measureButton.disabled = false;
}

/** Feeds the last recording through the modem worker as fast as it goes, then a frame that marks the end. */
async function measure(): Promise<void> {
  if (!last) return;
  const { recording, sampleRate, base } = last;
  startButton.disabled = true;
  measureButton.disabled = true;
  const end = await loadSound('probe-end.wav', sampleRate);
  const core = coreClient(() => new Worker(new URL('../worker/modem.worker.ts', import.meta.url), { type: 'module' }));
  const counts = { texts: 0, lost: 0 };
  let finish: ((at: number) => void) | null = null;
  const finished = new Promise<number>((resolve) => {
    finish = resolve;
  });
  core.onEvent((event) => {
    if (event.kind === 'frameLost') counts.lost++;
    if (event.kind !== 'message') return;
    if (event.text === END_TEXT) finish?.(performance.now());
    else counts.texts++;
  });
  const channel = new MessageChannel();
  // One way: the modem answers nothing; what it would transmit goes nowhere.
  await core.start(sampleRate, channel.port2, { name: '', manualPtt: false, oneWay: true, password: '', mode: null });
  channel.port1.onmessage = () => {};
  const blocks = [...recording.blocks(BLOCK)];
  // A frame cut off by the end of the recording is waited for to its end, the longest 16 s:
  // the end mark must not start inside it.
  for (let at = 0; at < 16 * sampleRate; at += BLOCK) blocks.push(new Float32Array(BLOCK));
  for (let at = 0; at < end.length; at += BLOCK) blocks.push(end.slice(at, at + BLOCK));
  const seconds = blocks.reduce((sum, block) => sum + block.length, 0) / sampleRate;
  status.textContent = `Measuring the receiver on ${seconds.toFixed(0)} s of sound…`;
  const started = performance.now();
  for (const block of blocks) channel.port1.postMessage(block, [block.buffer]);
  const timeout = new Promise<null>((resolve) => window.setTimeout(() => resolve(null), (4 * seconds + 60) * 1000));
  const ended = await Promise.race([finished, timeout]);
  await core.stop();
  const elapsed = ended === null ? null : (ended - started) / 1000;
  const result = {
    userAgent: navigator.userAgent,
    cores: navigator.hardwareConcurrency,
    sampleRate,
    seconds,
    elapsed,
    speed: elapsed === null ? null : seconds / elapsed,
    ...counts,
  };
  await upload(`${base}-receiver.json`, new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }));
  status.textContent =
    elapsed === null
      ? `The receiver did not get to the end of ${seconds.toFixed(0)} s in ${(4 * seconds + 60).toFixed(0)} s.`
      : `Receiver: ${seconds.toFixed(0)} s of sound in ${elapsed.toFixed(1)} s, ${(seconds / elapsed).toFixed(1)} times real time; ` +
        `${counts.texts} texts, ${counts.lost} frames heard but not read. Sent to recordings/${base}-receiver.json.`;
  startButton.disabled = false;
  measureButton.disabled = false;
}

const failed = (error: unknown) => {
  status.textContent = `Failed: ${error instanceof Error ? error.message : String(error)}`;
  startButton.disabled = probe !== null;
};
startButton.addEventListener('click', () => void start().catch(failed));
playButton.addEventListener('click', play);
stopButton.addEventListener('click', () => void stop().catch(failed));
measureButton.addEventListener('click', () => void measure().catch(failed));
