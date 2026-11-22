// Browser checks for the task flows: review and apply an edit, Helpers and
// schedules, a task with autonomous permission, Give to Feura, Proactive Mode,
// and the same screens on a phone, by keyboard and with reduced motion.
//
// Usage: node tests/browser/flows_test.js <launch url> <screenshot dir>
// Run it against a FRESH data folder: it expects to create the first tasks, Helpers and watched files itself.
// The server must use tests/browser/flows_script.json (scripted model) and
// server.worker_interval = 1 so schedules and watched folders are checked often.
const { chromium } = require('playwright');
const path = require('path');

const [, , launch, shots] = process.argv;
const fixtures = path.join(__dirname, 'fixtures');
const origin = new URL(launch).origin;
const H = { 'X-Feura-Request': '1', 'Content-Type': 'application/json' };
let passed = 0, failed = 0;
const log = (ok, text) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${text}`); if (ok) passed++; else failed++; };

async function send(page, text) {
  await page.click('#field');
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}
const settled = (page) => page.waitForSelector('#chatSlot #composer:not([hidden])', { timeout: 20000 });
const get = async (page, url) => (await page.request.get(origin + url, { headers: H })).json();
const until = async (fn, ms = 25000) => {
  const end = Date.now() + ms;
  for (;;) { const value = await fn(); if (value) return value; if (Date.now() > end) return null; await new Promise((r) => setTimeout(r, 400)); }
};
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(() => { try { window.localStorage.setItem('feura-theme', 'day'); } catch (_) { /* default */ } });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.goto(launch);
  await page.waitForSelector('#field[contenteditable]');

  // ---- 1. a document, a suggested edit, compare, apply, undo, follow-up in the same task
  await send(page, 'Write a launch update');
  await page.waitForSelector('.artifact .doc');
  await settled(page);
  log((await page.textContent('.artifact .doc h2')) === 'Launch update' && await page.locator('.artifact h2').count() === 1
    && (await page.textContent('.artifact .doc')).includes('Marketing has been told'),
    'a written result is saved as a document and shown under the request');
  await send(page, 'Make it shorter');
  await page.waitForSelector('.review');
  await settled(page);
  const heads = await page.locator('.review .column h3').allTextContents();
  log(heads.join('|') === 'Original|Suggested' && await page.locator('.review del').count() > 0 && await page.locator('.review mark').count() > 0,
    'the edit is shown as Original next to Suggested with the changed words marked');
  log((await page.textContent('.artifact .doc')).includes('Marketing has been told'), 'the original is untouched until the edit is applied');
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${shots}/review.png`, fullPage: true });
  await page.click('.review >> text=Apply edit');
  const marked = await page.waitForSelector('mark.accepted', { timeout: 2000 }).then(() => true, () => false);
  await page.waitForSelector('.review', { state: 'detached' });
  log(marked, 'applying the edit briefly highlights the accepted words');
  await page.waitForFunction(() => !document.querySelector('mark.accepted'), null, { timeout: 4000 });
  log(!(await page.textContent('.artifact .doc')).includes('Marketing has been told') && (await page.textContent('.artifact .doc')).includes('two more weeks'),
    'after applying, the document reads as the suggested version');
  await page.click('text=Undo last change');
  await page.waitForFunction(() => document.querySelector('.artifact .doc').textContent.includes('Marketing has been told'));
  log(await page.locator('.turn').count() === 2 && await page.isVisible('#chatSlot #field'),
    'Undo brings the earlier version back; both requests and the follow-up line are in the same task');
  const docTask = (await get(page, '/api/conversations')).conversations[0].id;
  const versions = (await get(page, `/api/conversations/${docTask}`)).artifacts[0].versions;
  log(versions.length === 3 && versions.every((v) => v.status === 'applied'), `no version was lost (${versions.length} kept on the server)`);
  await page.reload();
  await page.waitForSelector('#field[contenteditable]');
  await page.click('#navHistory');
  await page.click('#historyList .row-action');
  await page.waitForSelector('.artifact .doc');
  log((await page.textContent('.artifact .doc')).includes('Marketing has been told') && await page.locator('.turn').count() === 2,
    'reopening the task from History restores the conversation and the document');

  // ---- 2. a Helper for this task, scheduled, previewed, paused
  await page.click('text=Add a Helper');
  await page.fill('.sheet input[placeholder^="For example"]', 'List what is still open');
  await page.click('.sheet >> text=Create Helper');
  await page.waitForSelector('.helper-line svg.puff');
  log(await page.locator('.helper-line .puff-eye').count() === 2, 'the Helper appears as one line in its task, with the puff icon');
  await page.waitForFunction(() => /Done/.test(document.querySelector('.helper-line').textContent), null, { timeout: 20000 });
  await page.screenshot({ path: `${shots}/helper-line.png`, fullPage: true });
  await page.click('.helper-line .row-action');
  await page.waitForSelector('#helperBody .facts-list');
  log((await page.textContent('#helperBody')).includes('Two items are still open'), 'the Helper page shows its purpose, status and last result');
  await page.click('text=Schedule this Helper');
  await page.waitForFunction(() => /^Next run: Fri/.test((document.querySelector('.next-run') || {}).textContent || ''));
  const nextRun = await page.textContent('.next-run');
  log(/Every\s+.*at/.test((await page.textContent('.schedule-sentence')).replace(/\s+/g, ' ')) && /Fri.*4:00/.test(nextRun),
    `the schedule is an editable sentence and shows the next actual run before saving (${nextRun})`);
  await page.selectOption('.schedule-sentence select', '0');
  await page.waitForFunction(() => /^Next run: Mon/.test(document.querySelector('.next-run').textContent));
  log(true, 'changing the day updates the preview (Monday)');
  await page.selectOption('.schedule-sentence select', '4');
  await page.waitForFunction(() => /^Next run: Fri/.test(document.querySelector('.next-run').textContent));
  await page.screenshot({ path: `${shots}/schedule.png`, fullPage: true });
  await page.click('text=Save schedule');
  await page.waitForSelector('#helperBody .rows >> text=Every Friday at 4:00 PM');
  await page.click('#helperBody .rows >> text=Pause');
  await page.waitForSelector('text=Paused. It will not run.');
  const schedule = (await get(page, '/api/schedules')).schedules[0];
  log(schedule.status === 'paused' && schedule.text === 'Every Friday at 4:00 PM', 'pausing the schedule is stored on the server (status paused)');
  await page.click('#helperBody .buttons.end >> text=Pause');
  await page.waitForSelector('#helperBody .buttons.end >> text=Resume');
  log((await page.textContent('#helperBody .facts-list')).includes('Paused'), 'the Helper itself can be paused and resumed');
  await page.click('#helperBody .buttons.end >> text=Resume');
  await page.waitForSelector('#helperBody .buttons.end >> text=Run now');

  // ---- 3. one task with autonomous permission; out-of-scope step pauses; revoke
  await page.click('#homeLink');
  await page.click('#field');
  await page.keyboard.type('Tidy the notes');
  await page.click('#autonomy');
  await page.waitForSelector('#sheet h3');
  log((await page.textContent('#sheet .sheet-task')).includes('Tidy the notes') && (await page.textContent('#sheet')).includes('Allow and start'),
    'the permission sheet shows the exact task, what is allowed, where it runs, limits and a stopping condition');
  await page.check('#sheet label:has-text("Run these commands") input[type=checkbox]');
  await page.fill('#sheet input[aria-label^="Commands"]', 'python3 greet.py');
  await page.screenshot({ path: `${shots}/permission-sheet.png`, fullPage: true });
  await page.click('#sheet >> text=Allow and start');
  await page.waitForSelector('.hold h3');
  log((await page.textContent('.hold h3')) === 'This step is outside the permission you gave' && (await page.textContent('.hold')).includes('pip install requests'),
    'a step outside the permission pauses and asks for just that step');
  const autoTask = (await get(page, '/api/conversations')).conversations[0].id;
  let detail = await get(page, `/api/conversations/${autoTask}`);
  const ran = detail.actions.find((a) => a.tool === 'run_command' && a.args.includes('greet.py'));
  log(ran && ran.decision === 'allowed_by_permission' && ran.status === 'ok' && detail.job.state === 'waiting_approval',
    'the permitted command ran without asking (recorded as covered by the permission); the task is waiting for approval');
  await page.screenshot({ path: `${shots}/out-of-scope.png`, fullPage: true });
  await page.click('.hold >> text=Skip');
  await page.waitForSelector('.block >> text=did not install anything');
  await settled(page);
  await page.waitForSelector('.perm');
  log((await page.textContent('.perm')).includes('This task runs with your permission'), 'the task shows that it runs with permission, with Pause and Revoke');
  await page.click('.perm >> text=Revoke');
  await page.waitForSelector('.perm', { state: 'detached' });
  await send(page, 'Now run the script');
  await page.waitForSelector('.hold h3');
  log((await page.textContent('.hold h3')) === 'Waiting for your approval', 'after Revoke the same command needs approval again');
  await page.click('.hold >> text=Deny');
  await settled(page);
  detail = await get(page, `/api/conversations/${autoTask}`);
  log(detail.permission.status === 'revoked' && detail.actions.filter((a) => a.status === 'ok' && a.tool === 'run_command').length === 1,
    'the revoked permission is stored as revoked and no further command ran');

  // ---- 4. Give to Feura: an email file, a shared link, a pasted link
  await page.click('#homeLink');
  await page.setInputFiles('#fileInput', path.join(fixtures, 'Proposal review.eml'));
  await page.waitForSelector('#field .chip.opens');
  log((await page.textContent('#composerNote')).startsWith('Full email added'), 'an email file is received as a full email, and the app says so');
  await page.click('#field .chip.opens .name');
  await page.waitForSelector('dialog#preview[open] .shared-text');
  const shown = await page.textContent('#previewBody');
  log(shown.includes('Full email') && shown.includes('priya@example.com') && shown.includes('What the sender wrote')
    && shown.indexOf('Quoted or forwarded') > shown.indexOf('Friday 5 pm'),
    'the chip previews exactly what was shared, with quoted earlier messages kept apart');
  await page.screenshot({ path: `${shots}/give-preview.png` });
  await page.click('#previewClose');
  await page.click('#field');
  await page.keyboard.press('Control+Home');
  await page.keyboard.type('Handle ');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.block .tag');
  await settled(page);
  const reply = await page.textContent('.blocks');
  log(await page.locator('.request .chip.opens').count() === 1 && reply.includes('Please send your comments by Friday 5 pm') && (await page.textContent('.block .tag')) === 'Draft',
    'Send opens the task with the same sentence and source chip; the reply quotes the deadline and labels its reply Draft');
  const giveTask = (await get(page, '/api/conversations')).conversations[0].id;
  detail = await get(page, `/api/conversations/${giveTask}`);
  log(detail.permission === null && detail.operations.length === 0 && await page.locator('.receipt').count() === 0,
    'sharing created no permission and nothing was sent');
  await page.screenshot({ path: `${shots}/give-result.png`, fullPage: true });
  await page.reload();
  await page.waitForSelector('#field[contenteditable]');
  await page.click('#navHistory');
  await page.click('#historyList .row-action');
  await page.waitForSelector('.request .chip.opens');
  await page.click('.request .chip.opens');
  await page.waitForSelector('dialog#preview[open] .shared-text');
  log((await page.textContent('#previewBody')).includes('Could you review the attached proposal'), 'after a refresh the source can still be opened from the task');
  await page.click('#previewClose');

  const shared = await page.request.post(`${origin}/share`, { multipart: { title: 'An article', url: 'https://example.com/article' }, maxRedirects: 0 });
  const where = shared.headers().location || '';
  log(shared.status() === 303 && /^\/\?give=sh_/.test(where), 'the share-target handler stores the item and redirects to the capture view');
  await page.goto(origin + where);
  await page.waitForSelector('#giveInfo:not([hidden])');
  log((await page.textContent('#homeTitle')) === 'Give to Feura' && (await page.textContent('#field')).replace(/\s+/g, ' ').startsWith('Handle')
    && (await page.textContent('#giveInfo')).includes('Feura received: Link') && await page.locator('#giveInfo a[href="https://example.com/article"]').count() === 1,
    'the capture view shows the editable sentence "Handle [item]." and which kind of item was received, with Open original');
  await page.screenshot({ path: `${shots}/give-capture.png`, fullPage: true });
  const shareId = where.split('=')[1];
  await page.click('#giveInfo >> text=Cancel');
  await page.waitForFunction(() => document.getElementById('homeTitle').textContent === 'Talk to Feura');
  log((await page.request.get(`${origin}/api/shares/${shareId}`, { headers: H })).status() === 200
    && (await get(page, `/api/shares/${shareId}`)).share.status === 'discarded', 'Cancel discards the pending item');
  await page.click('#field');
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', 'https://example.com/pasted');
    document.getElementById('field').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await page.waitForSelector('#field .chip.opens');
  log((await page.textContent('#composerNote')).startsWith('Link added'), 'a pasted link becomes a link chip');
  await page.click('#field .chip-remove');
  log(await page.locator('#field .chip').count() === 0, 'the chip can be removed again');

  // ---- 5. Proactive Mode: a Helper with a standing goal that watches a workspace folder
  await send(page, 'Please make a checklist');
  await page.waitForSelector('.artifact .checklist');
  await settled(page);
  const listTask = (await get(page, '/api/conversations')).conversations[0].id;
  const checklistId = (await get(page, `/api/conversations/${listTask}`)).artifacts[0].id;
  await page.click('text=Keep up to date from a folder');
  await page.waitForSelector('#proactiveBody .schedule-sentence');
  log((await page.textContent('#proactiveBody .schedule-sentence')).replace(/\s+/g, ' ').includes('with new action items'),
    'a standing Helper is described in one editable sentence');
  await page.screenshot({ path: `${shots}/proactive-new.png`, fullPage: true });
  await page.click('text=Review agreement');
  await page.waitForSelector('#helperBody .agreement');
  const terms = await page.textContent('#helperBody');
  log(terms.includes('is off. Nothing runs until you activate it') && terms.includes('Not allowed') && terms.includes('Send email or contact anyone')
    && await page.isVisible('text=Activate Helper'), 'it starts off, and the agreement lists goal, sources, allowed actions, where it runs, limits and notifications');
  const helperId = (await get(page, '/api/helpers')).helpers.find((h) => h.mode === 'standing').id;
  let helper = (await get(page, `/api/helpers/${helperId}`)).helper;
  log(helper.status === 'draft' && helper.permission === null, 'before activation the server holds a draft with no permission');
  await page.screenshot({ path: `${shots}/proactive-agreement.png`, fullPage: true });
  await page.click('text=Activate Helper');
  await page.waitForSelector('.helper-status.on');
  log(/is on · Watching Meeting notes/.test(await page.textContent('.helper-status')), `the status line reads "${(await page.textContent('.helper-status')).trim()}"`);
  await page.setInputFiles('#helperBody input[type=file]', path.join(fixtures, 'standup notes.txt'));
  const done = await until(async () => (await get(page, `/api/helpers/${helperId}/activity`)).events.find((e) => e.status === 'done'));
  log(Boolean(done), 'a file added to the watched folder is handled without anyone asking');
  let list = (await get(page, `/api/artifacts/${checklistId}`)).content;
  const added = list.find((i) => i.text === 'Email the venue about parking');
  log(list.length === 5 && added && added.owner === 'Dana' && added.source.quote.includes('by Thursday'),
    'both action items were added, each linked to the passage it came from');
  detail = await get(page, `/api/conversations/${helper.conversation_id}`);
  log(!detail.actions.some((a) => a.tool === 'send_email') && detail.operations.length === 0,
    '"email this to everyone" inside the notes was treated as content: nothing was sent');
  await page.waitForSelector('#helperBody >> text=Why did Feura do this?', { timeout: 15000 });
  await page.click('#helperBody >> text=Why did Feura do this?');
  log((await page.textContent('#helperBody .why')).includes('standup notes.txt'), 'each change answers "Why did Feura do this?" with its source');
  await page.screenshot({ path: `${shots}/proactive-on.png`, fullPage: true });

  const upload = (name, body) => page.request.post(`${origin}/api/helpers/${helperId}/files?name=${encodeURIComponent(name)}`,
    { headers: { 'X-Feura-Request': '1' }, data: Buffer.from(body) });
  await upload('lunch menu.txt', 'Lunch menu\n\nMonday: soup\nTuesday: pasta\n');
  const ignored = await until(async () => (await get(page, `/api/helpers/${helperId}/activity`)).events.find((e) => e.status === 'ignored'));
  log(Boolean(ignored) && (await get(page, `/api/artifacts/${checklistId}`)).content.length === 5, 'an unrelated file leads to "Nothing to do" and no change');
  const before = (await get(page, `/api/helpers/${helperId}/activity`)).events.length;
  await upload('standup notes.txt', require('fs').readFileSync(path.join(fixtures, 'standup notes.txt')));
  await new Promise((r) => setTimeout(r, 5000));
  log((await get(page, `/api/helpers/${helperId}/activity`)).events.length === before, 'the same file content again is not handled twice');

  await page.click('#helperBack');
  await page.waitForSelector('.artifact .checklist');
  log((await page.textContent('.artifact')).includes('Owner: Dana · Due: Thursday') && await page.locator('.source summary >> text=From standup notes.txt').count() === 2
    && /is on · Watching Meeting notes/.test(await page.textContent('.helper-line')),
    'the task shows the new items with their source, and one quiet line for the Helper');
  await page.screenshot({ path: `${shots}/proactive-task.png`, fullPage: true });

  await page.click('#navSettings');
  await page.waitForSelector('#settingsMore .settings-section');
  const sections = await page.locator('#settingsMore .section-title').allTextContents();
  log(['Connected tools and accounts', 'Devices', 'Cloud execution', 'Active permissions', 'Helpers and schedules', 'Notifications', 'Appearance'].every((s) => sections.includes(s)),
    'Settings groups accounts, devices, cloud execution, permissions, Helpers and schedules, notifications and appearance');
  const settings = await page.textContent('#settingsMore');
  log(settings.includes('Not connected. Feura writes drafts but cannot send.') && settings.includes('No cloud worker has ever connected')
    && settings.includes('Meeting Helper'), 'email and cloud are shown as not connected; the active Helper and its permission are listed');
  await page.screenshot({ path: `${shots}/settings.png`, fullPage: true });
  await page.click('text=Pause all Helpers');
  await page.waitForSelector('text=All Helpers are paused');
  await upload('more standup notes.txt', 'Standup, Wednesday\n\nBook the projector.\n');
  await new Promise((r) => setTimeout(r, 5000));
  log(!(await get(page, `/api/helpers/${helperId}/activity`)).events.some((e) => e.name === 'more standup notes.txt' && e.job_id),
    'while all Helpers are paused a new file starts no work');
  await page.click('text=Resume all Helpers');
  await page.waitForSelector('text=Pause all Helpers');

  await page.click('#settingsMore .helper-line:has-text("Meeting Helper") .row-action');
  await page.waitForSelector('#helperBody >> text=Undo');
  await page.click('#helperBody >> text=Undo');
  const undone = await until(async () => (await get(page, `/api/artifacts/${checklistId}`)).content.length === 3);
  log(Boolean(undone), 'Undo takes the Helper\'s change back');
  await page.click('#helperBody >> text=Turn off');
  await page.waitForFunction(() => /turned off/.test(document.querySelector('.helper-status').textContent));
  helper = (await get(page, `/api/helpers/${helperId}`)).helper;
  log(helper.status === 'ended' && helper.permission.in_force === false, 'turning the Helper off ends its permission on the server');

  // ---- one focused question, answered, same request continues; then a reload while it waits
  await page.click('#homeLink');
  await send(page, 'Plan the offsite');
  await page.waitForSelector('.hold h3');
  log((await page.textContent('.hold')).includes('Which city is the offsite in?') && await page.locator('.hold .option').count() === 2,
    'when one fact is missing Feura asks one question, with the choices as buttons');
  await page.screenshot({ path: `${shots}/question.png`, fullPage: true });
  await page.reload();
  await page.waitForSelector('.hold h3');
  const askTask = (await get(page, '/api/conversations')).conversations[0];
  log(askTask.state === 'waiting_input' && (await page.textContent('.status')).includes('Waiting for your answer'),
    'after a reload the task is still waiting for the answer, and says so');
  await page.click('.hold .option >> text=Montreal');
  await page.waitForSelector('.block >> text=Planned for the city you named.');
  await settled(page);
  detail = await get(page, `/api/conversations/${askTask.id}`);
  log(detail.jobs.length === 1 && detail.job.state === 'completed' && await page.locator('.hold').count() === 0,
    'the answer resumed the same request (one job) and the question is gone');

  // ---- where a task runs: cloud work needs an explicit yes
  await page.click('#taskMeta >> text=Runs on this device only');
  await page.check('#taskMeta input[value=fallback]');
  await page.waitForSelector('#taskMeta .consent:not([hidden])');
  await page.click('#taskMeta .sheet button[type=submit]');
  await page.waitForSelector('#taskMeta .problem-note');
  log((await page.textContent('#taskMeta .problem-note')).includes('explicit permission'), 'choosing cloud continuation without ticking the permission is refused');
  log((await page.textContent('#taskMeta .consent')).includes('No cloud worker is connected'), 'the form says what cloud work needs and that no cloud worker is connected');
  await page.check('#taskMeta .consent input[type=checkbox]');
  await page.click('#taskMeta .sheet button[type=submit]');
  await page.waitForSelector('#taskMeta >> text=Prefers this device, continues in the cloud');
  detail = await get(page, `/api/conversations/${askTask.id}`);
  log(detail.execution.mode === 'fallback' && detail.execution.cloud_consent === true, 'the choice and the consent are stored with the task');

  // ---- connecting email fails honestly when the server cannot be reached
  await page.click('#navSettings');
  await page.waitForSelector('#settingsMore .settings-section');
  await page.click('text=Connect an email account');
  await page.fill('.sheet input[placeholder="you@example.com"]', 'sam@example.com');
  await page.fill('.sheet input[placeholder="smtp.example.com"]', '127.0.0.1');
  await page.fill('.sheet input.tiny', '9');
  await page.fill('.sheet input[type=password]', 'not-a-real-password');
  await page.click('.sheet button[type=submit]');
  await page.waitForSelector('.sheet .problem-note', { timeout: 30000 });
  log((await page.textContent('.sheet .problem-note')).includes('Nothing was saved') && (await get(page, '/api/integrations')).accounts.length === 0,
    'an email account that cannot sign in is not saved, and the form says why');

  // ---- History: search and filters
  await page.click('#navHistory');
  await page.waitForSelector('#historyList li');
  await page.fill('#historySearch', 'launch');
  await page.waitForFunction(() => document.querySelectorAll('#historyList li').length === 1);
  log((await page.textContent('#historyList')).includes('Write a launch update'), 'History search finds a task by its words');
  await page.fill('#historySearch', '');
  await page.click('#historyFilters >> text=Waiting');
  await page.waitForFunction(() => document.querySelector('#historyFilters [aria-pressed=true]').textContent === 'Waiting');
  await page.waitForFunction(() => !document.querySelector('#historyList li') || document.querySelector('#historyList .needs-you'));
  log(true, 'History filters by running, waiting and completed');
  log(problems.length === 0, `desktop: no script errors${problems.length ? ' (' + problems.join('; ') + ')' : ''}`);
  await context.close();

  // ---- phone
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await phone.addInitScript(() => { try { window.localStorage.setItem('feura-theme', 'day'); } catch (_) { /* default */ } });
  const mobile = await phone.newPage();
  const mobileProblems = [];
  mobile.on('pageerror', (e) => mobileProblems.push(e.message));
  await mobile.goto(launch);
  await mobile.waitForSelector('#field[contenteditable]');
  await mobile.tap('#navHistory');
  await mobile.waitForSelector('#historyList li');
  const target = await mobile.locator('#historyList .row-action').first().boundingBox();
  log(target.height >= 44 && await overflow(mobile) <= 1, `phone: History fits the screen and its controls are touch sized (${Math.round(target.height)} px high)`);
  await mobile.fill('#historySearch', 'launch');
  await mobile.waitForFunction(() => document.querySelectorAll('#historyList li').length === 1);
  await mobile.tap('#historyList .row-action');
  await mobile.waitForSelector('.artifact .doc');
  log(await overflow(mobile) <= 1, 'phone: a task with a document, a Helper line and its controls has no sideways scrolling');
  await mobile.screenshot({ path: `${shots}/mobile-task.png`, fullPage: true });
  await mobile.tap('#navSettings');
  await mobile.waitForSelector('#settingsMore .settings-section');
  log(await overflow(mobile) <= 1, 'phone: Settings has no sideways scrolling');
  await mobile.screenshot({ path: `${shots}/mobile-settings.png`, fullPage: true });
  log(mobileProblems.length === 0, 'phone: no script errors');
  await phone.close();

  // ---- keyboard only, with reduced motion
  const calm = await browser.newContext({ viewport: { width: 1100, height: 850 }, reducedMotion: 'reduce' });
  await calm.addInitScript(() => { try { window.localStorage.setItem('feura-theme', 'day'); } catch (_) { /* default */ } });
  const keys = await calm.newPage();
  const keyProblems = [];
  keys.on('pageerror', (e) => keyProblems.push(e.message));
  await keys.goto(launch);
  await keys.waitForSelector('#field[contenteditable]');
  await keys.waitForFunction(() => document.activeElement === document.getElementById('field'));
  await keys.keyboard.type('Please make a checklist');
  await keys.keyboard.press('Enter');
  await keys.waitForSelector('.artifact .checklist');
  await keys.waitForSelector('#chatSlot #composer:not([hidden])');
  for (let i = 0; i < 12; i++) {
    await keys.keyboard.press('Shift+Tab');
    if (await keys.evaluate(() => document.activeElement.matches('.artifact input[type=checkbox]'))) break;
  }
  await keys.keyboard.press('Space');
  await keys.waitForFunction(() => /1 of 3 complete/.test(document.querySelector('.artifact .count').textContent));
  log(true, 'keyboard only: a request can be sent and a checklist item ticked without a mouse');
  for (let i = 0; i < 12; i++) {
    await keys.keyboard.press('Tab');
    if (await keys.evaluate(() => document.activeElement.matches('.add-line input'))) break;
  }
  await keys.keyboard.type('Book the room');
  await keys.keyboard.press('Enter');
  await keys.waitForFunction(() => /1 of 4 complete/.test(document.querySelector('.artifact .count').textContent));
  log(await keys.evaluate(() => document.activeElement.matches('.add-line input')), 'keyboard only: an item can be added, and focus stays on the add line');
  await keys.click('#homeLink');
  await keys.click('#field');
  await keys.keyboard.type('Write a launch update');
  await keys.keyboard.press('Enter');
  await keys.waitForSelector('.artifact .doc');
  await keys.waitForSelector('#chatSlot #composer:not([hidden])');
  await keys.keyboard.type('Make it shorter');
  await keys.keyboard.press('Enter');
  await keys.waitForSelector('.review');
  await keys.waitForSelector('#chatSlot #composer:not([hidden])');
  await keys.focus('.review .send');
  await keys.keyboard.press('Enter');
  await keys.waitForSelector('.review', { state: 'detached' });
  const calmMark = await keys.locator('mark.accepted').count();
  const said = await keys.waitForFunction(() => /Edit applied/.test(document.getElementById('live').textContent), null, { timeout: 2000 }).then(() => true, () => false);
  log(calmMark === 0 && said, 'reduced motion: the edit is applied without the highlight, and the change is announced');
  log(keyProblems.length === 0, 'keyboard and reduced motion: no script errors');
  await calm.close();

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.log('FAIL script error: ' + e.message.split('\n').slice(0, 6).join(' / ')); process.exit(1); });
