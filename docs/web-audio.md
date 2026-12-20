# Sound in the browser

How samples get from the microphone to the modem core and back to the
speaker, and why it is built this way.

```
 page (main thread)                       AudioWorklet thread
┌───────────────────────────┐           ┌──────────────────────────────┐
│ ModemPanel                │  { port } │ modem-io.worklet.js          │
│ engine.ts: AudioContext,  │──────────▶│  microphone → blocks of 2048 │
│  getUserMedia, Analyser   │           │  blocks → speaker, 'idle'    │
│ client.ts                 │           └──────────────▲───────────────┘
└─────────────┬─────────────┘                          │ MessageChannel:
   requests,  │  events                                │ Float32Array blocks,
   { port }   ▼                                        ▼ both ways
┌──────────────────────────────────────────────────────────────────────┐
│ modem worker: handler.ts → WASM core (modem-wasm → modem-core)       │
└──────────────────────────────────────────────────────────────────────┘
```

- **Sound never passes through the main thread.** `engine.ts` creates a
  `MessageChannel` and gives one end to the worklet and the other, through
  `client.start`, to the worker. A busy page (rendering, garbage collection)
  cannot make the modem lose samples.
- **The worklet only moves samples** (`src/audio/modem-io.worklet.js`). It is
  plain JavaScript without imports, shipped as a file of its own: the same
  file in the dev server, the build and the unit test, which loads it with a
  stand-in for `AudioWorkletProcessor`.
- **The core converts the sample rate.** The device runs at its own rate
  (48 or 44.1 kHz as a rule); `Modem::new` takes it and resamples to and from
  16 kHz inside (`crates/modem-core/src/resample.rs`).
- **The screen stays on while the microphone is** (`awake.ts`, a screen
  wake lock): a phone whose screen goes dark stops the page, and the modem
  with it — a transfer stands still and the other side gives up. The
  browser lets the lock go whenever the page is hidden; it is asked for
  again when the page comes back. Where it is refused, the modem runs as
  before.
- **The microphone is opened raw**: `echoCancellation`, `noiseSuppression` and
  `autoGainControl` off. Each of them is built to keep speech and remove
  everything else. Whether a browser honours the request is its own matter:
  iOS Safari is the known doubt, to be checked on a device.
- **The microphone is the modem's clock.** The core counts time in received
  samples: its timeouts run, and its transmissions start, only while
  microphone blocks keep coming — silence included. The worker feeds every
  block to the core, the ones heard during its own transmission too; what to
  ignore is the core's business (`modem.rs`, `link.rs`).
- **A transmission is handed over whole.** After each microphone block the
  worker asks the core whether it has anything to play, takes all of it and
  posts it to the worklet as one block. The core takes its transmission to
  start at that moment and to last as long as its samples; the real sound
  lags by the latency of the device, which the 0.3 s of deafness after a
  transmission and the 0.5 s before an acknowledgement allow for.
- **A password is turned into a key when the modem starts**, in the worker:
  a fraction of a second (more on a phone) during which the microphone
  blocks wait in the channel to the worklet; none is lost.
- **The page learns about sound from two sides**: `txStart` from the worker
  when samples go to the worklet, `txEnd` when the worklet answers `'idle'`
  — the last sample has gone to the device.
- **What the browser made of the device** (`AudioSession.info`): the
  microphone's constraints as applied, the latencies, the clock of the
  sound against the page's, and Chrome's count of microphone frames it
  dropped. The channel probe records it with every recording.
- **The meter is the browser's own `AnalyserNode`**, read by the page 20 times
  a second: the peak of the waveform and the spectrum up to 4 kHz in 48 bars
  (`src/audio/meter.ts`). It is a display only; the modem measures the signal
  itself.

## Testing

The pure parts have unit tests: the session logic with a stand-in core and
with the real WASM core (two sessions, sound passed from one to the other in
Node), the worklet, the meter, the panel with a stand-in audio device.

The whole chain runs in `npm run smoke`: Chromium gets a WAV file made by
`modem-cli` as its microphone (`--use-file-for-fake-audio-capture`) — a text
and a small file broadcast after it — and the text must appear on the page,
the file must be collected and offered for saving. Then a text is sent: the
page must wait for the recording to fall silent, transmit, and — nobody
answers a fake microphone — transmit again; a file is offered and given up.

What only real devices can tell — speakers, microphones, rooms, what phones
do to the audio path — is recorded with the channel probe (`probe.html` on
the dev server, `scripts/probe.mjs`; AGENTS.md, Scripts): the same audio
path as the app, a known signal, an analysis that tells the band, the
noise, the room and the audio path apart. The results go to
[measurements.md](measurements.md).
