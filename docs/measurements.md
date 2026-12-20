# Measurements

What the modem withstands, measured — first in simulation, later on real
channels. Each table says how to repeat it.

SNR is the ratio of the signal power to the power of white noise over the
whole band up to 8 kHz; in a 3 kHz band the same noise is 4.3 dB weaker.

## Mode R1 in simulation (2026-11-11)

`cargo run --release -p modem-sim --example sweep` — 40-byte frames (7 s),
50 per point.

| White noise, SNR | Frames received |
| ---------------- | --------------- |
| −15 dB and above | 50/50           |
| −16 dB           | 46/50           |
| −17 dB           | 33/50           |
| −18 dB           | 0/50            |

- **Frequency offset** (at −10 dB): received 50/50 at every offset tried from
  −250 to +250 Hz; the estimate is within 0.2 Hz on average.
- **Sound-card clock offset**, the longest frame (255 bytes, 34 s), no noise:
  received at every offset tried up to ±1000 ppm (±500 before the four sets
  of tones, see the next section). The receiver does not track the symbol
  clock; shorter frames tolerate proportionally more.
- **False frames**: none in 10 minutes of pure noise.
- No frame with a wrong payload was ever delivered: beyond the limit frames
  are lost or reported as damaged.

`crates/modem-sim/tests/link.rs` guards these with about 3 dB of margin, plus
a telephone band with echoes of 12–55 ms, a reverberant room, clipping of a
ten times overdriven signal and a signal 60 dB down.

## Mode R1 in a room, simulated (2026-11-11)

The same sweep. The room is a direct sound followed by a dense tail of
reflections that decays by 60 dB in the time RT60 (`Reverb` in `modem-sim`);
"direct" is the energy of the direct sound over that of all reflections — it
falls by 6 dB with every doubling of the distance. Noise is 20 dB below the
signal: it plays no part here. 40-byte frames, 25 rooms per point.

| RT60  | Direct | One set of tones (stage 3) | Four sets in turn |
| ----- | ------ | -------------------------- | ----------------- |
| 0.3 s | 0 dB   | 24/25                      | 25/25             |
| 0.3 s | −3 dB  | 12/25                      | 25/25             |
| 0.3 s | −6 dB  | 4/25                       | 25/25             |
| 0.3 s | −9 dB  | 1/25                       | 25/25             |
| 0.3 s | −12 dB | 3/25                       | 12/25             |
| 0.5 s | 0 dB   | 24/25                      | 25/25             |
| 0.5 s | −3 dB  | 11/25                      | 25/25             |
| 0.5 s | −6 dB  | 1/25                       | 25/25             |
| 0.5 s | −9 dB  | 0/25                       | 24/25             |
| 0.5 s | −12 dB | 1/25                       | 14/25             |

- With one set of tones the modem stopped where the reflections equal the
  direct sound, and the SNR it reported there was −6 to −8 dB — the numbers
  seen in the real room at 3 m just before it stopped (below). The "noise" it
  measured was its own echo.
- Four sets of tones used in turn move the limit by 9 dB, which in a room is
  nearly three times the distance. The real room agreed: 3 m became 8 m
  (below).
- Other things unchanged by the four sets: white noise (50/50 at −15 dB),
  frequency offsets, the codecs below. One thing improved by accident: the
  34 s frame now survives a clock offset of ±1000 ppm (it was ±500), because
  a window that has slipped onto the previous symbol finds no energy in its
  own tones instead of a wrong tone.
- Beyond −9 dB the preamble is the next thing to fail.

## The modes compared (2026-11-11)

`cargo run --release -p modem-sim --example modes` — 40-byte frames, 20 per
point, each with another frame number. The level a mode needs, for 19 or 20
frames of 20:

| Mode | Speed      | White noise, SNR | Room, RT60 0.3 s, direct | Room, RT60 0.5 s, direct |
| ---- | ---------- | ---------------- | ------------------------ | ------------------------ |
| R1   | 62.5 bit/s | −15 dB           | −9 dB or less            | −9 dB or less            |
| R2   | 125 bit/s  | −6 dB            | −9 dB or less            | −6 dB                    |
| R3   | 250 bit/s  | 3 dB             | −3 dB                    | −3 dB                    |
| R4   | 500 bit/s  | 9 dB             | 3 dB                     | 3 dB                     |
| F1   | 1400 bit/s | 3 dB             | 0 dB                     | 3 dB                     |
| F2   | 2800 bit/s | 9 dB             | 6 dB                     | 6 dB                     |
| F3   | 4200 bit/s | 12 dB            | 12 dB                    | 12 dB                    |

SNR is that of the header, a single tone at full level. The tones of the
faster robust modes split the same peak level between them, which is why
each doubling of their speed costs 6–9 dB. The carriers of the fast modes
are added up as they come and the rare peak is cut off, so each of the 64
keeps the power a single tone would have over the same noise — and
**F1 is no worse than R4 anywhere**: nearly three times the speed, 6 dB more
noise, the same room or a little more. The station therefore goes from R3
straight to F1 and leaves R4 for channels that carry tones but not phases.

The longest frames of the fast modes, which files go in, need more: "F2
in a real room" below, where the thresholds of the advice now come from.

What the receiver reports on such channels (the numbers the choice of mode
goes by): in white noise the SNR itself, on the header and on the carriers
alike; in the room the header reads 1–3 dB below the "direct" figure, and
the carriers from 1 dB below it (at 20 dB) to 3 dB above it (at 0 dB).

**The pause after the header.** In a room the last tones of the header, at
full level, ring into the first symbols of the payload, whose tones or
carriers are each 12–24 dB weaker. With the payload right after the header
R4 needed a direct sound of 9 dB, F1 3–6 dB, F2 12–15 dB and F3 15–18 dB,
and how a frame fared depended on its number — on which tones its header
ended with. 64 ms of silence in between (before every payload but one in
R1) gave the table above: 3–6 dB for every mode from R3 up.
`cargo run --release -p modem-sim --example pause` shows what still more
silence would give: another 64 ms, about 1 dB for F2 and F3.

Other things about the fast modes, same example and `tests/link.rs`:

- **Clock offset**, the longest frame (1023 bytes: 7.4 s in F1, 3.4 s in
  F3): F1 and F2 are received at every offset tried up to ±1000 ppm, F3 up
  to ±500 ppm.
- **Frequency offset**: received at ±200 Hz.
- A telephone band with echoes of 2 and 5 ms, and an input that cuts
  everything above 70 % of the level of the tones: received in all three.
- The receiver takes 14 ms for the carriers of the longest frame (native).

Through the codecs (`node scripts/codecs.mjs --mode r2` and so on; messages
of five that arrive):

| Codec                        | R1  | R2  | R3  | R4  | F1  | F2  | F3  |
| ---------------------------- | --- | --- | --- | --- | --- | --- | --- |
| G.711 µ-law, G.726 32 and 16 | 5   | 5   | 5   | 5   | 5   | 5   | 5   |
| G.723.1, 6.3 kbit/s          | 5   | 5   | 5   | 5   | 0   | 0   | 0   |
| AMR-NB, 12.2 kbit/s          | 5   | 5   | 5   | 5   | 5   | 4   | 1   |
| AMR-NB, 4.75 kbit/s          | 5   | 5   | 2   | 0   | 0   | 0   | 0   |
| Opus voice, 24 kbit/s        | 5   | 5   | 5   | 5   | 5   | 5   | 1   |
| Opus voice, 16 kbit/s        | 5   | 5   | 5   | 4   | 3   | 1   | 0   |
| Opus voice, 12 kbit/s        | 5   | 5   | 0   | 0   | 0   | 0   | 0   |
| Opus voice, 8 and 6 kbit/s   | 5   | 4   | 0   | 0   | 0   | 0   | 0   |
| iLBC, 15.2 kbit/s            | 4   | 4   | 4   | 4   | 0   | 0   | 0   |

The SNR the receiver measures on the header predicts most of this: where it
reads below 5 dB (AMR 4.75, Opus 12 and less) neither R3 nor F1 is advised.
It does not predict all: G.723.1 reads 6–8 dB and Opus at 16 kbit/s 11–13 dB,
and both lose the carriers. There a station tries F1, gets no answer, goes
on in R3 and tries again a minute later. Vocoders model a voice, and 64
steady carriers are not one; the waveform codecs (G.711, G.726) carry them
down to 16 kbit/s, and so does AMR at its highest rate.

## The choice of mode over the air (2026-11-11)

The build with the modes R1–R4 and the advice in acknowledgements, MacBook
and Android phone in a room, by the author:

| Distance   | SNR shown under received texts | Speed the station settled on |
| ---------- | ------------------------------ | ---------------------------- |
| next to it | +8 … +9 dB                     | 125–250 bit/s (R2, R3)       |
| about 8 m  | −3 … −1 dB                     | 62.5 bit/s (R1)              |

- The choice works on a real channel as in the simulated one: texts are
  delivered at both distances, and the speed follows the SNR (R3 from 5 dB;
  R4 would need 12 dB and was never advised).
- Next to each other the two devices read 8–9 dB, where a cable reads 26 dB
  and more. In the model of the room that is a direct sound 9–10 dB above
  the reflections — where F1 has 6–9 dB to spare and F2 about 3 dB. Whether small speakers and microphones pass 64 carriers at once
  as well as the model does is what the next test over the air will show.

Not measured: the fast modes over the air.

## What a file costs (2026-11-13)

`cargo run --release -p modem-sim --example files` — the time a file takes
once it is accepted, when no frame is lost, from the lengths of the frames
and of the pauses between them (`Modem::file_seconds`; the modem through a
cable takes this long within a tenth, which a test in `modem.rs` holds it
to):

| Mode | Speed of the mode | 10 KB  | 100 KB | Net speed  | Share |
| ---- | ----------------- | ------ | ------ | ---------- | ----- |
| R1   | 62.5 bit/s        | 36 min | 6 h    | 37 bit/s   | 59%   |
| R2   | 125 bit/s         | 17 min | 2.8 h  | 79 bit/s   | 63%   |
| R3   | 250 bit/s         | 8 min  | 81 min | 165 bit/s  | 66%   |
| R4   | 500 bit/s         | 5 min  | 53 min | 252 bit/s  | 50%   |
| F1   | 1400 bit/s        | 97 s   | 16 min | 832 bit/s  | 59%   |
| F2   | 2800 bit/s        | 68 s   | 11 min | 1192 bit/s | 43%   |
| F3   | 4200 bit/s        | 58 s   | 9 min  | 1406 bit/s | 33%   |

- The rest is what stop-and-wait pays per frame: 1.25 s of preamble and
  header, the acknowledgement (0.5 s of wait, 1.25 s of frame) and 0.65 s on
  average until the channel counts as silent again — 3.7 s around at most
  1016 bytes. The faster the mode, the larger that share: in F3 a full frame
  is 2 s of data in 5.8 s of exchange.
- That is the room for several frames per acknowledgement, which the plan
  postponed twice: in F3 it would bring up to three times the speed, in the
  robust modes a third to a half more. (Done as several blocks per frame:
  twice the speed in F3, see below.)
- A file through noise, with the link broken for 100 s in the middle and the
  transfer going on from where it stopped: `tests/link.rs` in `modem-sim`.

Not measured: a file between real devices.

## Several blocks per frame (2026-11-15)

The same example after a frame took several blocks of its mode, each with
its own checksum, and the acknowledgement learned to ask for the blocks at
the end that were damaged: four blocks of 1023 bytes in F2 and F3, two in F1
and R4. The robust modes keep one block per frame: one lasts 8–9 s.

| Mode | 10 KB, before | 10 KB, now | Net speed, before | Net speed, now | Share |
| ---- | ------------- | ---------- | ----------------- | -------------- | ----- |
| R4   | 5 min         | 4 min      | 252 bit/s         | 334 bit/s      | 67%   |
| F1   | 97 s          | 78 s       | 832 bit/s         | 1032 bit/s     | 74%   |
| F2   | 68 s          | 41 s       | 1192 bit/s        | 2067 bit/s     | 74%   |
| F3   | 58 s          | 31 s       | 1406 bit/s        | 2787 bit/s     | 66%   |

- The longest frames do as well as short ones where the advice sends a
  station: 3 dB above where each mode stops, in white noise and in the
  simulated room, all of them arrived whole (`tests/link.rs` in `modem-sim`
  guards it). 1.5 dB lower in the room one full F2 frame in 12 was lost, and
  no short one. A frame that failed in the room failed from its first block:
  echo is not a burst, and the blocks do not help against it.
- A burst of noise 20 dB above the signal for 0.3 s in the third of four
  blocks of F3 costs the third and the fourth: the first two arrive, and the
  next frame carries the rest. The signal-to-noise ratio of the carriers,
  which the advice in the acknowledgement follows, is counted up to the end
  of the blocks that arrived: 20 dB, where the whole frame gave −4 dB and
  the advice R3.
- Clock offset: the longest frames (12 s of carriers in F1 and F2, 8 s in
  F3) are received at ±200 ppm with noise 20 dB below.

Not measured: long frames between real devices.

## Packing texts and deflating files (2026-11-15)

`cargo run --release -p modem-sim --example packing` — chat texts in UTF-8
and in the code of `text.rs`, with the frames of R1 they take and the
seconds of those frames (the acknowledgements come on top: about 2.4 s per
frame):

| Text                                                      | UTF-8 | Packed | R1 frames, s           |
| --------------------------------------------------------- | ----- | ------ | ---------------------- |
| ok                                                        | 2     | 3      | 1, 2.2 (sent as it is) |
| How do you hear me? Over.                                 | 25    | 17     | 1, 5.2 → 4.2           |
| Как слышно? Приём.                                        | 32    | 14     | 1, 6.1 → 3.8           |
| Call me back when you get this message, thanks!           | 47    | 29     | 1, 8.0 → 5.7           |
| Перезвони, когда получишь это сообщение, спасибо!         | 90    | 32     | 2 → 1, 15.7 → 6.1      |
| Встречаемся завтра в 10:30 у входа в метро, не опаздывай. | 98    | 38     | 2 → 1, 16.8 → 6.8      |
| Mixed: модем over the air, 62.5 бит/с — ok? 👍            | 59    | 39     | 1, 9.5 → 7.0           |

- A Russian text takes 36–44% of its UTF-8, where a Cyrillic letter is two
  bytes; an English one 62–68%. A short Russian message goes in one frame
  of R1 instead of two: some 20 s of exchange with the acknowledgements
  become under 10.
- Files: a log of 63 KB goes as 6.9 KB, JSON of 22 KB as 2.5 KB; random
  bytes, as a photo or an archive has, go as they are.
- Found on the way, in the test where both stations send at once: after a
  collision both waited a random 0.2–1.2 s, and a station hears another
  only 0.3 s into its frame, so about half of the repeats collided again.
  In the link model, 16 pairs of stations in 200 (different seeds) lost
  both texts after five attempts. The wait before each further repeat now
  doubles: none of the 200 lose them.

## Files over a one-way channel (2026-11-15)

`cargo run --release -p modem-sim --example files`, the one-way columns: the
time until every piece of 10 KB went once — what a listener on a clean
channel needs — and the largest file a broadcast takes (256 pieces):

| Mode | 10 KB, two-way | 10 KB, one way | Net speed, one way | Largest broadcast |
| ---- | -------------- | -------------- | ------------------ | ----------------- |
| R1   | 36 min         | 31 min         | 42 bit/s           | 15 KB             |
| R3   | 8 min          | 7 min          | 196 bit/s          | 64 KB             |
| F1   | 78 s           | 69 s           | 1159 bit/s         | 522 KB            |
| F3   | 31 s           | 26 s           | 3077 bit/s         | 1 MB              |

- Each piece once is faster than the two-way transfer, which waits for an
  acknowledgement of every frame; on a channel that loses frames a listener
  needs more symbols, as many more as were lost.
- The fountain code: with a third of the symbols lost at random, in 1000
  trials of 40 and of 256 pieces, 994 and 996 gave the file from exactly as
  many symbols as it has pieces, the rest from one more (in theory 1 in
  255 needs one more).
- Solving for the largest file (256 pieces of 4 KB, a third of them lost)
  takes 41 ms natively, spread over the transfer.
- `tests/link.rs` in `modem-sim`: a file of 8 pieces in R3 broadcast through
  interference that takes some four frames in ten arrives whole.

Not measured: a broadcast between real devices.

## Sealed messages (2026-11-15)

- The key of a password (Argon2id, 64 MiB, 3 passes) takes 110–120 ms as
  WebAssembly in Node on an M-series Mac, once, when the microphone is
  turned on; a phone needs several times that. With the cost OWASP names as
  the least (19 MiB, 2 passes) it was 20–25 ms: cheap enough to spend more.
- A sealed message is 29 bytes longer: the type, the nonce, the tag. A
  packed Russian text of up to some 50 characters (34 packed bytes) still
  goes in one frame of R1, where 95 did unsealed. A frame of R1 carries 28
  bytes of a file instead of 57, a symbol of a broadcast 30 instead of 59
  (the largest broadcast in R1: 7.7 KB instead of 15); a frame of F3
  carries 4056 bytes instead of 4085.

Not measured: a phone deriving the key.

## Stage 5 over the air (2026-12-20)

The build of `main` after stage 5, a MacBook Pro and an Android phone
(Android 10, Chrome 159) in a room, by the author:

| From → to      | Texts                     | A file                                                                             |
| -------------- | ------------------------- | ---------------------------------------------------------------------------------- |
| phone → laptop | delivered                 | 16.6 KB (.docx): up to 2800 bit/s (F2), then down to 1400 (F1); stood still at 18% |
| laptop → phone | delivered, 250 bit/s (R3) | 85 KB (.pdf): from 250 bit/s down to 125 and 62.5, nothing acknowledged            |

- The screen of the phone went dark once during a transfer. The app kept no
  wake lock, and a phone may stop a page whose screen is off (it holds the
  screen on now).
- The screens tell the speed and the progress, not why a frame was lost:
  what each side heard was not recorded. The channel probe (next section)
  was made to find out.

## With the screen held on (2026-12-20)

The same devices with a build of the screen held on while the microphone
is (and the log of the link), by the author: **a file of 20 KB went from
the phone to the laptop in about 3 minutes**, half a metre apart — about
0.9 kbit/s net, near what F1 gives without a loss (1032 bit/s, the table
of several blocks per frame). In the first test the same direction stood
still after 18%. The log was not saved.

Then three transfers of the same file (16 983 bytes, a .docx that does not
deflate) with the log of the link saved by the sender, half a metre apart:

| Transfer          | Header SNR of the acknowledgements | Time  | Net speed   | Frames lost    |
| ----------------- | ---------------------------------- | ----- | ----------- | -------------- |
| phone → laptop, 1 | +7.6 … +9.7 dB                     | 129 s | 1.05 kbit/s | none           |
| phone → laptop, 2 | +6.0 … +7.2 dB                     | 186 s | 0.73 kbit/s | 2 frames of F2 |
| laptop → phone    | +9.4 … +11.7 dB                    | 133 s | 1.02 kbit/s | none           |

- **Every transfer was delivered**, none stood still. The station climbed
  R1 → R2 → R3 → F1 one step per frame and went to F2 when the advice said
  so. Between frames it lost what the tables of simulation say: an F1
  frame of 2046 bytes and its acknowledgement took 16 s (1032 bit/s net in
  the table), an F2 frame of 4092 bytes 16 s (2067 bit/s).
- **F2 is advised where it does not always hold.** In the second transfer
  both frames of F2 went unanswered (the header of the acknowledgements
  read +6 … +7 dB) and the advice, from the carriers of F1 frames (11 dB
  or more), named F2 again a minute later. Each loss cost the frame, the
  wait, and a minute in F1: 57 s of the 186. In the first transfer, 1.5–2
  dB better, all three frames of F2 arrived; so did the one from the
  laptop. Leads: the phone's own sound grows by 1–1.5 dB in the first
  second of a playing (the probe), where an F2 frame has its training;
  the threshold of 11 dB is 3 dB above where F2 stops in white noise and
  5 dB above the simulated room. What it was: "F2 in a real room" below.
- Smaller costs seen in the log: after one text went unanswered in R1
  (the laptop was not listening yet), the station stayed in R1 for a
  minute however good the advice (`MODE_BAR` bars a failed rung and all
  above it); when an F2 chunk was cut again for F1, its last 3 bytes went
  in a frame of their own, a full exchange of 4 s.
- The receiving side's logs were not saved, so how the lost F2 frames
  were heard is not known.

Not tried yet with this build: farther apart than half a metre.

## The channel probe (2026-12-20)

`probe.html` on the dev server records the microphone through the audio
path of the app while the other device plays a known signal;
`node scripts/probe.mjs analyze` reads the recording (AGENTS.md, Scripts).
The devices of the test above, as they stood then:

| What                                          | Phone → laptop       | Laptop → phone     |
| --------------------------------------------- | -------------------- | ------------------ |
| Noise in the band of the modem (750–2750 Hz)  | −67 dBFS             | −64 dBFS           |
| SNR from the noise alone, as the modem counts | +36 dB               | +34 dB             |
| Response in the band, against what was sent   | −16 … −20 dB         | −14 … −17 dB       |
| 2nd and 3rd harmonics in the band             | −30 … −46 dB         | −38 … −47 dB       |
| Direct sound against all reflections          | +7.5 dB              | **+1.2 dB**        |
| Reverberation time                            | 0.31 s               | 0.35 s             |
| Clocks of the two devices                     | 2 ppm apart          | 1 ppm apart        |
| Samples lost or added on the way              | none                 | none               |
| A steady tone over 6 s                        | +1.4 dB in the 1st s | steady             |
| SNR the receiver reported, header             | +9 … +10 dB          | +1 … +4 dB         |
| SNR the receiver reported, carriers           | +10 … +13 dB         | +6 … +9 dB         |
| R1, R3, F1: a short text and a full frame     | all arrived          | all arrived        |
| F2: a short text and a full frame             | both arrived         | the short one only |

- **Neither the band nor the noise limits this channel: the room does.**
  The response is flat within ±2 dB over the band of the modem (the phone's
  speaker loses the bass: −50 dB at 100 Hz, far below the band), the noise
  is 34–36 dB down. At the phone the reflections carry nearly as much
  energy as the direct sound, and the SNR the receiver reports there (+1 to
  +4 dB) is that echo: the room model said the header reads 1–3 dB below
  "direct".
- The room model holds: at a direct sound of +1.2 dB it lets R3 (−3 dB),
  F1 (0 dB) and not F2 (6 dB) through, at +7.5 dB F2 as well (the mode
  table above) — what arrived here.
- Nothing on the way does what was feared: Chrome reports no frame of the
  microphone dropped (0 of 12.9 million on the phone), no buffer is lost or
  repeated (the chirps arrive on time to a fraction of a sample), the
  clocks agree within 2 ppm, and nothing turns a steady tone or steady
  noise down over seconds: neither a noise suppressor nor an automatic
  gain is at work, as the constraints ask.
- A second round half an hour later gave the same: the direct sound +2.7
  dB at the phone and +6.9 dB at the laptop, R1, R3 and F1 short and full
  both ways, F2 at neither this time (carriers +6 … +9 dB, where the advice
  asks 11 for F2).
- The phone's own sound grows by 1–1.5 dB over the first second of a
  playing and stays there (a steady tone and steady noise, heard by the
  laptop; the laptop's sound does not): something on the output of the
  phone sets its level. Small, but a frame of F2 starts with its training.
- **The receiver on the phone is fast enough by far**: its own recording
  of 270 s, searching through noise and through the frames of both
  devices, went through the modem worker in 4.7 s — 57 times real time
  (Android 10, 8 cores; the MacBook: 107 times) — and gave the same texts
  as `modem-cli` on the Mac.
- So the losses of the field test are not the channel's: a full R3 frame
  and a full F1 frame came through the same air from the laptop to the
  phone. Suspects in the app: the screen going dark, the turns of the
  link. The app now holds the screen on and keeps a log of the link that
  the device can save; with them the transfers went through (the section
  "With the screen held on" above).

## Long frames and what a sound system may do to them (2026-12-20)

`cargo run --release -p modem-sim --example long` — frames received of 20,
a short one (40 bytes) against the longest of the mode, in a room 3 dB
above where a short frame of the mode stops, plus what a real audio path
may add:

| Mode, longest frame | The room alone | Clock 300 ppm | Level ±6 dB, 2 s | 43 samples lost, every 5 s | 160 samples lost, every 2 s |
| ------------------- | -------------- | ------------- | ---------------- | -------------------------- | --------------------------- |
| R1, 10 s            | 20 / 20        | 20 / 20       | 20 / 20          | 20 / 20                    | 16 / 14                     |
| R3, 9.6 s           | 20 / 20        | 20 / 20       | 20 / 20          | 20 / 20                    | 13 / 0                      |
| F1, 13.3 s          | 20 / 20        | 20 / 20       | 20 / 20          | 18 / 1                     | 8 / 0                       |
| F2, 13.3 s          | 20 / 20        | 20 / 20       | 20 / **0**       | 18 / 1                     | 6 / 0                       |

- A single buffer lost or added anywhere in a frame of carriers (43
  samples here are 128 at 48 kHz, one quantum of Web Audio) ruins the rest
  of it: the receiver keeps the timing it found at the start. The tones
  shrug off small slips and fall to long ones. A level that drifts by a few
  decibels over seconds, as an automatic gain does, ruins the long frames
  of F2: its sixteen points need the level the pilots last saw.
- The probe found neither on these two devices. Should another device
  show them, this is where to start.

## F2 in a real room (2026-12-20)

Why frames of F2 from the phone were lost where the advice named F2 (the
field test above), found on the recordings of the probe:
`cargo run --release -p modem-sim --example recordings --
recordings/probe-signal.wav recordings/2026-12-20-*.wav` puts every frame
of carriers in them through the receiver, as recorded and with white noise
added, and compares it with what was sent.

- **The noise of a room is not the same on every carrier.** The
  reverberation longer than the prefix (8 ms) reaches each carrier at a
  level of its own, a pattern that holds for the length of a frame. On the
  F2 frame from the phone that was lost (the second round, carriers +8.8
  dB), a dozen carriers between 2.2 and 2.5 kHz read 0 dB or less and others
  +15 to +18 dB. The receiver weighed the soft bits of a carrier by the
  power of the channel on it alone, as if the noise were the same
  everywhere, and a carrier lost in reverberation spoke as loudly as a clear
  one. Now each carrier is weighed by the noise its own pilots show over the
  frame (`ofdm.rs`; the mean of all carriers counts as eight pilots more,
  since a short frame has few).
- **The phone plays the training louder than the data.** On every frame of
  carriers the phone played, heard by the laptop and by the phone itself,
  the two training symbols came out 3.5–7 dB louder than the data on the
  carriers below 1.15 kHz and up to 2 dB on the others, against what was
  sent; the laptop's frames within 1 dB. The first data symbols are still
  louder, then the level holds: something on the phone's output (a limiter
  that lets the even training through and holds back the peakier data)
  takes a few hundred milliseconds to act, and the 1.4 dB that the probe's
  tone grows by in its first second may be the same thing. The picture of
  the channel, taken from the training, needs some 2 s of pilots to come
  down to the data: 16-QAM reads amplitudes and lost its first block,
  QPSK does not and F1 never minded. Following the level from the pilots
  of every symbol, in the whole band or in parts of it, was tried and did
  not pay: at 9 dB the eight pilots of a symbol are too few to tell a level
  by, and the noise it added cost more than it won. The weights by noise
  take part of it: a carrier whose picture is off shows that as noise.

The receiver before and after, on the recordings of the probe (code words
lost of 104 in the longest frame, with noise of two trials of 208):

| Frame of 4092 bytes, recording           | Carriers | Before: blocks, words lost (with noise 18, 15, 12, 9 dB down) | Now                         |
| ---------------------------------------- | -------- | ------------------------------------------------------------- | --------------------------- |
| phone → laptop, 2nd round (the lost one) | +9.0 dB  | 0 of 4, 5 (13, 20, 32, 88)                                    | **4 of 4**, 0 (2, 4, 5, 20) |
| phone → laptop, 1st round                | +12.9 dB | 4 of 4, 0 (0, 0, 0, 1)                                        | the same                    |
| laptop → phone, 1st round                | +6.9 dB  | 0 of 4, 99 (204, 206, 208, 208)                               | 0 of 4, 82 (171 … 206)      |
| laptop → phone, 2nd round                | +6.3 dB  | 0 of 4, 102 (207, 207, 207, 208)                              | 0 of 4, 85 (179 … 206)      |
| all 48 frames of carriers                |          | 209 (430, 441, 455, 513)                                      | 170 (359, 384, 408, 441)    |

No frame lost more than before. At the phone, +6 … +7 dB on the carriers,
F2 stays out of reach: the room, as the probe said.

In simulation (`examples/modes.rs`, which now also sends the longest frame
of each fast mode; 20 per point): the longest frames need more than the
short ones of the mode table, and the room is where the weights tell.

| Mode, longest frame      | White noise, all arrive | Room RT60 0.3 s, all arrive | The room 3 dB below that: before → now |
| ------------------------ | ----------------------- | --------------------------- | -------------------------------------- |
| F1, 2046 bytes in 13.3 s | 6 dB (3 dB: 14 of 20)   | direct 3 dB, carriers +6    | direct 0 dB: 0 → 14 of 20              |
| F2, 4092 bytes in 13.3 s | 12 dB (9 dB: 18 of 20)  | direct 9 dB, carriers +11   | direct 6 dB: 1 → 14 of 20              |
| F3, 4092 bytes in 9.2 s  | 15 dB (12 dB: 10 of 20) | direct 12 dB, carriers +14  | direct 9 dB: 0 → 0                     |

White noise is the same on every carrier and gives the same before and
after; so do short frames, within a frame or two of 20.

**The advice.** The longest frame of F2 stops at about 9 dB on the carriers
in white noise and in the simulated room alike, and the real one was lost
at +8.8 dB (it now arrives, and with a little noise added mostly still
does): the threshold of 11 dB was 2 dB above that, and the field test had
frames advised there that were lost. F2 is now advised from 12 dB on the
carriers. F1 (6 dB) and F3 (16 dB) are 3 dB above where their longest
frames stop already.

Not known yet: what this does over the air. The next field test saves the
logs of both devices.

## Mode R1 through speech codecs (2026-11-10)

`node scripts/codecs.mjs` — five messages of 2 to 255 bytes (64 s) through
each codec with ffmpeg 8 and back, no other impairment. The SNR is what the
receiver estimated: here it measures the distortion by the codec.

| Codec                  | Messages | SNR, dB (min … max) |
| ---------------------- | -------- | ------------------- |
| none (16-bit WAV)      | 5/5      | 25.8 … 32.1         |
| G.711 µ-law, 64 kbit/s | 5/5      | 24.2 … 27.4         |
| G.726, 32 kbit/s       | 5/5      | 18.6 … 20.5         |
| G.726, 16 kbit/s       | 5/5      | 10.2 … 11.6         |
| iLBC, 15.2 kbit/s      | **4/5**  | −11.0 … −1.2        |
| G.723.1, 6.3 kbit/s    | 5/5      | 5.9 … 7.3           |
| AMR-NB, 12.2 kbit/s    | 5/5      | 11.6 … 12.8         |
| AMR-NB, 4.75 kbit/s    | 5/5      | 3.0 … 3.9           |
| Opus voice, 24 kbit/s  | 5/5      | 8.0 … 20.8          |
| Opus voice, 16 kbit/s  | 5/5      | 10.7 … 13.0         |
| Opus voice, 12 kbit/s  | 5/5      | 3.5 … 5.1           |
| Opus voice, 8 kbit/s   | 5/5      | 3.4 … 4.7           |
| Opus voice, 6 kbit/s   | 5/5      | 3.4 … 4.5           |

Measured with the frames of stage 3: one-way (broadcast) frames with the
7-byte header, messages cut into segments of 63 bytes — the 255-byte message
is five frames, all of which must arrive.

What this says about the main risk of the plan (vocoders leaving no usable
channel):

- 62.5 bit/s gets through every codec tried, down to 4.75 kbit/s, with one
  exception. **AMR-NB**, the codec of GSM and 3G calls, passes everything at
  both its highest and its lowest rate.
- **iLBC loses one of five messages** (two of five with the frames of stage
  1), and loses frames whole — the preamble or the header, not the payload.
  Not investigated yet; the first thing to look at when the
  telephone preset is tuned (stage 6).
- AMR-WB and EVS (the codecs of VoLTE calls) were not tested: ffmpeg has no
  encoder for them.
- The codec alone is not a call. No test here has discontinuous transmission
  (the voice detector that mutes "silence"), noise suppression, packet loss
  or time stretching by a jitter buffer — what phones and messengers add on
  top. The real answer comes from a real call.

## Speed of the receiver (2026-11-10)

M-series Mac. Searching for a preamble in noise:

| Build           | Device rate | Speed          |
| --------------- | ----------- | -------------- |
| native, release | 16 kHz      | 131× real time |
| WASM in Node 24 | 16 kHz      | 128× real time |
| WASM in Node 24 | 48 kHz      | 95× real time  |
| WASM in Node 24 | 44.1 kHz    | 97× real time  |

At 48 kHz the sample rate converter is a quarter of the work. With a sine
computed per filter tap it was four fifths (22× real time); it now reads the
filter from a table.

The worst case is not noise but **a frame whose beginning was missed**: its
tones cross the preamble threshold about 60 times a second, and each crossing
starts a search for the exact peak and the second chirp. Native: 18× real
time, 36× since that search looks at every fourth position first. On a phone
see the channel probe (2026-12-20): 57 times real time.

## Over the air between real devices (2026-11-10)

The stage 2 build (one-way text, no repeats), by the author, in a room:

| From → to                                   | Result               |
| ------------------------------------------- | -------------------- |
| MacBook Pro → the same MacBook, another tab | received, SNR +10 dB |
| Android phone (Chrome) → MacBook Pro        | received, SNR +12 dB |
| MacBook Pro → Android phone (Chrome)        | received, SNR +7 dB  |

- **Range: about 4 m.** Beyond it nothing is received, and "heard but could
  not be read" never appeared — at that time it was shown only for a bad
  payload, so the loss is in the preamble or the header.
- The SNR at arm's length is 15–20 dB below what the same signal gives
  through a cable (above 26 dB), and 22–27 dB above where white noise stops
  the modem. So it is hardly noise that limits the range. The suspects are
  what a room and small speakers do and white noise does not: echoes longer
  than a symbol, and distortion of the chirps. To be found out before any
  tuning; unreadable headers after a clear preamble are now reported, which
  tells the two apart.
- iPhone and a phone call in between: not tried yet.

The stage 3 build (acknowledgements and repeats), same room, MacBook and
Android phone: texts are delivered and acknowledged both ways, greetings and
statuses work. Received texts show SNR −2, −4, −6 dB as the distance grows;
**at about 3 m** frames are "heard but could not be read" and nothing gets
through. The simulated room above gives the same picture, which is what
pointed at reverberation; the four sets of tones are the answer to it.

The build with four sets of tones (2026-11-11), same room and devices:
**delivery is reliable at about 8 m** — where the model said three times the
3 m would be. The far limit was not looked for.

On a Mac the display must be awake for a browser to process sound at all:
with the display asleep an AudioContext reports "running" while its clock
stands still. `npm run smoke` keeps it awake with `caffeinate`.
