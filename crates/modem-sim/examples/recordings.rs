//! The frames of carriers in recordings of the channel probe, through the
//! receiver, and how much more noise each would have taken: a real room to
//! judge a change of the receiver by (AGENTS.md, "Finding out why…"). Written
//! after the field test of 2026-12-20, where frames of F2 from the phone were
//! lost and the simulated room said they should not be.
//!
//!   cargo run --release -p modem-sim --example recordings -- \
//!       recordings/probe-signal.wav recordings/2026-12-20-*-laptop.wav
//!
//! The first file is the probe's signal: what was sent. The others are
//! recordings of the probe (16-bit, any sample rate: they are converted as
//! the app converts its microphone). For every frame of carriers in them:
//! the blocks that arrived and the code words lost, as recorded and with
//! white noise added 18, 15, 12 and 9 dB below the frame (two trials each);
//! and how much louder than its data the frame's training came, on the
//! carriers below 1.15 kHz and on the others, against what was sent (the
//! phone's sound system plays the training up to 7 dB louder).

use modem_core::crc::crc32;
use modem_core::frame::{Scheme, blocks};
use modem_core::ldpc;
use modem_core::ofdm;
use modem_core::resample::Resampler;
use modem_core::rx::{header_len, payload_len, payload_pause};
use modem_core::sync::PREAMBLE_LEN;
use modem_core::{Mode, Receiver, RxEvent, RxStats, SAMPLE_RATE};
use modem_sim::{Awgn, Channel, rms};

/// White noise added, dB below the frame over the whole band.
const MARGIN: [f32; 4] = [18.0, 15.0, 12.0, 9.0];
const TRIALS: u64 = 2;

/// The samples of a 16-bit mono WAV file at the sample rate of the core.
fn read(path: &str) -> Vec<f32> {
    let bytes = std::fs::read(path).unwrap_or_else(|e| panic!("{path}: {e}"));
    let u32_at = |at: usize| u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());
    let (mut rate, mut at) = (SAMPLE_RATE, 12);
    while at + 8 <= bytes.len() {
        let len = u32_at(at + 4) as usize;
        match &bytes[at..at + 4] {
            b"fmt " => rate = u32_at(at + 12),
            b"data" => {
                let samples: Vec<f32> = bytes[at + 8..(at + 8 + len).min(bytes.len())]
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|b| f32::from(i16::from_le_bytes(*b)) / 32768.0)
                    .collect();
                if rate == SAMPLE_RATE {
                    return samples;
                }
                let mut out = Vec::new();
                Resampler::new(rate, SAMPLE_RATE).process(&samples, &mut out);
                return out;
            }
            _ => {}
        }
        at += 8 + len + (len & 1);
    }
    panic!("{path}: no data");
}

/// A frame of carriers as the receiver found it; no payload when its first block was damaged.
struct Found {
    mode: Mode,
    stats: RxStats,
    payload: Option<Vec<u8>>,
}

fn frames_of_carriers(samples: &[f32]) -> Vec<Found> {
    let mut receiver = Receiver::new();
    receiver.push(samples);
    receiver.push(&vec![0.0; SAMPLE_RATE as usize]);
    let mut found = Vec::new();
    while let Some(event) = receiver.poll() {
        match event {
            RxEvent::Frame {
                frame, mode, stats, ..
            } if mode >= Mode::F1 => found.push(Found {
                mode,
                stats,
                payload: Some(frame.payload),
            }),
            RxEvent::Damaged { mode, stats, .. } if mode >= Mode::F1 => found.push(Found {
                mode,
                stats,
                payload: None,
            }),
            _ => {}
        }
    }
    found
}

/// The energy of every carrier in the symbols `symbols` of a payload of
/// carriers that starts at `start`: in the useful part of each symbol, after
/// its prefix of 128 samples (`docs/protocol.md`, carrier k at 750 + 31.25·k Hz).
fn carrier_energies(samples: &[f32], start: usize, symbols: std::ops::Range<usize>) -> [f32; 64] {
    std::array::from_fn(|carrier| {
        let step = std::f32::consts::TAU * (750.0 + 31.25 * carrier as f32) / SAMPLE_RATE as f32;
        symbols
            .clone()
            .map(|symbol| {
                let from = start + symbol * ofdm::SYMBOL_LEN + 128;
                let (re, im) = samples[from..from + 512].iter().enumerate().fold(
                    (0.0f32, 0.0f32),
                    |(re, im), (n, x)| {
                        let (sin, cos) = (step * n as f32).sin_cos();
                        (re + x * cos, im - x * sin)
                    },
                );
                re * re + im * im
            })
            .sum()
    })
}

/// How much louder than the data the training came, dB, on the carriers
/// below 1.15 kHz and on the others: heard against sent.
fn training_over_data(heard: (&[f32], usize), sent: (&[f32], usize), symbols: usize) -> (f32, f32) {
    let training = 0..ofdm::TRAINING_SYMBOLS;
    let data = ofdm::TRAINING_SYMBOLS..symbols;
    let gain = |symbols: std::ops::Range<usize>| -> [f32; 64] {
        let (h, s) = (
            carrier_energies(heard.0, heard.1, symbols.clone()),
            carrier_energies(sent.0, sent.1, symbols),
        );
        std::array::from_fn(|k| 10.0 * (h[k] / s[k].max(1e-30)).log10())
    };
    let (training, data) = (gain(training), gain(data));
    let mean = |range: std::ops::Range<usize>| {
        range.clone().map(|k| training[k] - data[k]).sum::<f32>() / range.len() as f32
    };
    (mean(0..13), mean(13..64))
}

/// The first and the last sample of a frame's payload in the recording.
fn payload_at(mode: Mode, stats: &RxStats, bytes: usize) -> (usize, usize) {
    let start = stats.start as usize + PREAMBLE_LEN + header_len() + payload_pause(mode);
    (start, start + payload_len(mode, bytes))
}

/// The blocks of a payload that arrived whole, and the code words lost:
/// `samples` are those of the payload.
fn demodulate(mode: Mode, samples: &[f32], freq_offset_hz: f32, sent: &[u8]) -> (usize, usize) {
    let Scheme::Carriers(params) = mode.scheme() else {
        unreachable!("a frame of carriers")
    };
    let mut checked = Vec::new();
    let mut taken = 0;
    for len in blocks(mode, sent.len()) {
        let mut block = sent[taken..taken + len].to_vec();
        block.extend(crc32(&block).to_be_bytes());
        checked.push(block);
        taken += len;
    }
    let sizes: Vec<usize> = checked.iter().map(Vec::len).collect();
    let received = ofdm::demodulate(&params, samples, &sizes, freq_offset_hz);
    let bits = |bytes: &[u8]| -> Vec<u8> {
        bytes
            .iter()
            .flat_map(|byte| (0..8).rev().map(move |bit| (byte >> bit) & 1))
            .collect()
    };
    let (mut whole, mut lost) = (0, 0);
    for (sent, got) in checked.iter().zip(&received.blocks) {
        whole += usize::from(sent == got);
        let words = ldpc::split(params.rate, sent.len());
        let (sent, got) = (bits(sent), bits(got));
        let mut from = 0;
        for used in words {
            lost += usize::from(sent[from..from + used] != got[from..from + used]);
            from += used;
        }
    }
    (whole, lost)
}

fn main() {
    let paths: Vec<String> = std::env::args().skip(1).collect();
    let [signal, recordings @ ..] = &paths[..] else {
        panic!("usage: recordings probe-signal.wav recording.wav …");
    };
    let signal = read(signal);
    let sent: Vec<(Mode, Vec<u8>, usize)> = frames_of_carriers(&signal)
        .into_iter()
        .map(|found| {
            let payload = found.payload.expect("the signal is clean");
            let (start, _) = payload_at(found.mode, &found.stats, payload.len());
            (found.mode, payload, start)
        })
        .collect();
    let mut total = [0usize; 1 + MARGIN.len()];
    for path in recordings {
        let samples = read(path);
        println!("{path}:");
        println!(
            "  frame                  header  carriers  training  blocks  code words lost, +noise {MARGIN:?} dB"
        );
        for (index, found) in frames_of_carriers(&samples).iter().enumerate() {
            // The probe plays its frames in the same order every time.
            let (mode, payload, sent_at) = &sent[index % sent.len()];
            if *mode != found.mode {
                println!(
                    "  a frame of {:?} where {mode:?} was sent: skipped",
                    found.mode
                );
                continue;
            }
            let (start, end) = payload_at(*mode, &found.stats, payload.len());
            let heard = &samples[start..end];
            let offset = found.stats.freq_offset_hz;
            let (whole, lost) = demodulate(*mode, heard, offset, payload);
            let level = rms(heard);
            let Scheme::Carriers(params) = mode.scheme() else {
                unreachable!("a frame of carriers")
            };
            let symbols = params.symbols(
                &blocks(*mode, payload.len())
                    .iter()
                    .map(|l| l + 4)
                    .collect::<Vec<_>>(),
            );
            let (low, rest) = training_over_data((&samples, start), (&signal, *sent_at), symbols);
            let noisy: Vec<usize> = MARGIN
                .iter()
                .map(|&snr| {
                    (0..TRIALS)
                        .map(|seed| {
                            let noisy = Awgn::with_snr(level, snr, seed).process(heard);
                            demodulate(*mode, &noisy, offset, payload).1
                        })
                        .sum()
                })
                .collect();
            total[0] += lost;
            total[1..].iter_mut().zip(&noisy).for_each(|(t, n)| *t += n);
            println!(
                "  {mode:?} {:>4} bytes at {:>5.1} s  {:+5.1}  {:+5.1}  {low:+4.1} {rest:+4.1}  {whole}/{}{}  {lost:>3} {noisy:?}",
                payload.len(),
                found.stats.start as f32 / SAMPLE_RATE as f32,
                found.stats.snr_db,
                found.stats.carriers_snr_db.unwrap_or(f32::NAN),
                blocks(*mode, payload.len()).len(),
                if found.payload.is_some() {
                    "   "
                } else {
                    " ✗ "
                },
            );
        }
    }
    println!("code words lost in all, as recorded and with the noise: {total:?}");
}
