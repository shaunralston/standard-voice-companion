const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const extension = path.join(__dirname, '../extension');
const unpacked = process.env.SVC_TEST_UNPACKED === '1';
let origin = 'https://chatgpt.com';
let context;
let browserServer;
let browser;
let fixtureServer;
let temp;
let fixtureScripts;

// Use a deterministic input with speech-like energy followed by silence.
// The output has an interior silent interval before the actual end.
function wave(seconds, tone) {
  const rate = 44100;
  const frames = Math.round(rate * seconds);
  const data = Buffer.alloc(44 + 2 * frames);
  data.write('RIFF', 0); data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8); data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) {
    const t = i / rate;
    data.writeInt16LE(tone(t) ? Math.round(Math.sin(t * 2 * Math.PI * 317) * 9000) : 0, 44 + i * 2);
  }
  return data;
}

before(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'svc-test-'));
  const input = path.join(temp, 'synthetic-input.wav');
  await fs.writeFile(input, wave(4, t => t >= 0.55 && t < 1.4));
  if (!unpacked) {
    // Worklet module fetches bypass Playwright's page request interception.
    const module = await fs.readFile(path.join(extension, 'mic-levels.js'));
    fixtureServer = http.createServer((req, res) => {
      if (req.url === '/mic-levels.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript' });
        res.end(module);
      } else { res.writeHead(404); res.end(); }
    });
    await new Promise((resolve, reject) => fixtureServer.once('error', reject).listen(0, '127.0.0.1', resolve));
    origin = 'http://127.0.0.1:' + fixtureServer.address().port;
  }
  const extensionArgs = unpacked ? ['--disable-extensions-except=' + extension, '--load-extension=' + extension,
    '--enable-unsafe-extension-debugging'] : [];
  // Playwright normally forces every document to stay focused and visible.
  // Attach to this disposable Chromium with its native tab lifecycle intact.
  browserServer = await chromium.launchServer({
    channel: 'chromium', executablePath: process.env.CHROMIUM_PATH, headless: true,
    ignoreDefaultArgs: ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding', ...(unpacked ? ['--disable-extensions'] : [])],
    args: [...extensionArgs, '--remote-debugging-port=0', '--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + input],
  });
  const profile = browserServer.process().spawnargs.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  const [port, endpoint] = (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
  browser = await chromium.connectOverCDP('ws://127.0.0.1:' + port + endpoint, { noDefaults: true });
  context = browser.contexts()[0];
  await context.grantPermissions(['microphone'], { origin });
  if (unpacked && !context.serviceWorkers().length) {
    const browserSession = await context.browser().newBrowserCDPSession();
    await browserSession.send('Extensions.loadUnpacked', { path: extension });
    await browserSession.detach();
  }
  const manifest = JSON.parse(await fs.readFile(path.join(extension, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  const scripts = await Promise.all(manifest.content_scripts[0].js.map(file => fs.readFile(path.join(extension, file), 'utf8')));
  // The managed-browser suite runs only on the local fixture. It substitutes
  // the two Chrome extension APIs unavailable to ordinary isolated worlds.
  fixtureScripts = `if (location.origin === '${origin}') document.addEventListener('DOMContentLoaded', () => {
    const chrome = {
      runtime: { getManifest: () => ({version: '${manifest.version}'}), getURL: name => new URL(name + location.search, location.origin).href,
        sendMessage: async () => ({audible: [...document.querySelectorAll('audio')].some(a => !a.paused && !a.ended)}),
        onMessage: {addListener() {}} },
      storage: {local: {get: async () => JSON.parse(localStorage.getItem('fixture-prefs') || '{}'),
        set: async data => localStorage.setItem('fixture-prefs', JSON.stringify(data))}}
    };
    ${scripts.join('\n')}
  }, {once: true});`;
  const html = await fs.readFile(path.join(__dirname, 'fixture.html'), 'utf8');
  const output = wave(2.5, t => t < 0.45 || t > 1.85);
  // Fulfill every page request locally. No test contacts ChatGPT or a real account.
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (!unpacked && url.pathname === '/mic-levels.js') return route.continue();
    if (url.pathname === '/fixture-output.wav') return route.fulfill({ contentType: 'audio/wav', body: output });
    if (route.request().isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: html });
    return route.fulfill({ status: 404, body: '' });
  });
});
after(async () => {
  await browser?.close();
  await browserServer?.close();
  if (fixtureServer) await new Promise(resolve => fixtureServer.close(resolve));
  if (temp) await fs.rm(temp, { recursive: true, force: true });
});

async function open(t, options = {}) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.addInitScript(options => { window.fixtureOptions = options; }, options);
  if (!unpacked) {
    const testWorld = await context.newCDPSession(page);
    await testWorld.send('Page.enable');
    await testWorld.send('Page.addScriptToEvaluateOnNewDocument', { worldName: 'Local voice fixture', source: fixtureScripts });
  }
  await page.goto(origin + (options.blockWorklet ? '/?block-worklet' : '/'));
  await page.bringToFront();
  const panel = page.getByRole('region', { name: 'Standard Voice Companion' });
  await panel.getByRole('button', { name: 'Start', exact: true }).waitFor({ timeout: 5000 });
  return { page, panel };
}
const button = (panel, name) => panel.getByRole('button', { name, exact: true });
const stats = page => page.evaluate(() => window.stats);

const backgroundCases = [
  { situation: 'another tab is selected', turns: 2 },
  { situation: 'the Chrome window is minimized', minimize: true, turns: 1 },
];
if (!unpacked) backgroundCases.push({ situation: 'a hidden tab cannot load the worklet', blockWorklet: true, turns: 1 });

for (const { situation, turns, minimize, blockWorklet } of backgroundCases) {
  test('voice turns continue while ' + situation, async t => {
    const { page, panel } = await open(t, { desktopReply: true, blockWorklet, replyDelay: 1600 });
    await button(panel, 'Start').click();
    await panel.getByText('Listening', { exact: true }).waitFor({ timeout: 10000 });
    const driver = await context.newCDPSession(page);
    const { windowId } = await driver.send('Browser.getWindowForTarget');
    let targetId;
    try {
      if (!minimize) {
        ({ targetId } = await driver.send('Target.createTarget', { url: 'about:blank', newWindow: false }));
        await driver.send('Target.activateTarget', { targetId });
      } else {
        await driver.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
      }
      const deadline = Date.now() + 45000;
      let result;
      do {
        // Read state from outside the tab without granting it user activation.
        const state = await driver.send('Runtime.evaluate', { returnByValue: true, userGesture: false,
          expression: '({stats, detail: document.querySelector("#standard-voice-companion").shadowRoot.querySelector(".detail").textContent})' });
        result = state.result.value;
        if (result.stats.starts === turns + 1) break;
        await new Promise(resolve => setTimeout(resolve, 200));
      } while (Date.now() < deadline);
      const expected = ['listen'];
      for (let i = 0; i < turns; i++) expected.push('transcribe', 'send', 'speak', 'ended', 'listen');
      assert.deepEqual(result.stats.sequence, expected, JSON.stringify(result));
      assert.equal(result.stats.overlap, false);
      assert.equal(result.stats.wrongReads, 0);
      const background = result.stats.activity.slice(1);
      assert.ok(background.every(step => !step.focused), 'the voice tab stayed unfocused');
      assert.ok(background.every(step => step.hidden), 'the voice tab stayed hidden');
      assert.equal(background.findLast(step => step.step === 'speak').gesture, false);
    } finally {
      if (targetId) await driver.send('Target.closeTarget', { targetId });
      else await driver.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      await driver.detach();
    }
    await page.bringToFront();
    await button(panel, 'Stop').click();
    await button(panel, 'Start').waitFor();
    assert.equal((await stats(page)).cancels, 1);
  });
}

test('a voice turn survives new-chat navigation and returns to listening after playback', async t => {
  const { page, panel } = await open(t, { newChat: true });
  await button(panel, 'Settings').click();
  await panel.getByRole('slider').fill('700');
  await button(panel, 'Settings').click();
  await button(panel, 'Start').click();
  await page.waitForFunction(() => window.stats.starts === 2, undefined, { timeout: 18000 }).catch(async error => {
    throw new Error(error.message + '\n' + await panel.innerText() + '\n' + JSON.stringify(await stats(page)));
  });
  await button(panel, 'Stop').click();
  await button(panel, 'Start').waitFor();
  const result = await stats(page);
  assert.deepEqual(result.sequence, ['listen', 'transcribe', 'send', 'speak', 'ended', 'listen']);
  assert.equal(result.cancels, 1);
  assert.equal(result.overlap, false);
  assert.equal(new URL(page.url()).pathname, '/c/fixture-created-chat');
});

test('Read next reply exercises real DOM audio without opening a microphone', async t => {
  const { page, panel } = await open(t, { mediaOnly: true });
  await button(panel, 'Settings').click();
  await panel.getByRole('slider').fill('1000');
  await page.reload();
  await button(panel, 'Settings').click();
  assert.equal(await panel.getByRole('slider').inputValue(), '1000');
  await panel.getByText('Advanced Settings', { exact: true }).click();
  await button(panel, 'Read next reply').click();
  await page.getByRole('textbox').fill('Typed test');
  await page.getByRole('button', { name: 'Send message' }).click();
  await panel.getByText('Playback test complete. Choose Start for hands-free conversation.').waitFor();
  const result = await stats(page);
  assert.deepEqual(result.sequence, ['send', 'speak', 'ended']);
  assert.equal(result.starts, 0);
  assert.equal(result.wrongReads, 0);
});

test('voice submission automatically plays the speaker under a desktop reply and rearms once', async t => {
  const { page, panel } = await open(t, { desktopReply: true });
  await button(panel, 'Start').click();
  await panel.getByText('Speaking', { exact: true }).waitFor({ timeout: 15000 });
  await page.waitForFunction(() => window.stats.starts === 2, undefined, { timeout: 10000 });
  await button(panel, 'Stop').click();
  await button(panel, 'Start').waitFor();
  const result = await stats(page);
  assert.deepEqual(result.sequence, ['listen', 'transcribe', 'send', 'speak', 'ended', 'listen']);
  assert.equal(result.wrongReads, 0);
  assert.equal(result.overlap, false);
});

for (const promptStyle of ['decorated', 'unmarked']) {
  test('a voice send with ' + promptStyle + ' prompt markup plays only its reply and resumes listening', async t => {
    const { page, panel } = await open(t, { desktopReply: true, promptStyle, instantReply: promptStyle === 'unmarked' });
    await button(panel, 'Start').click();
    await page.waitForFunction(() => window.stats.starts === 2, undefined, { timeout: 18000 });
    await button(panel, 'Stop').click();
    await button(panel, 'Start').waitFor();
    const result = await stats(page);
    assert.deepEqual(result.sequence, ['listen', 'transcribe', 'send', 'speak', 'ended', 'listen']);
    assert.equal(result.wrongReads, 0);
    assert.equal(result.overlap, false);
    await button(panel, 'Settings').click();
    await panel.getByText('Diagnostics', { exact: true }).click();
    const details = await panel.locator('.trace').innerText();
    assert.match(details, /Send clicked.*Draft cleared.*Reply identified.*Speaker clicked.*Playback finished/);
    assert.doesNotMatch(details, /A local test/);
  });
}

test('Read this reply plays an existing answer without sending or opening a microphone', async t => {
  const { page, panel } = await open(t, { desktopReply: true });
  await page.getByRole('textbox').fill('A private test sentence');
  await page.getByRole('button', { name: 'Send message' }).click();
  const speaker = page.locator('#assistant-1 [data-testid="voice-play-turn-action-button"]');
  await speaker.waitFor();
  await speaker.evaluate(el => el.addEventListener('click', () => {
    window.readerActivation = navigator.userActivation.isActive;
  }, { once: true }));
  await button(panel, 'Settings').click();
  await panel.getByText('Advanced Settings', { exact: true }).click();
  await button(panel, 'Read this reply').click();
  // Poll inside the page. Repeated Playwright locator evaluations can grant
  // fresh user activation and change the autoplay conditions being tested.
  await page.waitForFunction(() => {
    const root = document.getElementById('standard-voice-companion').shadowRoot;
    return root.querySelector('button.primary').textContent === 'Start' && root.querySelector('.detail').textContent;
  }, undefined, { timeout: 16000 });
  assert.equal(await panel.locator('[role=status] .detail').innerText(), 'Playback test complete. Choose Start for hands-free conversation.');
  assert.equal(await page.evaluate(() => window.readerActivation), false);
  const result = await stats(page);
  assert.deepEqual(result.sequence, ['send', 'speak', 'ended']);
  assert.equal(result.wrongReads, 0);
  assert.equal(result.starts, 0);
  await panel.getByText('Diagnostics', { exact: true }).click();
  const details = await panel.locator('.trace').innerText();
  assert.match(details, /^v[\d.]+ · Existing reply test → Reply identified → Speaker clicked → Playback started → Playback finished$/);
});

test('Read this reply explains when the conversation has no completed answer', async t => {
  const { page, panel } = await open(t, { newChat: true });
  await button(panel, 'Settings').click();
  await panel.getByText('Advanced Settings', { exact: true }).click();
  await button(panel, 'Read this reply').click();
  await panel.getByText(/couldn’t identify a finished reply/).waitFor();
  assert.deepEqual((await stats(page)).sequence, []);
});

test('a disappearing playback control never opens the microphone', async t => {
  const { page, panel } = await open(t, { lostControl: true });
  await button(panel, 'Start').click();
  await panel.getByText(/Playback end is unclear/).waitFor({ timeout: 18000 });
  assert.equal((await stats(page)).starts, 1);
  assert.equal((await stats(page)).ends, 0);
});

test('Stop during transcription preserves the returned draft', async t => {
  const { page, panel } = await open(t, { transcriptDelay: 900 });
  await button(panel, 'Start').click();
  await panel.getByText('Waiting for the transcript…').waitFor();
  await button(panel, 'Stop').click();
  await page.waitForFunction(() => document.querySelector('textarea')?.value === 'A local test message');
  assert.equal((await stats(page)).sends, 0);
  await button(panel, 'Start').click();
  await panel.getByText(/Blocked by draft text/).waitFor();
  assert.equal((await stats(page)).starts, 1);
});

test('Interrupt stops the speaking reply before opening the next recording', async t => {
  const { page, panel } = await open(t);
  await button(panel, 'Start').click();
  await panel.getByText('Speaking', { exact: true }).waitFor();
  await button(panel, 'Interrupt').click();
  await page.waitForFunction(() => window.stats.starts === 2);
  await button(panel, 'Stop').click();
  const result = await stats(page);
  assert.equal(result.interruptions, 1);
  assert.equal(result.ends, 0);
  assert.equal(result.overlap, false);
});

for (const promptStyle of ['plain', 'unmarked']) {
  test('Interrupt during generation targets the submitted turn with ' + promptStyle + ' user markup', async t => {
    const { page, panel } = await open(t, { replyDelay: 12000, promptStyle });
    await button(panel, 'Start').click();
    await page.getByRole('button', { name: 'Stop generating' }).waitFor();
    await button(panel, 'Interrupt').click();
    await page.waitForFunction(() => window.stats.starts === 2);
    await button(panel, 'Stop').click();
    const result = await stats(page);
    assert.equal(result.generationStops, 1);
    assert.equal(result.reads, 0);
  });
}

test('changing conversations cancels native recording and discards queued work', async t => {
  const { page, panel } = await open(t);
  await button(panel, 'Start').click();
  await panel.getByText('Listening', { exact: true }).waitFor();
  await page.evaluate(() => history.pushState({}, '', '/c/another-chat'));
  await panel.getByText(/Conversation changed/).waitFor();
  await button(panel, 'Start').waitFor();
  const result = await stats(page);
  assert.equal(result.cancels, 1);
  assert.equal(result.sends, 0);
});

test('Chrome freezing the page ends capture and resuming the page does not submit a turn', async t => {
  const { page, panel } = await open(t);
  await button(panel, 'Start').click();
  await panel.getByText('Listening', { exact: true }).waitFor();
  const driver = await context.newCDPSession(page);
  try {
    await driver.send('Page.setWebLifecycleState', { state: 'frozen' });
    await driver.send('Page.setWebLifecycleState', { state: 'active' });
  } finally { await driver.detach(); }
  await panel.getByText(/Chrome suspended this tab/).waitFor({ timeout: 5000 });
  await button(panel, 'Start').waitFor();
  const result = await stats(page);
  assert.equal(result.cancels, 1);
  assert.deepEqual(result.sequence, ['listen']);
});

test('an attachment prevents capture and submission', async t => {
  const { page, panel } = await open(t, { attachment: true });
  await button(panel, 'Start').click();
  await panel.getByText(/Blocked by .*(attachment|file|thumbnail|preview|image)/).waitFor();
  assert.equal((await stats(page)).starts, 0);
  assert.equal((await stats(page)).sends, 0);
});

test('page audio starting during dictation cancels the capture before anything is sent', async t => {
  const { page, panel } = await open(t);
  await button(panel, 'Start').click();
  await panel.getByText('Listening', { exact: true }).waitFor();
  await page.evaluate(() => {
    const audio = new Audio('/fixture-output.wav');
    document.body.append(audio);
    return audio.play();
  });
  await button(panel, 'Start').waitFor();
  assert.equal((await stats(page)).cancels, 1);
  assert.equal((await stats(page)).sends, 0);
});

test('a scripted click on the floating panel cannot start a voice session', async t => {
  const { page, panel } = await open(t);
  await button(panel, 'Start').evaluate(el => el.click());
  assert.equal(await button(panel, 'Start').isVisible(), true);
  assert.equal((await stats(page)).starts, 0);
});
