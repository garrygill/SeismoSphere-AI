// Browser verification of the feura UI and its send-to-result sequence
// (Playwright + Chromium).
//
// 1. Create an empty data folder with a config.toml that selects the scripted
//    "mock" provider and points options.script at tests/browser/demo_script.json.
// 2. Start the server:  python -m feura serve --home <folder> --no-browser
// 3. Run:  node tests/browser/ui_test.js "<launch link>" "<path to Meeting notes.txt>" <screenshot folder>
const { chromium } = require('playwright');
const [url, notes, shots] = process.argv.slice(2);
let failures = 0;
const log = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`); if (!ok) failures += 1; };
const near = (a, b, tol = 1.5) => Math.abs(a - b) <= tol;

async function open(browser, options) {
  const context = await browser.newContext(options);
  await context.addInitScript(() => { try { window.localStorage.setItem('feura-theme', 'day'); } catch (_) { /* default */ } });
  const page = await context.newPage();
  const problems = [];
  page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('Failed to load resource')) problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push(String(e)));
  await page.goto(url);
  await page.waitForSelector('#field[contenteditable]');
  return { context, page, problems };
}

async function write(page, before, file, after) {
  await page.click('#field');
  if (before) await page.keyboard.type(before);
  if (file) {
    await page.setInputFiles('#fileInput', file);
    await page.waitForSelector('#field .chip');
  }
  if (after) await page.keyboard.type(after);
}

// Submit through the form (the same path Enter and the Send button use) and
// sample the flight: where the words start, where they are heading, mid-flight
// and where the real request line ends up.
async function submitAndMeasure(page) {
  return page.evaluate(async () => {
    const rect = (r) => ({ left: r.left, top: r.top, width: r.width, height: r.height });
    const field = document.getElementById('field');
    const start = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) {
          const re = /\S+/g; let m;
          while ((m = re.exec(child.nodeValue)) !== null) {
            const range = document.createRange(); range.setStart(child, m.index); range.setEnd(child, m.index + m[0].length);
            start.push(rect(range.getBoundingClientRect()));
          }
        } else if (child.classList && child.classList.contains('chip')) start.push(rect(child.getBoundingClientRect()));
        else walk(child);
      }
    };
    walk(field);
    const header = rect(document.querySelector('.top').getBoundingClientRect());
    const startLines = new Set(start.map((r) => Math.round(r.top))).size;
    const t0 = performance.now();
    document.getElementById('composer').requestSubmit();
    const holders = [...document.querySelectorAll('#flight .fly')];
    const at0 = holders.map((h) => rect(h.firstElementChild.getBoundingClientRect()));
    const timing = holders.length ? holders[0].getAnimations()[0].effect.getComputedTiming() : null;
    const translate = holders.map((h) => {
      const to = h.getAnimations()[0].effect.getKeyframes()[1].transform.match(/-?[\d.]+(?:e-?\d+)?/g).map(Number);
      return { dx: to[0], dy: to[1] };
    });
    const state = {
      caretGone: field.getAttribute('contenteditable') === 'false',
      pressedCopy: Boolean(document.querySelector('#flight .ghost-out .send.pressed')) || document.getElementById('send').classList.contains('pressed'),
      sendDisabled: document.getElementById('send').disabled,
      chipInFlight: document.querySelectorAll('#flight .fly .chip').length,
      hiddenTargets: document.querySelectorAll('.turn:last-child .request .in-flight').length,
    };
    await new Promise((r) => setTimeout(r, 100));
    const mid = holders.map((h) => (h.firstElementChild ? rect(h.firstElementChild.getBoundingClientRect()) : null));
    await new Promise((r) => setTimeout(r, 190));
    const request = document.querySelector('.turn:last-child .request');
    const landed = [...request.querySelectorAll(':scope > .w, :scope > .chip')].map((n) => rect(n.getBoundingClientRect()));
    return {
      start, at0, translate, mid, landed, header, startLines,
      headerAfter: rect(document.querySelector('.top').getBoundingClientRect()),
      duration: timing && timing.duration, easing: timing && timing.easing, state,
      leftovers: document.querySelectorAll('#flight .fly').length,
      stillHidden: request.querySelectorAll('.in-flight').length,
      endLines: new Set(landed.map((r) => Math.round(r.top))).size,
      label: document.querySelector('.turn:last-child .label').textContent,
      labelTop: document.querySelector('.turn:last-child .label').getBoundingClientRect().top,
      requestText: request.textContent, elapsed: performance.now() - t0,
      order: [...request.childNodes].filter((n) => n.nodeType === 1).map((n) => (n.classList.contains('chip') ? 'chip' : 'w')).join(' '),
    };
  });
}

function checkFlight(name, m, expect) {
  log(m.start.length === m.at0.length && m.at0.length === m.landed.length && m.at0.length === expect.count,
    `${name}: every word${expect.chip ? ' and the chip' : ''} takes part in the flight (${m.at0.length} pieces)`);
  const startErr = Math.max(...m.at0.map((r, i) => Math.max(Math.abs(r.left - m.start[i].left), Math.abs(r.top - m.start[i].top))));
  log(startErr <= 1.5, `${name}: pieces start exactly where they sat in the composer (max offset ${startErr.toFixed(2)} px)`);
  const endErr = Math.max(...m.at0.map((r, i) => Math.max(Math.abs(r.left + m.translate[i].dx - m.landed[i].left), Math.abs(r.top + m.translate[i].dy - m.landed[i].top))));
  log(endErr <= 1.5, `${name}: pieces land exactly on the real "Your request" line (max offset ${endErr.toFixed(2)} px)`);
  const moving = m.mid.filter((r, i) => r && (Math.abs(r.top - m.at0[i].top) > 0.5 || Math.abs(r.left - m.at0[i].left) > 0.5)).length;
  log(moving > 0 && m.mid.every((r, i) => r && r.top >= Math.min(m.at0[i].top, m.landed[i].top) - 1 && r.top <= Math.max(m.at0[i].top, m.landed[i].top) + 1),
    `${name}: mid-flight the pieces are between start and destination (no overshoot)`);
  log(m.duration === 220 && /cubic-bezier\(0\.22, 0\.61, 0\.36, 1\)/.test(m.easing), `${name}: 220 ms with ease-out (${m.duration} ms, ${m.easing})`);
  log(m.at0.every((r, i) => near(r.width, m.landed[i].width, 1) && near(r.height, m.landed[i].height, 1)), `${name}: nothing is scaled in flight`);
  log(near(m.header.top, m.headerAfter.top, 0.5) && near(m.header.left, m.headerAfter.left, 0.5), `${name}: the header does not move`);
  log(m.state.caretGone && m.state.pressedCopy && m.state.sendDisabled, `${name}: on submit the caret is removed and Send shows its pressed state`);
  log(m.leftovers === 0 && m.stillHidden === 0 && m.label === 'Your request', `${name}: after landing only the real request line remains, under "Your request"`);
  if (expect.chip) log(m.state.chipInFlight === 1 && expect.order.test(m.order), `${name}: the file chip travels inside the sentence (${m.order.replace(/w/g, '·')})`);
  if (expect.wrapped) log(m.startLines > 1 && m.endLines > 1, `${name}: the sentence wraps (${m.startLines} lines in the composer, ${m.endLines} at its destination)`);
}

const WRAPPED_BEFORE = "Please take the notes from this morning's planning meeting in ";
const WRAPPED_AFTER = 'and turn them into a short checklist that I can share with the whole team before Friday.';

async function desktop(browser) {
  const { page, problems } = await open(browser, { viewport: { width: 1360, height: 900 }, deviceScaleFactor: 2 });
  const posts = [];
  page.on('request', (r) => { if (r.method() === 'POST' && /\/messages$/.test(r.url())) posts.push(r.url()); });

  // ---- home matches the mockup's structure
  log(await page.textContent('#homeTitle') === 'Talk to Feura' && await page.textContent('.wordmark') === 'feura', 'home: wordmark, title and writing line are present');
  const fonts = await page.evaluate(async () => { await document.fonts.ready; return [document.fonts.check('600 40px Newsreader'), document.fonts.check('400 16px Inter')]; });
  log(fonts[0] && fonts[1], 'bundled Newsreader and Inter fonts load from the app itself');
  await page.screenshot({ path: `${shots}/home-empty.png` });

  // ---- 1. short request, slow-ish reply
  await write(page, 'Say hello', null, null);
  let m = await submitAndMeasure(page);
  checkFlight('short request', m, { count: 2 });
  await page.waitForSelector('.block');
  log((await page.textContent('.block')).includes('Hello!') && await page.isVisible('.speaker'), 'short request: the reply appears under a "Feura" label');
  log(await page.evaluate(() => getComputedStyle(document.querySelector('.block')).animationDuration) === '0.16s', 'the reply is revealed with a 160 ms fade');
  await page.waitForSelector('#chatSlot #composer:not([hidden])');
  log(await page.getAttribute('#field', 'data-placeholder') === 'Ask Feura to change or add something…', 'the follow-up writing line appears beneath the result');
  log(await page.evaluate(() => document.activeElement === document.getElementById('field')), 'keyboard focus returns to the follow-up line');

  // ---- duplicate submission: Enter twice and a click, one request
  posts.length = 0;
  await page.keyboard.type('Say hello again');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.evaluate(() => { const f = document.getElementById('composer'); f.requestSubmit(); f.requestSubmit(); });
  await page.waitForFunction(() => document.querySelectorAll('.turn').length === 2 && document.querySelectorAll('.block').length === 2);
  log(posts.length === 1 && await page.locator('.turn').count() === 2, `Enter, Enter and two more submits while pending send one request (${posts.length})`);
  await page.waitForSelector('#chatSlot #composer:not([hidden])');

  // ---- 2. wrapped request with an attachment, slow reply (reads the file)
  await page.click('#homeLink');
  await write(page, WRAPPED_BEFORE, notes, WRAPPED_AFTER);
  await page.screenshot({ path: `${shots}/home-typed.png` });
  m = await submitAndMeasure(page);
  checkFlight('wrapped request with attachment', m, { count: 28, chip: true, wrapped: true, order: /^(w )+chip( w)+$/ });
  await page.waitForSelector('.status:not([hidden])');
  await page.waitForFunction(() => /Reading meeting notes/.test(document.querySelector('.status .text').textContent));
  log(true, 'while the agent reads the attachment the status says "Reading meeting notes…"');
  log(await page.evaluate(() => document.querySelector('.status .ghost').classList.contains('blink')
    && getComputedStyle(document.querySelector('.status .eye')).animationIterationCount === '1'), 'the ghost beside the status blinks once');
  const announced = await page.waitForFunction(() => /Reading meeting notes/.test(document.getElementById('live').textContent), null, { timeout: 2000 }).then(() => true, () => false);
  log(announced && await page.getAttribute('#live', 'aria-live') === 'polite', 'the status change is announced in a polite live region, without moving focus');
  await page.screenshot({ path: `${shots}/reading.png` });
  await page.waitForSelector('.checklist');
  const together = await page.evaluate(() => {
    const block = document.querySelector('.block:last-child');
    return { title: block.querySelector('h2').textContent, rows: block.querySelectorAll('.check').length,
             count: block.querySelector('.count').textContent, anim: getComputedStyle(block).animationName };
  });
  log(together.title === 'Meeting checklist' && together.rows === 3 && together.count === '0 of 3 complete' && together.anim === 'appear',
    `the title and all ${together.rows} checkbox rows are revealed together in one block ("${together.count}")`);
  log(await page.locator('.steps summary').first().textContent() === '1 step', 'the file read is recorded as a step that can be opened');
  await page.waitForSelector('#chatSlot #composer:not([hidden])');
  await page.waitForTimeout(300);                       // let the 160 ms reveal finish before the picture
  await page.screenshot({ path: `${shots}/checklist.png` });

  // ---- checking an item
  const ticked = await page.evaluate(() => {
    const input = document.querySelectorAll('.check input')[1];
    input.click();
    return { count: document.querySelector('.count').textContent, transition: getComputedStyle(document.querySelector('.check .box path')).transitionDuration };
  });
  log(ticked.count === '1 of 3 complete' && ticked.transition === '0.12s', `ticking an item updates the count in the same frame ("${ticked.count}") and draws the check in 120 ms`);
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${shots}/checklist-ticked.png` });
  const convUrl = await page.evaluate(() => document.title);
  await page.reload();
  await page.waitForSelector('#field[contenteditable]');
  await page.click('#navHistory');
  await page.click('#historyList .row-action');
  await page.waitForSelector('.checklist');
  log(await page.textContent('.count') === '1 of 3 complete' && await page.locator('.request .chip').count() === 1,
    `after a reload the ticked item and the request with its chip are still there (${convUrl})`);

  // ---- follow-up through the same conversation
  await page.click('#field');
  await page.keyboard.type('Also add: book the room');
  m = await submitAndMeasure(page);
  checkFlight('follow-up request', m, { count: 5 });
  await page.waitForFunction(() => document.querySelectorAll('.checklist').length === 2);
  log(await page.locator('.turn').count() === 2 && (await page.locator('.count').last().textContent()) === '1 of 4 complete'
    && (await page.locator('.count').first().textContent()) === '1 of 3 complete' && await page.locator('.turn').first().locator('input:disabled').count() === 3,
    'the follow-up is a second turn: the revised list keeps the tick (1 of 4) and the earlier version stays visible, read-only');
  await page.waitForSelector('#chatSlot #composer:not([hidden])');

  // ---- 3. instant response: no loading line, nothing waits for the flight
  await page.click('#homeLink');
  await write(page, 'Give me an instant answer', null, null);
  const instant = await page.evaluate(async () => {
    let statusSeen = false;
    const observer = new MutationObserver(() => { const s = document.querySelector('.status'); if (s && !s.hidden) statusSeen = true; });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true });
    const t0 = performance.now();
    document.getElementById('composer').requestSubmit();
    let blockAt = null, flyingWhenBlockCame = null;
    while (performance.now() - t0 < 1500) {
      if (blockAt === null && document.querySelector('.block')) { blockAt = performance.now() - t0; flyingWhenBlockCame = document.querySelectorAll('#flight .fly').length; }
      await new Promise((r) => requestAnimationFrame(r));
    }
    observer.disconnect();
    return { statusSeen, blockAt, flyingWhenBlockCame, text: document.querySelector('.block').textContent };
  });
  log(!instant.statusSeen && instant.text.includes('straight away'), 'instant response: the loading message never appears');
  log(instant.blockAt !== null && instant.blockAt < 220 && instant.flyingWhenBlockCame > 0,
    `instant response: the reply is shown after ${Math.round(instant.blockAt)} ms, while the sentence is still in flight (not held back)`);

  // ---- 4. slow response: status after the flight, then Stop
  await page.click('#homeLink');
  await write(page, 'Take it slow please', null, null);
  const slow = await page.evaluate(async () => {
    const t0 = performance.now();
    document.getElementById('composer').requestSubmit();
    let shownAt = null;
    while (performance.now() - t0 < 1200 && shownAt === null) {
      const s = document.querySelector('.status');
      if (s && !s.hidden) shownAt = performance.now() - t0;
      await new Promise((r) => requestAnimationFrame(r));
    }
    return { shownAt, text: document.querySelector('.status .text').textContent, composerHidden: document.getElementById('composer').hidden };
  });
  log(slow.shownAt >= 280 && slow.shownAt < 450 && slow.text === 'Thinking…' && slow.composerHidden,
    `slow response: "${slow.text}" appears ${Math.round(slow.shownAt)} ms after sending, once the sentence has landed`);
  await page.waitForSelector('.block', { timeout: 6000 });
  log(await page.isHidden('.status') && (await page.textContent('.block')).includes('took a while'), 'slow response: the status line is replaced by the real reply');
  await page.waitForSelector('#chatSlot #composer:not([hidden])');
  await page.keyboard.type('And again, slow');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.status:not([hidden]) .stop');
  await page.click('.status:not([hidden]) .stop');
  await page.waitForSelector('.outcome.problem');
  log((await page.locator('.outcome.problem').last().textContent()).includes('You stopped this request'), 'Stop cancels a running request and says so');

  // ---- 5a. failed run: request preserved, Retry works without duplicating it
  await page.click('#homeLink');
  await write(page, 'This one is flaky', null, null);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.outcome.problem .retry');
  log((await page.textContent('.outcome')).includes('This request failed: the model runtime refused the connection')
    && (await page.textContent('.request')) === 'This one is flaky', 'failed request: the reason is shown and the request stays on screen');
  const alerted = await page.waitForFunction(() => /failed/.test(document.getElementById('alert').textContent), null, { timeout: 2000 }).then(() => true, () => false);
  log(alerted, 'the failure is announced to screen readers');
  await page.screenshot({ path: `${shots}/failed.png` });
  await page.click('.outcome .retry');
  await page.waitForSelector('.block');
  log((await page.textContent('.block')).includes('second attempt') && await page.locator('.turn').count() === 1 && await page.isHidden('.outcome'),
    'Retry runs the same request again: one request line, one answer, no error left');

  // ---- 5b. the request never reaches the server: text and attachment preserved, Retry sends it
  await page.click('#homeLink');
  await write(page, 'Turn ', notes, 'into a checklist.');
  await page.route('**/api/tasks', (route) => route.abort());          // a new request is created with one call
  await page.keyboard.press('Enter');
  await page.waitForSelector('.outcome.problem .retry');
  log((await page.textContent('.outcome .message')).startsWith('Your request was not sent')
    && await page.locator('.request .chip').count() === 1 && (await page.textContent('.request')).includes('into a checklist.'),
    'failed submission: the sentence and its attachment chip are preserved with a Retry button');
  await page.unroute('**/api/tasks');
  await page.click('.outcome .retry');
  await page.waitForSelector('.checklist', { timeout: 8000 });
  log(await page.locator('.turn').count() === 1 && await page.locator('.check').count() === 3, 'Retry sends the preserved request and the real result arrives');
  await page.waitForSelector('#chatSlot #composer:not([hidden])');

  // ---- approvals still gate actions in the new layout
  await page.click('#homeLink');
  await write(page, 'Please run the script', null, null);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.hold');
  log((await page.textContent('.hold')).includes('python3 greet.py') && (await page.textContent('.status .text')) === 'Waiting for your approval', 'an action that needs permission still stops at an approval card');
  await page.screenshot({ path: `${shots}/approval.png` });
  await page.click('.hold .send');
  await page.waitForSelector('.block');
  await page.waitForSelector('#chatSlot #composer:not([hidden])');
  log((await page.textContent('.steps summary')) === '2 steps' && (await page.textContent('.outcome')).includes('can be undone'), 'approved command ran; steps and undo are available');

  // ---- other screens
  await page.click('#navSettings');
  await page.waitForFunction(() => /Ready/.test(document.getElementById('modelState').textContent));
  await page.click('[data-view=activity]');
  await page.waitForSelector('#activityTable td');
  log((await page.textContent('#activityTable')).includes('you approved this'), 'settings, and the activity log behind it, show real state');
  await page.click('#homeLink');
  await page.waitForSelector('#recent:not([hidden]) li');
  log(await page.locator('#recentList li').count() === 3, '"Pick up where you left off" lists recent requests');
  await page.screenshot({ path: `${shots}/home.png` });
  log(problems.length === 0, 'desktop: no script or CSP errors' + (problems.length ? ': ' + problems.slice(0, 3).join(' | ') : ''));
  await page.context().close();
}

async function mobile(browser) {
  const { page, problems } = await open(browser, { viewport: { width: 390, height: 800 }, deviceScaleFactor: 2, hasTouch: true });
  await write(page, WRAPPED_BEFORE, notes, WRAPPED_AFTER);
  log(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), 'mobile: the composer with a wrapped sentence and chip fits the width');
  await page.screenshot({ path: `${shots}/mobile-typed.png` });
  const m = await submitAndMeasure(page);
  checkFlight('mobile wrapped request', m, { count: 28, chip: true, wrapped: true, order: /^(w )+chip( w)+$/ });
  await page.waitForSelector('.checklist', { timeout: 8000 });
  await page.waitForSelector('#chatSlot #composer:not([hidden])');
  log(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)) && await page.locator('.check').count() === 3, 'mobile: the result fits the width');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${shots}/mobile-checklist.png`, fullPage: true });
  log(problems.length === 0, 'mobile: no script errors');
  await page.context().close();
}

async function reducedMotion(browser) {
  const { page, problems } = await open(browser, { viewport: { width: 1360, height: 900 }, reducedMotion: 'reduce' });
  await write(page, 'Turn ', notes, 'into a checklist.');
  const r = await page.evaluate(async () => {
    document.getElementById('composer').requestSubmit();
    const now = { flying: document.querySelectorAll('#flight *').length, hidden: document.querySelectorAll('.request .in-flight').length,
                  inPlace: document.querySelector('.request').textContent, label: getComputedStyle(document.querySelector('.label')).animationName };
    await new Promise((res) => setTimeout(res, 500));
    const status = document.querySelector('.status');
    return { ...now, statusShown: !status.hidden, blink: status.querySelector('.ghost').classList.contains('blink'),
             statusAnim: getComputedStyle(status).animationName };
  });
  log(r.flying === 0 && r.hidden === 0 && r.inPlace.includes('into a checklist.') && r.label === 'none',
    'reduced motion: the request is in place immediately, with no flight and no fade');
  log(r.statusShown && !r.blink && r.statusAnim === 'none', 'reduced motion: the status appears without blink or fade');
  await page.waitForSelector('.checklist', { timeout: 8000 });
  const t = await page.evaluate(() => {
    const block = document.querySelector('.block');
    document.querySelector('.check input').click();
    return { anim: getComputedStyle(block).animationName, check: getComputedStyle(document.querySelector('.check .box path')).transitionDuration,
             count: document.querySelector('.count').textContent, offset: getComputedStyle(document.querySelector('.check .box path')).strokeDashoffset };
  });
  log(t.anim === 'none' && t.check === '0s' && t.count === '1 of 3 complete', 'reduced motion: the reply and the checkmark switch state directly');
  log(problems.length === 0, 'reduced motion: no script errors');
  await page.context().close();
}

(async () => {
  const browser = await chromium.launch();
  await desktop(browser);
  await mobile(browser);
  await reducedMotion(browser);
  await browser.close();
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.log('FAIL script error: ' + e.message.split('\n').slice(0, 5).join(' / ')); process.exit(1); });
