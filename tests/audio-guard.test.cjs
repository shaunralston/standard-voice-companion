const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const extension = process.env.SVC_EXTENSION_DIR || path.join(__dirname, '../extension');
const source = fs.readFileSync(path.join(extension, 'audio-guard.js'), 'utf8');
function worker() {
  let check;
  let update;
  const messages = [];
  const queries = [];
  const tabs = [{ id: 11, audible: false }, { id: 16, audible: true }];
  const chrome = {
    runtime: { onMessage: { addListener(fn) { check = fn; } } },
    tabs: {
      onUpdated: { addListener(fn) { update = fn; } },
      async query(query) {
        queries.push(query.url);
        return query.audible ? tabs.filter(t => t.audible) : tabs;
      },
      async sendMessage(id, message) { messages.push({ id, audible: message.audible }); },
    },
  };
  vm.runInNewContext(source, { chrome, setTimeout });
  return { check, update, queries, messages };
}

test('the speaker check includes a second ChatGPT tab and scopes its query to ChatGPT', async () => {
  const { check, queries } = worker();
  const answer = await new Promise(resolve => {
    const asyncResponse = check({ type: 'svc-audio-check' }, { tab: { id: 11 }, url: 'https://chatgpt.com/' }, resolve);
    assert.equal(asyncResponse, true);
  });
  assert.equal(answer.audible, true);
  assert.equal(answer.onlyHere, false);
  assert.deepEqual(queries, ['https://chatgpt.com/*']);
  const own = await new Promise(resolve => check({ type: 'svc-audio-check' },
    { tab: { id: 16 }, url: 'https://chatgpt.com/' }, resolve));
  assert.deepEqual({ ...own }, { audible: true, onlyHere: true });
});

test('a bounded hidden-tab reminder carries no audio decision and cannot start a tab query', async () => {
  const { check, queries } = worker();
  const sender = { tab: { id: 11 }, url: 'https://chatgpt.com/c/fixture' };
  const message = { type: 'svc-wake', ms: 5 };
  for (const ms of [-1, 0, 1.5, 1001, '500', null]) {
    assert.equal(check({ ...message, ms }, sender, assert.fail), undefined);
  }
  assert.equal(check(message, { ...sender, url: 'https://example.org/' }, assert.fail), undefined);
  assert.equal(check(message, { url: sender.url }, assert.fail), undefined);
  const reply = await new Promise(resolve => assert.equal(check(message, sender, resolve), true));
  assert.deepEqual({ ...reply }, { elapsed: true });
  assert.deepEqual(queries, []);
});

test('audio changes notify ChatGPT tabs and unrelated tabs do not trigger a query', async () => {
  const { update, messages, queries } = worker();
  update(19, { audible: true }, { url: 'https://example.org/' });
  assert.equal(queries.length, 0);
  update(16, { audible: true }, { url: 'https://chatgpt.com/c/fixture' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(messages, [{ id: 11, audible: true }, { id: 16, audible: true }]);
});
