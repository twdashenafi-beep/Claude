// The API server: the key stays here, the limits hold, and the titles that
// pass through are never written anywhere.
//
// No request reaches Anthropic. ANTHROPIC_BASE_URL points the SDK at a stub on
// localhost, so the whole path is exercised — request shape, response parsing,
// refusals, upstream errors — without spending anything.
//
// Run with `npm test`.

import http from 'node:http';

let pass = 0, fail = 0;
const ok = (label, cond, extra = '') => {
  cond ? pass++ : fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + extra}`);
};

// ── A stand-in for the Anthropic API ─────────────────────────────────────────

const seen = [];
let reply = { kind: 'text', text: 'A steady morning: two things are late and the rest can wait.' };

const upstream = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => (body += c));
  req.on('end', () => {
    seen.push({ path: req.url, headers: req.headers, body: JSON.parse(body || '{}') });
    const json = payload => {
      const text = JSON.stringify(payload);
      res.writeHead(payload.__status || 200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
      res.end(text);
    };
    if (reply.kind === 'text') {
      return json({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-6',
        content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: reply.text }],
        stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 20 } });
    }
    if (reply.kind === 'refusal') {
      return json({ id: 'msg_2', type: 'message', role: 'assistant', model: 'claude-opus-5-6',
        content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' },
        usage: { input_tokens: 10, output_tokens: 0 } });
    }
    if (reply.kind === 'empty') {
      return json({ id: 'msg_3', type: 'message', role: 'assistant', model: 'claude-opus-5-6',
        content: [{ type: 'text', text: '   ' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 0 } });
    }
    const text = JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid key' } });
    res.writeHead(401, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
  });
});

await new Promise(r => upstream.listen(0, '127.0.0.1', r));
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${upstream.address().port}`;

// ── Boot the server under test ───────────────────────────────────────────────

process.env.ANTHROPIC_API_KEY = 'sk-ant-test-not-a-real-key';
process.env.AI_RATE_LIMIT = '3';
process.env.AI_DAILY_CEILING = '6';
// So each section can act as its own caller and the per-caller bucket is real.
process.env.TRUST_PROXY = '1';

const { createServer } = await import('../api-server.mjs');
const server = createServer();
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const call = async (method, path, body, who = 'main') => {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.0.0.${who.length}${who.charCodeAt(0)}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, data, headers: res.headers };
};

const task = (title, extra = {}) => ({ title, group: 'today', ...extra });

// ── /health ──────────────────────────────────────────────────────────────────

{
  const { status, data } = await call('GET', '/health');
  ok('health answers 200', status === 200, String(status));
  ok('health says the key is configured', data.ai === 'configured', data.ai);
  ok('health shows the limits', data.limits.perCallerPerHour === 3 && data.limits.dailyCeiling === 6
    && data.limits.tasksPerRequest === 60 && data.limits.titleChars === 500, JSON.stringify(data.limits));
  ok('health shows the counters', data.counters.today === 0 && data.counters.remainingToday === 6,
    JSON.stringify(data.counters));
}

// ── The summary itself ───────────────────────────────────────────────────────

{
  const { status, data } = await call('POST', '/ai/summary', {
    tasks: [task('Call Mekdi', { due: '19:00' }), { title: 'Pay the invoice', group: 'late' },
      { title: 'Deposit', group: 'waiting', person: 'Abel' }],
    done: 2,
  });
  ok('a summary comes back', status === 200 && typeof data.summary === 'string' && data.summary.length > 0,
    JSON.stringify(data).slice(0, 120));
  ok('it names the model that answered', data.model === 'claude-opus-5-6', data.model);

  const sent = seen.at(-1);
  ok('it asks the configured model', sent.body.model === 'claude-opus-5-6', sent.body.model);
  ok('effort is low, to keep the paragraph cheap', sent.body.output_config?.effort === 'low',
    JSON.stringify(sent.body.output_config));
  ok('no thinking budget is sent (the model rejects one)', sent.body.thinking === undefined,
    JSON.stringify(sent.body.thinking));
  ok('a refusal has somewhere to go', sent.body.fallbacks === 'default', JSON.stringify(sent.body.fallbacks));
  const inHeaders = Object.values(sent.headers).some(v => String(v).includes('sk-ant-test-not-a-real-key'));
  ok('the key travels in a header, never the body', inHeaders
    && !JSON.stringify(sent.body).includes('sk-ant-test'), 'key leaked into the body');

  const prompt = sent.body.messages[0].content;
  ok('the prompt carries the work', prompt.includes('Call Mekdi') && prompt.includes('Pay the invoice'), prompt);
  ok('groups are labelled for the model', prompt.includes('Overdue') && prompt.includes('Waiting on other people'), prompt);
  ok('what is already done is counted, not listed', prompt.includes('Finished already today: 2'), prompt);
}

// ── What the app may send ────────────────────────────────────────────────────

{
  const cases = [
    [{}, /Send 'tasks'/, 'tasks must be an array'],
    [{ tasks: 'everything' }, /Send 'tasks'/, 'a string is not a list of tasks'],
    [{ tasks: [{ title: '  ' }] }, /no title/, 'an empty title is refused'],
    [{ tasks: Array.from({ length: 61 }, (_, i) => task(`t${i}`)) }, /the limit is 60/, '61 tasks is too many'],
  ];
  for (const [body, pattern, label] of cases) {
    const { status, data } = await call('POST', '/ai/summary', body);
    ok(label, status === 400 && pattern.test(data.error || ''), `${status} ${data.error}`);
  }

  const before = seen.length;
  await call('POST', '/ai/summary', { tasks: [{ title: '' }] });
  ok('a rejected request never reaches the model', seen.length === before, 'the stub was called');

  const { status } = await call('POST', '/ai/summary', { tasks: Array.from({ length: 60 }, (_, i) => task(`t${i}`)) });
  ok('exactly 60 tasks is allowed', status === 200, String(status));

  await call('POST', '/ai/summary', { tasks: [task('x'.repeat(900))] });
  const title = seen.at(-1).body.messages[0].content;
  ok('a long title is truncated, not refused', title.includes('…') && !title.includes('x'.repeat(600)),
    `${title.length} chars`);

  const bad = await fetch(`${base}/ai/summary`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json',
  });
  ok('malformed JSON is a 400', bad.status === 400, String(bad.status));

  // An oversized body must come back answered, not as a connection reset.
  const huge = await fetch(`${base}/ai/summary`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tasks: [task('x'.repeat(300 * 1024))] }),
  }).then(r => r.json().then(data => ({ status: r.status, data })), e => ({ status: 0, data: { error: String(e) } }));
  ok('an oversized body is answered, not dropped', huge.status === 413, `${huge.status} ${huge.data.error}`);
  ok('and it says it was the size', /larger than/.test(huge.data.error || ''), huge.data.error);
}

// ── The limits that bound the bill ───────────────────────────────────────────

{
  // Three in an hour was allowed above; this caller is spent.
  const { status, data, headers } = await call('POST', '/ai/summary', { tasks: [task('one more')] });
  ok('over the hourly limit answers 429', status === 429, `${status} ${data.error}`);
  ok('429 says when to come back', Number(headers.get('retry-after')) > 0, String(headers.get('retry-after')));

  const before = seen.length;
  await call('POST', '/ai/summary', { tasks: [task('and another')] });
  ok('a rate-limited request costs nothing', seen.length === before, 'the stub was called');
}

// ── When the model will not answer ───────────────────────────────────────────

{
  reply = { kind: 'refusal' };
  const refused = await call('POST', '/ai/summary', { tasks: [task('something')] }, 'refuser');
  ok('a refusal is not served as a summary', refused.status === 502, `${refused.status} ${refused.data.error}`);
  ok('a refusal says so plainly', /declined/.test(refused.data.error || ''), refused.data.error);

  reply = { kind: 'empty' };
  const blank = await call('POST', '/ai/summary', { tasks: [task('something')] }, 'blanker');
  ok('an empty answer is not served as a summary', blank.status === 502, `${blank.status} ${blank.data.error}`);

  reply = { kind: 'error' };
  const refusedKey = await call('POST', '/ai/summary', { tasks: [task('something')] }, 'keyless');
  ok('a rejected key is reported as a key problem', refusedKey.status === 502
    && /ANTHROPIC_API_KEY/.test(refusedKey.data.error || ''), `${refusedKey.status} ${refusedKey.data.error}`);

  reply = { kind: 'text', text: 'Back to normal.' };
}

// ── The daily ceiling, which no single caller can dodge ──────────────────────

{
  // Six a day, and the sections above have spent some of them. Fresh callers
  // each time, so only the day budget can be what stops this.
  let last = null;
  for (let i = 0; i < 10; i++) {
    last = await call('POST', '/ai/summary', { tasks: [task('one more')] }, `day${i}`);
    if (last.status === 503) break;
  }
  ok('the day runs out however many callers there are', last.status === 503, `${last.status} ${last.data.error}`);
  ok('it says the ceiling is what stopped it', /daily ceiling/.test(last.data.error || ''), last.data.error);

  const health = await call('GET', '/health');
  ok('nothing is left for today', health.data.counters.remainingToday === 0,
    JSON.stringify(health.data.counters));
}

// ── No key at all ────────────────────────────────────────────────────────────

{
  delete process.env.ANTHROPIC_API_KEY;
  const { status, data } = await call('POST', '/ai/summary', { tasks: [task('anything')] });
  ok('no key means 503, not a crash', status === 503 && /ANTHROPIC_API_KEY/.test(data.error || ''),
    `${status} ${data.error}`);

  const health = await call('GET', '/health');
  ok('health says the key is missing', /no key/.test(health.data.ai), health.data.ai);
  ok('health still answers without a key', health.status === 200, String(health.status));
}

// ── Routing ──────────────────────────────────────────────────────────────────

{
  const { status } = await call('GET', '/nope');
  ok('an unknown route is a 404', status === 404, String(status));
}

server.close();
upstream.close();

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
