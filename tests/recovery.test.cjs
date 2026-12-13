const { test } = require('node:test');
const assert = require('node:assert/strict');
const { open, button, stats, unpacked } = require('./fixture.cjs');

async function start(panel) {
  await button(panel, 'Start').click();
  await panel.getByText('Listening', { exact: true }).waitFor({ timeout: 10000 });
}

async function stop(panel) {
  await button(panel, 'Stop').click();
  await button(panel, 'Start').waitFor({ timeout: 6000 });
}

async function waitForRearm(page, panel) {
  await page.waitForFunction(() => window.stats.starts >= 2 ||
    document.querySelector('#standard-voice-companion').shadowRoot.querySelector('.primary').textContent === 'Start',
  undefined, { timeout: 18000 });
  const result = await stats(page);
  assert.equal(result.starts, 2, await panel.locator('.detail').innerText());
  assert.equal(result.overlap, false);
  assert.equal(result.wrongReads, 0);
  assert.equal(result.sends, 1);
  assert.equal(result.reads, 1);
  assert.equal(result.ends, 1);
  await stop(panel);
}

test('a short recording control redraw during speech does not cancel or split the turn', async t => {
  const { page, panel } = await open(t, { recordingGap: 430 });
  await start(panel);
  await waitForRearm(page, panel);
  assert.equal((await stats(page)).finishes, 1);
});

test('an unavailable recording control cannot be treated as a silence endpoint', async t => {
  const { page, panel } = await open(t, { recordingGap: 10000 });
  await start(panel);
  await button(panel, 'Start').waitFor({ timeout: 5500 });
  const result = await stats(page);
  assert.equal(result.finishes, 0);
  assert.equal(result.cancels, 1);
  assert.equal(result.sends, 0);
});

test('a busy interval resets draft stability even when the same partial text returns', async t => {
  const { page, panel } = await open(t, { stagedTranscript: true, transcriptDelay: 1100 });
  await start(panel);
  await page.waitForFunction(() => window.stats.sends, undefined, { timeout: 10000 });
  await stop(panel);
  const result = await stats(page);
  assert.equal(result.lastSent, 'A local test message');
  assert.equal(result.sends, 1);
});

test('an idle-looking button during a media pause cannot rearm the microphone', async t => {
  const { page, panel } = await open(t, { buffering: 2300 });
  await start(panel);
  await waitForRearm(page, panel);
  assert.deepEqual((await stats(page)).sequence, ['listen', 'transcribe', 'send', 'speak', 'ended', 'listen']);
});

test('a delayed dictation button after playback is allowed to mount once', async t => {
  const { page, panel } = await open(t, { rearmDelay: 1350 });
  await start(panel);
  await waitForRearm(page, panel);
});

test('Interrupt while the player is starting stops only the just-requested reply', async t => {
  const { page, panel } = await open(t, { playerDelay: 650 });
  await start(panel);
  await panel.getByText('Read Aloud clicked. Waiting for audio…').waitFor({ timeout: 12000 });
  await button(panel, 'Interrupt').click();
  await page.waitForFunction(() => window.stats.starts >= 2 ||
    document.querySelector('#standard-voice-companion').shadowRoot.querySelector('.primary').textContent === 'Start',
  undefined, { timeout: 9000 });
  const result = await stats(page);
  assert.equal(result.interruptions, 1);
  assert.equal(result.starts, 2);
  assert.equal(result.reads, 1);
  assert.equal(result.ends, 0);
  assert.equal(result.overlap, false);
  await stop(panel);
});

test('Stop catches delayed native microphone activation without a second click', async t => {
  const { page, panel } = await open(t, { startDelay: 2000 });
  await button(panel, 'Start').click();
  await panel.getByText(/Starting dictation/).waitFor({ timeout: 10000 });
  await stop(panel);
  await page.waitForFunction(() => window.stats.starts, undefined, { timeout: 4500 });
  const result = await stats(page);
  assert.equal(result.starts, 1);
  assert.equal(result.cancels, 1);
  assert.equal(result.sends, 0);
});

if (!unpacked) {
  test('an unresponsive audio guard times out without opening either recorder and releases Start', async t => {
    const { page, panel } = await open(t);
    await page.evaluate(() => document.documentElement.setAttribute('data-hang', ''));
    await button(panel, 'Start').click();
    await panel.getByText(/check tab audio/i).waitFor({ timeout: 6500 });
    assert.equal((await stats(page)).starts, 0);
    assert.equal(await page.evaluate(() => document.documentElement.hasAttribute('data-meter-opened')), false);
    await page.evaluate(() => document.documentElement.removeAttribute('data-hang'));
    await start(panel);
    await stop(panel);
    assert.equal((await stats(page)).cancels, 1);
  });

  test('Stop during an unanswered final audio check cancels native dictation without finishing it', async t => {
    const { page, panel } = await open(t);
    await start(panel);
    await page.evaluate(() => document.documentElement.setAttribute('data-hang', ''));
    await page.waitForFunction(() => document.documentElement.dataset.hung === 'yes', undefined, { timeout: 5000 });
    await stop(panel);
    const result = await stats(page);
    assert.equal(result.cancels, 1);
    assert.equal(result.finishes, 0);
    assert.equal(result.sends, 0);
  });

  test('a transient audio-guard disconnect can recover before capture', async t => {
    const { page, panel } = await open(t);
    await page.evaluate(() => document.documentElement.setAttribute('data-disconnected', ''));
    await start(panel);
    await stop(panel);
    assert.equal((await stats(page)).starts, 1);
  });

  test('Stop aborts a pending audio check and releases the session lock', async t => {
    const { page, panel } = await open(t);
    await page.evaluate(() => document.documentElement.setAttribute('data-hang', ''));
    await button(panel, 'Start').click();
    await page.waitForFunction(() => document.documentElement.dataset.hung === 'yes', undefined, { timeout: 5000 });
    await stop(panel);
    assert.equal((await stats(page)).starts, 0);
    await page.evaluate(() => document.documentElement.removeAttribute('data-hang'));
    await start(panel);
    await stop(panel);
    assert.equal((await stats(page)).cancels, 1);
  });
}

test('a denied site permission pauses without native recording and can be retried by the user', async t => {
  const { page, panel } = await open(t);
  const origin = new URL(page.url()).origin;
  try {
    await page.context().clearPermissions();
    await page.context().grantPermissions([], { origin });
    assert.equal(await page.evaluate(async () => (await navigator.permissions.query({ name: 'microphone' })).state), 'denied');
    await button(panel, 'Start').click();
    await panel.getByText(/Microphone access was declined/).waitFor({ timeout: 8000 });
    assert.equal((await stats(page)).starts, 0);
  } finally {
    await page.context().clearPermissions();
    await page.context().grantPermissions(['microphone'], { origin });
  }
  await start(panel);
  await stop(panel);
  assert.equal((await stats(page)).cancels, 1);
});

test('two chat tabs cannot capture together and the other tab can start after Stop', async t => {
  const first = await open(t);
  const second = await open(t);
  await first.page.bringToFront();
  await start(first.panel);
  await second.page.bringToFront();
  await button(second.panel, 'Start').click();
  await second.panel.getByText(/other ChatGPT tab first/).waitFor({ timeout: 5000 });
  assert.equal((await stats(second.page)).starts, 0);
  await first.page.bringToFront();
  await stop(first.panel);
  await second.page.bringToFront();
  await start(second.panel);
  await stop(second.panel);
  assert.equal((await stats(second.page)).cancels, 1);
});

test('typing while a transcript is pending stops automation and keeps a manual draft', async t => {
  const { page, panel } = await open(t, { transcriptDelay: 8000 });
  await start(panel);
  await panel.getByText('Waiting for the transcript…').waitFor({ timeout: 9000 });
  await page.getByRole('textbox').pressSequentially('Local edit');
  await panel.getByText(/Composer edited/).waitFor({ timeout: 3000 });
  assert.equal(await page.getByRole('textbox').inputValue(), 'Local edit');
  assert.equal((await stats(page)).sends, 0);
});

test('a double click on Stop cannot immediately reactivate the microphone', async t => {
  const { page, panel } = await open(t);
  await start(panel);
  await panel.locator('button.primary').dblclick();
  await button(panel, 'Start').waitFor({ timeout: 3000 });
  assert.equal((await stats(page)).cancels, 1);
  assert.equal((await stats(page)).starts, 1);
});

test('a context click on another chat link does not abandon the current recording', async t => {
  const { page, panel } = await open(t);
  await page.evaluate(() => document.querySelector('main').insertAdjacentHTML('afterbegin', '<a href="/c/other">Other chat</a>'));
  await start(panel);
  await page.getByRole('link', { name: 'Other chat' }).click({ button: 'right' });
  await page.keyboard.press('Escape');
  assert.equal(await panel.getByText('Listening', { exact: true }).isVisible(), true);
  await stop(panel);
  assert.equal((await stats(page)).cancels, 1);
});

if (unpacked && process.env.SVC_TEST_SOUND === '1') {
  test('sound from a different ChatGPT tab vetoes capture before a send', async t => {
    const voice = await open(t);
    const other = await open(t);
    await voice.page.bringToFront();
    await start(voice.panel);
    await other.page.bringToFront();
    await other.page.evaluate(() => {
      const audio = new Audio('/fixture-output.wav');
      document.body.append(audio);
      return audio.play();
    });
    await voice.panel.getByText(/audio started|Playback started/i).waitFor({ timeout: 5000 });
    const result = await stats(voice.page);
    assert.equal(result.cancels, 1);
    assert.equal(result.sends, 0);
  });
}

test('a trailing transcript revision during the original settling interval is included', async t => {
  const { page, panel } = await open(t, { partialTranscript: true, transcriptDelay: 580 });
  await start(panel);
  await page.waitForFunction(() => window.stats.sends, undefined, { timeout: 10000 });
  await stop(panel);
  assert.equal((await stats(page)).lastSent, 'A local test message');
});

test('a native audio error releases the session without reading or sending twice', async t => {
  const { page, panel } = await open(t, { failedPlayer: true });
  await start(panel);
  await panel.getByText(/Read Aloud encountered an audio error/).waitFor({ timeout: 12000 });
  const result = await stats(page);
  assert.equal(result.starts, 1);
  assert.equal(result.reads, 1);
  assert.equal(result.sends, 1);
});

test('Start waits for a temporarily disabled Dictate button before requesting native recording', async t => {
  const { page, panel } = await open(t);
  await page.evaluate(() => {
    const mic = document.querySelector('[aria-label="Start dictation"]');
    mic.disabled = true;
    setTimeout(() => { mic.disabled = false; }, 1400);
  });
  await start(panel);
  await stop(panel);
  const result = await stats(page);
  assert.equal(result.starts, 1);
  assert.equal(result.cancels, 1);
});

test('Stop while Dictate is unavailable prevents any later activation', async t => {
  const { page, panel } = await open(t);
  const mic = page.getByRole('button', { name: 'Start dictation' });
  await mic.evaluate(el => { el.disabled = true; });
  await button(panel, 'Start').click();
  await panel.getByText(/Waiting for ChatGPT’s microphone control/).waitFor({ timeout: 7000 });
  await stop(panel);
  await mic.evaluate(el => { el.disabled = false; });
  assert.deepEqual((await stats(page)).sequence, []);
});

test('a visible transcription failure returns to Start without sending partial text or retrying', async t => {
  const { page, panel } = await open(t, { transcriptDelay: 15000 });
  await start(panel);
  await panel.getByText('Waiting for the transcript…').waitFor({ timeout: 7000 });
  await page.evaluate(() => {
    const box = document.querySelector('textarea');
    box.value = 'A partial draft';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.form.insertAdjacentHTML('beforeend', '<div role="alert">Failed to transcribe audio. Please try again.</div>');
  });
  await button(panel, 'Start').waitFor({ timeout: 3500 });
  assert.match(await panel.locator('.detail').innerText(), /dictation|transcri/i);
  assert.equal(await page.getByRole('textbox').inputValue(), 'A partial draft');
  const result = await stats(page);
  assert.equal(result.starts, 1);
  assert.equal(result.sends, 0);
  assert.equal(result.reads, 0);
});

test('a new attachment during transcription blocks submission without removing it', async t => {
  const { page, panel } = await open(t, { transcriptDelay: 8000 });
  await start(panel);
  await panel.getByText('Waiting for the transcript…').waitFor({ timeout: 7000 });
  await page.evaluate(() => document.querySelector('form').insertAdjacentHTML('beforeend',
    '<button type="button" aria-label="Remove attachment">New file</button>'));
  await panel.getByText(/Review the attachment/).waitFor({ timeout: 3000 });
  assert.equal((await stats(page)).sends, 0);
  assert.ok(await button(page, 'Remove attachment').isVisible());
});

test('a new manual recording during transcription is left completely under user control', async t => {
  const { page, panel } = await open(t, { transcriptDelay: 12000 });
  await start(panel);
  await panel.getByText('Waiting for the transcript…').waitFor({ timeout: 7000 });
  await button(page, 'Start dictation').click();
  await button(page, 'Submit dictation').waitFor();
  await button(panel, 'Start').waitFor({ timeout: 3000 });
  assert.equal((await stats(page)).cancels, 0);
  assert.equal((await stats(page)).sends, 0);
  await button(page, 'Cancel dictation').click();
  assert.equal((await stats(page)).cancels, 1);
});

test('a new conversation’s recorder is never cancelled by cleanup from an old one', async t => {
  const { page, panel } = await open(t);
  await start(panel);
  await page.evaluate(() => {
    const form = document.querySelector('form');
    const unrelated = document.createElement('form');
    unrelated.innerHTML = '<button type="button" aria-label="Cancel dictation"></button>' +
      '<button type="button" aria-label="Submit dictation"></button>';
    unrelated.onclick = () => window.stats.wrongCancel = true;
    form.replaceWith(unrelated);
    history.pushState({}, '', '/c/new-conversation');
  });
  await button(panel, 'Start').waitFor({ timeout: 4000 });
  const result = await stats(page);
  assert.equal(result.wrongCancel, undefined);
  assert.equal(result.sends, 0);
});
