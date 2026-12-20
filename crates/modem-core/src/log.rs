//! Lines of a log of the link: the frames heard and sent, as the receiver
//! and the transmitter saw them. `modem.rs` gives them as events when asked
//! to (`Modem::set_log`); `modem-cli decode --frames` prints them. A frame is
//! told by its mode, kind, number and sender, the bytes of its payload and
//! the blocks of it that did not arrive — never by its content.

use crate::frame::{Frame, Kind, Mode, blocks};
use crate::rx::RxStats;

/// A frame: "frame F1 broadcast #3 of 1, 1505 bytes in 2 blocks, carriers
/// +33.2 dB". A payload that arrived in part has the blocks that arrived
/// (`missing` came after them); an acknowledgement tells its advice instead.
pub fn frame(frame: &Frame, mode: Mode, carriers_snr_db: Option<f32>, missing: usize) -> String {
    let Frame {
        kind,
        station,
        seq,
        payload,
    } = frame;
    let mut line = match kind {
        Kind::Ack {
            advice,
            missing: damaged,
        } => {
            let damaged = match damaged {
                0 => String::new(),
                n => format!(", the last {n} block(s) damaged"),
            };
            format!(
                "frame {mode:?} acknowledgement #{seq} of {station}: advice {advice:?}{damaged}"
            )
        }
        Kind::Data | Kind::Broadcast => {
            let kind = if *kind == Kind::Data {
                "data"
            } else {
                "broadcast"
            };
            let mut line = format!(
                "frame {mode:?} {kind} #{seq} of {station}, {} bytes",
                payload.len()
            );
            let count = blocks(mode, payload.len()).len() + missing;
            if count > 1 && missing == 0 {
                line += &format!(" in {count} blocks");
            }
            line
        }
    };
    if let Some(snr) = carriers_snr_db {
        line += &format!(", carriers {snr:+.1} dB");
    }
    if missing > 0 {
        line += &format!(
            "; {missing} of {} blocks damaged",
            blocks(mode, frame.payload.len()).len() + missing
        );
    }
    line
}

/// A frame whose header was read and whose first block was not.
pub fn damaged(station: u16, seq: u8, mode: Mode, stats: RxStats) -> String {
    let carriers = stats
        .carriers_snr_db
        .map(|snr| format!(", carriers {snr:+.1} dB"))
        .unwrap_or_default();
    format!("frame {mode:?} #{seq} of {station}: the first block damaged{carriers}")
}

/// How a frame was heard: the SNR of its header and its frequency offset.
pub fn heard(stats: RxStats) -> String {
    format!("{:+.1} dB, {:+.1} Hz", stats.snr_db, stats.freq_offset_hz)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stats(carriers: Option<f32>) -> RxStats {
        RxStats {
            snr_db: 4.24,
            freq_offset_hz: -1.26,
            start: 0,
            carriers_snr_db: carriers,
        }
    }

    fn data(kind: Kind, len: usize) -> Frame {
        Frame {
            kind,
            station: 4711,
            seq: 5,
            payload: vec![0; len],
        }
    }

    #[test]
    fn a_frame_by_its_mode_kind_number_sender_and_length() {
        assert_eq!(
            frame(&data(Kind::Data, 255), Mode::R3, None, 0),
            "frame R3 data #5 of 4711, 255 bytes"
        );
        assert_eq!(
            frame(&data(Kind::Broadcast, 1505), Mode::F1, Some(33.24), 0),
            "frame F1 broadcast #5 of 4711, 1505 bytes in 2 blocks, carriers +33.2 dB"
        );
        // the first block of two arrived
        assert_eq!(
            frame(&data(Kind::Data, 1023), Mode::F1, Some(5.0), 1),
            "frame F1 data #5 of 4711, 1023 bytes, carriers +5.0 dB; 1 of 2 blocks damaged"
        );
    }

    #[test]
    fn an_acknowledgement_by_its_advice() {
        let ack = |missing| Frame {
            kind: Kind::Ack {
                advice: Mode::F1,
                missing,
            },
            station: 4711,
            seq: 5,
            payload: Vec::new(),
        };
        assert_eq!(
            frame(&ack(0), Mode::R1, None, 0),
            "frame R1 acknowledgement #5 of 4711: advice F1"
        );
        assert_eq!(
            frame(&ack(2), Mode::R1, None, 0),
            "frame R1 acknowledgement #5 of 4711: advice F1, the last 2 block(s) damaged"
        );
    }

    #[test]
    fn a_damaged_frame_and_how_frames_were_heard() {
        assert_eq!(
            damaged(4711, 5, Mode::F2, stats(Some(6.94))),
            "frame F2 #5 of 4711: the first block damaged, carriers +6.9 dB"
        );
        assert_eq!(
            damaged(4711, 5, Mode::R3, stats(None)),
            "frame R3 #5 of 4711: the first block damaged"
        );
        assert_eq!(heard(stats(None)), "+4.2 dB, -1.3 Hz");
    }
}
