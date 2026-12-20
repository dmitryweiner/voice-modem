# Voice Modem — development plan

Status: **approved on 2026-11-10**. The open questions of the draft were settled
with the author; the answers are recorded in [section 12](#12-decisions) and
folded into the text. Work proceeds stage by stage ([section 11](#11-stages)).

## 1. What we are building

A web app that is an acoustic modem. Two people open the app, connect over any
voice channel (a phone call, a radio, a messenger call, or just a speaker and a
microphone in one room) and exchange text and small files. Data is encoded as
sound in the voice band; speed and modulation adapt to the quality of the
channel.

There is no server: the app is static and works offline after the first load
(PWA). The whole signal-processing core is written in Rust and runs in the
browser as WebAssembly; later the same core is linked into an Android app.

### Non-goals (for the first version)

- Compatibility with existing protocols (V.xx modems, FreeDV, fldigi, ggwave).
  The protocol is our own.
- Voice, video or streaming data.
- Large files. The target is up to ~100 KB (see the speed table below).
- Automatic dialling or control of the call or the radio (CAT, PTT over a cable).
- Full duplex.

## 2. What it looks like physically

A browser cannot mix sound into a cellular call, so the scenarios are:

| Scenario     | How it connects                                                                | Specifics                                                                        |
| ------------ | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| Over the air | speaker of one device → microphone of the other                                | room echo, noise, weak speakers                                                  |
| Phone        | a phone on speakerphone next to the device running the app, or a headset cable | vocoder (AMR/EVS), noise suppression, VAD cuts "non-speech" signal               |
| Radio        | a radio next to the device, or an audio cable; a human presses PTT (or VOX)    | half duplex, squelch tail, FM pre-emphasis, frequency offset on SSB              |
| Internet     | a messenger call on the same or a neighbouring device                          | Opus codec, packet loss, time stretching by the jitter buffer, noise suppression |

Consequence: the hardest case is a cellular phone through an acoustic coupling
(vocoder + air). It needs a very robust slow mode.

The phone scenario is acoustic coupling through the speakerphone; a cable is a
supported option, not a requirement.

### Expected speeds (guidance, not promises)

| Channel                   | Net speed      | 10 KB file  |
| ------------------------- | -------------- | ----------- |
| Over the air, ~1 m, quiet | 0.5–2 kbit/s   | 1–3 min     |
| Wired phone / G.711       | 1–3 kbit/s     | 0.5–1.5 min |
| Cellular (AMR/EVS)        | 50–300 bit/s   | 5–30 min    |
| FM radio                  | 0.3–1.5 kbit/s | 1–5 min     |
| SSB (HF)                  | 0.1–1 kbit/s   | 1.5–15 min  |
| VoIP (Opus)               | 0.3–2 kbit/s   | 1–5 min     |

The numbers are refined at stages 1 and 4 from simulation and from measurements
on real channels.

## 3. Architecture

```
┌────────────────────────── browser ──────────────────────────┐
│  UI (TypeScript, React)                                      │
│   chat · files · presets · channel indicators                │
│        │ events/commands (postMessage)                       │
│  Web Worker ── WASM: modem-core                              │
│        │ sample blocks (Float32Array, transferable)          │
│  AudioWorklet (thin JS: microphone capture, playback queue)  │
└──────────────────────────────────────────────────────────────┘
```

- **AudioWorklet** only moves samples — no logic. The microphone is opened with
  `echoCancellation / noiseSuppression / autoGainControl = false`.
- **Worker + WASM**: the core blocks neither the UI nor the audio thread. They
  exchange `postMessage` with transferable buffers (no SharedArrayBuffer: it
  needs COOP/COEP headers, which GitHub Pages does not send). The main thread
  never imports WASM.
- **The core** knows nothing about the browser: a stream of samples and commands
  in, a stream of samples and events out. No threads, timers or system time
  inside — time is the number of processed samples. That makes the core
  deterministic, testable and portable.

### Repository layout

The web app lives in the repository root, as in every project under
`~/projects` (it starts from `web-app-template`); the Rust workspace sits next
to it.

```
Cargo.toml        # Rust workspace
crates/
  modem-core/     # DSP, modulations, FEC, frames, link and transport layers
  modem-sim/      # channel models for tests (noise, band, frequency offset, echo, codecs)
  modem-cli/      # native tool: text/file ⇄ WAV, runs through the simulator
  modem-wasm/     # wasm-bindgen wrapper around modem-core
package.json
vite.config.ts
src/              # UI, Worker, AudioWorklet
scripts/
docs/             # protocol specification, measurement notes
plans/
```

The core depends on pure Rust only (`rustfft` and the like), no C libraries:
that is the condition for a simple build for wasm32 and Android.

### Core API (sketch)

```rust
let mut modem = Modem::new(Config { sample_rate, preset });
modem.push_rx(&samples);              // samples from the microphone
modem.pull_tx(&mut out);              // samples for the speaker (silence if idle)
modem.command(Command::SendText(..)); // SendFile, Connect, SetPreset, Abort…
while let Some(ev) = modem.poll_event() { .. }
// events: MessageReceived, FileProgress, LinkState, ChannelStats, TxRequest (for PTT)…
```

## 4. Physical layer

- Internal sample rate 16 kHz; a resampler in the core from/to the device rate
  (44.1/48 kHz).
- Default working band 300–3400 Hz; a preset can narrow it (for example
  500–2700 Hz for a radio) or widen it (air/internet — next version).

### Mode ladder

One protocol, several modes from "gets through anything" to "fast over a clean
channel". The parameters are tentative and are fixed from simulation results.

| Group      | Modulation                                      | Net speed      | For                                    |
| ---------- | ----------------------------------------------- | -------------- | -------------------------------------- |
| R (robust) | non-coherent MFSK, long symbols                 | ~30–150 bit/s  | vocoders, heavy noise, time stretching |
| M (medium) | OFDM, differential QPSK                         | ~300–900 bit/s | radio, VoIP, air with echo             |
| F (fast)   | coherent OFDM with pilots, QPSK → 16QAM → 64QAM | ~1–5 kbit/s    | clean air, wired line                  |

OFDM reference parameters: FFT 512 at 16 kHz (31.25 Hz spacing, 32 ms symbol) +
8 ms cyclic prefix, ~99 carriers in the 300–3400 Hz band. Presets change the
prefix length and the carrier set.

### Frame

```
[lead-in tone*] [chirp preamble] [header] [data ...]
```

- **Lead-in tone** (optional, set by the preset) — opens the VOX / squelch of a
  radio, "wakes up" the VAD of a vocoder.
- **Preamble** — a linear chirp: frame detection, symbol timing, estimation of
  the frequency offset and of the channel frequency response.
- **Header** — always in the most robust mode: data mode number, length, frame
  number, CRC. The receiver does not need to know the mode in advance.
- **Data** — in the mode named by the header, with CRC-32.

### Forward error correction

- LDPC with soft decisions (quasi-cyclic matrices from IEEE 802.11n, rates
  1/2, 2/3, 3/4, 5/6) + interleaving + scrambler.
- R modes additionally use repetition/diversity in time and frequency.
- Fallback if LDPC does not fit the schedule: a K=7 convolutional code with a
  Viterbi decoder.

### Synchronisation and compensation

Sound-card clock drift (up to hundreds of ppm), carrier offset (SSB — up to
±200 Hz), AGC and level changes, channel estimation and equalisation by pilots.

## 5. Link layer

- **Half duplex only** in the first version: stations transmit in turn. Reasons:
  PTT radios; own echo (the speaker is heard by the own microphone); vocoders
  handle double talk badly.
- **ARQ**: selective acknowledgement of a burst of frames, only lost frames are
  resent; timeouts account for channel delays (VoIP, cellular — hundreds of ms).
- **Medium access**: listen before talk (busy detector), random back-off on
  collision.
- **PTT mode**: the core emits a "transmission needed" event, the UI shows a
  large "Press PTT" hint, transmission starts on a button/space; for VOX —
  automatically with the lead-in tone.
- **Broadcast mode** (no return channel): transmission without
  acknowledgements, for one-way channels and for record/playback. Redundancy
  comes from **fountain codes** (LT/RaptorQ family, pure Rust; the exact code is
  chosen at stage 5): the sender emits an endless stream of repair blocks and
  the receiver decodes once it has collected slightly more than the file size,
  whichever blocks those were.

## 6. Channel adaptation

1. **Probing at connection setup.** An exchange of probe frames in mode R:
   chirp + multitone. Each side measures SNR per frequency, frequency response,
   delay spread, frequency offset and distortion, and reports to the peer. The
   results select the starting mode, band and carrier mask.
2. **Continuous tuning.** In every acknowledgement the receiver reports fresh
   measurements (SNR, decoder margin, share of lost frames) and a recommended
   mode. The transmitter steps down fast (after 1–2 failures) and up carefully
   (after a run of successes and with SNR margin).
3. **Independent per direction**: channels are often asymmetric.
4. **Emergency fallback**: on loss of link both sides return to mode R.
5. Later: per-carrier bit loading (different modulation on different
   frequencies).

Adaptation can be switched off and the mode fixed by hand (needed for broadcast
mode and debugging).

## 7. Transport and application layer

- **Session**: hello (protocol version, callsign/name, capabilities), probing,
  exchange, close. Working without a session is possible — a single message in
  the robust mode. The capabilities field exists from stage 3, so encryption
  and later features are added without a protocol break.
- **Text**: UTF-8, compression of short messages, statuses "sending → delivered
  / not delivered".
- **Files**: offer (name, size, hash) → consent of the receiver → blocks → hash
  check. Progress, remaining-time estimate, cancel, resume after a break.
  Compression (deflate) when it pays off.
- **File size limit** is soft: no hard cap, a warning when the estimated
  transfer time at the current speed exceeds 10 minutes.
- Text messages have priority and cut into a file transfer.
- **Encryption** (stage 5): optional, by a shared password, off by default.
  Password → key with a memory-hard KDF, AEAD over the payload
  (Argon2id + ChaCha20-Poly1305, pure Rust crates, confirmed at stage 5).
  Headers stay in the clear so that a station without the password still sees
  that the channel is busy. The radio presets keep it off and the UI warns when
  it is switched on there: encryption is forbidden on amateur radio bands.

## 8. Presets

A preset is a set of starting parameters and limits; adaptation works inside it.

| Preset       | Band        | Starting mode | Allowed modes                               | Specifics                                                      |
| ------------ | ----------- | ------------- | ------------------------------------------- | -------------------------------------------------------------- |
| Over the air | 300–3400 Hz | M             | R, M, F                                     | long cyclic prefix (echo)                                      |
| Phone        | 300–3400 Hz | R             | R, M (F only if probing shows a clean line) | lead-in tone, continuous "speech-like" spectrum against VAD    |
| FM radio     | 500–2700 Hz | R             | R, M, F                                     | PTT/VOX, 300–500 ms lead-in tone, pre-emphasis accounted for   |
| SSB radio    | 500–2500 Hz | R             | R, M                                        | frequency-offset search ±200 Hz, robustness to fading          |
| Internet     | 300–3400 Hz | M             | R, M, F                                     | robustness to packet loss and time stretching, longer timeouts |
| Custom       | —           | —             | —                                           | every parameter by hand                                        |

## 9. Web app

- Vite + TypeScript + React, following the conventions in
  `~/projects/CLAUDE.md` (TDD, oxlint + prettier, versioned storage key,
  mobile first). PWA (offline, install to the home screen). Deployed to GitHub
  Pages.
- **Chat screen**: a feed of messages and files with statuses, input field,
  file attachment, transfer progress.
- **Link panel**: preset, state (idle / probing / receiving / transmitting),
  current mode and speed, SNR, input/output level meters with a clipping
  warning.
- **Diagnostics** (collapsible): spectrum/waterfall, constellation, channel
  frequency response, frame log.
- **Settings**: input/output devices, volume, name/callsign, manual mode
  choice, PTT/VOX, encryption password.
- **Level wizard**: test signal → "quieter/louder" hint.
- Interface languages: English (default and fallback) and Russian.
- Browsers: current Chrome/Edge/Firefox on desktop, Chrome on Android. Safari
  on iOS is supported as far as possible and does not block a release (iOS does
  not always allow switching off microphone processing — checked at stage 2).

## 10. Testing

- **Unit tests** of DSP blocks, FEC, frames.
- **Channel simulator** (`modem-sim`): white noise, band-pass filter, frequency
  and clock offset, multipath, fading, clipping, block loss/stretching. Curves
  of error rate against SNR for every mode — as regression tests in CI.
- **Real codecs**: WAV through Opus / AMR / G.711 (ffmpeg) — a separate optional
  test set.
- **End-to-end tests**: two instances of the core through the simulator — chat,
  file, link break, adaptation up and down.
- **Field measurements**: over the air first, then a real cellular call, then a
  messenger and radios. Results go to `docs/`.
- **Web**: vitest for logic and DOM, a Playwright smoke at a phone viewport.
- CI (GitHub Actions): `cargo fmt/clippy/test`, the wasm build, `npm run check`,
  the web build. `.wasm` is built in CI, not committed.

## 11. Stages

**Progress**: stages 0–4 are done (2026-11-11), stage 5 too (2026-11-15).
What they settled is in
[docs/protocol.md](../docs/protocol.md),
[docs/measurements.md](../docs/measurements.md) and
[docs/web-audio.md](../docs/web-audio.md). They differ from the text above in
these places:

- The robust modes keep the convolutional code; LDPC (the 648-bit codes of
  802.11n, rates 1/2 and 3/4) is the code of the fast modes.
- The link layer is stop-and-wait, one frame per acknowledgement. Instead of
  a burst of frames with a selective acknowledgement, a frame carries its
  payload in several blocks after one preamble and header, each block with
  its own checksum, and the acknowledgement says how many blocks at the end
  were damaged (stage 5, below).
- **The medium group of modes is not OFDM.** Over the air the limit turned
  out to be the echo of the room, not noise, and what beat it was tones that
  avoid the frequencies still ringing: R2, R3, R4 at 125, 250 and 500 bit/s
  are R1 made faster — several tones at once, fewer sets in turn.
- **The fast group is three modes, not a ladder to 64-QAM**: F1 (QPSK, code
  rate 1/2, 1400 bit/s), F2 (16-QAM, 1/2, 2800 bit/s), F3 (16-QAM, 3/4,
  4200 bit/s), on the 64 frequencies of the tones (750–2720 Hz) rather than
  99 carriers over 300–3400 Hz: that band is what small speakers and every
  codec tried so far pass. In simulation F1 turned out more robust than R4,
  so a station goes R1 → R2 → R3 → F1 → F2 → F3 and R4 is set by hand.
  Wider bands and 64-QAM belong to the presets (stage 6), once real channels
  show there is room for them.
- Adaptation has no separate probing: the first frame goes in R1 and every
  acknowledgement carries the mode the receiver advises, from the SNR it
  measured. Per-frequency measurements wait for the modes that can use them.
- There is no session yet, only a greeting that carries the name and the
  capabilities field. Frames have a sender but no destination, so the link is
  for two stations. Addressed sessions are not scheduled yet: the first thing
  to need them is more than two stations on a channel.
- Text is packed in a fixed Huffman code over the characters of English and
  Russian chat (stage 5): deflate gains nothing on texts this short.
- The core's API is methods (`send_text`, `hello`, `ptt_pressed`), not a
  command enum.
- The simulator has no fading, packet loss or time stretching yet (stage 6).
- The web app shows the input level and spectrum but no output meter, and the
  spectrum is the browser's analyser, not the core's.

Open:

- The fast modes have not been tried over the air: whether small speakers
  and microphones pass 64 carriers at once as the simulated room does. The
  robust ones and the choice of mode have (2026-11-11): 125–250 bit/s next
  to each other, 62.5 bit/s at 8 m.
- Nothing of stage 5 has been tried on real devices: files, long frames of
  several blocks (8–12 s of carriers), packed texts, broadcast, sealed
  messages, how long a phone takes to derive the key of a password. The
  author left the field tests for the end of the project (2026-11-13) and
  started with long frames (PR #10).
- The modem has not been tried through a real phone call or on an iPhone.
- iLBC loses whole frames (the preamble or the header); AMR-WB/EVS and
  everything a real call adds to the codec are untested.
- The receiver's speed on a phone is not measured; its worst case is a frame
  whose beginning was missed (36× real time natively).
- The app icon is still the template's.

Stage 5, first (2026-11-13): files over the two-way link — offer, consent,
chunks, progress and the time left, cancelling on both sides, going on
after a break, texts ahead of chunks ([protocol](../docs/protocol.md#files-filesrs)).
It differs from section 7 in these places:

- The "hash" of the offer is the CRC-32 of the content: it guards against
  mistakes of the transfer, not against a forger; against a forger the seal
  of a password does (below).
- A file is a row of messages of one frame each, not one long message: the
  limit of 1000 bytes and the two-byte offset stayed as they were.
- The warning about a long transfer is a note on the offered file (more
  than 10 minutes at the speed of the moment), not a question before it.
- A transfer goes on after a break when the human sends the file again;
  the modem does not retry by itself.

Then (2026-11-15) several blocks per acknowledgement: a frame of F2 and F3
takes four blocks of 1023 bytes, of F1 and R4 two, each with its own
checksum; the acknowledgement says how many blocks at its end were damaged,
and only those go again. A file in F3 went from 1406 to 2787 bit/s, in F2
from 1192 to 2067 ([measurements](../docs/measurements.md)). Section 5
planned a burst of frames under a selective acknowledgement instead. Blocks
after one preamble and header pay for the preamble and the header once,
and the receiver knows from the header when the frame ends and its answer
is due; a burst would need a way to tell where it ends. The price: a block
that arrives after a damaged one is dropped too (go-back, not selective),
and a frame whose header is lost loses all its blocks.

Then (2026-11-15) compression: a text goes in a fixed Huffman code with a
code of its own after a Latin and after a Cyrillic letter when that is
shorter than its UTF-8 — a Russian text in 36–44% of its bytes, an English
one in 62–68%; a file goes deflated when that is shorter. Section 7 had
compression of short messages without saying how; deflate needs repetition
that a short text does not have.

Then (2026-11-15) broadcast: a station switched to one way sends texts once
and broadcasts files in symbols of a fountain code until it is stopped, and
any station collects them, from any `k` of them nearly always. The code
chosen: systematic random linear over GF(256), not the LT/RaptorQ family of
section 5. It needs no more symbols than the file has pieces in 99.6% of
cases, where LT codes need a fifth to a half more for files of tens of
pieces, and is a few lines to specify. Its decoding grows as k², so a
broadcast is at most 256 pieces (15 KB in R1, 1 MB in F2 and F3). The
command-line tool writes a file broadcast into a recording and collects
files from one: record and play back.

Then (2026-11-15) encryption: a password seals every text and every message of the file
transfer with ChaCha20-Poly1305 under a key from Argon2id (`seal.rs`); a
station without it hears only that something was said, and is told so. As
planned, with these decisions:

- The salt is the same for every station: both must come to the key from
  the password alone, with no exchange before. So the key costs more than
  the least OWASP names (64 MiB and 3 passes, a tenth of a second), and a
  password is as good as it is long.
- The greeting stays in the clear, with the name of the station and a bit
  that says it seals; so do frame headers and acknowledgements.
- The password is not stored: it lives until the page is closed.
- Every message is sealed whole (29 bytes more), file chunks included:
  simpler than sealing a file once, and every chunk is checked on its own.
  It costs most in R1, where a frame carries 28 bytes of a file instead
  of 57.

That completes stage 5. Stage 6 (presets) is next; it tunes each kind of
channel from field measurements, so it waits for those.

### After stage 5: the first field test of files (2026-12-20)

The author's field test of stage 5 between a MacBook and an Android phone:
texts went both ways, files did not (one stood still, the other fell from
R3 to R1 with nothing acknowledged). What was done about it, one PR each:

- **The channel probe** (#14, `probe.html`, `scripts/probe.mjs`,
  `modem-cli decode --frames`): the two devices recorded each other's test
  signal. The channel was not the cause: a flat band, no noise suppression
  or automatic gain, no lost samples, clocks within 2 ppm, the receiver on
  the phone 57 times real time; the room limits it (at the phone the
  direct sound is only 1–3 dB above the reflections), as the room model
  says. Full R3 and F1 frames came through both ways.
- **The screen held on while the microphone is** (#15): the phone's
  screen had gone dark during a transfer.
- **The log of the link** (#16): every frame heard and sent, saved from the
  page.

With those, three transfers of 17 KB were all delivered, at the speeds the
simulation gives (1 kbit/s in F1, 2 kbit/s in F2), and the logs showed
what is left (`docs/measurements.md`, "With the screen held on"):

1. **F2 is advised where it does not always hold.** The advice names F2
   from 11 dB on the carriers of F1 frames; at a header SNR of 6–7 dB both
   F2 frames of a transfer went unanswered, each costing the frame, the
   wait and a minute barred in F1 (57 s of 186). At 8–9 dB all arrived.
   This is the next piece of work, before stage 6. Leads, to be told apart
   in `modem-sim` first (AGENTS.md, "Finding out why…"):
   - the phone's own sound grows by 1–1.5 dB over the first second of a
     playing (the probe), while an F2 frame starts with its training: the
     sixteen points need the level the pilots last saw, and
     `examples/long.rs` shows a level drifting by ±6 dB ruins long F2
     frames (F1 does not mind). If that is it: follow the common gain of
     the pilots symbol by symbol in `ofdm.rs`, as the phase is followed;
   - the threshold of `advise` in `link.rs` (11 dB, 3 dB above white noise
     and 5 above the simulated room) may be too close for a real room:
     what F1's carriers read against what F2 then needs, over the air;
   - the receiving side's log tells how a lost F2 frame was heard (its
     carriers SNR, which block failed): the next field test saves the logs
     of both devices.
2. After a frame lost in R1 the station stays in R1 for a minute whatever
   the advice: `MODE_BAR` bars the failed rung and all above it. A loss in
   the slowest mode says little about the faster ones once acknowledgements
   come back.
3. A chunk cut for F2 and cut again for F1 after a loss leaves its last
   bytes (3 here) to a frame of their own: an exchange of 4 s. **Done**:
   a chunk is that much shorter where the bytes left over are few (F2 and
   R3).

Left open by stage 5: a file is sealed chunk by chunk, which in R1 halves
what a frame carries; nothing guards against a sealed message recorded and
played again; the password is not stored (a bother after every reload, if
it turns out so); the greeting, with the name, is never sealed.

Where stage 5 started from:

- A frame carries 1023 bytes at most, and only in a fast mode (64 in R1): a
  file goes as a message of many segments, so the limit of 1000 bytes per
  message (`MAX_TEXT_BYTES`) and the two-byte offset of a segment are the
  first things files outgrow.
- The link is stop-and-wait: every frame costs 1.25 s of preamble and header
  and as much again for its acknowledgement. At 4200 bit/s a full frame is
  2 s of data in about 6 s of exchange — bursts with a selective
  acknowledgement, postponed twice, pay off here if anywhere.
- Message types are the low four bits of the first payload byte (0 text,
  1 hello); unknown ones are acknowledged and ignored, so new types do not
  break old stations. The capabilities field of the greeting is still 0.
- Broadcast frames exist (`reliable: false`, sent once in a fixed mode) but
  the web app has no switch for them.
- Cancelling exists for texts (`Link::cancel`); a file transfer needs the
  same on both sides.

Every stage ends with a working, checkable result. One branch and PR per
feature; `main` deploys.

| №   | Stage                        | Result                                                                                                                             |
| --- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 0   | Skeleton                     | workspace, CI, wasm build, an empty web app on GitHub Pages                                                                        |
| 1   | PHY minimum                  | one R mode (MFSK) + preamble + frame + FEC; `modem-cli` encodes text to WAV and decodes it back; tests through the simulator       |
| 2   | Web minimum                  | sound in the browser; one-way text over the air between two devices; level meters and spectrum                                     |
| 3   | Link layer                   | half duplex, ARQ, sessions (with the capabilities field); two-way chat with delivery statuses; PTT mode                            |
| 4   | Fast modes and adaptation    | OFDM (M, F), LDPC, probing, automatic mode choice and change on the fly                                                            |
| 5   | Files, broadcast, encryption | file transfer, progress, cancel, resume, compression; broadcast mode with fountain codes; optional encryption by a shared password |
| 6   | Presets                      | tuning for every channel from codec simulation and field measurements                                                              |
| 7   | Polish                       | PWA, level wizard, localisation, protocol documentation                                                                            |
| —   | Later                        | Android (core through UniFFI/JNI + Oboe), full duplex with frequency division, per-carrier bit loading, wideband modes             |

Main risks: (1) cellular vocoders and noise suppression in messengers may leave
only tens of bit/s — checked early, at stage 1, by running through codecs;
(2) audio processing in browsers/OS that cannot be switched off (iOS above all)
— checked at stage 2; (3) the size of stage 4 — it is the largest and is split
into "M modes" and "F modes" if needed; (4) stage 5 grew with fountain codes
and encryption — it went in five pieces (files, blocks per frame,
compression, broadcast, encryption).

## 12. Decisions

Settled with the author on 2026-11-10.

| №   | Question                                                    | Decision                                                                                                                  |
| --- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 1   | Priority channel for debugging and the first field tests    | Over the air, then a cellular phone                                                                                       |
| 2   | Phone scenario through the speakerphone (acoustic coupling) | Yes; a cable is an option                                                                                                 |
| 3   | UI framework                                                | React + TypeScript                                                                                                        |
| 4   | Interface languages                                         | English (default, fallback) + Russian                                                                                     |
| 5   | Hosting                                                     | GitHub Pages, no server                                                                                                   |
| 6   | Duplex in the first version                                 | Half duplex only                                                                                                          |
| 7   | Broadcast mode (no return channel) in the first version     | Yes, **with fountain codes** (stage 5) — changed from the draft's "simple repetition"                                     |
| 8   | Encryption by a shared password                             | **In the first version**, optional, off by default (stage 5) — changed from the draft's "later"; warning on radio presets |
| 9   | File size limit                                             | Soft: a warning when the estimate exceeds 10 min                                                                          |
| 10  | iOS Safari                                                  | Supported as far as possible, does not block a release                                                                    |
| 11  | Own protocol with no compatibility                          | Yes                                                                                                                       |
| 12  | License                                                     | GPL-3.0-or-later; dependencies are chosen to be compatible                                                                |
| 13  | Repository layout                                           | Web app in the root (as in `web-app-template`), Rust workspace in `crates/`                                               |
| 14  | Where the plan lives and in what language                   | `plans/PLAN.md`, English (this file; translated from the Russian draft `PLAN.md`)                                         |
| 15  | Stage for encryption                                        | Stage 5, with files; the capabilities field is laid down at stage 3                                                       |
