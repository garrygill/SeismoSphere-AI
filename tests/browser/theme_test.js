// Browser checks for the three themes (day, evening with the golden sun, night)
// and the Automatic setting that follows the clock.
//
// Usage: node tests/browser/theme_test.js <launch url> <screenshot dir>
// Run it against a fresh data folder (it changes the saved theme preference).
const { chromium } = require('playwright');

const [, , launch, shots] = process.argv;
const origin = new URL(launch).origin;
let passed = 0, failed = 0;
const log = (ok, text) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${text}`); if (ok) passed++; else failed++; };

// Open the app with the computer's clock showing a given hour.
async function at(browser, hour, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, ...options });
  await context.addInitScript((h) => { Date.prototype.getHours = function () { return h; }; }, hour);
  const page = await context.newPage();
  await page.goto(launch);
  await page.waitForSelector('#field[contenteditable]');
  return { context, page };
}

// Contrast of text colours against every background they can sit on, computed in the page.
const contrast = (page) => page.evaluate(() => {
  const probe = document.createElement('span');
  document.body.append(probe);
  const rgb = (value) => {
    probe.style.color = value;
    const [r, g, b, a = 1] = getComputedStyle(probe).color.match(/[\d.]+/g).map(Number);
    return [r, g, b, a];
  };
  const lum = ([r, g, b]) => [r, g, b].map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; })
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  const style = getComputedStyle(document.documentElement);
  const read = (name) => style.getPropertyValue(name).trim();
  const grounds = ['--paper', '--sun', '--hill-far', '--hill-near'].map(read).filter(Boolean).map(rgb);
  grounds.push(rgb('#f6c886'));                          // the lowest, deepest part of the evening sky
  const worst = (name, list) => Math.min(...list.map((ground) => ratio(rgb(read(name)), ground)));
  const out = { ink: worst('--ink', grounds.slice(0, 1)), muted: worst('--muted', grounds.slice(0, 1)),
                button: ratio(rgb(read('--button-ink')), rgb(read('--button'))) };
  if (read('--sun')) { out.inkScene = worst('--ink', grounds); out.mutedScene = worst('--muted', grounds); }
  probe.remove();
  return out;
});
const fmt = (n) => n.toFixed(1);

(async () => {
  const browser = await chromium.launch();

  // ---- Automatic follows the clock
  const hours = await (async () => {
    const { context, page } = await at(browser, 10);
    const map = await page.evaluate(() => [5, 6, 12, 16, 17, 19, 20, 23, 0].map((h) => `${h}:${window.feuraTheme.forHour(h)}`).join(' '));
    await context.close();
    return map;
  })();
  log(hours === '5:night 6:day 12:day 16:day 17:evening 19:evening 20:night 23:night 0:night', `Automatic picks by the hour (${hours})`);

  const themes = {};
  for (const [hour, expected] of [[10, 'day'], [18, 'evening'], [22, 'night']]) {
    const { context, page } = await at(browser, hour);
    const seen = await page.evaluate(() => ({ theme: document.documentElement.dataset.theme, choice: document.documentElement.dataset.themeChoice,
      paper: getComputedStyle(document.documentElement).backgroundColor, scene: getComputedStyle(document.body, '::before').opacity,
      meta: document.querySelector('meta[name="theme-color"]').content, scheme: getComputedStyle(document.documentElement).colorScheme }));
    themes[expected] = seen;
    log(seen.theme === expected && seen.choice === 'auto', `at ${hour}:00 the app opens in the ${expected} theme without being told`);
    const c = await contrast(page);
    log(c.ink >= 7 && c.muted >= 4.5 && c.button >= 7,
      `${expected}: text is readable (body ${fmt(c.ink)}:1, quiet text ${fmt(c.muted)}:1, button ${fmt(c.button)}:1)`);
    if (expected === 'evening') {
      log(c.inkScene >= 4.5 && c.mutedScene >= 4.5,
        `evening: text stays readable over the sun, the hills and the lowest sky (body ${fmt(c.inkScene)}:1, quiet text ${fmt(c.mutedScene)}:1 at worst)`);
    }
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${shots}/theme-${expected}.png` });
    await context.close();
  }
  log(themes.day.paper === 'rgb(253, 253, 253)' && themes.day.scene === '0', 'day is the original white page, with no scene');
  log(themes.evening.scene === '1' && themes.evening.meta === '#fdf6e9', 'evening shows the golden sun scene behind the page');
  log(themes.night.paper === 'rgb(15, 16, 18)' && themes.night.scene === '0' && themes.night.scheme === 'dark', 'night is a dark page; form controls follow it');

  // ---- choosing a theme: applied at once, saved, and kept
  const { context, page } = await at(browser, 10);
  const problems = [];
  page.on('pageerror', (e) => problems.push(e.message));
  await page.click('#navSettings');
  await page.waitForSelector('#settingsMore .settings-section');
  const select = page.locator('#settingsMore label:has-text("Theme") select');
  log((await select.inputValue()) === 'auto' && (await page.textContent('#settingsMore')).includes('Now showing the day theme'),
    'Settings › Appearance offers Automatic, Day, Evening and Night and says which one is showing');
  await select.selectOption('evening');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'evening');
  log((await page.textContent('#settingsMore')).includes('Always the evening theme'), 'choosing Evening applies it immediately, at 10 in the morning');
  await page.waitForFunction(async () => (await (await fetch('/api/preferences')).json()).theme === 'evening');
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${shots}/theme-settings-evening.png`, fullPage: true });
  await page.reload();
  await page.waitForSelector('#field[contenteditable]');
  log(await page.evaluate(() => document.documentElement.dataset.theme) === 'evening', 'the choice survives a reload');

  // The sentence still flies and lands in the evening theme; a result is readable on the scene.
  await page.click('#field');
  await page.keyboard.type('Also add: book the room');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.artifact .checklist');
  await page.waitForSelector('#chatSlot #composer:not([hidden])');
  const button = await page.evaluate(() => { const s = getComputedStyle(document.getElementById('send')); return `${s.backgroundColor} ${s.color}`; });
  log(button === 'rgb(42, 28, 12) rgb(255, 246, 227)', 'a request works as before in the evening theme, and Send takes the theme\'s colours');
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${shots}/theme-evening-task.png` });
  await context.close();

  // A different browser (nothing remembered locally) picks up the saved choice.
  const other = await at(browser, 10);
  await other.page.waitForFunction(() => document.documentElement.dataset.theme === 'evening', null, { timeout: 5000 });
  log(true, 'another browser picks up the saved theme');
  await other.page.click('#navSettings');
  await other.page.waitForSelector('#settingsMore .settings-section');
  await other.page.locator('#settingsMore label:has-text("Theme") select').selectOption('night');
  await other.page.waitForFunction(() => document.documentElement.dataset.theme === 'night');
  await other.page.click('#homeLink');
  await other.page.waitForTimeout(400);
  await other.page.screenshot({ path: `${shots}/theme-night-home.png` });
  await other.page.click('#navHistory');
  await other.page.waitForSelector('#historyList li');
  await other.page.click('#historyList .row-action');
  await other.page.waitForSelector('.artifact .checklist');
  const dark = await other.page.evaluate(() => ({ box: getComputedStyle(document.querySelector('.check .box')).borderColor,
    text: getComputedStyle(document.querySelector('.check .text')).color }));
  log(dark.box === 'rgb(241, 241, 238)' && dark.text === 'rgb(241, 241, 238)', 'night: a saved checklist is drawn in light ink on the dark page');
  await other.page.waitForTimeout(300);
  await other.page.screenshot({ path: `${shots}/theme-night-task.png` });
  await other.page.click('#navSettings');
  await other.page.waitForSelector('#settingsMore .settings-section');
  await other.page.locator('#settingsMore label:has-text("Theme") select').selectOption('auto');
  await other.page.waitForFunction(() => document.documentElement.dataset.theme === 'day');
  log(true, 'back on Automatic the theme follows the clock again (day at 10:00)');
  await other.context.close();

  // ---- phone, and reduced motion
  const phone = await at(browser, 18, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  log(await phone.page.evaluate(() => document.documentElement.dataset.theme === 'evening' && document.documentElement.scrollWidth <= window.innerWidth + 1),
    'phone: the evening scene fits the screen with no sideways scrolling');
  await phone.page.waitForTimeout(300);
  await phone.page.screenshot({ path: `${shots}/theme-evening-phone.png` });
  await phone.context.close();
  const calm = await at(browser, 10, { reducedMotion: 'reduce' });
  const still = await calm.page.evaluate(() => {
    window.feuraTheme.set('night');
    const fading = document.documentElement.classList.contains('theme-fade');
    const out = { theme: document.documentElement.dataset.theme, fading, body: getComputedStyle(document.body).transitionDuration,
                  scene: getComputedStyle(document.body, '::before').transitionDuration };
    window.feuraTheme.set('auto');
    return out;
  });
  log(still.theme === 'night' && /^0s/.test(still.body) && /^0s/.test(still.scene), 'reduced motion: a theme change switches directly, with no fade');
  await calm.context.close();
  log(problems.length === 0, `no script errors${problems.length ? ' (' + problems.join('; ') + ')' : ''}`);

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.log('FAIL script error: ' + e.message.split('\n').slice(0, 6).join(' / ')); process.exit(1); });
