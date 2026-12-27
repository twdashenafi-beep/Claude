#!/usr/bin/env node

// The DayFlow API server.
//
// It exists for one reason: the Anthropic key must never ship in the app
// bundle, which anyone who installs DayFlow can read. The key lives here, the
// app calls this, and the app works without it — everything except one
// paragraph of the daily briefing is offline behaviour.
//
//   GET  /health      counters, limits, and whether the key is set
//   POST /ai/summary  a few sentences over today's work
//
// Run it with `npm run api`. SETUP.md § Optional services is the user-facing
// half of this file; the two are meant to stay in step.
//
// Privacy note, because this file is the exception to the rule in CLAUDE.md:
// task titles arrive here in readable form. That is the whole cost of the
// feature and it is why the endpoint is off unless a key is set. Nothing here
// writes a title to a log, to disk, or to anywhere but the model request.

import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';

const PORT = Number(process.env.PORT || process.env.DAYFLOW_API_PORT || 3001);
const HOST = process.env.HOST || '127.0.0.1';

// Opus 5.6 is the default because quality is the point of the paragraph; it is
// also the line item that scales with usage, so it is one variable to change.
// Prices are per million tokens, for the arithmetic SETUP.md asks you to do.
const MODEL = process.env.AI_MODEL || 'claude-opus-5-6';

const RATE_LIMIT = positiveInt(process.env.AI_RATE_LIMIT, 30);      // per caller, per hour
const DAILY_CEILING = positiveInt(process.env.AI_DAILY_CEILING, 2000); // all callers, per day
const MAX_TASKS = 60;          // fixed: a briefing longer than this is not a briefing
const MAX_BODY_BYTES = 256 * 1024;
const MAX_TITLE_CHARS = 500;
const HOUR = 60 * 60 * 1000;

// Behind a proxy the socket address is the proxy's, so every caller would share
// one bucket. Opt in only when a proxy you trust sets the header.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

// ── Limits ───────────────────────────────────────────────────────────────────
//
// In memory, so they reset on restart and count per process. Behind more than
// one instance each would grant the full quota — SETUP.md says so, and that is
// the point at which these want to move to Redis or the database.

const callers = new Map(); // ip -> number[] of request times
let day = today();
let dayCount = 0;

function today() {
  return new Date().toISOString().slice(0, 10);
}

function rollDay() {
  const now = today();
  if (now !== day) {
    day = now;
    dayCount = 0;
  }
}

/** @returns {{ok: true} | {ok: false, status: number, retryAfter?: number}} */
function spend(ip) {
  rollDay();
  if (dayCount >= DAILY_CEILING) return { ok: false, status: 503 };

  const now = Date.now();
  const seen = (callers.get(ip) || []).filter(t => now - t < HOUR);
  if (seen.length >= RATE_LIMIT) {
    const retryAfter = Math.max(1, Math.ceil((seen[0] + HOUR - now) / 1000));
    callers.set(ip, seen);
    return { ok: false, status: 429, retryAfter };
  }

  seen.push(now);
  callers.set(ip, seen);
  dayCount += 1;
  return { ok: true };
}

// Callers that have gone quiet should not sit in memory for the life of the
// process. Nothing here is per-person data — an address and some timestamps —
// but a map that only grows is a leak however small each entry is.
function sweep() {
  const cutoff = Date.now() - HOUR;
  for (const [ip, times] of callers) {
    const live = times.filter(t => t > cutoff);
    if (live.length) callers.set(ip, live);
    else callers.delete(ip);
  }
}

// ── Request helpers ──────────────────────────────────────────────────────────

class BadRequest extends Error {}

function clientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return req.socket.remoteAddress || 'unknown';
}

function send(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // Stop reading, but leave the socket alive: destroying it here means
        // the caller gets a connection reset instead of being told why.
        req.pause();
        const err = new BadRequest(`Request body is larger than ${MAX_BODY_BYTES} bytes`);
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new BadRequest('Request body must be a JSON object'));
        }
        resolve(parsed);
      } catch {
        reject(new BadRequest('Request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const GROUPS = new Set(['late', 'today', 'tomorrow', 'waiting']);

/**
 * What the app may send. Anything else is dropped rather than forwarded: this
 * is the one request that carries readable task text, so it carries as little
 * as the paragraph needs.
 */
function readTasks(body) {
  const raw = body.tasks;
  if (!Array.isArray(raw)) throw new BadRequest("Send 'tasks' as an array");
  if (raw.length > MAX_TASKS) {
    throw new BadRequest(`Too many tasks: ${raw.length}, the limit is ${MAX_TASKS}`);
  }
  return raw.map((task, i) => {
    if (!task || typeof task !== 'object') throw new BadRequest(`Task ${i} is not an object`);
    const title = String(task.title ?? '').trim();
    if (!title) throw new BadRequest(`Task ${i} has no title`);
    const group = GROUPS.has(task.group) ? task.group : 'today';
    return {
      // Truncated rather than refused: a long title is the person's business,
      // and the briefing should not fail because of one.
      title: title.length > MAX_TITLE_CHARS ? `${title.slice(0, MAX_TITLE_CHARS - 1)}…` : title,
      group,
      due: typeof task.due === 'string' ? task.due.slice(0, 40) : null,
      person: typeof task.person === 'string' ? task.person.trim().slice(0, 120) : null,
    };
  });
}

// ── The model call ───────────────────────────────────────────────────────────

const SYSTEM = `You write one short paragraph for the top of a daily task briefing.

Rules:
- Two or three sentences. No lists, no headings, no preamble, no sign-off.
- Say what the shape of the day is: what is pressing, what can wait, where the load sits.
- Name specific work when it earns the words. Do not restate the whole list — the list is on screen underneath you.
- Plain, honest and specific. If the day is light, say so. If it is overloaded, say that instead of encouraging them.
- Address the person as "you". UK English. No emoji.`;

function describe(tasks, done) {
  const lines = [];
  for (const group of ['late', 'today', 'tomorrow', 'waiting']) {
    const inGroup = tasks.filter(t => t.group === group);
    if (!inGroup.length) continue;
    const heading = { late: 'Overdue', today: 'Today', tomorrow: 'Tomorrow', waiting: 'Waiting on other people' }[group];
    lines.push(`${heading}:`);
    for (const t of inGroup) {
      const bits = [t.title];
      if (t.due) bits.push(`due ${t.due}`);
      if (t.person) bits.push(`owed by ${t.person}`);
      lines.push(`- ${bits.join(' — ')}`);
    }
  }
  if (!lines.length) lines.push('Nothing is scheduled.');
  if (done > 0) lines.push(`\nFinished already today: ${done}.`);
  return lines.join('\n');
}

function makeClient() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  // ANTHROPIC_BASE_URL lets the tests point this at a stub, and lets you put a
  // gateway in front of the model without touching the code.
  const options = { apiKey };
  if (process.env.ANTHROPIC_BASE_URL) options.baseURL = process.env.ANTHROPIC_BASE_URL;
  return new Anthropic(options);
}

async function summarise(client, tasks, done) {
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 4096,
    // Thinking cannot be turned off on this model, and a briefing paragraph is
    // not hard work, so effort is where the spend is kept down.
    output_config: { effort: 'low' },
    // A refusal would otherwise end the turn with nothing; this re-runs the
    // same request on a fallback model inside the same call.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: SYSTEM,
    messages: [{ role: 'user', content: describe(tasks, done) }],
  });

  if (response.stop_reason === 'refusal') {
    const err = new Error('The model declined to write this summary');
    err.statusCode = 502;
    throw err;
  }

  const text = response.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
    .trim();

  if (!text) {
    const err = new Error('The model returned no summary');
    err.statusCode = 502;
    throw err;
  }
  return { text, model: response.model };
}

// ── Server ───────────────────────────────────────────────────────────────────

export function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const method = req.method || 'GET';

    try {
      if (method === 'GET' && url.pathname === '/health') {
        rollDay();
        sweep();
        return send(res, 200, {
          ok: true,
          app: 'dayflow-api',
          ai: process.env.ANTHROPIC_API_KEY ? 'configured' : 'no key — /ai/summary returns 503',
          model: MODEL,
          limits: {
            perCallerPerHour: RATE_LIMIT,
            dailyCeiling: DAILY_CEILING,
            tasksPerRequest: MAX_TASKS,
            bodyBytes: MAX_BODY_BYTES,
            titleChars: MAX_TITLE_CHARS,
          },
          counters: { day, today: dayCount, remainingToday: Math.max(0, DAILY_CEILING - dayCount), callers: callers.size },
        });
      }

      if (method === 'POST' && url.pathname === '/ai/summary') {
        const client = makeClient();
        if (!client) {
          return send(res, 503, { error: 'No ANTHROPIC_API_KEY is set, so there is no summary to give.' });
        }

        const body = await readBody(req);
        const tasks = readTasks(body);
        const done = Number.isFinite(body.done) && body.done > 0 ? Math.floor(body.done) : 0;

        // Spent after validation so a malformed request cannot burn a caller's
        // quota, and before the model call so nothing bills past the ceiling.
        const allowed = spend(clientIp(req));
        if (!allowed.ok) {
          if (allowed.status === 429) {
            return send(res, 429,
              { error: `More than ${RATE_LIMIT} requests in an hour. Try again in ${allowed.retryAfter}s.` },
              { 'Retry-After': String(allowed.retryAfter) });
          }
          return send(res, 503, { error: `The daily ceiling of ${DAILY_CEILING} requests is spent. It resets at midnight UTC.` });
        }

        const { text, model } = await summarise(client, tasks, done);
        return send(res, 200, { summary: text, model });
      }

      if (method === 'OPTIONS') {
        res.writeHead(204, { Allow: 'GET, POST, OPTIONS' });
        return res.end();
      }

      return send(res, 404, { error: `No route for ${method} ${url.pathname}` });
    } catch (err) {
      if (err instanceof BadRequest) return send(res, err.statusCode || 400, { error: err.message });
      if (err?.statusCode) return send(res, err.statusCode, { error: err.message });
      if (err?.status === 401 || err?.status === 403) {
        return send(res, 502, { error: 'The Anthropic key was refused. Check ANTHROPIC_API_KEY.' });
      }
      if (err?.status === 429) {
        return send(res, 429, { error: 'Anthropic rate-limited this key. Try again shortly.' }, { 'Retry-After': '30' });
      }
      // The body held readable task titles, so nothing derived from it is
      // logged: an API error's message is upstream text, and upstream text can
      // quote what was sent. Name and status are enough to debug from.
      const note = err?.status
        ? `${err.name || 'APIError'} ${err.status} ${err?.error?.error?.type || ''}`.trim()
        : err?.message || String(err);
      process.stderr.write(`dayflow-api: ${note}\n`);
      return send(res, 502, { error: 'The summary could not be generated.' });
    }
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const server = createServer();
  const timer = setInterval(sweep, HOUR);
  timer.unref?.();

  server.listen(PORT, HOST, () => {
    const key = process.env.ANTHROPIC_API_KEY;
    process.stdout.write(
      `\n  DayFlow API on http://${HOST}:${PORT}\n` +
      `  ── model  ${MODEL}\n` +
      `  ── key    ${key ? 'set' : 'not set — /ai/summary will return 503'}\n` +
      `  ── limits ${RATE_LIMIT}/caller/hour, ${DAILY_CEILING}/day\n\n`
    );
  });

  server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
      process.stderr.write(`dayflow-api: port ${PORT} is already in use.\n`);
      process.exit(1);
    }
    throw err;
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => server.close(() => process.exit(0)));
  }
}
