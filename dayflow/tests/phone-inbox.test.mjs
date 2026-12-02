// The phone's side of the agent inbox: the wrapper that makes the native
// module answer like the Mac's bridge, and the native module's own files,
// which nothing here can compile. Run with `npm test`.

import fs from 'node:fs';
import { wrapPhoneInbox, phoneInbox } from '../src/services/phoneInbox.js';

let pass = 0, fail = 0;
const ok = (label, cond, extra = '') => {
  cond ? pass++ : fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + extra}`);
};

// ── Where there is no native module ──
ok('a browser, or a build without the module, has no phone inbox', phoneInbox() === null);
ok('and wrapping nothing gives nothing', wrapPhoneInbox(null) === null);

// ── Answering like the Mac's bridge ──
{
  const calls = [];
  const native = {
    status: async () => ({ ok: true, available: true, folder: 'DayFlow' }),
    list: async () => [{ name: 'a.json', text: '{}' }],
    settle: async (...args) => { calls.push(args); return { ok: true, movedTo: 'a.json' }; },
    pickFolder: async () => ({ ok: true, folder: 'DayFlow' }),
    forget: async () => ({ ok: true }),
  };
  const inbox = wrapPhoneInbox(native);
  const status = await inbox.status();
  ok('status says the folder is there, by name', status.ok && status.available && status.folder === 'DayFlow');
  const listed = await inbox.list();
  ok('list is shaped as the Mac answers it', listed.ok && listed.files.length === 1 && listed.files[0].name === 'a.json');
  await inbox.settle('a.json', 'rejected');
  ok('a missing reason reaches the native side as empty text, not undefined', calls[0][2] === '', JSON.stringify(calls[0]));
  ok('choosing passes back what iOS said', (await inbox.choose()).folder === 'DayFlow');
  ok('the export is refused here: only the Mac writes it', (await inbox.writeExport('{}')).ok === false);
}

// ── A native side that throws must not throw into the app ──
{
  const boom = async () => { throw new Error('the folder did not answer'); };
  const inbox = wrapPhoneInbox({ status: boom, list: boom, settle: boom, pickFolder: boom, forget: boom });
  const status = await inbox.status();
  ok('a status that throws reads as no folder', status.ok === false && status.available === false);
  const listed = await inbox.list();
  ok('a list that throws says why', listed.ok === false && /did not answer/.test(listed.error));
  ok('a settle that throws says why', (await inbox.settle('a.json', 'processed')).ok === false);
  ok('a picker that throws says why', /did not answer/.test((await inbox.choose()).error));
  const odd = wrapPhoneInbox({ status: async () => null, list: async () => 'not a list', settle: boom, pickFolder: boom, forget: boom });
  ok('an answer of the wrong shape is no folder and no files',
    (await odd.status()).available === false && (await odd.list()).files.length === 0);
}

// ── The native module, as far as it can be read from here ──
//
// A Swift file cannot be compiled in this suite, and a native module that is
// misnamed compiles perfectly and is simply not there on the phone. These are
// the names that have to agree for it to be found at all.
{
  const root = new URL('../modules/dayflow-inbox/', import.meta.url);
  const config = JSON.parse(fs.readFileSync(new URL('expo-module.config.json', root), 'utf8'));
  const swift = fs.readFileSync(new URL('ios/DayflowInboxModule.swift', root), 'utf8');
  const podspec = fs.readFileSync(new URL('ios/DayflowInbox.podspec', root), 'utf8');
  const js = fs.readFileSync(new URL('../src/services/phoneInbox.js', import.meta.url), 'utf8');

  const declared = config.apple.modules[0];
  ok('the class the config names is the class the Swift file declares',
    new RegExp(`public class ${declared}: Module`).test(swift), declared);
  const name = (/Name\("(\w+)"\)/.exec(swift) || [])[1];
  ok('the name it registers under is the name JavaScript looks for',
    !!name && js.includes(`modules.${name}`), name);
  for (const fn of ['pickFolder', 'status', 'list', 'settle', 'forget']) {
    ok(`the native side defines ${fn}, which JavaScript calls`,
      swift.includes(`AsyncFunction("${fn}")`) && js.includes(`native.${fn}(`));
  }
  ok('the podspec builds the Swift beside it', /source_files\s*=\s*"\*\*\/\*\.\{h,m,swift\}"/.test(podspec));
  ok('it asks for no platform the app does not ship on', JSON.stringify(config.platforms) === '["apple"]');

  // What the module must never be able to do, read off its source.
  ok('it has no way to delete a file', !/removeItem\(/.test(swift));
  ok('it reaches nothing over the network', !/URLSession|URLRequest|http/i.test(swift.replace(/\/\/.*$/gm, '')));
  ok('a file is refused by name before anything is moved',
    swift.indexOf('guard acceptable(name)') > -1 && swift.indexOf('guard acceptable(name)') < swift.indexOf('moveItem('));
  ok('the size limit matches the Mac\'s', /maxFileBytes = 256 \* 1024/.test(swift));
  // A dictionary literal handed to a parameter typed Any has no type to infer,
  // and Swift refuses to compile it. Every one passed to a promise is named first.
  ok('no untyped dictionary literal is handed straight to a promise', !/promise\.resolve\(\[/.test(swift));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
