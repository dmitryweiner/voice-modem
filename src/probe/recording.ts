// What the channel probe records: the microphone as the modem hears it,
// kept in 16 bits (a few minutes at 48 kHz are tens of megabytes on a
// phone), and the WAV file it becomes.

/** The samples of the microphone, as they come. */
export class Recording {
  private chunks: Int16Array[] = [];
  length = 0;

  add(samples: Float32Array): void {
    this.chunks.push(Int16Array.from(samples, (x) => Math.round(Math.max(-1, Math.min(1, x)) * 32_767)));
    this.length += samples.length;
  }

  /** The samples as floats again, in blocks of `size` (the last one shorter): as the worklet hands them over. */
  *blocks(size: number): Generator<Float32Array<ArrayBuffer>> {
    let block = new Float32Array(size);
    let filled = 0;
    for (const chunk of this.chunks) {
      for (const value of chunk) {
        block[filled++] = value / 32_767;
        if (filled === size) {
          yield block;
          block = new Float32Array(size);
          filled = 0;
        }
      }
    }
    if (filled > 0) yield block.slice(0, filled);
  }

  /** A mono 16-bit WAV file at `sampleRate`. */
  wav(sampleRate: number): Uint8Array<ArrayBuffer> {
    const bytes = new Uint8Array(44 + 2 * this.length);
    const header = new DataView(bytes.buffer);
    const text = (at: number, ascii: string) => {
      for (let index = 0; index < ascii.length; index++) header.setUint8(at + index, ascii.charCodeAt(index));
    };
    text(0, 'RIFF');
    header.setUint32(4, 36 + 2 * this.length, true);
    text(8, 'WAVEfmt ');
    header.setUint32(16, 16, true);
    header.setUint16(20, 1, true); // PCM
    header.setUint16(22, 1, true); // mono
    header.setUint32(24, sampleRate, true);
    header.setUint32(28, 2 * sampleRate, true);
    header.setUint16(32, 2, true);
    header.setUint16(34, 16, true);
    text(36, 'data');
    header.setUint32(40, 2 * this.length, true);
    let at = 44;
    for (const chunk of this.chunks) {
      bytes.set(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength), at);
      at += chunk.byteLength;
    }
    return bytes;
  }
}

const two = (n: number) => String(n).padStart(2, '0');

/** The name of a recording without its extension: the local time and the device. */
export function fileBase(label: string, at: Date): string {
  const date = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  const time = `${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`;
  const device =
    label
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, '-')
      .replaceAll(/^-+|-+$/g, '')
      .slice(0, 32) || 'device';
  return `${date}-${time}-${device}`;
}
