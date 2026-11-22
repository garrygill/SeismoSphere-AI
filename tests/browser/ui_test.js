// Browser smoke test for the Feura UI (Playwright + Chromium).
//
// 1. Create an empty data folder with a config.toml that selects the scripted
//    "mock" provider and points options.script at tests/browser/demo_script.json
//    (see the README section "What was tested").
// 2. Start the server:  python -m feura serve --home <folder> --no-browser
// 3. Run:  node tests/browser/ui_test.js "<launch link>" <docs folder> <screenshot folder> <workspace folder>
//    where <docs folder> contains pump-manual.md with a line about the "Kestrel pump warranty".
const { chromium } = require('playwright');
const fs = require('fs');
const [url, docs, shots, ws] = process.argv.slice(2);
const log = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`); if (!ok) process.exitCode = 1; };
(async () => {
  const browser = await chromium.launch();
  const anon = await (await browser.newContext()).newPage();
  const r = await anon.goto(new URL(url).origin + '/');
  log(r.status() === 401 && (await anon.content()).includes('launch link'), 'page without session key is refused (401)');

  const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const problems = [];
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push(String(e)));
  const failed = [];
  page.on('response', (resp) => { if (resp.status() >= 400) failed.push(`${resp.status()} ${new URL(resp.url()).pathname}`); });
  await page.goto(url);
  await page.waitForSelector('.welcome');
  log(!page.url().includes('k='), 'launch link sets the session and redirects to a clean URL');
  log((await page.textContent('#barState')).includes('ready'), 'status bar shows the model state: ' + (await page.textContent('#barState')));

  // 1. task with an approval-gated command
  await page.fill('#input', 'Write a small greeting script and run it');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.hold');
  const rows = await page.$$eval('.action', (els) => els.map((e) => [e.querySelector('.tool-name').textContent, e.dataset.status]));
  log(JSON.stringify(rows) === JSON.stringify([['update_tasks', 'ok'], ['list_dir', 'ok'], ['write_file', 'ok'], ['run_command', 'waiting']]), 'ledger shows real statuses while waiting: ' + JSON.stringify(rows));
  log((await page.textContent('.hold')).includes('run a program') && (await page.textContent('.hold pre')).includes('python3 greet.py'), 'approval card explains the action and shows the exact command');
  log(await page.isVisible('#stop') && !(await page.isVisible('#send')), 'stop button replaces send while working');
  log((await page.$$eval('#tasks li', (l) => l.map((x) => x.dataset.status))).join() === 'in_progress,pending,pending', 'task list is live');
  await page.screenshot({ path: `${shots}/1-approval.png` });
  await page.click('.hold button.primary');
  await page.waitForSelector('#send:visible', { timeout: 20000 });
  const final = await page.$$eval('.action', (els) => els.map((e) => e.dataset.status));
  log(final.every((s) => s === 'ok') && final.length === 5, 'all actions finished ok after approval: ' + final.join());
  await page.click('.action >> nth=3');
  const out = await page.textContent('.action >> nth=3');
  log(out.includes('Hello, Feura!') && out.includes('you approved this'), 'expanded action shows the real command output and the approval');
  log(fs.existsSync(`${ws}/greet.py`), 'greet.py really exists in the workspace');
  log((await page.$$eval('#tasks li', (l) => l.map((x) => x.dataset.status))).every((s) => s === 'done'), 'tasks all done');
  log(await page.$('.msg-assistant pre code') !== null && await page.$('.msg-assistant strong') !== null, 'markdown rendered (code block, bold)');
  log(await page.$('.run-end button') !== null, 'undo button offered for the file change');
  await page.screenshot({ path: `${shots}/2-done.png` });

  // 2. cancellation
  await page.fill('#input', 'Give me a long answer');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.streaming');
  await page.waitForTimeout(700);
  await page.click('#stop');
  await page.waitForSelector('#send:visible', { timeout: 15000 });
  await page.waitForFunction(() => [...document.querySelectorAll('.run-end')].some((e) => e.textContent.includes('You stopped this request')), null, { timeout: 15000 });
  log(true, 'stopped request is reported as stopped');
  const texts = await page.$$eval('.msg-assistant', (els) => els.map((e) => e.textContent));
  const partial = texts[texts.length - 1];
  log(partial.includes('deliberately long') && partial.length < 380, `partial answer kept (${partial.length} chars)`);

  // 3. documents
  await page.click('#navDocuments');
  await page.fill('#importPath', docs);
  await page.click('#importForm button');
  await page.waitForSelector('.item[data-status=ready]', { timeout: 15000 });
  log((await page.textContent('#importList')).includes('1 file(s), 1 passage(s)'), 'import shows real counts');
  log((await page.textContent('#embedState')).includes('keyword search is used'), 'page states that only keyword search is active');
  await page.fill('#searchQuery', 'pump warranty');
  await page.click('#searchForm button');
  await page.waitForSelector('#searchResults .cite');
  log((await page.textContent('#searchResults .cite')).includes('pump-manual.md, lines 1-3'), 'search shows a source reference');
  await page.fill('#importPath', '/no/such/folder');
  page.once('dialog', (d) => { log(d.message().includes('path not found'), 'failed import is reported: ' + d.message()); d.accept(); });
  await page.click('#importForm button');
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${shots}/3-documents.png` });

  // 4. retrieval answer with citation, then a denied action
  await page.click('#chatList .open');
  await page.waitForSelector('.msg-user');
  await page.fill('#input', 'How long is the pump warranty?');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.msg-assistant .cite', { timeout: 15000 });
  await page.waitForSelector('#send:visible');
  log((await page.textContent('.msg-assistant .cite')).includes('pump-manual.md'), 'answer carries a highlighted source reference');
  await page.fill('#input', 'Please remove greet.py');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.hold');
  log((await page.$$('.hold button')).length === 2, 'destructive action offers only approve-once and deny');
  await page.click('.hold .deny');
  await page.waitForSelector('#send:visible', { timeout: 15000 });
  await page.waitForSelector('.action[data-status=denied]');
  log(fs.existsSync(`${ws}/greet.py`), 'denied action left the file in place');

  // 5. activity log, persistence after reload, undo
  await page.click('#navActivity');
  await page.waitForSelector('#activityTable tr td');
  const logText = await page.textContent('#activityTable');
  log(logText.includes('you denied this') && logText.includes('you approved this') && logText.includes('ran without asking'), 'activity log lists decisions');
  await page.screenshot({ path: `${shots}/4-activity.png` });
  await page.reload();
  await page.waitForSelector('.action');
  const after = await page.$$eval('.action', (els) => els.map((e) => e.dataset.status));
  log(after.length === 7 && after.filter((s) => s === 'denied').length === 1, 'history with tool activity survives a reload: ' + after.join());
  await page.click('.run-end button');
  await page.waitForFunction(() => [...document.querySelectorAll('.run-end span')].some((e) => e.textContent.includes('Undid')));
  log(!fs.existsSync(`${ws}/greet.py`), 'undo reverted the file the assistant created');

  // 6. narrow screen
  await page.setViewportSize({ width: 390, height: 800 });
  await page.waitForTimeout(200);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  log(!overflow, 'no horizontal overflow at phone width');
  await page.screenshot({ path: `${shots}/5-mobile.png` });
  // The deliberately failed import above is the only request allowed to fail.
  const unexpected = failed.filter((f) => f !== '404 /api/knowledge/import');
  const real = problems.filter((p) => !p.includes('Failed to load resource'));
  log(real.length === 0 && unexpected.length === 0, 'no script/CSP errors and no unexpected failed requests' + (real.length || unexpected.length ? ': ' + real.concat(unexpected).slice(0, 4).join(' | ') : ` (failed requests: ${failed.join(', ')})`));
  await browser.close();
})().catch((e) => { console.log('FAIL script error: ' + e.message.split('\n').slice(0, 4).join(' / ')); process.exit(1); });
