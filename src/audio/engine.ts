// The audio device of the browser: microphone in, speaker out, both wired to
// the modem worker through the AudioWorklet. Browser glue: its pure parts
// are in meter.ts and the worklet, the whole is checked by the smoke.
import { keepScreenOn } from './awake';
import { peak, spectrumBars, type Meter } from './meter';

export type AudioErrorKind = 'denied' | 'noDevice' | 'unsupported' | 'failed';

/** What the browser made of the audio device: for reports from real channels. */
export interface AudioInfo {
  /** The microphone as opened: which of the constraints were applied, its rate, its device. */
  settings: MediaTrackSettings;
  /** Seconds the context adds to the sound, and the output device after it. */
  baseLatency: number;
  outputLatency: number;
  /** The clock of the sound against the page's: seconds of audio played at that many milliseconds of `performance.now()`. */
  contextTime: number;
  performanceTime: number;
  /** Chrome counts the microphone's frames: all that came and those delivered; the rest were dropped. */
  frames: { total: number; delivered: number } | null;
}

/** A running audio device. */
export interface AudioSession {
  /** Sample rate of the device, Hz. */
  sampleRate: number;
  /** The page's end of the channel to the AudioWorklet; goes to the modem worker. */
  port: MessagePort;
  /** The input level and spectrum right now. */
  meter(): Meter;
  info(): AudioInfo;
  stop(): void;
}

/** Chrome's counts of the frames of an audio track (`MediaStreamTrack.stats`), which other browsers lack. */
function frameCounts(track: MediaStreamTrack | undefined): AudioInfo['frames'] {
  const stats: unknown = track && Reflect.get(track, 'stats');
  if (typeof stats !== 'object' || stats === null) return null;
  const total: unknown = Reflect.get(stats, 'totalFrames');
  const delivered: unknown = Reflect.get(stats, 'deliveredFrames');
  return typeof total === 'number' && typeof delivered === 'number' ? { total, delivered } : null;
}

export type StartAudio = () => Promise<AudioSession>;

/** Why the audio device did not start, from what the browser threw. */
export function audioErrorKind(error: unknown): AudioErrorKind {
  if (error instanceof Error && error.message === 'unsupported') return 'unsupported';
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'noDevice';
  return 'failed';
}

/** Opens the microphone and the speaker. Call from a click: browsers start audio only on a user's action. */
export const startAudio: StartAudio = async () => {
  if (!('mediaDevices' in navigator) || !('AudioWorkletNode' in globalThis)) throw new Error('unsupported');
  // Before the first await: Safari starts a context only inside the click itself.
  const context = new AudioContext({ latencyHint: 'interactive' });
  let stream: MediaStream | null = null;
  const release = () => {
    for (const track of stream?.getTracks() ?? []) track.stop();
    void context.close();
  };
  try {
    // Everything that "improves" speech destroys a modem signal.
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    await context.audioWorklet.addModule(new URL('./modem-io.worklet.js', import.meta.url));
    await context.resume();

    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, 'modem-io', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.5;
    source.connect(node);
    source.connect(analyser);
    node.connect(context.destination);

    const channel = new MessageChannel();
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort, not a window
    node.port.postMessage({ port: channel.port1 }, [channel.port1]);

    // A phone whose screen goes dark stops the page: not while the modem listens.
    const awake = keepScreenOn('wakeLock' in navigator ? navigator.wakeLock : undefined, document);
    const wave = new Float32Array(analyser.fftSize);
    const bins = new Uint8Array(analyser.frequencyBinCount);
    const binHz = context.sampleRate / analyser.fftSize;
    const [track] = stream.getAudioTracks();
    return {
      sampleRate: context.sampleRate,
      port: channel.port2,
      meter() {
        analyser.getFloatTimeDomainData(wave);
        analyser.getByteFrequencyData(bins);
        return { peak: peak(wave), bars: spectrumBars(bins, binHz) };
      },
      info() {
        // Not every browser has these: Safari added the output latency late.
        const stamp = 'getOutputTimestamp' in context ? context.getOutputTimestamp() : {};
        return {
          settings: track?.getSettings() ?? {},
          baseLatency: context.baseLatency || 0,
          outputLatency: context.outputLatency || 0,
          contextTime: stamp.contextTime ?? 0,
          performanceTime: stamp.performanceTime ?? 0,
          frames: frameCounts(track),
        };
      },
      stop() {
        awake();
        release();
      },
    };
  } catch (error) {
    release();
    throw error;
  }
};
