// The agent inbox on a phone: the same four calls the Mac app's window is
// given (desktop/preload.js), answered by modules/dayflow-inbox instead.
//
// On the Mac the folder is found in Google Drive for desktop. A phone has no
// such thing, so the person picks the DayFlow folder once in the Files app, and
// iOS gives this app that folder and nothing else. No Google sign-in, here or
// anywhere.
//
// Null wherever the native module is absent — a browser, Android, a build made
// before it existed — and the app then behaves exactly as it did.

function nativeModule() {
  try {
    const found = globalThis.expo && globalThis.expo.modules && globalThis.expo.modules.DayflowInbox;
    return found && typeof found.list === 'function' ? found : null;
  } catch {
    return null;
  }
}

// What a refusal from the native side is turned into: the same { ok, error }
// the Mac's bridge answers with, so nothing above this has to know which it is
// talking to.
function failed(err) {
  return { ok: false, error: String(err && err.message ? err.message : err).slice(0, 300) };
}

export function wrapPhoneInbox(native) {
  if (!native) return null;
  return {
    kind: 'phone',
    status: async () => {
      try {
        const s = await native.status();
        return { ok: true, available: !!(s && s.available), folder: (s && s.folder) || '' };
      } catch (err) {
        return { ...failed(err), available: false };
      }
    },
    list: async () => {
      try {
        const files = await native.list();
        return { ok: true, files: Array.isArray(files) ? files : [] };
      } catch (err) {
        return failed(err);
      }
    },
    settle: async (name, outcome, reason) => {
      try {
        return await native.settle(String(name), String(outcome), String(reason || ''));
      } catch (err) {
        return failed(err);
      }
    },
    // Only the Mac writes the export: it is a file for agents on a desk to
    // read, and the switch for it is not offered here.
    writeExport: async () => ({ ok: false, error: 'the export is written by the Mac app' }),
    choose: async () => {
      try {
        return await native.pickFolder();
      } catch (err) {
        return failed(err);
      }
    },
    forget: async () => {
      try {
        return await native.forget();
      } catch (err) {
        return failed(err);
      }
    },
  };
}

export function phoneInbox() {
  return wrapPhoneInbox(nativeModule());
}
