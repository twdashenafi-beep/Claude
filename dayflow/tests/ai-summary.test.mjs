// The briefing summary: what travels, what does not, and what happens when
// the server is not there.
//
// This is the only request DayFlow makes that carries readable task titles, so
// most of what is checked here is the shape of that payload — that it holds
// the four fields it is allowed to hold and nothing else off the task object.
//
// Run with `npm test`.

import { payloadFor, cacheKey, fetchSummary, forget, apiUrl } from '../src/services/aiSummary.js';

let pass = 0, fail = 0;
const ok = (label, cond, extra = '') => {
  cond ? pass++ : fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + extra}`);
};

const task = (title, extra = {}) => ({
  id: `id-${title}`, title, notes: 'private notes', createdAt: '2026-01-01T00:00:00.000Z',
  dueDate: '2026-12-27', completed: false, ...extra,
});

const brief = (over = {}) => ({
  from: new Date(2026, 11, 27), to: new Date(2026, 11, 27, 9),
  late: [], today: [], tomorrow: [], waiting: [], done: [], people: 0, ...over,
});

// ── What travels ─────────────────────────────────────────────────────────────

{
  const sum = brief({
    late: [task('Pay the invoice')],
    today: [task('Call Mekdi', { dueTime: '19:00' })],
    tomorrow: [task('Draft the summary')],
    waiting: [task('Deposit', { taskType: 'done_for_me', owePerson: 'Abel' })],
    done: [task('Already finished'), task('Also finished')],
  });
  const payload = payloadFor(sum);

  ok('every list is represented', payload.tasks.length === 4, String(payload.tasks.length));
  ok('the morning is ordered late, today, waiting, tomorrow',
    payload.tasks.map(t => t.group).join(',') === 'late,today,waiting,tomorrow',
    payload.tasks.map(t => t.group).join(','));
  ok('finished work is a count, never a list',
    payload.done === 2 && !JSON.stringify(payload).includes('Already finished'),
    JSON.stringify(payload.done));

  const keys = new Set(payload.tasks.flatMap(t => Object.keys(t)));
  ok('only four fields can ever travel',
    [...keys].every(k => ['title', 'group', 'due', 'person'].includes(k)), [...keys].join(','));

  const wire = JSON.stringify(payload);
  ok('no notes travel', !wire.includes('private notes'), wire);
  ok('no ids travel', !wire.includes('id-'), wire);
  ok('no timestamps travel', !wire.includes('2026-01-01'), wire);

  ok('a time is sent only where one was set',
    payload.tasks.find(t => t.group === 'today').due === '19:00'
    && payload.tasks.find(t => t.group === 'late').due === undefined,
    JSON.stringify(payload.tasks));
  ok('who owes you is sent with what they owe',
    payload.tasks.find(t => t.group === 'waiting').person === 'Abel',
    JSON.stringify(payload.tasks));
}

{
  const sum = brief({ today: [task('real'), task('   '), task(''), { title: null }] });
  ok('a task with no title is dropped, not sent blank', payloadFor(sum).tasks.length === 1,
    JSON.stringify(payloadFor(sum).tasks));
}

{
  // The server refuses more than sixty, so the morning is trimmed here first.
  const sum = brief({
    late: Array.from({ length: 50 }, (_, i) => task(`late ${i}`)),
    today: Array.from({ length: 50 }, (_, i) => task(`today ${i}`)),
    tomorrow: [task('tomorrow one')],
  });
  const payload = payloadFor(sum);
  ok('never more than the server accepts', payload.tasks.length === 60, String(payload.tasks.length));
  ok('and what is dropped is the least urgent',
    payload.tasks.filter(t => t.group === 'late').length === 50
    && !payload.tasks.some(t => t.group === 'tomorrow'),
    payload.tasks.map(t => t.group).join(',').slice(0, 60));
}

// ── Not paying twice for the same morning ────────────────────────────────────

{
  const sum = brief({ today: [task('Call Mekdi', { dueTime: '19:00' })] });
  const payload = payloadFor(sum);
  const day = new Date(2026, 11, 27, 9);
  ok('the same morning is the same key', cacheKey(payload, day) === cacheKey(payload, day));
  ok('a different day is a different key',
    cacheKey(payload, day) !== cacheKey(payload, new Date(2026, 11, 28, 9)));
  ok('a changed list is a different key',
    cacheKey(payload, day) !== cacheKey(payloadFor(brief({ today: [task('Something else')] })), day));
}

// ── Talking to the server ────────────────────────────────────────────────────

const stub = (status, body, record = []) => async (url, init) => {
  record.push({ url, init, body: JSON.parse(init.body) });
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
};

const sum = brief({ today: [task('Call Mekdi', { dueTime: '19:00' })] });

{
  forget();
  const calls = [];
  const result = await fetchSummary(sum, { url: 'http://api.test', fetchImpl: stub(200, { summary: '  A steady day.  ' }, calls) });
  ok('a summary comes back trimmed', result.text === 'A steady day.', JSON.stringify(result));
  ok('it posts to /ai/summary', calls[0].url === 'http://api.test/ai/summary', calls[0].url);
  ok('a trailing slash in the configured URL does not double up',
    (await fetchSummary(brief({ today: [task('other')] }),
      { url: 'http://api.test/', fetchImpl: stub(200, { summary: 'x' }, calls) }),
      calls.at(-1).url === 'http://api.test/ai/summary'), calls.at(-1).url);
}

{
  forget();
  const calls = [];
  const impl = stub(200, { summary: 'Cached answer.' }, calls);
  await fetchSummary(sum, { url: 'http://api.test', fetchImpl: impl });
  const again = await fetchSummary(sum, { url: 'http://api.test', fetchImpl: impl });
  ok('the same morning is not paid for twice', calls.length === 1, `${calls.length} requests`);
  ok('and the cached paragraph is returned', again.text === 'Cached answer.', JSON.stringify(again));

  forget();
  await fetchSummary(sum, { url: 'http://api.test', fetchImpl: impl });
  ok('switching it off and on asks again', calls.length === 2, `${calls.length} requests`);
}

// ── When there is no summary to be had ───────────────────────────────────────

{
  for (const [label, options, pattern] of [
    ['no server configured is not an error state', { url: '' }, /No summary server/],
    ['nothing to summarise is said plainly', { url: 'http://api.test', fetchImpl: stub(200, {}) , sum: brief() }, /nothing to summarise/i],
  ]) {
    forget();
    const result = await fetchSummary(options.sum || sum, { ...options });
    ok(label, !result.text && pattern.test(result.error || ''), JSON.stringify(result));
  }
}

{
  const cases = [
    [503, { error: 'No ANTHROPIC_API_KEY is set, so there is no summary to give.' }, /ANTHROPIC_API_KEY/],
    [429, { error: 'More than 30 requests in an hour. Try again in 42s.' }, /Try again/],
    [502, { error: 'The summary could not be generated.' }, /could not be generated/],
    [500, {}, /answered 500/],
    [200, { summary: '   ' }, /empty summary/],
  ];
  for (const [status, body, pattern] of cases) {
    forget();
    const result = await fetchSummary(sum, { url: 'http://api.test', fetchImpl: stub(status, body) });
    ok(`${status} is reported, not thrown`, !result.text && pattern.test(result.error || ''),
      JSON.stringify(result));
  }
}

{
  forget();
  const result = await fetchSummary(sum, {
    url: 'http://api.test',
    fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND api.test'); },
  });
  ok('an unreachable server is a message, not a crash',
    !result.text && /could not be reached/.test(result.error || ''), JSON.stringify(result));
  ok('and the failure never quotes the request',
    !JSON.stringify(result).includes('Call Mekdi'), JSON.stringify(result));
}

{
  forget();
  const result = await fetchSummary(sum, {
    url: 'http://api.test',
    timeoutMs: 10,
    fetchImpl: (url, init) => new Promise((resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }),
  });
  ok('a hung server gives up rather than hanging the briefing',
    !result.text && /too long/.test(result.error || ''), JSON.stringify(result));
}

{
  forget();
  const bad = await fetchSummary(sum, {
    url: 'http://api.test',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error('not json'); } }),
  });
  ok('a non-JSON answer is handled', !bad.text && !!bad.error, JSON.stringify(bad));
}

// ── Where the URL comes from ─────────────────────────────────────────────────

{
  const before = process.env.EXPO_PUBLIC_API_URL;
  delete process.env.EXPO_PUBLIC_API_URL;
  ok('no configured URL means no summary', apiUrl() === '', apiUrl());
  process.env.EXPO_PUBLIC_API_URL = 'http://localhost:3001/';
  ok('a configured URL loses its trailing slash', apiUrl() === 'http://localhost:3001', apiUrl());
  if (before === undefined) delete process.env.EXPO_PUBLIC_API_URL;
  else process.env.EXPO_PUBLIC_API_URL = before;
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
