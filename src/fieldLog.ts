// A log of the link for tests on real channels: what the core heard and sent,
// frame by frame (its own lines, with its own clock), and what became of
// texts and files, each with the time of day. Saved as a text file, it tells
// afterwards why a transfer stood still. It holds no content: the lengths of
// texts and the sizes of files, never their words or names.
import type { CoreEvent } from './worker/protocol';

/** Lines kept: what a long session needs; the oldest go first. */
const LIMIT = 20_000;
/** The names of the modes by their numbers (`Mode` of the core). */
const MODES = ['R1', 'R2', 'R3', 'R4', 'F1', 'F2', 'F3'];
/** The width of the time of the core at the start of its lines: "  1234.56 s". */
const CORE_TIME = 11;

const two = (n: number) => String(n).padStart(2, '0');
const date = (at: Date) => `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
const time = (at: Date) => `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
const signed = (db: number) => `${db >= 0 ? '+' : ''}${db.toFixed(1)}`;

/** The characters of a text as a reader counts them: an emoji with its modifiers is one. */
export const characters = (text: string) => [...new Intl.Segmenter().segment(text)].length;

/** The line an event of the modem adds; null for one the line of the core has told already. */
function line(event: CoreEvent): string | null {
  switch (event.kind) {
    case 'message':
      return `text received from ${event.station}: ${characters(event.text)} characters${event.sealed ? ', sealed' : ''}; ${signed(event.snrDb)} dB`;
    case 'unopened':
      return `a sealed text from ${event.station} that the password does not open`;
    case 'hello':
      return `greeting from ${event.station}`;
    case 'delivered':
      return `text ${event.id} delivered`;
    case 'failed':
      return `text ${event.id} not delivered`;
    case 'sent':
      return `text ${event.id} sent`;
    case 'retry':
      return `text ${event.id}: no acknowledgement, attempt ${event.attempt}`;
    case 'txMode':
      return `speed ${event.bitRate} bit/s (${MODES[event.mode] ?? event.mode})`;
    case 'txRequest':
      return 'push-to-talk asked for';
    case 'txStart':
      return `transmitting ${event.seconds.toFixed(1)} s`;
    case 'txEnd':
      return 'transmission played';
    case 'fileOffer':
      return `file ${event.id} offered by ${event.station}: ${event.size} bytes`;
    case 'fileProgress':
      return `file ${event.id}: ${event.done} bytes through${event.secondsLeft === null ? '' : `, about ${event.secondsLeft} s left`}`;
    case 'fileReceived':
      return `file ${event.id} received whole: ${event.bytes.length} bytes`;
    case 'fileDelivered':
      return `file ${event.id} delivered`;
    case 'fileFailed':
      return `file ${event.id} failed`;
    case 'fileRefused':
      return `file ${event.id} declined or given up by the other side`;
    case 'fileHeard':
      return `file ${event.id} broadcast by ${event.station}: ${event.size} bytes`;
    case 'fileCast':
      return `file ${event.id}: ${event.symbols} symbols of ${event.needed} sent`;
    case 'fileSent':
      return `file ${event.id}: the broadcast ended`;
    case 'frameLost':
    case 'log':
    default:
      return null;
  }
}

export class FieldLog {
  private lines: string[] = [];
  private readonly limit: number;

  constructor(limit = LIMIT) {
    this.limit = limit;
  }

  get empty(): boolean {
    return this.lines.length === 0;
  }

  private push(text: string): void {
    this.lines.push(text);
    if (this.lines.length > this.limit) this.lines.splice(0, this.lines.length - this.limit);
  }

  /** A line of the application at `at`, in the column of the lines of the core. */
  note(at: Date, text: string): void {
    this.push(`${time(at)}.${String(at.getMilliseconds()).padStart(3, '0')}  ${''.padStart(CORE_TIME)}  ${text}`);
  }

  /** What an event of the modem tells, if anything new. */
  event(at: Date, event: CoreEvent): void {
    if (event.kind === 'log') {
      this.push(`${time(at)}.${String(at.getMilliseconds()).padStart(3, '0')}  ${event.text}`);
      return;
    }
    const text = line(event);
    if (text !== null) this.note(at, text);
  }

  /** The whole log as a file saved at `at`. */
  text(at: Date): string {
    return [`Voice Modem: the log of the link, saved ${date(at)} ${time(at)}`, ...this.lines, ''].join('\n');
  }
}

/** The name of the file of the log saved at `at`. */
export function logFileName(at: Date): string {
  return `voice-modem-log-${date(at)}-${time(at).replaceAll(':', '')}.txt`;
}
