const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../extension/audio-guard.js'), 'utf8');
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
  vm.runInNewContext(source, { chrome });
  return { check, update, queries, messages };
}

test('the speaker check includes a second ChatGPT tab and scopes its query to ChatGPT', async () => {
  const { check, queries } = worker();
  const answer = await new Promise(resolve => {
    const asyncResponse = check({ type: 'svc-audio-check' }, { tab: { id: 11 }, url: 'https://chatgpt.com/' }, resolve);
    assert.equal(asyncResponse, true);
  });
  assert.equal(answer.audible, true);
  assert.deepEqual(queries, ['https://chatgpt.com/*']);
});

test('audio changes notify ChatGPT tabs and unrelated tabs do not trigger a query', async () => {
  const { update, messages, queries } = worker();
  update(19, { audible: true }, { url: 'https://example.org/' });
  assert.equal(queries.length, 0);
  update(16, { audible: true }, { url: 'https://chatgpt.com/c/fixture' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(messages, [{ id: 11, audible: true }, { id: 16, audible: true }]);
});
