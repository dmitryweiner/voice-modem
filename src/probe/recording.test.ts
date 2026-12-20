import { describe, expect, it } from 'vitest';
import { fileBase, Recording } from './recording';

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const text = (bytes: Uint8Array, from: number, to: number) => String.fromCodePoint(...bytes.subarray(from, to));

describe('Recording', () => {
  it('keeps the samples in 16 bits, cut off at full scale', () => {
    const recording = new Recording();
    recording.add(new Float32Array([0, 0.5, -1]));
    recording.add(new Float32Array([2, -2]));
    expect(recording.length).toBe(5);
    const wav = recording.wav(48_000);
    expect(wav).toHaveLength(44 + 10);
    expect([...new Int16Array(wav.slice(44).buffer)]).toEqual([0, 16_384, -32_767, 32_767, -32_767]);
  });

  it('gives the samples back as floats in blocks, as the worklet hands them over', () => {
    const recording = new Recording();
    recording.add(new Float32Array([0.5, -1, 0.25]));
    recording.add(new Float32Array([1, 0]));
    const blocks = [...recording.blocks(2)].map((block) => [...block].map((x) => Math.round(x * 1000) / 1000));
    expect(blocks).toEqual([[0.5, -1], [0.25, 1], [0]]);
  });

  it('makes a mono 16-bit WAV file at the rate of the device', () => {
    const recording = new Recording();
    recording.add(new Float32Array(1000));
    const wav = recording.wav(44_100);
    const header = view(wav);
    expect(text(wav, 0, 4)).toBe('RIFF');
    expect(header.getUint32(4, true)).toBe(36 + 2000);
    expect(text(wav, 8, 16)).toBe('WAVEfmt ');
    expect(header.getUint32(16, true)).toBe(16);
    expect(header.getUint16(20, true)).toBe(1); // PCM
    expect(header.getUint16(22, true)).toBe(1); // mono
    expect(header.getUint32(24, true)).toBe(44_100);
    expect(header.getUint32(28, true)).toBe(88_200);
    expect(header.getUint16(32, true)).toBe(2);
    expect(header.getUint16(34, true)).toBe(16);
    expect(text(wav, 36, 40)).toBe('data');
    expect(header.getUint32(40, true)).toBe(2000);
  });
});

describe('fileBase', () => {
  it('names a recording by the local time and the device, in letters a file name may have', () => {
    const at = new Date(2026, 11, 20, 9, 5, 7);
    expect(fileBase('phone', at)).toBe('2026-12-20-090507-phone');
    expect(fileBase(' Pixel 7 / кухня ', at)).toBe('2026-12-20-090507-pixel-7');
    expect(fileBase('', at)).toBe('2026-12-20-090507-device');
  });
});
