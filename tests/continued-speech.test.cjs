// This case needs its own fake device and a controllable message response.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { open, button, stats, useInput } = require('./fixture.cjs');

useInput(6.5, t => t >= .55 && t < 1.4 || t >= 2.95 && t < 3.5);

for (const blockWorklet of [false, true]) {
  test('speech during a delayed endpoint check is retained with the ' +
      (blockWorklet ? 'fallback' : 'worklet'), async t => {
    const { page, panel } = await open(t, { blockWorklet, timing: true });
    await button(panel, 'Start').click();
    await panel.getByText('Listening', { exact: true }).waitFor({ timeout: 8000 });
    await page.evaluate(() => document.documentElement.setAttribute('data-delay-once', ''));
    await page.waitForFunction(() => window.stats.finishes, undefined, { timeout: 8000 });
    await button(panel, 'Stop').click();
    await button(panel, 'Start').waitFor({ timeout: 4000 });
    assert.equal(await page.locator('html').getAttribute('data-delayed'), 'yes');
    assert.equal(await page.locator('html').getAttribute('data-meter-path'), blockWorklet ? 'fallback' : 'worklet');
    assert.equal(await page.locator('html').getAttribute('data-meter-live'), '0');
    const result = await stats(page);
    const time = name => result.timings.find(row => row.event === name).ms;
    const elapsed = Math.round(time('transcribe') - time('listen'));
    t.diagnostic('Native dictation duration ' + elapsed + ' ms');
    // The first candidate is near 2.6 s. The delayed check returns at
    // 3.65 s, but the second word needs silence until approximately 4.7 s.
    assert.ok(elapsed >= 4300 && elapsed < 5800, String(elapsed));
    assert.equal(result.finishes, 1);
    assert.equal(result.sends, 0);
  });
}
