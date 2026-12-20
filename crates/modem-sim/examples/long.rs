//! Short frames against the longest ones of each mode, through what a real
//! audio path may add to a room: a clock offset, samples lost or repeated by
//! the sound system (a glitch), a level that drifts. Written after the field
//! test of 2026-12-20, where short texts got through and chunks of a file,
//! 8–12 s long, did not.
//!
//!   cargo run --release -p modem-sim --example long
//!
//! A cell is the frames received of 20: short (40 bytes) / longest.

use modem_core::link::frame_bytes;
use modem_core::{Frame, Kind, Mode, Receiver, RxEvent, TxConfig, encode_frame};
use modem_sim::{Awgn, Chain, Channel, ClockOffset, Pad, Reverb, Rng, rms};

const TRIALS: u64 = 20;

fn encode(mode: Mode, seq: u64, payload: &[u8]) -> Vec<f32> {
    let frame = Frame {
        kind: Kind::Data,
        station: 1,
        seq: (seq % 64) as u8,
        payload: payload.to_vec(),
    };
    encode_frame(&frame, mode, &TxConfig::default()).unwrap()
}

/// Every `every` seconds on average (at random), `len` samples are lost
/// (`drop`) or that many of silence are inserted: what a sound system does
/// when a buffer runs over or under.
struct Glitches {
    every: f32,
    len: usize,
    drop: bool,
    seed: u64,
}

impl Channel for Glitches {
    fn process(&mut self, input: &[f32]) -> Vec<f32> {
        let mut rng = Rng::new(self.seed);
        let rate = 1.0 / (self.every * 16_000.0);
        let mut output = Vec::with_capacity(input.len());
        let mut skip = 0;
        for &x in input {
            if rng.uniform() < rate {
                if self.drop {
                    skip = self.len;
                } else {
                    output.extend(std::iter::repeat_n(0.0, self.len));
                }
            }
            if skip > 0 {
                skip -= 1;
            } else {
                output.push(x);
            }
        }
        output
    }
}

/// The level goes up and down by `depth_db` with a period of `period` s:
/// an automatic gain control, a hand moving the phone.
struct Wobble {
    depth_db: f32,
    period: f32,
}

impl Channel for Wobble {
    fn process(&mut self, input: &[f32]) -> Vec<f32> {
        input
            .iter()
            .enumerate()
            .map(|(n, x)| {
                let phase = std::f32::consts::TAU * n as f32 / (self.period * 16_000.0);
                x * 10f32.powf(self.depth_db * phase.sin() / 20.0)
            })
            .collect()
    }
}

/// The channel of a trial, from its seed.
type Channels = dyn Fn(u64) -> Chain;

/// Frames received of `TRIALS`.
fn received(mode: Mode, payload: &[u8], channel: &Channels) -> usize {
    (0..TRIALS)
        .filter(|&seed| {
            let mut receiver = Receiver::new();
            receiver.push(&channel(seed).process(&encode(mode, seed, payload)));
            matches!(
                receiver.poll(),
                Some(RxEvent::Frame { frame, missing: 0, .. }) if frame.payload == payload
            )
        })
        .count()
}

fn main() {
    let short: Vec<u8> = (0..40u8).map(|i| i.wrapping_mul(37)).collect();
    // The direct sound over the reflections 3 dB above where a short frame
    // of the mode stops (docs/measurements.md), RT60 0.5 s.
    for (mode, direct) in [
        (Mode::R1, -6.0f32),
        (Mode::R2, -3.0),
        (Mode::R3, 0.0),
        (Mode::F1, 6.0),
        (Mode::F2, 9.0),
    ] {
        let long: Vec<u8> = (0..frame_bytes(mode))
            .map(|i| (i * 37 % 256) as u8)
            .collect();
        let seconds = encode(mode, 0, &long).len() as f32 / 16_000.0;
        let level = rms(&encode(mode, 0, &short)[4096..12_096]);
        println!("{mode:?}, room at {direct} dB, the longest frame {seconds:.1} s:");
        let room = move |seed: u64| {
            Chain::new()
                .then(Pad {
                    before: 3000,
                    after: 2000,
                })
                .then(Reverb::new(0.5, direct, seed + 100))
                .then(Awgn::with_snr(level, 30.0, seed))
        };
        let mut cases: Vec<(String, Box<Channels>)> = vec![
            ("the room alone".into(), Box::new(room)),
            (
                "clock offset 100 ppm".into(),
                Box::new(move |seed| room(seed).then(ClockOffset { ppm: 100.0 })),
            ),
            (
                "clock offset 300 ppm".into(),
                Box::new(move |seed| room(seed).then(ClockOffset { ppm: 300.0 })),
            ),
            (
                "level ±6 dB, period 2 s".into(),
                Box::new(move |seed| {
                    room(seed).then(Wobble {
                        depth_db: 6.0,
                        period: 2.0,
                    })
                }),
            ),
        ];
        for (len, drop) in [(43, true), (43, false), (160, true), (160, false)] {
            for every in [2.0f32, 5.0] {
                let name = format!(
                    "{} {len} samples every {every} s",
                    if drop { "lost" } else { "inserted" }
                );
                cases.push((
                    name,
                    Box::new(move |seed| {
                        room(seed).then(Glitches {
                            every,
                            len,
                            drop,
                            seed: seed + 7,
                        })
                    }),
                ));
            }
        }
        for (name, channel) in &cases {
            println!(
                "  {name:<34} {:>2} / {:>2}",
                received(mode, &short, channel.as_ref()),
                received(mode, &long, channel.as_ref())
            );
        }
    }
}
