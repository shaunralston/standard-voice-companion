const { test } = require('node:test');
const assert = require('node:assert/strict');
const { open, button, stats, unpacked, waitForListening } = require('./fixture.cjs');

test('Playback details identifies the installed version', async t => {
  const { panel } = await open(t, { newChat: true });
  const path = require('node:path');
  const folder = process.env.SVC_EXTENSION_DIR || path.join(__dirname, '../extension');
  const manifest = require(path.resolve(folder, 'manifest.json'));
  await button(panel, 'Settings').click();
  await panel.getByText('Playback details', { exact: true }).click();
  const label = (await panel.locator('.trace').innerText()).split(' · ')[0];
  assert.equal(label, 'v' + (manifest.version_name || manifest.version));
});

const backgroundCases = [
  { situation: 'another tab is selected', turns: 2 },
  { situation: 'the Chrome window is minimized', minimize: true, turns: 1 },
];
if (!unpacked) backgroundCases.push({ situation: 'a hidden tab cannot load the worklet', blockWorklet: true, turns: 1 });

for (const { situation, turns, minimize, blockWorklet } of backgroundCases) {
  test('voice turns continue while ' + situation, async t => {
    const { page, panel } = await open(t, { desktopReply: true, blockWorklet, replyDelay: 1600 });
    const driver = await page.context().newCDPSession(page);
    const { windowId } = await driver.send('Browser.getWindowForTarget');
    let targetId;
    try {
      await button(panel, 'Start').click();
      await waitForListening(driver);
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
      for (const step of background.filter(step => step.step === 'speak')) assert.equal(step.gesture, false);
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
  await button(panel, 'Read next reply').click();
  await page.getByRole('textbox').fill('Typed test');
  await page.getByRole('button', { name: 'Send message' }).click();
  await panel.getByText('Read Aloud finished.').waitFor();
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
    await panel.getByText('Playback details', { exact: true }).click();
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
  await button(panel, 'Read this reply').click();
  // Poll inside the page. Repeated Playwright locator evaluations can grant
  // fresh user activation and change the autoplay conditions being tested.
  await page.waitForFunction(() => {
    const root = document.getElementById('standard-voice-companion').shadowRoot;
    return root.querySelector('button.primary').textContent === 'Start' && root.querySelector('.detail').textContent;
  }, undefined, { timeout: 16000 });
  assert.equal(await panel.locator('.detail').innerText(), 'Read Aloud finished.');
  assert.equal(await page.evaluate(() => window.readerActivation), false);
  const result = await stats(page);
  assert.deepEqual(result.sequence, ['send', 'speak', 'ended']);
  assert.equal(result.wrongReads, 0);
  assert.equal(result.starts, 0);
  await panel.getByText('Playback details', { exact: true }).click();
  const details = await panel.locator('.trace').innerText();
  assert.match(details, /^v[\d.]+ · Existing reply test → Reply identified → Speaker clicked → Playback started → Playback finished$/);
});

test('Read this reply explains when the conversation has no completed answer', async t => {
  const { page, panel } = await open(t, { newChat: true });
  await button(panel, 'Settings').click();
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
  await panel.getByText(/existing draft/).waitFor();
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
  const driver = await page.context().newCDPSession(page);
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
  await panel.getByText(/existing draft and attachments/).waitFor();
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
