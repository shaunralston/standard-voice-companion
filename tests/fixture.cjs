const { before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const extension = process.env.SVC_EXTENSION_DIR || path.join(__dirname, '../extension');
const unpacked = process.env.SVC_TEST_UNPACKED === '1';
const legacyChrome = process.env.SVC_LEGACY_CHROME === '1';
let origin = 'https://chatgpt.com';
let context;
let browserServer;
let browser;
let fixtureServer;
let temp;
let fixtureScripts;
let microphoneInput;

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
    const level = tone(t);
    const sample = typeof level === 'number' ? Math.min(32767, Math.max(-32768, level * 32768)) :
      level ? Math.sin(t * 2 * Math.PI * 317) * 9000 : 0;
    data.writeInt16LE(Math.round(sample), 44 + i * 2);
  }
  return data;
}

function useInput(seconds, tone) {
  microphoneInput = wave(seconds, tone);
}

before(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'svc-test-'));
  const input = path.join(temp, 'synthetic-input.wav');
  await fs.writeFile(input, microphoneInput || wave(4, t => t >= 0.55 && t < 1.4));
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
      ...(legacyChrome ? ['--headless'] : []),
      ...(process.env.SVC_TEST_SOUND === '1' ? ['--mute-audio'] : []),
      '--disable-renderer-backgrounding', ...(unpacked ? ['--disable-extensions'] : [])],
    args: [...extensionArgs, ...(legacyChrome ? ['--headless=new'] : []),
      '--remote-debugging-port=0', '--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + input],
  });
  const profile = browserServer.process().spawnargs.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  const [port, endpoint] = (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
  browser = await chromium.connectOverCDP('ws://127.0.0.1:' + port + endpoint, { noDefaults: true });
  context = browser.contexts()[0];
  await context.grantPermissions(['microphone'], { origin });
  // Chrome 120 needs the new headless mode and predates Extensions.loadUnpacked.
  // In that case use only the explicit extension launch arguments above.
  if (unpacked && !legacyChrome && !context.serviceWorkers().length) {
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
    const root = document.documentElement;
    const getMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    let liveTracks = 0;
    navigator.mediaDevices.getUserMedia = async options => {
      root.setAttribute('data-meter-opened', '');
      const stream = await getMedia(options);
      for (const track of stream.getTracks()) {
        const stop = track.stop.bind(track);
        liveTracks++;
        root.dataset.meterLive = String(liveTracks);
        track.stop = () => {
          if (track.readyState === 'live') liveTracks--;
          stop();
          root.dataset.meterLive = String(liveTracks);
        };
      }
      return stream;
    };
    const Processor = globalThis.AudioWorkletNode;
    if (Processor) globalThis.AudioWorkletNode = class extends Processor {
      constructor(...args) { super(...args); root.dataset.meterPath = 'worklet'; }
    };
    const createProcessor = AudioContext.prototype.createScriptProcessor;
    AudioContext.prototype.createScriptProcessor = function(...args) {
      root.dataset.meterPath = 'fallback';
      return createProcessor.apply(this, args);
    };
    const chrome = {
      runtime: { getManifest: () => (${JSON.stringify({version: manifest.version, version_name: manifest.version_name})}), getURL: name => new URL(name + location.search, location.origin).href,
        sendMessage: async () => {
          const root = document.documentElement;
          if (root.hasAttribute('data-hang')) {
            root.dataset.hung = 'yes';
            return new Promise(() => {});
          }
          if (root.hasAttribute('data-disconnected')) {
            root.removeAttribute('data-disconnected');
            throw new Error('The message port closed before a response was received.');
          }
          if (root.hasAttribute('data-delay-once')) {
            root.removeAttribute('data-delay-once');
            root.dataset.delayed = 'yes';
            await new Promise(resolve => setTimeout(resolve, 1050));
          }
          return {audible: [...document.querySelectorAll('audio')].some(a => !a.paused && !a.ended)};
        },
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

// Locator polling can renew Chrome's transient activation. After the one
// trusted Start, observe the panel without granting any extra user gesture.
async function waitForListening(driver) {
  const end = Date.now() + 10000;
  do {
    const { result } = await driver.send('Runtime.evaluate', { returnByValue: true, userGesture: false,
      expression: 'document.querySelector("#standard-voice-companion").shadowRoot.querySelector("section").dataset.state' });
    if (result.value === 'listening') return;
    await new Promise(resolve => setTimeout(resolve, 40));
  } while (Date.now() < end);
  assert.fail('The panel did not reach Listening after Start.');
}

module.exports = { open, button, stats, unpacked, useInput, waitForListening };
