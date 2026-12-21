// Browser smoke of the real app: language detection and memory, the modem
// core loaded through the worker, a message and a broadcast file received
// from the microphone, a text transmitted, a file offered, the layout fitting
// a phone, a tablet and a desktop, no console errors. With
// --preview it runs against a fresh production build and also checks that
// the service worker makes the app (WASM core included) work offline and
// that a new deploy reaches a page that is already open (phones suspend
// pages, never close them); without it, that the channel probe (probe.html,
// dev server only) records, sends and measures the receiver.
//
// The microphone is a WAV file made by modem-cli, which Chromium plays in a
// loop as its fake capture device: the whole chain from the AudioWorklet to
// the screen runs as with a real sound card. Needs a Rust toolchain.
//
//   npm run smoke               # dev server
//   npm run smoke -- --preview  # production build + offline check
//   npm run smoke -- --shots    # also saves shots/<viewport>-<locale>[-settings|-dark].png
//
// Prints one line per step; exits 1 on the first failed step or on any
// console error. New checks are new steps here, not new scripts.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { check, launch, parseArgs, VIEWPORTS } from './lib/harness.mjs';

const flags = parseArgs(process.argv.slice(2));
const preview = flags.has('preview');
const shots = flags.has('shots');

// The recording, in R3 to keep it short: a text, then a small file broadcast
// in one symbol, then silence long enough for the page to get a word in: it
// transmits only when the channel is quiet.
const HEARD = 'Hello from the fake microphone';
const BROADCAST = 'field-notes.txt';
const temp = mkdtempSync(join(tmpdir(), 'voice-modem-smoke-'));
const microphone = join(temp, 'microphone.wav');
writeFileSync(join(temp, BROADCAST), 'Heard over the air, saved from a broadcast.\n');
execFileSync(
  'cargo',
  [
    'run',
    '--release',
    '--quiet',
    '-p',
    'modem-cli',
    '--',
    'encode',
    HEARD,
    '--file',
    join(temp, BROADCAST),
    '--times',
    '1',
    '--mode',
    'r3',
    '-o',
    microphone,
    '--pause',
    '6',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const app = await launch({
  preview,
  audio: true,
  browserArgs: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${microphone}`],
});

/** Runs in the page: counts the requests to keep the screen on, and the locks held. */
function countScreenLocks() {
  const lock = navigator.wakeLock;
  const request = lock.request.bind(lock);
  window.screenLock = { asked: 0, held: 0 };
  lock.request = (type) => {
    window.screenLock.asked++;
    return request(type).then((sentinel) => {
      window.screenLock.held++;
      sentinel.addEventListener('release', () => window.screenLock.held--);
      return sentinel;
    });
  };
}

async function step(name, fn) {
  app.label(name);
  await fn();
  console.log(`ok  ${name}`);
}

/** Waits for the status line that only the WASM core, asked through the worker, can produce. */
async function coreReady(page) {
  const status = page.locator('#core[data-status="ready"]');
  await status.waitFor({ timeout: 10_000 }).catch(() => check(false, 'the modem core did not load'));
  check(
    /^Modem core \d+\.\d+\.\d+ is ready\.$|^Ядро модема \d+\.\d+\.\d+ готово\.$/.test(await status.textContent()),
    'core status text is wrong',
  );
}

try {
  await step('English by default, the modem core loads in its worker', async () => {
    const { page, context } = await app.open({ locale: 'de-DE' });
    check((await page.locator('h1').textContent()) === 'Voice Modem', 'heading is not English');
    await coreReady(page);
    await context.close();
  });

  await step('browser language is detected, the choice survives a reload', async () => {
    const { page, context } = await app.open({ locale: 'ru-RU' });
    check((await page.locator('html').getAttribute('lang')) === 'ru', 'ru-RU browser did not get Russian');
    await page.selectOption('#locale', 'en');
    await page.reload();
    check((await page.locator('html').getAttribute('lang')) === 'en', 'the switcher choice was lost on reload');
    await context.close();
  });

  await step('a message played into the microphone appears on the page', async () => {
    const { page, context } = await app.open({ viewport: VIEWPORTS.phone, init: countScreenLocks });
    await coreReady(page);
    await page.click('#mic');
    await page
      .locator('#state')
      .waitFor({ timeout: 10_000 })
      .catch(() => check(false, 'the microphone did not turn on'));
    // the recording loops: the first pass may have started before the worklet was ready
    const received = page.locator('#feed .received:not(.file) .text').first();
    await received.waitFor({ timeout: 30_000 }).catch(() => check(false, 'nothing was received'));
    check((await received.textContent()) === HEARD, `received ${JSON.stringify(await received.textContent())}`);
    const bars = await page
      .locator('#spectrum > i')
      .evaluateAll((list) => list.filter((bar) => bar.getBoundingClientRect().height > 5).length);
    check(bars > 0, 'the spectrum shows nothing');
    // the app fits the screen: the messages scroll inside their box, the page does not
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    check(height <= VIEWPORTS.phone.height, `the page is ${height}px tall on a phone`);
    const box = await page.locator('.feed-box').boundingBox();
    check(box !== null && box.height >= 150, `the message box is ${box?.height}px tall`);
    if (shots) await page.screenshot({ path: 'shots/phone-receiving.png', fullPage: true });
    // the log of the link: the frames the core heard, what the page made of them, not the words
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#save-log')]);
    check(/^voice-modem-log-\d{4}-\d\d-\d\d-\d{6}\.txt$/.test(download.suggestedFilename()), `the log is ${download.suggestedFilename()}`);
    const log = readFileSync(await download.path(), 'utf8');
    check(
      log.includes(' microphone on: 48000 Hz, ') || log.includes(' microphone on: 44100 Hz, '),
      'the log does not say the microphone turned on',
    );
    check(/ s {2}heard frame R3 broadcast #\d+ of \d+, \d+ bytes; [-+][\d.]+ dB/.test(log), 'the log has no frame the core heard');
    check(log.includes(' text received from ') && !log.includes(HEARD), 'the log does not tell the text received, or tells its words');
    // the screen is held on while the microphone is, and let go with it
    const lock = () => page.evaluate(() => window.screenLock);
    check((await lock()).asked > 0, 'the screen is not asked to stay on');
    const held = (await lock()).held;
    await page.click('#mic');
    await page.waitForFunction(() => window.screenLock.held === 0, null, { timeout: 5000 }).catch(() => {});
    check((await lock()).held === 0, `the screen is still held on (${held} lock(s) while listening)`);
    await context.close();
  });

  await step('a file broadcast into the microphone is collected and can be saved', async () => {
    const { page, context } = await app.open({ viewport: VIEWPORTS.phone });
    await coreReady(page);
    await page.click('#mic');
    const save = page.locator('#feed .file.received .save');
    await save.waitFor({ timeout: 40_000 }).catch(() => check(false, 'the broadcast file was not collected'));
    check((await page.locator('#feed .file.received .text').textContent()) === BROADCAST, 'the name of the file is wrong');
    check((await save.getAttribute('download')) === BROADCAST, 'the file is not saved under its name');
    check((await save.getAttribute('href'))?.startsWith('blob:') === true, 'the file has no address to save it from');
    if (shots) await page.screenshot({ path: 'shots/phone-broadcast.png', fullPage: true });
    await context.close();
  });

  await step('a text is transmitted, repeated when nobody acknowledges it, and cancelled', async () => {
    const { page, context } = await app.open({ viewport: VIEWPORTS.phone });
    await coreReady(page);
    await page.click('#mic');
    await page.fill('#draft', 'ok');
    await page.click('#send');
    check((await page.locator('#feed .sent .text').textContent()) === 'ok', 'the sent text is not in the feed');
    check((await page.locator('#feed .sent small').textContent()) === 'Sending…', 'the text is not marked as being sent');
    // it waits for the recording to fall silent, then plays 2.8 s of sound
    await page
      .locator('#state.transmitting')
      .waitFor({ timeout: 20_000 })
      .catch(() => check(false, 'never started transmitting'));
    await page
      .locator('#state:not(.transmitting)')
      .waitFor({ timeout: 10_000 })
      .catch(() => check(false, 'the transmission never ended'));
    // the fake microphone does not answer: the link layer tries again
    const repeated = page.locator('#feed .sent small', { hasText: 'attempt 2' });
    await repeated.waitFor({ timeout: 20_000 }).catch(() => check(false, 'the text was not repeated'));
    // taken back, it stops there
    await page.click('#feed .cancel');
    const cancelled = page.locator('#feed .sent small', { hasText: 'Cancelled' });
    await cancelled.waitFor({ timeout: 5000 }).catch(() => check(false, 'the text was not cancelled'));
    await context.close();
  });

  await step('a chosen file is read, offered over the air and given up', async () => {
    const { page, context } = await app.open({ viewport: VIEWPORTS.phone });
    await coreReady(page);
    await page.click('#mic');
    // bytes that do not deflate, as those of a photo
    let seed = 1;
    const photo = Buffer.from(Array.from({ length: 3000 }, () => (seed = (seed * 1_664_525 + 1_013_904_223) % 2 ** 32) >>> 24));
    await page.locator('#file').setInputFiles({ name: 'notes.txt', mimeType: 'application/octet-stream', buffer: photo });
    const note = page.locator('#feed .file.sent small');
    await note.waitFor({ timeout: 5000 }).catch(() => check(false, 'the file is not in the feed'));
    check((await page.locator('#feed .file .text').textContent()) === 'notes.txt', 'the name of the file is wrong');
    // 3000 bytes at the 62.5 bit/s a station starts with: more than the ten minutes worth a warning
    const text = await note.textContent();
    check(/^2\.9 KB · Waiting for the other side to accept… · about \d+ min at the current speed$/.test(text), `the note is ${text}`);
    // the offer goes out when the recording falls silent; nothing answers it
    await page
      .locator('#state.transmitting')
      .waitFor({ timeout: 20_000 })
      .catch(() => check(false, 'the offer was never transmitted'));
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    check(width <= VIEWPORTS.phone.width, `with a file in the feed the page is ${width}px wide`);
    if (shots) await page.screenshot({ path: 'shots/phone-file.png', fullPage: true });
    await page.click('#feed .file .cancel');
    await page
      .locator('#feed .file small', { hasText: 'Cancelled' })
      .waitFor({ timeout: 5000 })
      .catch(() => check(false, 'the file was not given up'));
    await context.close();
  });

  for (const [name, viewport] of Object.entries(VIEWPORTS)) {
    for (const locale of ['en-US', 'ru-RU']) {
      await step(`fits a ${name} (${viewport.width}×${viewport.height}, ${locale}): no scroll, nothing overlaps`, async () => {
        const { page, context } = await app.open({ viewport, locale });
        await coreReady(page);
        const width = () => page.evaluate(() => document.documentElement.scrollWidth);
        await page.click('#settings');
        check((await width()) <= viewport.width, `with the settings unfolded the page is ${await width()}px wide`);
        if (shots) await page.screenshot({ path: `shots/${name}-${locale}-settings.png` });
        // with the microphone on and something received: every button of the head of the messages
        await page.click('#mic');
        await page.locator('#feed .received').first().waitFor({ timeout: 30_000 });
        check((await width()) <= viewport.width, `page is ${await width()}px wide`);
        const height = await page.evaluate(() => document.documentElement.scrollHeight);
        check(height <= viewport.height, `the page is ${height}px tall`);
        const composer = await page.locator('.composer').boundingBox();
        const footer = await page.locator('footer').boundingBox();
        check(composer.y + composer.height <= footer.y, 'the footer overlaps the composer');
        // a desktop gives the messages the whole height beside the controls
        const box = await page.locator('.feed-box').boundingBox();
        const least = name === 'desktop' ? viewport.height * 0.6 : 150;
        check(box.height >= least, `the message box is ${box.height}px tall`);
        if (shots) {
          await page.screenshot({ path: `shots/${name}-${locale}.png` });
          await page.emulateMedia({ colorScheme: 'dark' });
          await page.screenshot({ path: `shots/${name}-${locale}-dark.png` });
        }
        await context.close();
      });
    }
  }

  if (!preview) {
    await step('the channel probe records, plays, sends, and measures the receiver', async () => {
      if (!existsSync('recordings/probe-end.wav')) execFileSync('node', ['scripts/probe.mjs', 'signal'], { stdio: 'ignore' });
      const { page, context } = await app.open();
      await page.goto(new URL('probe.html', app.base).href);
      await page.fill('#label', 'smoke');
      await page.click('#start');
      await page.locator('#play:not([disabled])').waitFor({ timeout: 15_000 });
      await page.click('#play');
      await page.waitForTimeout(3000);
      const status = page.locator('#status');
      check(/^Recording: [\d.]+ s at \d+ Hz/.test(await status.textContent()), `the probe says ${await status.textContent()}`);
      await page.click('#stop');
      await page.locator('#measure:not([disabled])').waitFor({ timeout: 20_000 });
      const sent = (await status.textContent()).match(/^Sent: (recordings\/[\w-]+)\.wav/);
      check(sent !== null, `the probe says ${await status.textContent()}`);
      const files = [`${sent[1]}.wav`, `${sent[1]}.json`, `${sent[1]}-receiver.json`];
      try {
        await page.click('#measure');
        await page.locator('#measure:not([disabled])').waitFor({ timeout: 60_000 });
        check((await status.textContent()).startsWith('Receiver: '), `the probe says ${await status.textContent()}`);
        check(
          files.every((file) => existsSync(file)),
          'the recording, its notes or the measurement did not arrive',
        );
      } finally {
        for (const file of files) rmSync(file, { force: true });
      }
      await context.close();
    });
  }

  if (preview) {
    await step('works offline after the first visit', async () => {
      const { page, context } = await app.open();
      await page.evaluate(() => navigator.serviceWorker.ready);
      await context.setOffline(true);
      await page.reload();
      check((await page.locator('h1').textContent()) === 'Voice Modem', 'the app did not load offline');
      await coreReady(page);
      await context.close();
    });

    await step('a new deploy reaches an already open page', async () => {
      const { page, context } = await app.open();
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.evaluate(() => (window.oldPage = true));
      // A changed sw.js is what a deploy looks like to the browser.
      const worker = 'dist/sw.js';
      const original = readFileSync(worker, 'utf8');
      appendFileSync(worker, `\n// deploy ${Date.now()}\n`);
      try {
        const reloaded = page.waitForEvent('load', { timeout: 10_000 }).catch(() => null);
        // What a phone does when the user returns to a suspended page.
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        check((await reloaded) !== null, 'the open page never switched to the new version');
        check((await page.evaluate(() => window.oldPage)) === undefined, 'the page was not reloaded');
      } finally {
        writeFileSync(worker, original);
      }
      await context.close();
    });
  }

  check(app.errors.length === 0, `console errors:\n${app.errors.join('\n')}`);
  console.log(`smoke passed (${preview ? 'preview' : 'dev'})`);
} catch (error) {
  console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await app.close();
  rmSync(temp, { recursive: true });
}
