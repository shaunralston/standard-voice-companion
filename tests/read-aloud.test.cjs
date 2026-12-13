const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');

const extension = process.env.SVC_EXTENSION_DIR || path.join(__dirname, '../extension');
let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, channel: 'chromium' });
});
after(async () => { await browser?.close(); });

const layout = `<main><ol aria-label="Conversation">
  <li data-message-role="user" id="first-user">Old message</li>
  <li data-message-role="assistant" id="first-answer" data-message-complete>
    <div role="group" aria-label="Response actions"><button>Read aloud</button></div>
  </li></ol><form><textarea id="mobile-composer-prompt"></textarea><button type="button" aria-label="Start dictation"></button></form></main>`;

async function fixture(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(layout);
  for (const file of ['page.js', 'read-aloud.js']) await page.addScriptTag({ path: path.join(extension, file) });
  return page;
}

test('automatic Read Aloud waits for this submission and a completed reply', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.clicks = [];
    document.addEventListener('click', event => { window.clicks.push(event.target.closest('li')?.id); });
    const signal = new AbortController().signal;
    const before = VoicePage.baseline();
    window.work = VoicePage.nextReply(before, 'Hello', signal, { timeout: 6000 }).then(async reply => {
      const audio = new VoiceRead.Playback(reply);
      try { await audio.activate(signal); } finally { audio.dispose(); }
    });
    const list = document.querySelector('ol');
    list.insertAdjacentHTML('beforeend', '<li id="u" data-message-role="user">Hello</li><li id="a" data-message-role="assistant"><div role="group" aria-label="Response actions"><button>Read aloud</button></div></li>');
    document.querySelector('form').insertAdjacentHTML('beforeend', '<button type="button" aria-label="Stop generating"></button>');
  });
  await new Promise(resolve => setTimeout(resolve, 750));
  assert.deepEqual(await page.evaluate(() => clicks), []);
  await page.evaluate(() => {
    document.querySelector('[aria-label="Stop generating"]').remove();
    document.querySelector('#a').setAttribute('data-message-complete', '');
    return window.work;
  });
  assert.deepEqual(await page.evaluate(() => clicks), ['a']);
});

test('opens only the reply’s More menu and selects its portaled Read Aloud action', async t => {
  const page = await fixture(t);
  const clicks = await page.evaluate(async () => {
    const area = document.querySelector('[aria-label="Response actions"]');
    area.innerHTML = '<button aria-label="More actions" aria-haspopup="menu" aria-controls="actions">…</button>';
    const calls = [];
    area.firstChild.onclick = () => {
      const menu = document.createElement('div');
      menu.id = 'actions';
      menu.setAttribute('role', 'menu');
      menu.innerHTML = '<button role="menuitem">Share</button><button role="menuitem">Read aloud</button>';
      menu.onclick = event => { calls.push(event.target.textContent); menu.remove(); };
      document.body.append(menu);
    };
    const playback = new VoiceRead.Playback(VoicePage.turns().at(-1));
    try { await playback.activate(new AbortController().signal); }
    finally { playback.dispose(); }
    return calls;
  });
  assert.deepEqual(clicks, ['Read aloud']);
});

test('unavailable Read Aloud leaves Copy and Share alone', async t => {
  const page = await fixture(t);
  const result = await page.evaluate(async () => {
    const actions = document.querySelector('[aria-label="Response actions"]');
    actions.innerHTML = '<button>Copy response</button><button>Share</button>';
    let clicked = false;
    actions.onclick = () => { clicked = true; };
    const playback = new VoiceRead.Playback(VoicePage.turns().at(-1));
    try { await playback.activate(new AbortController().signal); }
    catch (error) { return { message: error.message, clicked }; }
    finally { playback.dispose(); }
  });
  assert.match(result.message, /no visible Read Aloud/);
  assert.equal(result.clicked, false);
});

test('a persistent Read Aloud action cannot confirm the disappearance of a separate player', async t => {
  const page = await fixture(t);
  const result = await page.evaluate(async () => {
    const read = document.querySelector('[aria-label="Response actions"] button');
    read.onclick = () => {
      document.body.insertAdjacentHTML('beforeend', '<div aria-label="Read aloud player"><button>Pause</button></div>');
    };
    const playback = new VoiceRead.Playback(VoicePage.turns().at(-1));
    try {
      await playback.activate(new AbortController().signal);
      document.querySelector('[aria-label="Read aloud player"]').remove();
      return { started: playback.started, complete: playback.sample().returnedToIdle };
    } finally { playback.dispose(); }
  });
  assert.deepEqual(result, { started: true, complete: false });
});

test('a native pressed toggle returning to idle is a completion signal', async t => {
  const page = await fixture(t);
  const result = await page.evaluate(async () => {
    const read = document.querySelector('[aria-label="Response actions"] button');
    read.setAttribute('aria-pressed', 'false');
    read.onclick = () => read.setAttribute('aria-pressed', 'true');
    const playback = new VoiceRead.Playback(VoicePage.turns().at(-1));
    try {
      await playback.activate(new AbortController().signal);
      read.setAttribute('aria-pressed', 'false');
      return { started: playback.started, complete: playback.sample().returnedToIdle };
    } finally { playback.dispose(); }
  });
  assert.deepEqual(result, { started: true, complete: true });
});

test('interrupt verifies a menu-only player after the stop action closes its menu', async t => {
  const page = await fixture(t);
  const stopped = await page.evaluate(async () => {
    let playing = false;
    const area = document.querySelector('[aria-label="Response actions"]');
    area.innerHTML = '<button aria-label="More actions" aria-controls="player-menu">…</button>';
    area.firstChild.onclick = () => {
      const menu = document.createElement('div');
      menu.id = 'player-menu';
      menu.setAttribute('role', 'menu');
      const item = document.createElement('button');
      item.setAttribute('role', 'menuitem');
      item.textContent = playing ? 'Stop reading aloud' : 'Read aloud';
      item.onclick = () => { playing = !playing; menu.remove(); };
      menu.onkeydown = e => { if (e.key === 'Escape') menu.remove(); };
      menu.append(item);
      document.body.append(menu);
    };
    const playback = new VoiceRead.Playback(VoicePage.turns().at(-1));
    const controller = new AbortController();
    try {
      await playback.activate(controller.signal);
      await playback.waitForEnd(controller.signal, () => controller.abort(), () => false).catch(err => {
        if (err.name !== 'AbortError') throw err;
      });
      return await playback.stop(AbortSignal.timeout(4000)) && !playing;
    } finally { playback.dispose(); }
  });
  assert.equal(stopped, true);
});

test('an upload launcher is distinct from a pending attachment', async t => {
  const page = await fixture(t);
  const result = await page.evaluate(() => {
    const form = VoicePage.composer();
    form.insertAdjacentHTML('beforeend', '<button data-testid="composer-attachment-button">Add files</button>');
    const empty = VoicePage.hasAttachment(form);
    form.insertAdjacentHTML('beforeend', '<button aria-label="Remove file example.txt">×</button>');
    return { empty, attached: VoicePage.hasAttachment(form) };
  });
  assert.deepEqual(result, { empty: false, attached: true });
});

test('a desktop turn with an attribution heading and a sibling speaker reads the new reply once', async t => {
  const page = await fixture(t);
  const result = await page.evaluate(async () => {
    const before = VoicePage.baseline();
    document.querySelector('form').insertAdjacentHTML('beforebegin', `
      <section data-testid="conversation-turn-3"><h5 class="sr-only">You said:</h5>
        <div data-message-content>Voice check</div></section>
      <section data-turn-id="new-answer" style="display: contents"><h6 class="sr-only">ChatGPT said:</h6>
        <div class="markdown"><p>A short answer.</p></div>
        <div role="group" aria-label="Response actions" hidden><button>Copy</button></div>
        <div><button data-testid="voice-play-turn-action-button" aria-label="Play" title="Read aloud">▶</button></div>
      </section>`);
    const hits = [];
    document.addEventListener('click', e => hits.push(e.target.closest('section')?.dataset.turnId || 'other'));
    const signal = AbortSignal.timeout(3500);
    const reply = await VoicePage.nextReply(before, 'Voice check', signal, { timeout: 2400 });
    const playback = new VoiceRead.Playback(reply);
    try { await playback.activate(signal); } finally { playback.dispose(); }
    return hits;
  });
  assert.deepEqual(result, ['new-answer']);
});

test('a visible direct speaker wins over a partial toolbar and hidden busy state in the same answer', async t => {
  const page = await fixture(t);
  const result = await page.evaluate(async () => {
    const before = VoicePage.baseline();
    document.querySelector('ol').insertAdjacentHTML('beforeend', `
      <li id="question" data-message-role="user">Hello</li>
      <li id="answer" data-message-role="assistant">
        <aside hidden><span aria-busy="true">Thinking</span></aside><p>Hi.</p>
        <div role="group" aria-label="Response actions"><button>More actions</button></div>
        <button aria-label="Read aloud">Speaker</button>
      </li>`);
    const hits = [];
    document.addEventListener('click', e => hits.push(e.target.getAttribute('aria-label') || e.target.textContent));
    const signal = AbortSignal.timeout(3500);
    const reply = await VoicePage.nextReply(before, 'Hello', signal, { timeout: 2400 });
    const playback = new VoiceRead.Playback(reply);
    try { await playback.activate(signal); } finally { playback.dispose(); }
    return hits;
  });
  assert.deepEqual(result, ['Read aloud']);
});

test('an observed end of generation recognizes the answer while its toolbar is mounting', async t => {
  const page = await fixture(t);
  const result = await page.evaluate(async () => {
    const before = VoicePage.baseline();
    document.querySelector('ol').insertAdjacentHTML('beforeend', `
      <li id="u" data-message-role="user">Hello</li>
      <li id="a" data-message-role="assistant"><p>A short reply.</p></li>`);
    const stop = document.createElement('button');
    stop.setAttribute('aria-label', 'Stop generating');
    document.querySelector('form').append(stop);
    const signal = AbortSignal.timeout(4000);
    const pending = VoicePage.nextReply(before, 'Hello', signal, { timeout: 2400 });
    // A visible time label is added after the user message has already been matched.
    setTimeout(() => { document.querySelector('#u').insertAdjacentHTML('beforeend', '<span>just now</span>'); stop.remove(); }, 300);
    const reply = await pending;
    const playback = new VoiceRead.Playback(reply);
    const clicked = [];
    setTimeout(() => {
      const read = document.createElement('button');
      read.setAttribute('aria-label', 'Read response aloud');
      read.onclick = () => clicked.push('a');
      reply.root.append(read);
    }, 250);
    try { await playback.activate(signal); } finally { playback.dispose(); }
    return clicked;
  });
  assert.deepEqual(result, ['a']);
});

test('a late sibling speaker stays tied to its message when only message bodies have author markers', async t => {
  const page = await fixture(t);
  const hits = await page.evaluate(async () => {
    document.querySelector('ol').remove();
    const main = document.querySelector('main');
    main.insertAdjacentHTML('afterbegin', `
      <div><div data-message-author-role="assistant" data-message-id="previous">Old answer.</div>
        <button aria-label="Read aloud" id="old">Speaker</button></div>
      <div data-message-author-role="user">Hello</div>
      <div id="wrapper"><div data-message-author-role="assistant" data-message-id="current"><p>New answer.</p></div></div>`);
    const clicks = [];
    main.addEventListener('click', event => clicks.push(event.target.id));
    const playback = new VoiceRead.Playback(VoicePage.turns().at(-1));
    setTimeout(() => {
      document.querySelector('#wrapper').insertAdjacentHTML('beforeend', '<button aria-label="Read aloud" id="new">Speaker</button>');
    }, 250);
    try { await playback.activate(AbortSignal.timeout(2500)); } finally { playback.dispose(); }
    return clicks;
  });
  assert.deepEqual(hits, ['new']);
});

test('the reply watcher cannot switch to a later unrelated submission', async t => {
  const page = await fixture(t);
  const reason = await page.evaluate(async () => {
    const before = VoicePage.baseline();
    const entries = document.querySelector('ol');
    entries.insertAdjacentHTML('beforeend', '<li id="sent" data-message-role="user">Hello</li>');
    const pending = VoicePage.nextReply(before, 'Hello', AbortSignal.timeout(3000), { timeout: 2000 });
    entries.insertAdjacentHTML('beforeend', '<li id="other" data-message-role="user">Different question</li><li id="other-answer" data-message-role="assistant"><button>Read aloud</button></li>');
    try { await pending; return ''; } catch (error) { return error.message; }
  });
  assert.match(reason, /different message/);
});

test('an already playing reader is left alone when it becomes visible', async t => {
  const page = await fixture(t);
  const result = await page.evaluate(async () => {
    const button = document.querySelector('[aria-label="Response actions"] button');
    button.setAttribute('aria-pressed', 'true');
    let clicks = 0;
    button.onclick = () => { clicks++; };
    const playback = new VoiceRead.Playback(VoicePage.turns().at(-1));
    try { await playback.activate(AbortSignal.timeout(1500)); }
    catch (error) { return { reason: error.message, clicks }; }
    finally { playback.dispose(); }
  });
  assert.match(result.reason, /Playback already started/);
  assert.equal(result.clicks, 0);
});

test('an owned send can be acknowledged when the displayed user bubble differs from dictation', async t => {
  const page = await fixture(t);
  const result = await page.evaluate(async () => {
    const before = VoicePage.baseline();
    const list = document.querySelector('ol');
    list.insertAdjacentHTML('beforeend', '<li id="u" data-message-role="user">You · “Hello!” · just now</li>');
    const stop = document.createElement('button');
    stop.setAttribute('aria-label', 'Stop generating');
    document.querySelector('form').append(stop);
    const work = VoicePage.nextReply(before, 'Hello', AbortSignal.timeout(3000), { timeout: 2200, wasSent: () => true });
    setTimeout(() => {
      stop.remove();
      list.insertAdjacentHTML('beforeend', '<li id="new" data-message-role="assistant"><button>Read aloud</button></li>');
    }, 350);
    return (await work).key;
  });
  assert.equal(result, 'new');
});

test('a fast completed answer with a new native speaker can confirm Send without a marked user bubble', async t => {
  const page = await fixture(t);
  const result = await page.evaluate(async () => {
    document.querySelector('textarea').value = 'Hello';
    const before = VoicePage.baseline();
    document.querySelector('textarea').value = '';
    const list = document.querySelector('ol');
    list.insertAdjacentHTML('beforeend', '<li>Displayed prompt</li><li id="new"><div aria-label="Response actions"><button aria-label="Read aloud">Speaker</button></div></li>');
    const work = await VoicePage.nextReply(before, 'Hello', AbortSignal.timeout(3000), { timeout: 2200, wasSent: () => true });
    const clicks = [];
    document.addEventListener('click', event => clicks.push(event.target.closest('li')?.id));
    const playback = new VoiceRead.Playback(work);
    try { await playback.activate(AbortSignal.timeout(1000)); } finally { playback.dispose(); }
    return clicks;
  });
  assert.deepEqual(result, ['new']);
});

test('a cleared draft keeps waiting past the original timeout through a slow reply', async t => {
  const page = await fixture(t);
  await page.clock.install();
  await page.evaluate(() => {
    const composer = document.querySelector('textarea');
    composer.value = 'Hello';
    const before = VoicePage.baseline();
    composer.value = '';
    window.steps = [];
    window.pendingReply = VoicePage.nextReply(before, 'Hello', new AbortController().signal, {
      timeout: 60000, wasSent: () => true,
      onAccepted: () => steps.push('accepted'),
    }).then(reply => reply.key, error => error.message);
  });
  await page.clock.runFor(30000);
  assert.deepEqual(await page.evaluate(() => steps), ['accepted']);
  await page.evaluate(() => {
    const form = document.querySelector('form');
    form.insertAdjacentHTML('beforebegin', '<div>A new answer</div><div><button id="reader" aria-label="Read aloud">Speaker</button></div>');
  });
  await page.clock.runFor(1000);
  assert.equal(await page.evaluate(() => pendingReply), 'reader');
});

test('a fresh reply can follow the previous row when its speaker and the editor are unmounted', async t => {
  const page = await fixture(t);
  const reader = await page.evaluate(async () => {
    document.querySelector('textarea').value = 'Hello';
    const before = VoicePage.baseline();
    document.querySelector('form').remove();
    const old = document.querySelector('#first-answer');
    old.removeAttribute('data-message-role');
    old.textContent = 'The older reply still occupies this row';
    document.querySelector('main').insertAdjacentHTML('beforeend',
      '<div>New reply</div><div aria-label="Response actions"><button id="new-speaker" aria-label="Read aloud">Speaker</button></div>');
    const reply = await VoicePage.nextReply(before, 'Hello', AbortSignal.timeout(2500), { timeout: 1800, wasSent: () => true });
    return VoicePage.read(VoicePage.actions(reply)).id;
  });
  assert.equal(reader, 'new-speaker');
});

for (const variant of ['no Send', 'draft retained', 'existing speaker moved', 'history remounted', 'two new user turns']) {
  test('an unmarked submission cannot start playback with ' + variant, async t => {
    const page = await fixture(t);
    const result = await page.evaluate(async variant => {
      const box = document.querySelector('textarea');
      box.value = 'Hello';
      const list = document.querySelector('ol');
      list.insertAdjacentHTML('afterend', '<div hidden><button id="previous-reader" aria-label="Read aloud">Speaker</button></div>');
      const before = VoicePage.baseline();
      if (variant !== 'draft retained') box.value = '';
      if (variant === 'history remounted') {
        const old = document.getElementById('first-answer');
        old.replaceWith(old.cloneNode(true));
      } else {
        if (variant === 'two new user turns') {
          list.insertAdjacentHTML('beforeend', '<li data-message-role="user">Different one</li><li data-message-role="user">Different two</li>');
        }
        list.insertAdjacentHTML('beforeend', '<li data-message-role="assistant" id="answer"></li>');
        const answer = document.querySelector('#answer');
        if (variant === 'existing speaker moved') answer.append(document.querySelector('#previous-reader'));
        else answer.insertAdjacentHTML('beforeend', '<button aria-label="Read aloud">Speaker</button>');
      }
      try {
        const reply = await VoicePage.nextReply(before, 'Hello', AbortSignal.timeout(2000), {
          timeout: 1000, wasSent: () => variant !== 'no Send',
        });
        return reply.key;
      } catch (error) { return error.message; }
    }, variant);
    assert.match(result, /Couldn’t identify the finished reply/);
  });
}

test('an empty old form cannot hide the only active native recorder', async t => {
  const page = await fixture(t);
  const result = await page.evaluate(() => {
    const previous = document.querySelector('form');
    previous.replaceChildren();
    previous.insertAdjacentHTML('afterend', '<form id="recording"><button>Cancel</button><button>Done</button></form>');
    const form = VoicePage.composer(previous);
    const rec = VoicePage.recording(form);
    return [form.id, rec?.cancel.textContent, rec?.finish.textContent];
  });
  assert.deepEqual(result, ['recording', 'Cancel', 'Done']);
});

test('a player error before play pauses without waiting for a stuck Stop button', async t => {
  const page = await fixture(t);
  const reason = await page.evaluate(async () => {
    const read = document.querySelector('#first-answer button');
    read.onclick = () => {
      read.textContent = 'Stop reading aloud';
      const audio = document.createElement('audio');
      read.parentElement.append(audio);
      audio.dispatchEvent(new Event('error'));
    };
    const playback = new VoiceRead.Playback(VoicePage.turns().at(-1));
    const signal = AbortSignal.timeout(2500);
    try {
      await playback.activate(signal);
      await playback.waitForEnd(signal, () => {}, () => false);
    } catch (error) { return error.message; }
    finally { playback.dispose(); }
  });
  assert.match(reason, /Read Aloud encountered an audio error/);
});

test('a brief Stop-generating redraw with a pre-existing speaker is not a finished reply', async t => {
  const page = await fixture(t);
  const result = await page.evaluate(async () => {
    const before = VoicePage.baseline();
    document.querySelector('ol').insertAdjacentHTML('beforeend',
      '<li id="u" data-message-role="user">Hello</li>' +
      '<li id="a" data-message-role="assistant"><p>Partial</p><button>Read aloud</button></li>');
    const stop = document.createElement('button');
    stop.setAttribute('aria-label', 'Stop generating');
    const form = document.querySelector('form');
    form.append(stop);
    const signal = AbortSignal.timeout(3500);
    const pending = VoicePage.nextReply(before, 'Hello', signal, { wasSent: () => true });
    stop.remove();
    setTimeout(() => form.append(stop), 250);
    setTimeout(() => {
      document.querySelector('#a p').textContent = 'Complete';
      stop.remove();
    }, 550);
    const reply = await pending;
    return reply.root.querySelector('p').textContent;
  });
  assert.equal(result, 'Complete');
});

test('a fresh speaker cannot authorize playback while the reply is still changing', async t => {
  const page = await fixture(t);
  const result = await page.evaluate(async () => {
    const before = VoicePage.baseline();
    document.querySelector('ol').insertAdjacentHTML('beforeend',
      '<li id="u" data-message-role="user">Hello</li>' +
      '<li id="a" data-message-role="assistant"><p>First</p></li>');
    const stop = document.createElement('button');
    stop.setAttribute('aria-label', 'Stop generating');
    const form = document.querySelector('form');
    form.append(stop);
    const body = document.querySelector('#a p');
    const pending = VoicePage.nextReply(before, 'Hello', AbortSignal.timeout(3000), { wasSent: () => true });
    stop.remove();
    body.insertAdjacentHTML('afterend', '<button>Read aloud</button>');
    setTimeout(() => { body.textContent = 'Still streaming'; }, 90);
    setTimeout(() => { body.textContent = 'Not done'; }, 190);
    setTimeout(() => { body.textContent = 'Complete'; }, 285);
    return (await pending).root.querySelector('p').textContent;
  });
  assert.equal(result, 'Complete');
});

test('a reply that changes while its menu is loading cannot start an old reader', async t => {
  const page = await fixture(t);
  const result = await page.evaluate(async () => {
    const actions = document.querySelector('#first-answer [role="group"]');
    actions.innerHTML = '<button aria-label="More actions" aria-controls="commands">…</button>';
    let clicked = false;
    actions.firstChild.onclick = () => {
      const menu = document.createElement('div');
      menu.id = 'commands';
      menu.setAttribute('role', 'menu');
      document.body.append(menu);
      setTimeout(() => {
        document.querySelector('ol').insertAdjacentHTML('beforeend', '<li data-message-role="user">Another request</li>');
        menu.innerHTML = '<button role="menuitem">Read aloud</button>';
        menu.onclick = () => { clicked = true; };
      }, 80);
    };
    const playback = new VoiceRead.Playback(VoicePage.turns().at(-1));
    try { await playback.activate(AbortSignal.timeout(3000)); }
    catch (error) { return { message: error.message, clicked }; }
    finally { playback.dispose(); }
  });
  assert.equal(result.clicked, false);
  assert.match(result.message, /conversation changed/);
});

for (const mode of ['stalled', 'stuck Stop control', 'slow but progressing']) {
  test('owned player monitoring handles ' + mode + ' without another click', async t => {
    const page = await fixture(t);
    const outcome = await page.evaluate(async mode => {
      let now = 1;
      performance.now = () => now;
      let clicks = 0;
      const read = document.querySelector('#first-answer button');
      read.onclick = () => clicks++;
      const playback = new VoiceRead.Playback(VoicePage.turns().at(-1));
      read.textContent = 'Stop reading aloud';
      const media = playback.media = new Audio();
      let position = 0, ended = mode === 'stuck Stop control';
      Object.defineProperties(media, {
        currentTime: { get: () => position }, ended: { get: () => ended }, paused: { get: () => ended },
      });
      const work = playback.waitForEnd(AbortSignal.timeout(1800), () => {}, () => false)
        .then(() => 'complete', e => e.message);
      // Simulate two long windows with and without position updates.
      for (let step = 1; step <= 2; step++) {
        now += 22000;
        if (mode === 'slow but progressing') position++;
        read.dataset.step = String(step);
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      if (mode === 'slow but progressing') {
        ended = true;
        read.textContent = 'Read aloud';
        media.dispatchEvent(new Event('ended'));
      }
      const result = await work;
      playback.dispose();
      return { result, clicks };
    }, mode);
    assert.equal(outcome.clicks, 0);
    if (mode === 'slow but progressing') assert.equal(outcome.result, 'complete');
    else assert.match(outcome.result, /playback.*stalled|Read Aloud.*stalled/i);
  });
}

test('an explicit failure after Send stops waiting and never retries the submission', async t => {
  const page = await fixture(t);
  const outcome = await page.evaluate(async () => {
    const editor = document.querySelector('textarea');
    editor.value = 'Request';
    const before = VoicePage.baseline();
    editor.value = '';
    let clicks = 0;
    document.addEventListener('click', () => clicks++);
    const work = VoicePage.nextReply(before, 'Request', AbortSignal.timeout(1700), { wasSent: () => true })
      .then(() => 'complete', e => e.message);
    editor.form.insertAdjacentHTML('beforeend', '<div role="alert">Failed to send message. Try again.</div>');
    return { result: await work, clicks };
  });
  assert.equal(outcome.clicks, 0);
  assert.match(outcome.result, /send.*failed|couldn.t send|send error/i);
});

test('a visible send error after an optimistic user bubble ends the wait without reading or retrying', async t => {
  const page = await fixture(t);
  const outcome = await page.evaluate(async () => {
    const editor = document.querySelector('textarea');
    editor.value = 'Request';
    const before = VoicePage.baseline();
    editor.value = '';
    document.querySelector('ol').insertAdjacentHTML('beforeend', '<li data-message-role="user">Request</li>');
    let clicks = 0, matched = false;
    document.addEventListener('click', () => clicks++);
    const work = VoicePage.nextReply(before, 'Request', AbortSignal.timeout(2000), {
      wasSent: () => true, onUser: () => { matched = true; },
    }).then(() => 'complete', e => e.message);
    editor.form.insertAdjacentHTML('beforeend', '<div role="alert">Message failed to send. <button>Retry</button></div>');
    return { result: await work, clicks, matched };
  });
  assert.equal(outcome.matched, true);
  assert.equal(outcome.clicks, 0);
  assert.match(outcome.result, /send.*failed|couldn.t send|send error/i);
});

test('a form for editing a prior message cannot become the replacement recorder', async t => {
  const page = await fixture(t);
  const result = await page.evaluate(() => {
    const previous = document.querySelector('main > form');
    previous.replaceChildren();
    const oldMessage = document.querySelector('#first-user');
    oldMessage.insertAdjacentHTML('beforeend',
      '<form id="edit"><textarea>Earlier draft</textarea><button>Cancel</button><button>Done</button></form>');
    const first = VoicePage.composer(previous);
    previous.insertAdjacentHTML('afterend',
      '<form id="actual"><button>Cancel dictation</button><button>Submit dictation</button></form>');
    const second = VoicePage.composer(previous);
    return [VoicePage.recording(first)?.finish.textContent ?? null, second?.id];
  });
  assert.deepEqual(result, [null, 'actual']);
});
