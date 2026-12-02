// Collecting on a phone, with no Mac anywhere: the person gives the app the
// DayFlow folder through the Files picker, and the phone then reads proposals
// from it itself. Added after a Mac left shut for four days meant four days of
// proposals no device showed.
//
// The native module cannot run in a browser, so a stand-in is put where the app
// looks for it (globalThis.expo.modules.DayflowInbox), backed by the same
// folder code the Mac uses. What is tested is everything above the module: that
// nothing is collected before a folder is chosen, that a refusal from the
// picker is said on screen, and that a tap is still what makes a task.
//
// Needs a build and a browser:
//   npm i -D playwright && npx playwright install chromium
//   npm run build:pages
//   npm run test:e2e
let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('This test needs Playwright:\n  npm i -D playwright && npx playwright install chromium');
  process.exit(1);
}
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const { createAgentFolder } = createRequire(import.meta.url)('../../../desktop/agentFolder.js');

const PORT = 4873;
const ROOT = new URL('../../web-build', import.meta.url).pathname;
const TYPES = { '.html':'text/html', '.js':'text/javascript', '.json':'application/json', '.ico':'image/x-icon', '.png':'image/png' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]).replace(/^\/Claude/, '') || '/';
  if (p === '/' || !path.extname(p)) p = '/index.html';
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT) || !fs.existsSync(file)) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise(r => server.listen(PORT, r));


const drive = fs.mkdtempSync(path.join(os.tmpdir(), 'dayflow-drive-'));
const folder = createAgentFolder(drive);
folder.ensure();
const drop = (name, value) => fs.writeFileSync(path.join(folder.dirs.inbox, name), JSON.stringify(value));
const inDir = d => fs.readdirSync(d).filter(n => !fs.statSync(path.join(d, n)).isDirectory()).sort();

const USER = { id: 'user-1', email: 't@example.com', aud: 'authenticated', role: 'authenticated' };
const SESSION = {
  access_token: 'stub-access', token_type: 'bearer', expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'stub-refresh', user: USER,
};
let vault = null;
const rows = new Map();
const suggestionRows = new Map();

const executablePath = process.env.PLAYWRIGHT_CHROMIUM || undefined;
const browser = await chromium.launch(executablePath ? { executablePath } : {});
let pass = 0, fail = 0;
const ok = (l, c, x = '') => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${l}${c ? '' : '  ' + x}`); };
const pageErrors = [];

const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 430, height: 900 } });
const page = await ctx.newPage();
page.on('pageerror', e => { pageErrors.push(String(e)); if (process.env.SHOW) console.log('PAGEERROR', String(e).slice(0, 400)); });

// The stand-in for modules/dayflow-inbox. `chosen` is the bookmark: nothing is
// listed until the person has picked the folder. `refuse` is a file provider
// that will not hand a folder over.
let chosen = false;
let refuse = true;
let lists = 0;
await page.exposeFunction('__phoneStatus', () => (chosen ? { ok: true, available: true, folder: 'DayFlow' } : { ok: true, available: false }));
await page.exposeFunction('__phoneList', () => { lists += 1; if (!chosen) throw new Error('no DayFlow folder chosen'); return folder.list(); });
await page.exposeFunction('__phoneSettle', (n, o, r) => folder.settle(n, o, r));
await page.exposeFunction('__phonePick', () => {
  if (refuse) return { ok: false, error: 'iOS did not give access to that folder.' };
  chosen = true;
  return { ok: true, folder: 'DayFlow' };
});
await page.exposeFunction('__phoneForget', () => { chosen = false; return { ok: true }; });
await page.addInitScript(() => {
  const native = {
    status: () => window.__phoneStatus(), list: () => window.__phoneList(),
    settle: (n, o, r) => window.__phoneSettle(n, o, r),
    pickFolder: () => window.__phonePick(), forget: () => window.__phoneForget(),
  };
  // The app's own runtime builds globalThis.expo when it starts, and expects
  // to find nothing there. So nothing is put there: the module is added to
  // whatever the runtime installs, at the moment it installs it — which leaves
  // it findable under expo.modules, as it is on a phone.
  let held;
  Object.defineProperty(globalThis, 'expo', {
    configurable: true,
    get: () => held,
    set: value => {
      held = value;
      if (held && typeof held === 'object') {
        held.modules = { ...(held.modules || {}), DayflowInbox: native };
      }
    },
  });
});

await page.route(u => u.hostname === 'stubproject.supabase.co', r => {
  const req = r.request();
  const p = new URL(req.url()).pathname;
  const json = (value, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
  if (p.startsWith('/auth/v1/signup') || p.startsWith('/auth/v1/token')) return json(SESSION);
  if (p.startsWith('/auth/v1/user')) return json(USER);
  if (p.startsWith('/auth/v1/logout')) return r.fulfill({ status: 204, body: '' });
  if (p.startsWith('/rest/v1/vaults')) {
    if (req.method() === 'GET') return json(vault ? [vault] : []);
    vault = JSON.parse(req.postData() || '{}');
    if (Array.isArray(vault)) [vault] = vault;
    return json([vault], 201);
  }
  if (p.startsWith('/rest/v1/tasks')) {
    if (req.method() === 'GET') return json([...rows.values()]);
    for (const row of JSON.parse(req.postData() || '[]')) rows.set(row.id, row);
    return json([], 201);
  }
  if (p.startsWith('/rest/v1/agent_suggestions')) {
    if (req.method() === 'GET') return json([...suggestionRows.values()]);
    for (const row of JSON.parse(req.postData() || '[]')) suggestionRows.set(row.id, row);
    return json([], 201);
  }
  return json({});
});

const TASK = {
  type: 'new_task', id: 'deal-42-call', title: 'call the refinery about Q1 volumes',
  notes: 'ask about the Djibouti slot', owner: 'me', deal: 'Djibouti diesel', agent: 'deal-bot',
};
drop('first.json', [TASK, { ...TASK, id: 'skip-1', title: 'buy a boat', notes: '' }]);

await page.goto(`http://localhost:${PORT}/Claude/`, { waitUntil: 'networkidle' });
await page.waitForTimeout(900);
let inputs = page.locator('input, textarea');
await inputs.nth(0).fill('https://stubproject.supabase.co');
await inputs.nth(1).fill('sb_publishable_stubkeyabcdefghijkl');
await page.getByText('Connect', { exact: true }).click();
await page.waitForTimeout(1200);
await page.getByText('Create an account').click();
await page.waitForTimeout(300);
inputs = page.locator('input, textarea');
await inputs.nth(0).fill(USER.email);
await inputs.nth(1).fill('a strong master password');
await inputs.nth(2).fill('a strong master password');
await page.getByText('CREATE ACCOUNT', { exact: false }).first().click();
await page.waitForTimeout(2500);
const ack = page.locator('text=/written|saved|wrote|understand|acknowledge/i').first();
if (await ack.count()) await ack.click();
const cont = page.locator('text=/continue|done|open/i').first();
if (await cont.count()) await cont.click();
await page.waitForTimeout(3500);

const body = () => page.evaluate(() => document.body.innerText);

// ── Before a folder is chosen ──
let text = await body();
ok('nothing is collected before a folder is chosen', inDir(folder.dirs.inbox).length === 1 && !/Suggested \d/.test(text), text.slice(0, 200));
ok('and nothing proposed is on the page', !/refinery/i.test(text) && !/boat/i.test(text));

await page.getByLabel('Projects').click();
// The tab appears once sharing has answered, which can be a moment after the
// page itself.
await page.getByText(/^Suggested( \d+)?$/).first().waitFor({ timeout: 15000 });
await page.getByText(/^Suggested( \d+)?$/).first().click();
await page.waitForTimeout(400);
text = await body();
ok('the page offers to collect here, and says how', /To collect on this iPhone without a Mac/.test(text) && /Choose folder/.test(text), text.slice(0, 600));
ok('it offers no switch to write tasks to Google Drive', !/Write my tasks to Google Drive/.test(text));

// ── A file provider that will not hand the folder over ──
await page.getByLabel('Choose the DayFlow folder').click();
await page.waitForTimeout(600);
text = await body();
ok('a refusal is said on screen, in iOS\'s words', /That folder could not be used: iOS did not give access to that folder\./.test(text), text.slice(0, 700));
ok('and nothing was collected', inDir(folder.dirs.inbox).length === 1 && /Nothing waiting/.test(text));

// ── The folder is given ──
refuse = false;
await page.getByLabel('Choose the DayFlow folder').click();
await page.waitForTimeout(2500);
text = await body();
ok('once given, the phone says where it collects from', /This iPhone now collects from “DayFlow”/.test(text) && /whenever DayFlow is opened/.test(text), text.slice(0, 700));
ok('and collects at once: two waiting', /Suggested 2/.test(text));
ok('the file it read moved to processed/', inDir(folder.dirs.processed).includes('first.json') && inDir(folder.dirs.inbox).length === 0);

// ── The tap ──
await page.getByLabel('Accept: call the refinery about Q1 volumes').click();
await page.waitForTimeout(600);
await page.getByLabel('Dismiss: buy a boat').click();
await page.waitForTimeout(2500);
await page.getByText('Everything', { exact: true }).click();
await page.waitForTimeout(800);
text = await body();
ok('the accepted one is a task', /Call the refinery about Q1 volumes/.test(text), text.slice(0, 400));
ok('the dismissed one never reached the page', !/boat/i.test(text));
ok('what it collected is shared for other devices, as ciphertext', suggestionRows.size === 2
  && !/refinery|boat|deal-bot/i.test(JSON.stringify([...suggestionRows.values()])));

// ── A bad file, read on the phone ──
drop('bad.json', { ...TASK, id: 'x', due: 'next week' });
// The row may already be showing; Projects toggles it, so only ask when it is not.
if (!(await page.getByText(/^Suggested( \d+)?$/).count())) {
  await page.getByLabel('Projects').click();
  await page.waitForTimeout(300);
}
await page.getByText(/^Suggested( \d+)?$/).first().click();
await page.waitForTimeout(300);
await page.getByLabel('Check the inbox now').click();
await page.waitForTimeout(2000);
ok('a file that fails the checks is rejected with its reason, on the phone as on the Mac',
  inDir(folder.dirs.rejected).includes('bad.json')
  && fs.readFileSync(path.join(folder.dirs.rejected, 'bad.json.reason.txt'), 'utf8').includes('due must be'));

// ── Taking the folder back ──
const before = lists;
await page.getByLabel('Stop collecting on this iPhone').click();
await page.waitForTimeout(800);
drop('later.json', { ...TASK, id: 'later-1', title: 'ring the bank' });
await page.getByLabel('Check the inbox now').click();
await page.waitForTimeout(2000);
text = await body();
ok('after Stop, the folder is no longer read', inDir(folder.dirs.inbox).includes('later.json') && !/ring the bank/i.test(text), `lists ${before} -> ${lists}`);
ok('and the page offers to choose again', /Choose folder/.test(text));

ok('no page errors', pageErrors.length === 0, pageErrors.join(' | '));

console.log(`\n${pass} passed, ${fail} failed`);
await browser.close();
server.close();
fs.rmSync(drive, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
