// Keeps the screen of a phone on while the modem listens. A phone stops a
// page whose screen went dark, and the modem with it: a transfer stands
// still, and the other side gives up. The browser lets the lock go whenever
// the page is hidden, so it is asked for again each time the page comes back.

/** The part of `navigator.wakeLock` used here; tests replace it. */
export interface ScreenLock {
  request(type: 'screen'): Promise<{ readonly released: boolean; release(): Promise<void> }>;
}

/** The part of `document` used here; tests replace it. */
export interface Visibility {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

/**
 * Holds the screen on until the returned function is called. Where the lock
 * is missing or refused (an old browser, a saver of the battery) the modem
 * runs as before.
 */
export function keepScreenOn(lock: ScreenLock | undefined, page: Visibility): () => void {
  if (!lock) return () => {};
  let held: { readonly released: boolean; release(): Promise<void> } | null = null;
  let stopped = false;
  const ask = () => {
    if (stopped || page.visibilityState !== 'visible' || (held && !held.released)) return;
    lock.request('screen').then(
      (sentinel) => {
        if (stopped) void sentinel.release();
        else held = sentinel;
      },
      () => {},
    );
  };
  page.addEventListener('visibilitychange', ask);
  ask();
  return () => {
    stopped = true;
    page.removeEventListener('visibilitychange', ask);
    void held?.release();
    held = null;
  };
}
