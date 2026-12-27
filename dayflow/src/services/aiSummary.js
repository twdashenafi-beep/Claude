// The one paragraph that is not computed on this device.
//
// Everything else in the briefing is worked out here from tasks that never
// leave the phone. This asks the DayFlow API server to read the morning and
// say what shape it is in, which means the titles in it travel in readable
// form — the only place in DayFlow where that happens.
//
// So it is off until the person turns it on, and three things have to be true
// before a request is made: the switch is on, EXPO_PUBLIC_API_URL points
// somewhere, and the server has a key. Any of them missing is not an error,
// it is the normal state of a fresh install.
//
// What travels is built in payloadFor and nothing else: a title, which of the
// four lists it came from, a time if it has one, and a first name for what
// somebody owes you. No ids, no notes, no dates of birth of anything.

export const AI_SUMMARY_KEY = '@dayflow_ai_summary';

// The server's own cap. Sending more is a 400, so the morning is trimmed to
// what matters first rather than refused.
const MAX_TASKS = 60;

export function apiUrl() {
  const raw = String(process.env.EXPO_PUBLIC_API_URL || '').trim();
  return raw ? raw.replace(/\/+$/, '') : '';
}

/** The order a morning is read in, so the trim takes the least useful last. */
const ORDER = [
  ['late', sum => sum.late],
  ['today', sum => sum.today],
  ['waiting', sum => sum.waiting],
  ['tomorrow', sum => sum.tomorrow],
];

export function payloadFor(sum) {
  const tasks = [];
  for (const [group, pick] of ORDER) {
    for (const task of pick(sum) || []) {
      if (tasks.length >= MAX_TASKS) break;
      const title = String(task?.title || '').trim();
      if (!title) continue;
      const entry = { title, group };
      // A time only where one was actually set: a stamp every undated task
      // carries is not a time anybody chose.
      if (task.dueTime) entry.due = String(task.dueTime);
      if (group === 'waiting' && task.owePerson) entry.person = String(task.owePerson).trim();
      tasks.push(entry);
    }
  }
  return { tasks, done: Array.isArray(sum?.done) ? sum.done.length : 0 };
}

/**
 * Two payloads that would produce the same paragraph should not be paid for
 * twice. The day is in the key because the same list means something different
 * on a different morning.
 */
export function cacheKey(payload, at = new Date()) {
  const day = new Date(at);
  const stamp = Number.isNaN(day.getTime()) ? 'unknown' : day.toISOString().slice(0, 10);
  const body = payload.tasks
    .map(t => `${t.group}|${t.title}|${t.due || ''}|${t.person || ''}`)
    .join('\n');
  return `${stamp}\n${payload.done}\n${body}`;
}

const cache = new Map();

/** For the tests, and for a person who turns the switch off and on again. */
export function forget() {
  cache.clear();
}

/**
 * Never throws and never rejects: the briefing has to render either way, and a
 * summary that cannot be fetched is a missing paragraph, not a broken morning.
 *
 * @returns {Promise<{text: string} | {error: string}>}
 */
export async function fetchSummary(sum, options = {}) {
  const {
    url = apiUrl(),
    fetchImpl = typeof fetch === 'function' ? fetch : null,
    signal,
    at = new Date(),
    timeoutMs = 20000,
  } = options;

  // Normalised here as well as in apiUrl, because a caller can pass one in.
  const base = String(url || '').trim().replace(/\/+$/, '');
  if (!base) return { error: 'No summary server is configured.' };
  if (!fetchImpl) return { error: 'This device cannot make requests.' };
  if (!sum) return { error: 'There is nothing to summarise yet.' };

  const payload = payloadFor(sum);
  if (!payload.tasks.length) return { error: 'There is nothing to summarise yet.' };

  const key = cacheKey(payload, at);
  const hit = cache.get(key);
  if (hit) return { text: hit };

  // Our own timeout, because a phone on a bad connection should not leave the
  // briefing waiting on a spinner for the length of the platform default.
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  const onOuterAbort = () => controller?.abort();
  if (signal && controller) signal.addEventListener?.('abort', onOuterAbort);

  try {
    const res = await fetchImpl(`${base}/ai/summary`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller ? controller.signal : signal,
    });

    let data = {};
    try {
      data = await res.json();
    } catch { /* an error status with no body is still an error status */ }

    if (res.status === 503) return { error: data.error || 'No summary is configured on the server.' };
    if (res.status === 429) return { error: data.error || 'Too many summaries for now. Try later.' };
    if (!res.ok) return { error: data.error || `The server answered ${res.status}.` };

    const text = String(data.summary || '').trim();
    if (!text) return { error: 'The server sent an empty summary.' };

    cache.set(key, text);
    return { text };
  } catch (err) {
    if (err?.name === 'AbortError') return { error: 'The summary took too long.' };
    // The message, not the request: the body held readable titles.
    return { error: 'The summary server could not be reached.' };
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && controller) signal.removeEventListener?.('abort', onOuterAbort);
  }
}
