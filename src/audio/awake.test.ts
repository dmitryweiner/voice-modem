import { describe, expect, it } from 'vitest';
import { keepScreenOn, type ScreenLock, type Visibility } from './awake';

/** A wake lock that grants every request, or refuses them all, and remembers what it gave. */
function fakeLock(grant = true) {
  const given: { released: boolean; release(): Promise<void> }[] = [];
  let requests = 0;
  const lock: ScreenLock = {
    request() {
      requests++;
      if (!grant) return Promise.reject(new Error('NotAllowedError'));
      const sentinel = {
        released: false,
        release() {
          sentinel.released = true;
          return Promise.resolve();
        },
      };
      given.push(sentinel);
      return Promise.resolve(sentinel);
    },
  };
  return { lock, given, requests: () => requests };
}

interface FakePage extends Visibility {
  visibilityState: DocumentVisibilityState;
}

/** A page that can be hidden and shown again; the browser releases a wake lock when it is hidden. */
function fakePage(given: { released: boolean }[]) {
  const listeners = new Set<() => void>();
  const page: FakePage = {
    visibilityState: 'visible',
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
  };
  const set = (state: DocumentVisibilityState) => {
    page.visibilityState = state;
    if (state === 'hidden') for (const sentinel of given) sentinel.released = true;
    for (const listener of listeners) listener();
  };
  return { page, set, listeners };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('keepScreenOn', () => {
  it('asks for the screen to stay on, and lets it go when stopped', async () => {
    const { lock, given } = fakeLock();
    const { page, listeners } = fakePage(given);
    const stop = keepScreenOn(lock, page);
    await settle();
    expect(given).toHaveLength(1);
    expect(given[0]?.released).toBe(false);
    stop();
    await settle();
    expect(given[0]?.released).toBe(true);
    expect(listeners.size).toBe(0);
  });

  it('asks again when the page comes back: hiding it cost the lock', async () => {
    const { lock, given, requests } = fakeLock();
    const { page, set } = fakePage(given);
    const stop = keepScreenOn(lock, page);
    await settle();
    set('hidden');
    await settle();
    expect(requests()).toBe(1);
    set('visible');
    await settle();
    expect(given.map((sentinel) => sentinel.released)).toEqual([true, false]);
    // shown again while the lock still holds: nothing more to ask
    set('visible');
    await settle();
    expect(requests()).toBe(2);
    stop();
    await settle();
    expect(given.every((sentinel) => sentinel.released)).toBe(true);
  });

  it('does not ask while the page is hidden', async () => {
    const { lock, given, requests } = fakeLock();
    const { page } = fakePage(given);
    page.visibilityState = 'hidden';
    keepScreenOn(lock, page);
    await settle();
    expect(requests()).toBe(0);
  });

  it('lets a lock that came after the stop go at once', async () => {
    const { lock, given } = fakeLock();
    const { page } = fakePage(given);
    keepScreenOn(lock, page)();
    await settle();
    expect(given).toHaveLength(1);
    expect(given[0]?.released).toBe(true);
  });

  it('goes on without the lock where it is refused or missing', async () => {
    const { lock, given, requests } = fakeLock(false);
    const { page } = fakePage(given);
    const stop = keepScreenOn(lock, page);
    await settle();
    expect(requests()).toBe(1);
    stop();
    expect(() => keepScreenOn(undefined, page)()).not.toThrow();
  });
});
