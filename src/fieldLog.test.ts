import { describe, expect, it } from 'vitest';
import { FieldLog, logFileName } from './fieldLog';

const at = (seconds: number) => new Date(2026, 11, 20, 11, 5, seconds, 123);

describe('FieldLog', () => {
  it('keeps the lines of the core as they are and its own in the same column, each with the time of day', () => {
    const log = new FieldLog();
    expect(log.empty).toBe(true);
    log.note(at(7), 'microphone on');
    log.event(at(8), { kind: 'log', text: '     1.25 s  sent frame R1 data #0 of 4711, 5 bytes, 2.5 s' });
    expect(log.empty).toBe(false);
    expect(log.text(at(9)).split('\n')).toEqual([
      'Voice Modem: the log of the link, saved 2026-12-20 11:05:09',
      '11:05:07.123               microphone on',
      '11:05:08.123       1.25 s  sent frame R1 data #0 of 4711, 5 bytes, 2.5 s',
      '',
    ]);
  });

  it('tells what became of texts and files, never what they say or what they are called', () => {
    const log = new FieldLog();
    log.event(at(0), { kind: 'message', text: 'тайна', station: 4711, snrDb: 4.26, freqOffsetHz: -1, sealed: true });
    log.event(at(0), { kind: 'retry', id: 3, attempt: 2 });
    log.event(at(0), { kind: 'delivered', id: 3 });
    log.event(at(0), { kind: 'failed', id: 4 });
    log.event(at(0), { kind: 'txMode', mode: 4, bitRate: 1400 });
    log.event(at(0), { kind: 'txStart', seconds: 9.63 });
    log.event(at(0), { kind: 'fileOffer', id: 2, name: 'secret.pdf', size: 85_400, station: 4711 });
    log.event(at(0), { kind: 'fileProgress', id: 2, done: 2046, secondsLeft: 300 });
    log.event(at(0), { kind: 'fileProgress', id: 2, done: 0, secondsLeft: null });
    log.event(at(0), { kind: 'fileReceived', id: 2, name: 'secret.pdf', bytes: new Uint8Array(85_400) });
    log.event(at(0), { kind: 'fileRefused', id: 5 });
    // told by the line of the core already
    log.event(at(0), { kind: 'frameLost', snrDb: -3, freqOffsetHz: 0 });
    const lines = log
      .text(at(1))
      .split('\n')
      .slice(1, -1)
      .map((line) => line.slice(27));
    expect(lines).toEqual([
      'text received from 4711: 5 characters, sealed; +4.3 dB',
      'text 3: no acknowledgement, attempt 2',
      'text 3 delivered',
      'text 4 not delivered',
      'speed 1400 bit/s (F1)',
      'transmitting 9.6 s',
      'file 2 offered by 4711: 85400 bytes',
      'file 2: 2046 bytes through, about 300 s left',
      'file 2: 0 bytes through',
      'file 2 received whole: 85400 bytes',
      'file 5 declined or given up by the other side',
    ]);
    expect(log.text(at(1))).not.toMatch(/тайна|secret/);
  });

  it('keeps the latest lines when there are too many', () => {
    const log = new FieldLog(3);
    for (const n of [1, 2, 3, 4, 5]) log.note(at(n), `line ${n}`);
    expect(
      log
        .text(at(9))
        .split('\n')
        .slice(1, -1)
        .map((line) => line.slice(27)),
    ).toEqual(['line 3', 'line 4', 'line 5']);
  });
});

describe('logFileName', () => {
  it('names the file by the local time it was saved', () => {
    expect(logFileName(at(7))).toBe('voice-modem-log-2026-12-20-110507.txt');
  });
});
