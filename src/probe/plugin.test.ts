import { describe, expect, it } from 'vitest';
import { probeFileName } from './plugin';

describe('probeFileName', () => {
  it('takes a plain name of a recording or of its notes', () => {
    expect(probeFileName('2026-12-20-090507-phone.wav')).toBe('2026-12-20-090507-phone.wav');
    expect(probeFileName('2026-12-20-090507-phone.json')).toBe('2026-12-20-090507-phone.json');
  });

  it('refuses anything that could land elsewhere or be something else', () => {
    const refused = [null, '', '../x.wav', 'a/b.wav', '.wav', 'x.html', 'x.wav.sh', 'probe-signal.wav', 'probe-end.wav', 'x y.wav'];
    expect(refused.map(probeFileName)).toEqual(refused.map(() => null));
  });
});
