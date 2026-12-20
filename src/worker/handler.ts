import { AUDIO_IDLE, type CoreEvent, type StationOptions, type WorkerIn, type WorkerOut } from './protocol';

/** A modem of the WASM core, as the worker uses it; tests replace it. */
export interface CoreModem {
  /** Queues a text and returns its id; throws when the text is empty or too long. */
  sendText(text: string): number;
  /** Offers a file and returns its id; throws when the modem cannot send files. */
  sendFile(name: string, bytes: Uint8Array): number;
  /** Consents to an offered file; false when there is no such offer. */
  acceptFile(id: number): boolean;
  /** Gives up a file, sent or received, or declines an offer; false when there is no such file any more. */
  cancelFile(id: number): boolean;
  /** Bytes the file with this id, offered and not yet sent, goes on the air as: fewer when it deflates. */
  fileSentBytes(id: number): number | undefined;
  /** Seconds a file of this many bytes on the air takes at the speed of the moment. */
  fileSeconds(size: number): number;
  hello(): void;
  pttPressed(): void;
  /** True: every frame heard or sent is also told as a "log" event. */
  setLog(on: boolean): void;
  /** Takes back a text that is not delivered yet; false when it is no longer waiting. */
  cancel(id: number): boolean;
  pushRx(samples: Float32Array): void;
  pullTx(length: number): Float32Array;
  txPending(): number;
  pollEvent(): CoreModemEvent | undefined;
  free(): void;
}

export interface CoreModemEvent {
  kind: string;
  text: string;
  id: number;
  attempt: number;
  mode: number;
  bitRate: number;
  station: number;
  snrDb: number;
  freqOffsetHz: number;
  bytes: Uint8Array;
  size: number;
  done: number;
  /** 0 when unknown. */
  secondsLeft: number;
  symbols: number;
  needed: number;
  sealed: boolean;
  free?: () => void;
}

export interface ModemOptions extends StationOptions {
  sampleRate: number;
  /** The address of the station on the channel, 16 bits. */
  station: number;
  /** Seed of the random waits of the link layer, 32 bits. */
  seed: number;
  /** Eight random bytes for the nonces of the seal. */
  entropy: Uint8Array;
}

/** The part of the WASM core the worker uses; tests replace it. */
export interface Core {
  version(): string;
  maxTextBytes(): number;
  /** Throws when the sample rate is not supported. */
  createModem(options: ModemOptions): CoreModem;
}

function toEvent(event: CoreModemEvent): CoreEvent | null {
  const { kind, text, id, attempt, mode, bitRate, station, snrDb, freqOffsetHz, sealed } = event;
  // Each read of `bytes` copies the file out of the WASM memory: only when it is one.
  const bytes = kind === 'fileReceived' ? event.bytes : null;
  const { size, done, secondsLeft, symbols, needed } = event;
  event.free?.();
  switch (kind) {
    case 'message':
      return { kind, text, station, snrDb, freqOffsetHz, sealed };
    case 'unopened':
      return { kind, station, snrDb, freqOffsetHz };
    case 'hello':
      return { kind, name: text, station };
    case 'delivered':
    case 'failed':
    case 'sent':
      return { kind, id };
    case 'retry':
      return { kind, id, attempt };
    case 'frameLost':
      return { kind, snrDb, freqOffsetHz };
    case 'txMode':
      return { kind, mode, bitRate };
    case 'txRequest':
      return { kind };
    case 'log':
      return { kind, text };
    case 'fileOffer':
      return { kind, id, name: text, size, station };
    case 'fileProgress':
      return { kind, id, done, secondsLeft: secondsLeft > 0 ? secondsLeft : null };
    case 'fileReceived':
      return bytes && { kind, id, name: text, bytes };
    case 'fileDelivered':
    case 'fileFailed':
    case 'fileRefused':
    case 'fileSent':
      return { kind, id };
    case 'fileHeard':
      return { kind, id, name: text, size, station };
    case 'fileCast':
      return { kind, id, symbols, needed };
    default:
      return null;
  }
}

/**
 * The state of the worker: one modem connected to one audio channel.
 * `random` gives a 32-bit random number (the station address, the seed).
 * Returns the function that answers a request; a failure of the core becomes
 * an `error` reply, never an exception.
 */
export function createSession(
  core: Promise<Core>,
  post: (out: WorkerOut) => void,
  random: () => number,
): (message: WorkerIn) => Promise<void> {
  let modem: CoreModem | null = null;
  /** The worker's end of the channel to the AudioWorklet. */
  let audio: MessagePort | null = null;
  let sampleRate = 0;

  const stop = () => {
    if (audio) {
      audio.onmessage = null;
      audio.close();
    }
    modem?.free();
    modem = null;
    audio = null;
  };

  const running = () => {
    if (!modem || !audio) throw new Error('the modem is not started');
    return { modem, audio };
  };

  const onAudio = (data: unknown) => {
    if (!modem || !audio) return;
    if (data === AUDIO_IDLE) {
      post({ type: 'event', event: { kind: 'txEnd' } });
      return;
    }
    if (!(data instanceof Float32Array)) return;
    // The microphone is the modem's clock: every block goes in, silence too.
    modem.pushRx(data);
    for (let event = modem.pollEvent(); event; event = modem.pollEvent()) {
      const out = toEvent(event);
      if (out) post({ type: 'event', event: out });
    }
    // The modem takes its transmission to start now: all of it goes to the speaker at once.
    const pending = modem.txPending();
    if (pending > 0) {
      const samples = modem.pullTx(pending);
      audio.postMessage(samples, [samples.buffer]);
      post({ type: 'event', event: { kind: 'txStart', seconds: samples.length / sampleRate } });
    }
  };

  const answer = async (message: WorkerIn): Promise<WorkerOut> => {
    const { jobId } = message;
    const loaded = await core;
    switch (message.type) {
      case 'version':
        return { type: 'version', jobId, version: loaded.version() };
      case 'start': {
        stop();
        const { name, manualPtt, oneWay, password, mode } = message;
        // An address of zero is as good as any other; the seed must not be zero for some generators.
        modem = loaded.createModem({
          sampleRate: message.sampleRate,
          name,
          manualPtt,
          oneWay,
          password,
          mode,
          station: random() & 0xffff,
          seed: random() | 1,
          // most significant byte first
          entropy: Uint8Array.from([random(), random()].flatMap((n) => [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff])),
        });
        // The page keeps a log of the link: what was heard and sent, frame by frame.
        modem.setLog(true);
        sampleRate = message.sampleRate;
        audio = message.port;
        audio.onmessage = (event: MessageEvent<unknown>) => onAudio(event.data);
        return { type: 'started', jobId, maxTextBytes: loaded.maxTextBytes() };
      }
      case 'sendText':
        return { type: 'queued', jobId, id: running().modem.sendText(message.text) };
      case 'sendFile': {
        const { modem: current } = running();
        const id = current.sendFile(message.name, message.bytes);
        const seconds = current.fileSeconds(current.fileSentBytes(id) ?? message.bytes.length);
        return { type: 'fileQueued', jobId, id, seconds };
      }
      case 'acceptFile':
        running().modem.acceptFile(message.id);
        break;
      case 'cancelFile':
        running().modem.cancelFile(message.id);
        break;
      case 'hello':
        running().modem.hello();
        break;
      case 'ptt':
        running().modem.pttPressed();
        break;
      case 'cancel':
        // Whether it was still waiting does not matter: if not, an event has told its fate.
        running().modem.cancel(message.id);
        break;
      case 'stop':
        stop();
        break;
    }
    return { type: 'done', jobId };
  };

  return async (message) => {
    try {
      post(await answer(message));
    } catch (error) {
      post({ type: 'error', jobId: message.jobId, message: error instanceof Error ? error.message : String(error) });
    }
  };
}
