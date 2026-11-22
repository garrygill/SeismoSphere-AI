// Browser checks for the inbox (sorting, the one-line summary, follow-up
// actions), reminders, "plan my day" and the ideas on the home screen.
//
// Usage: node tests/browser/inbox_test.js <launch url> <screenshot dir>
// The server must use tests/browser/flows_script.json and a FRESH data folder.
const { chromium } = require('playwright');
const path = require('path');

const [, , launch, shots] = process.argv;
const origin = new URL(launch).origin;
const mails = ['ana.eml', 'insurance.eml', 'refund.eml', 'newsletter.eml'].map((name) => path.join(__dirname, 'fixtures', 'inbox', name));
const H = { 'X-Feura-Request': '1', 'Content-Type': 'application/json' };
let passed = 0, failed = 0;
const log = (ok, text) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${text}`); if (ok) passed++; else failed++; };
const get = async (page, url) => (await page.request.get(origin + url, { headers: H })).json();
const settled = (page) => page.waitForSelector('#chatSlot #composer:not([hidden])', { timeout: 20000 });
const pinDay = (context) => context.addInitScript(() => { try { window.localStorage.setItem('feura-theme', 'day'); } catch (_) { /* default */ } });

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await pinDay(context);
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.goto(launch);
  await page.waitForSelector('#field[contenteditable]');

  // ---- ideas on the home screen
  await page.waitForSelector('#ideas:not([hidden]) #ideaList li');
  const tabs = await page.locator('#ideaTabs button').allTextContents();
  log(tabs.join('|') === 'For you|Start here|Your day|Research and decisions' && await page.locator('#ideaTabs [aria-pressed=true]').textContent() === 'Start here',
    'the home screen offers ideas in four groups; with nothing waiting it opens on "Start here"');
  log(await page.locator('#ideaList li').count() === 3 && (await page.textContent('#homeTitle')) === 'Talk to Feura' && await page.isVisible('#field'),
    'three ideas are shown below the unchanged writing line');
  await page.screenshot({ path: `${shots}/ideas.png`, fullPage: true });
  const first = await page.locator('#ideaList li .row-title').first().evaluate((n) => n.firstChild.textContent);
  await page.locator('#ideaList li').nth(1).locator('text=Hide').click();
  await page.waitForFunction(() => [...document.querySelectorAll('#ideaList li .row-title')].every((n) => !n.textContent.startsWith('Turn notes into a checklist')));
  log(await page.locator('#ideaList li').count() === 3 && (await page.textContent('#ideaList')).includes('Save a thought for later'),
    'hiding an idea brings in another one');
  await page.reload();
  await page.waitForSelector('#ideaList li');
  log(!(await page.textContent('#ideaList')).includes('Turn notes into a checklist') && first === 'Sort my inbox', 'a hidden idea stays hidden after a reload');
  await page.click('#ideaTabs >> text=Research and decisions');
  await page.waitForSelector('#ideaList >> text=Compare my options');
  await page.locator('#ideaList li:has-text("Compare my options") .row-action').first().click();
  log((await page.textContent('#field')).startsWith('Compare these options in a table.') && await page.evaluate(() => document.activeElement === document.getElementById('field')),
    'using an idea puts an editable sentence on the writing line and focuses it; nothing is sent');
  await page.evaluate(() => document.getElementById('field').replaceChildren());

  // ---- inbox: honest connection state, then real emails added as files
  await page.click('#ideaTabs >> text=Start here');
  await page.locator('#ideaList li:has-text("Sort my inbox") .row-action').first().click();
  await page.waitForSelector('#inboxBody .sheet');
  log((await page.textContent('#inboxBody')).includes('No mailbox is connected') && (await page.textContent('#inboxBody .sheet')).includes('app password'),
    'the inbox says plainly that no mailbox is connected and what connecting needs');
  await page.selectOption('#inboxBody .sheet select', 'outlook');
  log((await page.textContent('#inboxBody .sheet')).includes('requires Microsoft sign-in, which this build does not have'),
    'Outlook is described truthfully: it usually needs Microsoft sign-in, which is not built');
  await page.selectOption('#inboxBody .sheet select', 'other');
  await page.fill('#inboxBody .sheet input[placeholder="you@example.com"]', 'sam@example.com');
  await page.fill('#inboxBody .sheet input[placeholder="imap.example.com"]', '127.0.0.1');
  await page.fill('#inboxBody .sheet input.tiny', '9');
  await page.fill('#inboxBody .sheet input[type=password]', 'not-a-real-password');
  await page.click('#inboxBody .sheet button[type=submit]');
  await page.waitForSelector('#inboxBody .sheet .problem-note', { timeout: 40000 });
  log((await page.textContent('#inboxBody .sheet .problem-note')).includes('Nothing was saved') && (await get(page, '/api/inbox')).mailbox === null,
    'a mailbox that cannot be reached is not saved');

  await page.setInputFiles('#inboxBody input[type=file]', mails);
  await page.waitForFunction(() => document.querySelectorAll('#inboxBody .count-badge').length === 4
    && [...document.querySelectorAll('#inboxBody .count-badge')].map((n) => n.textContent).join('') === '1111', null, { timeout: 30000 });
  const due = new Date(Date.now() + 5 * 86400000);
  const weekday = due.toLocaleDateString('en-US', { weekday: 'long' });
  const line = await page.textContent('#inboxBody .inbox-line');
  log(line === `1 needs you today, 1 deadline on ${weekday}, 1 about money. 1 can wait.`, `four emails become one line: "${line}"`);
  const heads = await page.locator('#inboxBody .inbox-group').evaluateAll((nodes) => nodes.map((n) => n.firstChild.textContent));
  log(heads.join('|') === 'Needs you today|Deadlines|Money|Can wait', 'they are sorted into Needs you today, Deadlines, Money and Can wait');
  const body = await page.textContent('#inboxBody');
  log(body.includes('Ana asks if you are coming on Saturday') && body.includes('€84.90') && body.includes('Home insurance must be renewed'),
    'each row says who and what, with the amount or the date');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${shots}/inbox.png`, fullPage: true });
  await page.locator('#inboxBody li:has-text("refund") summary').click();
  const why = await page.locator('#inboxBody li:has-text("refund") details').textContent();
  log(why.includes('A refund of €84.90 will be issued') && why.includes('Sorted by the model'), 'a row shows the passage it was sorted on');
  await page.locator('#inboxBody li:has-text("Newsletter") summary').click();
  log((await page.locator('#inboxBody li:has-text("Newsletter") details').textContent()).includes('Sorted by a rule'), 'the newsletter was sorted by a rule, without asking the model');
  const server = await get(page, '/api/conversations');
  log(server.conversations.length === 0, 'sorting created no task, sent nothing and asked for no approval');

  // ---- small follow-ups
  const ics = await page.request.get(origin + await page.locator('#inboxBody a:has-text("Add to calendar")').getAttribute('href'), { headers: H });
  const stamp = `${due.getFullYear()}${String(due.getMonth() + 1).padStart(2, '0')}${String(due.getDate()).padStart(2, '0')}`;
  log((await ics.text()).includes(`DTSTART;VALUE=DATE:${stamp}`), 'Add to calendar downloads the deadline as a calendar entry');
  await page.locator('#inboxBody li:has-text("insurance") >> text=Remind me').click();
  await page.waitForSelector('#inboxBody li:has-text("insurance") .problem-note');
  const reminders = (await get(page, '/api/schedules')).schedules;
  log(reminders.length === 1 && reminders[0].reminder && (await page.textContent('#inboxBody li:has-text("insurance") .problem-note')).startsWith('Reminder set: Once on'),
    `Remind me sets a one-time reminder the day before (${reminders[0].text})`);

  await page.locator('#inboxBody li:has-text("Ana asks") >> text=Draft a reply').click();
  await page.waitForSelector('#giveInfo:not([hidden])');
  log((await page.textContent('#field')).replace(/\s+/g, ' ').startsWith('Draft a reply to') && await page.locator('#field .chip.opens').count() === 1,
    'Draft a reply puts "Draft a reply to [email]." on the writing line with the email as its source');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.block .tag');
  await settled(page);
  const task = (await get(page, '/api/conversations')).conversations[0];
  const detail = await get(page, `/api/conversations/${task.id}`);
  log((await page.textContent('.block .tag')) === 'Draft' && detail.operations.length === 0 && detail.permission === null && await page.locator('.receipt').count() === 0,
    'the reply is a draft: nothing was sent and no permission was created');

  // ---- For you, done and move
  await page.click('#homeLink');
  await page.waitForSelector('#ideaTabs [aria-pressed=true]');
  log(await page.locator('#ideaTabs [aria-pressed=true]').textContent() === 'For you' && (await page.textContent('#ideaList')).includes(line),
    'the home screen now opens on "For you" with the inbox line');
  await page.screenshot({ path: `${shots}/home-for-you.png`, fullPage: true });
  await page.locator('#ideaList li:has-text("Your inbox") .row-action').click();
  await page.waitForSelector('#inboxBody .inbox-group');
  await page.locator('#inboxBody li:has-text("Newsletter") >> text=Done').click();
  await page.waitForFunction(() => [...document.querySelectorAll('#inboxBody .count-badge')].map((n) => n.textContent).join('') === '1110');
  await page.locator('#inboxBody li:has-text("refund") summary').click();
  await page.locator('#inboxBody li:has-text("refund") select').selectOption('today');
  await page.waitForFunction(() => [...document.querySelectorAll('#inboxBody .count-badge')].map((n) => n.textContent).join('') === '2100');
  log((await page.textContent('#inboxBody .inbox-line')) === `2 need you today, 1 deadline on ${weekday}.`, 'Done removes an email and moving one to another group updates the line at once');

  // ---- a reminder through the writing line, and planning the day
  await page.click('#homeLink');
  await page.click('#ideaTabs >> text=Start here');
  await page.locator('#ideaList li:has-text("Save a thought for later") .row-action').first().click();
  await page.keyboard.type('call the dentist');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.block >> text=I will remind you tomorrow');
  await settled(page);
  await page.waitForSelector('#taskMeta .rows >> text=call the dentist');
  log((await page.textContent('#taskMeta .rows')).includes('Once on') && (await get(page, '/api/schedules')).schedules.length === 2,
    'a thought saved for later becomes a real reminder, shown with its exact time on the task');
  await page.click('#homeLink');
  await page.click('#ideaTabs >> text=Your day');
  await page.locator('#ideaList li:has-text("Plan my day") .row-action').first().click();
  await page.keyboard.press('Enter');
  await page.waitForSelector('.block >> text=Answer Ana about Saturday');
  await settled(page);
  const planTask = (await get(page, '/api/conversations')).conversations[0];
  const plan = await get(page, `/api/conversations/${planTask.id}`);
  log(plan.actions.some((a) => a.tool === 'look_at_my_day' && a.status === 'ok' && a.decision === 'auto_allowed'),
    'Plan my day reads the inbox summary, reminders and checklists before answering');
  log(problems.length === 0, `desktop: no script errors${problems.length ? ' (' + problems.join('; ') + ')' : ''}`);
  await context.close();

  // ---- phone
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await pinDay(phone);
  const mobile = await phone.newPage();
  await mobile.goto(launch);
  await mobile.waitForSelector('#ideaList li');
  log(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'phone: the home screen with ideas has no sideways scrolling');
  await mobile.locator('#ideaList li:has-text("Your inbox") .row-action').tap();
  await mobile.waitForSelector('#inboxBody .inbox-group');
  log(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'phone: the inbox has no sideways scrolling');
  await mobile.screenshot({ path: `${shots}/inbox-phone.png`, fullPage: true });
  await phone.close();

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.log('FAIL script error: ' + e.message.split('\n').slice(0, 6).join(' / ')); process.exit(1); });
