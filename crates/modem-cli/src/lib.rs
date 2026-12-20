//! The native tool of the modem core: text ⇄ WAV and channel simulation.

pub mod wav;

use std::fmt::Write as _;
use std::fs;

use modem_core::files::{FileEvent, Files};
use modem_core::frame::blocks;
use modem_core::link::{Heard, Link, LinkConfig, LinkEvent};
use modem_core::rx::seconds;
use modem_core::seal::Seal;
use modem_core::{
    CommandError, Config, Event, Frame, Kind, Mode, Modem, Receiver, RxEvent, RxStats, SAMPLE_RATE,
    TxConfig, VERSION,
};
use modem_sim::{Awgn, BandPass, Chain, Channel, Clip, ClockOffset, FreqShift, rms};

pub const USAGE: &str = "\
modem-cli — the Voice Modem core from the command line

  modem-cli encode [<text>...] [--file PATH [--times X]] -o out.wav
                   [--mode r1..r4|f1..f3] [--lead-in MS] [--amplitude 0..1] [--pause S]
                   [--password P] [--station N]
      The texts (up to 1000 bytes of UTF-8 each) as one-way frames, sent once
      and not acknowledged, into a 16 kHz WAV file, with S seconds of silence
      at the end. A file is broadcast after them: its pieces (deflated when
      that is shorter) and symbols of a fountain code, X times the pieces in
      all (1.5 by default); a listener needs about as many as there are
      pieces, whichever. The mode: r1 (62.5 bit/s, the default) to r4
      (500 bit/s) are tones; f1 to f3 (1400, 2800 and 4200 bit/s) are carriers.
      With a password everything is sealed: only it opens the recording.
      The frames come from station N (1 by default; 0 to 65535): a listener
      takes a frame with the number and the station of the last one it heard
      from there for a repeat, and recordings put together must differ.

  modem-cli decode in.wav [--save DIR] [--password P] [--frames]
      Prints every message heard in a 16 kHz WAV file with the time, the
      signal-to-noise ratio (8 kHz band) and the frequency offset, and every
      file collected; with --save the files go into DIR under their names.
      With a password sealed messages are opened. Fails when there is nothing.
      --frames lists every frame as well: its mode, kind, number, sender and
      length, the SNR on its carriers, the blocks of its payload that did not
      arrive — what to look at in a recording made over a real channel.

  modem-cli channel in.wav -o out.wav [--telephone] [--shift HZ] [--ppm N]
                                      [--clip LEVEL] [--snr DB] [--seed N]
      What a channel does to a recording, applied in this order: the
      300–3400 Hz band of a telephone, a frequency shift, a sound-card clock
      offset, clipping, white noise (SNR against the RMS of the whole file).

  modem-cli --version
";

#[derive(Clone, Debug, PartialEq)]
pub enum Cli {
    Encode {
        texts: Vec<String>,
        /// A file to broadcast after the texts, and how many times its pieces to send.
        file: Option<String>,
        times: f32,
        /// Seals everything with this password.
        password: Option<String>,
        output: String,
        lead_in_ms: u32,
        pause_s: f32,
        mode: Mode,
        amplitude: f32,
        /// The address the frames come from.
        station: u16,
    },
    Decode {
        input: String,
        /// Where to write the files collected.
        save: Option<String>,
        /// Opens sealed messages with this password.
        password: Option<String>,
        /// Lists every frame, not only what makes a message.
        frames: bool,
    },
    Channel {
        input: String,
        output: String,
        telephone: bool,
        shift_hz: f32,
        ppm: f32,
        clip: Option<f32>,
        snr_db: Option<f32>,
        seed: u64,
    },
    Help,
    Version,
}

/// The value of an option, parsed.
fn value<T: std::str::FromStr>(
    option: &str,
    args: &mut impl Iterator<Item = String>,
) -> Result<T, String> {
    let text = args.next().ok_or(format!("{option} needs a value"))?;
    text.parse()
        .map_err(|_| format!("{option}: cannot read {text:?}"))
}

fn one(what: &str, mut items: Vec<String>) -> Result<String, String> {
    if items.len() == 1 {
        Ok(items.remove(0))
    } else {
        Err(format!("need exactly one {what}"))
    }
}

pub fn parse(args: impl IntoIterator<Item = String>) -> Result<Cli, String> {
    let mut args = args.into_iter();
    let command = args.next().unwrap_or_default();
    match command.as_str() {
        "" | "help" | "--help" | "-h" => return Ok(Cli::Help),
        "--version" | "-V" => return Ok(Cli::Version),
        "encode" | "decode" | "channel" => {}
        other => return Err(format!("unknown command {other:?}")),
    }

    let mut positional = Vec::new();
    let (mut output, mut file, mut times, mut save) = (None, None, 1.5f32, None);
    let (mut password, mut frames) = (None, false);
    let (mut lead_in_ms, mut amplitude, mut pause_s) = (0, TxConfig::default().amplitude, 0.0);
    let (mut mode, mut station) = (Mode::R1, 1u16);
    let (mut telephone, mut shift_hz, mut ppm, mut clip, mut snr_db, mut seed) =
        (false, 0.0, 0.0, None, None, 1);
    while let Some(arg) = args.next() {
        let commands: &[&str] = match arg.as_str() {
            "-o" | "--output" => &["encode", "channel"],
            "--lead-in" | "--amplitude" | "--pause" | "--mode" | "--file" | "--times"
            | "--station" => &["encode"],
            "--save" | "--frames" => &["decode"],
            "--password" => &["encode", "decode"],
            "--telephone" | "--shift" | "--ppm" | "--clip" | "--snr" | "--seed" => &["channel"],
            // A text may not start with "--"; a negative number is the value of an option.
            option if option.starts_with("--") => return Err(format!("unknown option {option}")),
            _ => {
                positional.push(arg);
                continue;
            }
        };
        if !commands.contains(&command.as_str()) {
            return Err(format!("{command} has no option {arg}"));
        }
        match arg.as_str() {
            "-o" | "--output" => output = Some(value::<String>(&arg, &mut args)?),
            "--lead-in" => lead_in_ms = value(&arg, &mut args)?,
            "--file" => file = Some(value::<String>(&arg, &mut args)?),
            "--times" => times = value(&arg, &mut args)?,
            "--save" => save = Some(value::<String>(&arg, &mut args)?),
            "--frames" => frames = true,
            "--password" => password = Some(value::<String>(&arg, &mut args)?),
            "--pause" => pause_s = value(&arg, &mut args)?,
            "--mode" => {
                let name: String = value(&arg, &mut args)?;
                mode = Mode::ALL
                    .into_iter()
                    .find(|mode| format!("{mode:?}").eq_ignore_ascii_case(&name))
                    .ok_or(format!(
                        "--mode: no mode {name:?}, there are r1 to r4 and f1 to f3"
                    ))?;
            }
            "--amplitude" => amplitude = value(&arg, &mut args)?,
            "--station" => station = value(&arg, &mut args)?,
            "--telephone" => telephone = true,
            "--shift" => shift_hz = value(&arg, &mut args)?,
            "--ppm" => ppm = value(&arg, &mut args)?,
            "--clip" => clip = Some(value(&arg, &mut args)?),
            "--snr" => snr_db = Some(value(&arg, &mut args)?),
            _ => seed = value(&arg, &mut args)?,
        }
    }

    let output = output.ok_or("need -o <file.wav>".to_string());
    Ok(match command.as_str() {
        "encode" => {
            if positional.is_empty() && file.is_none() {
                return Err("need at least one text or a --file".into());
            }
            if times.is_nan() || times < 1.0 {
                return Err(
                    "--times must be at least 1: fewer symbols than the file has pieces".into(),
                );
            }
            if !(amplitude > 0.0 && amplitude <= 1.0) {
                return Err("--amplitude must be above 0 and at most 1".into());
            }
            Cli::Encode {
                texts: positional,
                file,
                times,
                password,
                output: output?,
                lead_in_ms,
                pause_s,
                mode,
                amplitude,
                station,
            }
        }
        "decode" => Cli::Decode {
            input: one("input file", positional)?,
            save,
            password,
            frames,
        },
        _ => Cli::Channel {
            input: one("input file", positional)?,
            output: output?,
            telephone,
            shift_hz,
            ppm,
            clip,
            snr_db,
            seed,
        },
    })
}

/// A file to broadcast: its name and bytes, and how many times its pieces
/// the symbols that go are to be.
pub struct FileToSend {
    pub name: String,
    pub bytes: Vec<u8>,
    pub times: f32,
}

/// What `transmit` made: the samples and, with a file, the symbols that went
/// and the pieces of the file.
pub struct Transmitted {
    pub samples: Vec<f32>,
    pub symbols: Option<(u32, u32)>,
}

/// The samples of the given texts, sent one way: nothing is expected back.
pub fn encode(texts: &[String], tx: TxConfig, mode: Mode) -> Result<Vec<f32>, String> {
    transmit(texts, None, None, tx, mode, 1).map(|transmitted| transmitted.samples)
}

/// Different in every run, for the nonces of the seal: the clock to the
/// nanosecond and the process.
fn entropy() -> u64 {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_nanos() as u64);
    nanos ^ (u64::from(std::process::id()) << 32)
}

/// The samples of the given texts and then of a file broadcast, sent one
/// way from `station`, sealed with the password if there is one.
pub fn transmit(
    texts: &[String],
    file: Option<FileToSend>,
    password: Option<&str>,
    tx: TxConfig,
    mode: Mode,
    station: u16,
) -> Result<Transmitted, String> {
    let config = Config {
        tx,
        station,
        reliable: false,
        mode: Some(mode),
        password: password.unwrap_or_default().to_owned(),
        entropy: entropy(),
        ..Config::default()
    };
    let mut modem = Modem::new(config).map_err(|e| format!("{e:?}"))?;
    for text in texts {
        modem.send_text(text).map_err(|_| {
            format!(
                "a text must have 1 to {} bytes, this has {}: {text:?}",
                modem_core::MAX_TEXT_BYTES,
                text.len()
            )
        })?;
    }
    let cast = match file {
        Some(FileToSend { name, bytes, times }) => {
            let id = modem.send_file(&name, bytes).map_err(|error| match error {
                CommandError::FileTooLarge { max } => {
                    format!("{name}: a broadcast in this mode takes at most {max} bytes")
                }
                other => format!("{name}: {other:?}"),
            })?;
            Some((id, times))
        }
        None => None,
    };
    // The modem transmits as its clock runs: give it silence to listen to.
    let mut samples = Vec::new();
    let mut block = [0.0; 512];
    let mut symbols = None;
    while !modem.is_idle() {
        modem.push_rx(&[0.0; 512]);
        modem.pull_tx(&mut block);
        samples.extend(block);
        while let Some(event) = modem.poll_event() {
            if let (
                Event::FileCast {
                    id,
                    symbols: went,
                    needed,
                },
                Some((cast, times)),
            ) = (event, cast)
                && id == cast
            {
                symbols = Some((went, needed));
                // A symbol is reported as it starts: the next one is not with the link yet.
                if went as f32 >= times * needed as f32 {
                    modem.cancel_file(id);
                }
            }
        }
    }
    Ok(Transmitted { samples, symbols })
}

/// What `decode` heard.
pub struct Decoded {
    /// A line per message, file or unreadable frame.
    pub report: String,
    pub messages: usize,
    /// The files collected: names and contents.
    pub files: Vec<(String, Vec<u8>)>,
}

/// The name a received file is saved under: no directories, nothing hidden above.
pub fn file_name(name: &str) -> String {
    match name.rsplit(['/', '\\']).next() {
        Some(last) if !matches!(last, "" | "." | "..") => last.to_owned(),
        _ => "received".to_owned(),
    }
}

/// What is heard in the samples: the messages and the files broadcast.
pub fn decode(samples: &[f32]) -> Decoded {
    decode_with(samples, None, false)
}

/// How a frame was heard, for the list of frames: what it is and what of it arrived.
fn describe(frame: &Frame, mode: Mode, stats: RxStats, missing: usize) -> String {
    let kind = match frame.kind {
        Kind::Data => "data",
        Kind::Ack { .. } => "acknowledgement",
        Kind::Broadcast => "broadcast",
    };
    let mut line = format!(
        "frame {mode:?} {kind} #{} of {}, {} bytes",
        frame.seq,
        frame.station,
        frame.payload.len()
    );
    // The payload holds the blocks that arrived; the damaged ones came after them.
    let blocks = blocks(mode, frame.payload.len()).len() + missing;
    if blocks > 1 && missing == 0 {
        line += &format!(" in {blocks} blocks");
    }
    if let Some(snr) = stats.carriers_snr_db {
        line += &format!(", carriers {snr:+.1} dB");
    }
    if missing > 0 {
        line += &format!("; {missing} of {blocks} blocks damaged");
    }
    line
}

/// What is heard in the samples, sealed messages opened with the password;
/// with `frames` every frame is listed as well.
pub fn decode_with(samples: &[f32], password: Option<&str>, frames: bool) -> Decoded {
    // Only listens: the link layer puts the segments together and is never asked to answer.
    let mut receiver = Receiver::new();
    let mut link = Link::new(
        LinkConfig {
            station: 0,
            name: String::new(),
            reliable: false,
            manual_ptt: false,
            seed: 1,
            mode: None,
        },
        0,
    );
    if let Some(password) = password {
        link.set_seal(Seal::new(password, 0));
    }
    let mut files = Files::new();
    receiver.push(samples);
    let (mut report, mut messages, mut collected) = (String::new(), 0, Vec::new());
    let mut line = |stats: RxStats, text: &str| {
        let time = seconds(stats.start as usize);
        writeln!(
            report,
            "{time:8.2} s  {:+5.1} dB  {:+6.1} Hz  {text}",
            stats.snr_db, stats.freq_offset_hz
        )
        .expect("writing to a string");
    };
    while let Some(event) = receiver.poll() {
        match event {
            RxEvent::Frame {
                frame,
                mode,
                stats,
                missing,
            } => {
                let heard = Heard {
                    snr_db: stats.snr_db,
                    carriers_snr_db: stats.carriers_snr_db,
                    missing: u8::try_from(missing).unwrap_or(u8::MAX),
                };
                if frames {
                    line(stats, &describe(&frame, mode, stats, missing));
                } else if missing > 0 {
                    line(stats, "(the end of a frame is damaged)");
                }
                link.on_frame(&frame, heard, stats.start);
                while let Some(event) = link.poll_event() {
                    match event {
                        LinkEvent::Text { text, sealed, .. } => {
                            messages += 1;
                            if sealed {
                                line(stats, &format!("{text} (sealed)"));
                            } else {
                                line(stats, &text);
                            }
                        }
                        LinkEvent::Unopened { .. } => {
                            line(stats, "(sealed: the password does not open it)");
                        }
                        LinkEvent::File { from, bytes } => {
                            files.on_message(from, &bytes, stats.start)
                        }
                        _ => {}
                    }
                }
                while let Some(event) = files.poll_event() {
                    match event {
                        FileEvent::Heard { name, size, .. } => {
                            line(stats, &format!("(a file broadcast: {name}, {size} bytes)"));
                        }
                        FileEvent::Received { name, bytes, .. } => {
                            line(stats, &format!("{name}, {} bytes", bytes.len()));
                            collected.push((name, bytes));
                        }
                        FileEvent::Failed { .. } => line(stats, "(a file arrived damaged)"),
                        _ => {}
                    }
                }
            }
            RxEvent::Damaged {
                station,
                seq,
                mode,
                stats,
            } if frames => {
                let carriers = stats
                    .carriers_snr_db
                    .map(|snr| format!(", carriers {snr:+.1} dB"))
                    .unwrap_or_default();
                line(
                    stats,
                    &format!(
                        "frame {mode:?} #{seq} of {station}: the first block damaged{carriers}"
                    ),
                );
            }
            RxEvent::Damaged { stats, .. } | RxEvent::Unreadable { stats } => {
                line(stats, "(unreadable frame)")
            }
        }
    }
    Decoded {
        report,
        messages,
        files: collected,
    }
}

fn read(path: &str) -> Result<Vec<f32>, String> {
    wav::decode(&fs::read(path).map_err(|e| format!("{path}: {e}"))?)
        .map_err(|e| format!("{path}: {e}"))
}

fn write(path: &str, samples: &[f32]) -> Result<(), String> {
    fs::write(path, wav::encode(samples)).map_err(|e| format!("{path}: {e}"))
}

/// Runs a command; the text is what to print.
pub fn run(cli: Cli) -> Result<String, String> {
    match cli {
        Cli::Help => Ok(USAGE.to_string()),
        Cli::Version => Ok(format!("modem-core {VERSION}\n")),
        Cli::Encode {
            texts,
            file,
            times,
            password,
            output,
            lead_in_ms,
            amplitude,
            pause_s,
            mode,
            station,
        } => {
            let file = match file {
                Some(path) => Some(FileToSend {
                    name: file_name(&path),
                    bytes: fs::read(&path).map_err(|e| format!("{path}: {e}"))?,
                    times,
                }),
                None => None,
            };
            let name = file.as_ref().map(|file| file.name.clone());
            let tx = TxConfig {
                amplitude,
                lead_in_ms,
            };
            let Transmitted {
                mut samples,
                symbols,
            } = transmit(&texts, file, password.as_deref(), tx, mode, station)?;
            samples.resize(
                samples.len() + (pause_s.clamp(0.0, 3600.0) * SAMPLE_RATE as f32) as usize,
                0.0,
            );
            write(&output, &samples)?;
            let file = match (name, symbols) {
                (Some(name), Some((went, pieces))) => {
                    format!("{name} in {went} symbols of {pieces} pieces, ")
                }
                _ => String::new(),
            };
            Ok(format!(
                "{output}: {} message(s), {file}{:.1} s\n",
                texts.len(),
                seconds(samples.len())
            ))
        }
        Cli::Decode {
            input,
            save,
            password,
            frames,
        } => {
            let Decoded {
                mut report,
                messages,
                files,
            } = decode_with(&read(&input)?, password.as_deref(), frames);
            // A list of frames is an answer of its own.
            if messages == 0 && files.is_empty() && !(frames && report.contains("  frame ")) {
                return Err(format!("{report}{input}: no messages"));
            }
            if let Some(directory) = save {
                fs::create_dir_all(&directory).map_err(|e| format!("{directory}: {e}"))?;
                for (name, bytes) in files {
                    let path = std::path::Path::new(&directory).join(file_name(&name));
                    fs::write(&path, bytes).map_err(|e| format!("{}: {e}", path.display()))?;
                    writeln!(report, "saved to {}", path.display()).expect("writing to a string");
                }
            }
            Ok(report)
        }
        Cli::Channel {
            input,
            output,
            telephone,
            shift_hz,
            ppm,
            clip,
            snr_db,
            seed,
        } => {
            let samples = read(&input)?;
            let mut channel = Chain::new();
            if telephone {
                channel = channel.then(BandPass::telephone());
            }
            if shift_hz != 0.0 {
                channel = channel.then(FreqShift(shift_hz));
            }
            if ppm != 0.0 {
                channel = channel.then(ClockOffset { ppm });
            }
            if let Some(level) = clip {
                channel = channel.then(Clip(level));
            }
            if let Some(snr_db) = snr_db {
                channel = channel.then(Awgn::with_snr(rms(&samples), snr_db, seed));
            }
            let heard = channel.process(&samples);
            write(&output, &heard)?;
            Ok(format!("{output}: {:.1} s\n", seconds(heard.len())))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(line: &str) -> Vec<String> {
        line.split_whitespace().map(String::from).collect()
    }

    fn temp(name: &str) -> String {
        std::env::temp_dir()
            .join(format!("modem-cli-test-{}-{name}", std::process::id()))
            .to_string_lossy()
            .into_owned()
    }

    #[test]
    fn parses_encode() {
        let cli = parse(
            [
                "encode",
                "hello there",
                "second",
                "-o",
                "a.wav",
                "--lead-in",
                "300",
            ]
            .map(String::from),
        )
        .unwrap();
        assert_eq!(
            cli,
            Cli::Encode {
                texts: vec!["hello there".into(), "second".into()],
                file: None,
                times: 1.5,
                password: None,
                output: "a.wav".into(),
                lead_in_ms: 300,
                pause_s: 0.0,
                mode: Mode::R1,
                amplitude: 0.5,
                station: 1
            }
        );
        assert_eq!(
            parse(args(
                "encode --file photo.jpg --times 3 -o a.wav --mode f2 --station 7"
            )),
            Ok(Cli::Encode {
                texts: vec![],
                file: Some("photo.jpg".into()),
                times: 3.0,
                password: None,
                output: "a.wav".into(),
                lead_in_ms: 0,
                pause_s: 0.0,
                mode: Mode::F2,
                amplitude: 0.5,
                station: 7
            })
        );
    }

    #[test]
    fn parses_decode_and_channel() {
        assert_eq!(
            parse(args("decode in.wav")),
            Ok(Cli::Decode {
                input: "in.wav".into(),
                save: None,
                password: None,
                frames: false
            })
        );
        assert_eq!(
            parse(args(
                "decode in.wav --save files --password s3cret --frames"
            )),
            Ok(Cli::Decode {
                input: "in.wav".into(),
                save: Some("files".into()),
                password: Some("s3cret".into()),
                frames: true
            })
        );
        assert_eq!(
            parse(args(
                "channel in.wav -o out.wav --snr -6 --shift -40.5 --ppm 100 --telephone --clip 0.3 --seed 9"
            )),
            Ok(Cli::Channel {
                input: "in.wav".into(),
                output: "out.wav".into(),
                telephone: true,
                shift_hz: -40.5,
                ppm: 100.0,
                clip: Some(0.3),
                snr_db: Some(-6.0),
                seed: 9
            })
        );
        assert_eq!(
            parse(args("channel in.wav -o out.wav")),
            Ok(Cli::Channel {
                input: "in.wav".into(),
                output: "out.wav".into(),
                telephone: false,
                shift_hz: 0.0,
                ppm: 0.0,
                clip: None,
                snr_db: None,
                seed: 1
            })
        );
    }

    #[test]
    fn help_and_version() {
        assert_eq!(parse(args("")), Ok(Cli::Help));
        assert_eq!(parse(args("--help")), Ok(Cli::Help));
        assert_eq!(parse(args("--version")), Ok(Cli::Version));
        assert!(run(Cli::Help).unwrap().contains("modem-cli encode"));
        assert_eq!(
            run(Cli::Version).unwrap(),
            format!("modem-core {VERSION}\n")
        );
    }

    #[test]
    fn explains_wrong_arguments() {
        for (line, message) in [
            ("transmit x", "unknown command \"transmit\""),
            ("encode -o a.wav", "need at least one text or a --file"),
            (
                "encode --file a.jpg --times 0.9 -o a.wav",
                "--times must be at least 1: fewer symbols than the file has pieces",
            ),
            ("decode a.wav --times 2", "decode has no option --times"),
            ("encode hi", "need -o <file.wav>"),
            ("encode hi -o", "-o needs a value"),
            (
                "encode hi -o a.wav --lead-in soon",
                "--lead-in: cannot read \"soon\"",
            ),
            (
                "encode hi -o a.wav --amplitude 1.5",
                "--amplitude must be above 0 and at most 1",
            ),
            ("encode hi -o a.wav --snr 3", "encode has no option --snr"),
            (
                "encode hi -o a.wav --station 70000",
                "--station: cannot read \"70000\"",
            ),
            ("decode", "need exactly one input file"),
            ("decode a.wav b.wav", "need exactly one input file"),
            ("decode a.wav --loud", "unknown option --loud"),
            ("channel a.wav", "need -o <file.wav>"),
        ] {
            assert_eq!(parse(args(line)), Err(message.to_string()), "{line}");
        }
    }

    #[test]
    fn a_file_goes_through_a_recording_and_a_noisy_line() {
        let (photo, clean, noisy, saved) = (
            temp("photo.jpg"),
            temp("broadcast.wav"),
            temp("broadcast-noisy.wav"),
            temp("saved"),
        );
        let mut seed = 3u32;
        let content: Vec<u8> = (0..600)
            .map(|_| {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                (seed >> 24) as u8
            })
            .collect();
        fs::write(&photo, &content).unwrap();
        let printed = run(parse(args(&format!(
            "encode hello --file {photo} --times 2 -o {clean} --mode r3"
        )))
        .unwrap())
        .unwrap();
        // 600 bytes in symbols of 250: 3 pieces, 6 symbols, an announce
        let name = std::path::Path::new(&photo)
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(
            printed.starts_with(&format!(
                "{clean}: 1 message(s), {name} in 6 symbols of 3 pieces, "
            )),
            "{printed}"
        );
        run(parse(args(&format!(
            "channel {clean} -o {noisy} --telephone --snr 6"
        )))
        .unwrap())
        .unwrap();
        let report = run(parse(args(&format!("decode {noisy} --save {saved}"))).unwrap()).unwrap();
        assert!(report.contains("  hello\n"), "{report}");
        let path = std::path::Path::new(&saved).join(&name);
        assert!(
            report.contains(&format!("  {name}, 600 bytes\n")),
            "{report}"
        );
        assert!(
            report.ends_with(&format!("saved to {}\n", path.display())),
            "{report}"
        );
        assert_eq!(fs::read(&path).unwrap(), content);
        for path in [photo, clean, noisy] {
            fs::remove_file(path).unwrap();
        }
        fs::remove_dir_all(saved).unwrap();
    }

    #[test]
    fn a_file_alone_is_broadcast_too() {
        let file = FileToSend {
            name: "a.bin".into(),
            bytes: vec![7; 100],
            times: 1.0,
        };
        let Transmitted { samples, symbols } =
            transmit(&[], Some(file), None, TxConfig::default(), Mode::R3, 1).unwrap();
        assert_eq!(symbols, Some((1, 1)));
        assert_eq!(
            decode(&samples).files,
            [("a.bin".to_string(), vec![7; 100])]
        );
    }

    #[test]
    fn a_recording_sealed_by_a_password_opens_only_with_it() {
        let path = temp("sealed.wav");
        run(parse(args(&format!(
            "encode meet-at-the-bridge --password s3cret -o {path}"
        )))
        .unwrap())
        .unwrap();
        let without = run(parse(args(&format!("decode {path}"))).unwrap()).unwrap_err();
        assert!(
            without.contains("(sealed: the password does not open it)"),
            "{without}"
        );
        assert!(!without.contains("meet"), "{without}");
        let wrong =
            run(parse(args(&format!("decode {path} --password other"))).unwrap()).unwrap_err();
        assert!(
            wrong.contains("(sealed: the password does not open it)"),
            "{wrong}"
        );
        let report =
            run(parse(args(&format!("decode {path} --password s3cret"))).unwrap()).unwrap();
        assert!(
            report.ends_with("  meet-at-the-bridge (sealed)\n"),
            "{report}"
        );
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn every_frame_is_listed_with_how_it_was_heard() {
        let mut seed = 5u32;
        let file = FileToSend {
            name: "a.bin".into(),
            // random bytes: they do not deflate
            bytes: (0..3000)
                .map(|_| {
                    seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    (seed >> 24) as u8
                })
                .collect(),
            times: 1.0,
        };
        let Transmitted { mut samples, .. } = transmit(
            &["hi".into()],
            Some(file),
            None,
            TxConfig::default(),
            Mode::F1,
            1,
        )
        .unwrap();
        // without the list only what makes a message is shown
        let Decoded { report, .. } = decode_with(&samples, None, false);
        assert!(!report.contains("frame"), "{report}");
        let Decoded { report, .. } = decode_with(&samples, None, true);
        let frames: Vec<&str> = report.lines().filter(|l| l.contains("frame F1")).collect();
        // the text, the announce, two symbols of the file in pieces of 1500 bytes
        assert_eq!(frames.len(), 4, "{report}");
        assert!(
            frames[0].contains("  frame F1 broadcast #0 of 1, 3 bytes, carriers +"),
            "{report}"
        );
        assert!(
            frames[3].contains("  frame F1 broadcast #3 of 1, 1505 bytes in 2 blocks, carriers +"),
            "{report}"
        );
        assert!(report.ends_with("  a.bin, 3000 bytes\n"), "{report}");
        // the second block of the last symbol is drowned
        let end = samples.len() - 4000;
        for x in &mut samples[end - 6000..end] {
            *x = 0.0;
        }
        let Decoded { report, .. } = decode_with(&samples, None, true);
        assert!(
            report.contains("  frame F1 broadcast #3 of 1, 1023 bytes, carriers +")
                && report.contains(" dB; 1 of 2 blocks damaged\n"),
            "{report}"
        );
        // the first block of that frame, which starts at 13.9 s, is damaged
        // too: the header tells what it was
        for x in &mut samples[17 * 16_000..18 * 16_000] {
            *x = 0.0;
        }
        let Decoded { report, .. } = decode_with(&samples, None, true);
        assert!(
            report.contains("  frame F1 #3 of 1: the first block damaged, carriers "),
            "{report}"
        );
    }

    #[test]
    fn recordings_put_together_need_stations_of_their_own() {
        let path = temp("station.wav");
        let one = encode(&["first".into()], TxConfig::default(), Mode::R1).unwrap();
        let run_encode = |station: u16| {
            run(parse(args(&format!(
                "encode second -o {path} --station {station}"
            )))
            .unwrap())
            .unwrap();
            [one.clone(), read(&path).unwrap()].concat()
        };
        // both frames are #0 of station 1: the second is taken for a repeat of the first
        let Decoded { report, .. } = decode_with(&run_encode(1), None, true);
        assert!(!report.contains("  second\n"), "{report}");
        let Decoded { report, .. } = decode_with(&run_encode(2), None, true);
        assert!(report.contains("frame R1 broadcast #0 of 2, "), "{report}");
        assert!(report.ends_with("  second\n"), "{report}");
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_received_file_is_saved_under_its_name_only() {
        assert_eq!(file_name("../../etc/passwd"), "passwd");
        assert_eq!(file_name("C:\\photos\\cat.jpg"), "cat.jpg");
        assert_eq!(file_name(".."), "received");
        assert_eq!(file_name(""), "received");
    }

    #[test]
    fn text_goes_through_a_file_and_a_channel() {
        let (clean, noisy) = (temp("clean.wav"), temp("noisy.wav"));
        let texts = vec!["Привет!".to_string(), "over a noisy line".to_string()];
        let printed = run(Cli::Encode {
            texts,
            file: None,
            times: 1.5,
            password: None,
            output: clean.clone(),
            lead_in_ms: 200,
            pause_s: 0.0,
            mode: Mode::R1,
            amplitude: 0.5,
            station: 1,
        })
        .unwrap();
        // both texts packed: 6 and 10 bytes instead of 13 and 17
        assert_eq!(printed, format!("{clean}: 2 message(s), 6.8 s\n"));

        run(Cli::Channel {
            input: clean.clone(),
            output: noisy.clone(),
            telephone: true,
            shift_hz: 50.0,
            ppm: -80.0,
            clip: Some(0.4),
            snr_db: Some(-8.0),
            seed: 4,
        })
        .unwrap();
        let report = run(Cli::Decode {
            input: noisy.clone(),
            save: None,
            password: None,
            frames: false,
        })
        .unwrap();
        let lines: Vec<&str> = report.lines().collect();
        assert_eq!(lines.len(), 2, "{report}");
        assert!(
            lines[0].ends_with("Hz  Привет!") && lines[1].ends_with("Hz  over a noisy line"),
            "{report}"
        );
        assert!(lines[0].trim_start().starts_with("0.2"), "{report}");
        assert!(lines[0].contains("+50."), "{report}");

        for path in [clean, noisy] {
            fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn a_long_text_is_cut_into_frames_and_put_together() {
        let long = "Съешь же ещё этих мягких французских булок, да выпей чаю. ".repeat(3);
        let samples = encode(std::slice::from_ref(&long), TxConfig::default(), Mode::R1).unwrap();
        let Decoded {
            report, messages, ..
        } = decode(&samples);
        assert_eq!(messages, 1);
        assert!(report.trim_end().ends_with(long.trim_end()), "{report}");
        // the first frame is ruined: the message cannot be put together
        let mut damaged = samples;
        for (n, x) in damaged[60_000..110_000].iter_mut().enumerate() {
            *x = (n as f32 * 0.4).sin() * 0.5;
        }
        let Decoded {
            report, messages, ..
        } = decode(&damaged);
        assert_eq!(messages, 0, "{report}");
        assert!(report.contains("(unreadable frame)"), "{report}");
    }

    #[test]
    fn a_faster_mode_makes_a_shorter_file_with_the_same_text() {
        let text = vec!["The quick brown fox jumps over the lazy dog. ".repeat(5)];
        let mut lengths = Vec::new();
        for name in ["r1", "R2", "r3", "r4", "f1", "F2", "f3"] {
            let path = temp(&format!("{name}.wav"));
            let Cli::Encode { mode, .. } =
                parse(args(&format!("encode x -o {path} --mode {name}"))).unwrap()
            else {
                unreachable!()
            };
            let samples = encode(&text, TxConfig::default(), mode).unwrap();
            let Decoded {
                report, messages, ..
            } = decode(&samples);
            assert_eq!(messages, 1, "{name}: {report}");
            assert!(report.trim_end().ends_with(text[0].trim_end()), "{name}");
            lengths.push((samples.len() as f32 / 16_000.0).round());
        }
        // 225 bytes, 147 packed: three frames in R1, two in R2, one in the others
        assert_eq!(lengths, [26.0, 13.0, 6.0, 4.0, 2.0, 2.0, 2.0]);
        assert_eq!(
            parse(args("encode x -o a.wav --mode r5")),
            Err("--mode: no mode \"r5\", there are r1 to r4 and f1 to f3".to_string())
        );
    }

    #[test]
    fn a_pause_adds_silence_at_the_end() {
        let path = temp("pause.wav");
        let cli = parse(args(&format!("encode hi -o {path} --pause 2.5"))).unwrap();
        assert_eq!(run(cli).unwrap(), format!("{path}: 1 message(s), 4.9 s\n"));
        let samples = read(&path).unwrap();
        assert!(samples[samples.len() - 40_000..].iter().all(|&x| x == 0.0));
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn decode_fails_when_nothing_is_heard() {
        let silent = temp("silent.wav");
        fs::write(&silent, wav::encode(&[0.0; 32_000])).unwrap();
        assert_eq!(
            run(Cli::Decode {
                input: silent.clone(),
                save: None,
                password: None,
                frames: true
            }),
            Err(format!("{silent}: no messages"))
        );
        fs::remove_file(silent).unwrap();
        assert!(
            run(Cli::Decode {
                input: "/nonexistent/x.wav".into(),
                save: None,
                password: None,
                frames: false
            })
            .unwrap_err()
            .starts_with("/nonexistent/x.wav: ")
        );
    }

    #[test]
    fn rejects_texts_it_cannot_send() {
        let error = encode(&["x".repeat(1001)], TxConfig::default(), Mode::R1).unwrap_err();
        assert!(
            error.starts_with("a text must have 1 to 1000 bytes, this has 1001"),
            "{error}"
        );
        assert!(encode(&[String::new()], TxConfig::default(), Mode::R1).is_err());
    }
}
