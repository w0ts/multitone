/**
 * The shared connection (site/multitone-midi.js) on the manager page, in a real headless Chrome with a FAKE Web MIDI
 * injected before the page's scripts (navigator.requestMIDIAccess and navigator.permissions.query replaced; ports that
 * answer nothing). Nothing here opens a MIDI port, and the browser is never granted MIDI.
 *
 *   node scripts/web_connect_check.mjs SITE_URL
 *
 * The permission granted and a Digitone II there: connected at load. No port yet: waiting, then connected when one
 * shows up (statechange); unplugged: disconnected. Eject: disconnected and the automatic connection off, remembered
 * after a reload. No permission yet: nothing asked at load. The port choice only with two Digitone IIs. The row: the
 * connection, the tabs, the (?), WRITE. Prints one JSON report; exits 1 if a check fails, 2 without Chrome.
 */
import { findChrome, openChrome } from "./web_cdp.mjs";

const base = process.argv[2];
const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
const chrome = findChrome();
if (!base || !chrome) {
  console.log(JSON.stringify({ skip: !base ? "usage: SITE_URL" : "no Chrome", checks }));
  process.exit(2);
}

// the fake, configured per load from localStorage "fake.midi": {perm: "granted" | "prompt", pairs: [names]}
const FAKE = `(() => {
  let cfg = { perm: "granted", pairs: [] };
  try { cfg = Object.assign(cfg, JSON.parse(localStorage.getItem("fake.midi") || "{}")); } catch (_) {}
  const inputs = new Map(), outputs = new Map(), ls = new Set();
  const port = (id, name, type) => ({ id, name, type, state: "connected", connection: "closed", open: async () => {}, close: async () => {},
    addEventListener() {}, removeEventListener() {}, send() {}, set onmidimessage(_) {} });
  const access = { inputs, outputs, sysexEnabled: true, onstatechange: null,
    addEventListener(t, f) { if (t === "statechange") ls.add(f); }, removeEventListener(t, f) { ls.delete(f); } };
  const fire = (p) => { const e = { port: p }; ls.forEach((f) => f(e)); if (access.onstatechange) access.onstatechange(e); };
  window.__midi = {
    requests: 0,
    add(name) { const i = port("in-" + name, name, "input"), o = port("out-" + name, name, "output"); inputs.set(i.id, i); outputs.set(o.id, o); fire(i); },
    remove(name) { const i = inputs.get("in-" + name); inputs.delete("in-" + name); outputs.delete("out-" + name); if (i) { i.state = "disconnected"; fire(i); } },
  };
  cfg.pairs.forEach((n) => { const i = port("in-" + n, n, "input"), o = port("out-" + n, n, "output"); inputs.set(i.id, i); outputs.set(o.id, o); });
  Object.defineProperty(navigator, "requestMIDIAccess", { value: async () => { window.__midi.requests++; return access; }, configurable: true });
  Object.defineProperty(navigator, "permissions", { value: { query: async () => ({ state: cfg.perm }) }, configurable: true });
})();`;

const pressed = "document.querySelector('.mconn .mc-main')?.getAttribute('aria-pressed') === 'true'";
let b = null;
try {
  b = await openChrome(chrome);
  await b.inject(FAKE);
  const load = async (cfg, extra = "") => {
    await b.navigate(base + "manager.html");
    await b.evaluate(`localStorage.setItem("fake.midi", ${JSON.stringify(JSON.stringify(cfg))}); ${extra}`);
    await b.reload();
  };
  await load({ perm: "granted", pairs: ["Digitone II"] }, "localStorage.removeItem('multitone.midi.auto')");
  check("permission granted, a Digitone II there: connected at load", await b.waitFor(pressed, 3000));
  const order = await b.evaluate("[...document.querySelector('.mbar').children].map((c) => c.className || c.tagName).join(' | ')");
  check("one row: the connection and the (?) left, the tabs on the right", /^mconn mcon \| quiet mhelp \| spacer \| mtabs$/.test(order), order);
  check("no Connect button, no port selects shown", await b.evaluate("!document.querySelector('#connectBtn')?.offsetParent && !document.querySelector('#outSel')?.offsetParent"));
  // the list always opens, every port pair listed, the Digitone II first (the User, 2026-11-27: "it does not open/list ports")
  check("one Digitone II: its port shown, the list open to choose", await b.evaluate("!document.querySelector('.mc-ports').hidden && !document.querySelector('.mc-ports select').disabled && /Digitone/.test(document.querySelector('.mc-ports select').options[0]?.textContent || '')"));

  await load({ perm: "granted", pairs: [] });
  check("no port yet: waiting, not connected", await b.waitFor(`!(${pressed}) && document.querySelector('.mc-state').textContent === 'waiting'`, 3000));
  await b.evaluate("window.__midi.add('Digitone II')");
  check("a Digitone II shows up: connected (statechange)", await b.waitFor(pressed, 3000));
  await b.evaluate("window.__midi.remove('Digitone II')");
  check("unplugged: disconnected", await b.waitFor(`!(${pressed})`, 3000));
  await b.evaluate("window.__midi.add('Digitone II')");
  check("plugged in again: connected again", await b.waitFor(pressed, 3000));

  await b.click(".mconn .mc-main");
  check("eject: disconnected, the automatic connection off (remembered)", await b.waitFor(`!(${pressed}) && localStorage.getItem('multitone.midi.auto') === '0'`, 2000));
  await load({ perm: "granted", pairs: ["Digitone II"] });
  check("after a reload: stays disconnected", await b.evaluate(`new Promise((r) => setTimeout(() => r(!(${pressed}) && window.__midi.requests === 0), 800))`));
  await b.click(".mconn .mc-main");
  check("the icon again: connected, automatic on", await b.waitFor(`${pressed} && localStorage.getItem('multitone.midi.auto') === '1'`, 3000));

  await load({ perm: "granted", pairs: ["Digitone II", "Digitone II 2"] });
  check("two Digitone IIs: the port choice, with both", await b.waitFor("!document.querySelector('.mc-ports select').disabled && document.querySelectorAll('.mc-ports option').length === 2", 3000));

  await load({ perm: "prompt", pairs: ["Digitone II"] });
  check("no permission yet: nothing asked at load", await b.evaluate(`new Promise((r) => setTimeout(() => r(!(${pressed}) && window.__midi.requests === 0), 800))`));
  await b.click(".mconn .mc-main");
  check("the icon (a click): asked, connected", await b.waitFor(`${pressed} && window.__midi.requests >= 1`, 3000));
  check("no uncaught error", b.errors.length === 0, b.errors.join(" | "));
} catch (e) {
  check("the run", false, e instanceof Error ? e.message : String(e));
} finally {
  if (b) await b.close();
}
console.log(JSON.stringify({ base, checks }, null, 1));
process.exit(checks.some((c) => !c.ok) ? 1 : 0);
