/**
 * Replies are never dropped (the User's installer, 2026-11-25: "connected", then "no answer to 0x1 in 2000 ms" while
 * its log said "ignored a reply 0x81 to request 1 (not this page's)"). In a real headless Chrome with a FAKE Web MIDI
 * injected before the page's scripts: one pretend Digitone II answers Ping and SoftwareVersion to every MIDIAccess the
 * page asks for (each a "page" of its own: their inputs all hear every reply, as several tabs on one DN2 do), and opening
 * a port fires a statechange, as Chrome does. Nothing here opens a MIDI port.
 *
 *   node scripts/web_reply_check.mjs SITE_URL
 *
 * The installer's flasher, and a second connection + flasher on the same DN2 (a second page), both end connected,
 * with no "no answer"; a statechange afterwards (a re-ping, if any) keeps both connected. Prints one JSON report; exits
 * 1 if a check fails, 2 without Chrome.
 */
import { findChrome, openChrome, sleep } from "./web_cdp.mjs";

const base = process.argv[2];
const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
const chrome = findChrome();
if (!base || !chrome) {
  console.log(JSON.stringify({ skip: !base ? "usage: SITE_URL" : "no Chrome", checks }));
  process.exit(2);
}

// one device, many MIDIAccess objects; every reply reaches every access's input listeners (2-10 ms later)
const FAKE = `(() => {
  const ascii = (s) => Array.from(s, (c) => c.charCodeAt(0));
  const enc87 = (src) => { const out = []; for (let j = 0; j < src.length; j += 7) { let acc = 0; const n = Math.min(7, src.length - j);
    for (let k = 0; k < 7; k++) { acc <<= 1; if (k < n && (src[j + k] & 0x80)) acc |= 1; } out.push(acc); for (let k = 0; k < n; k++) out.push(src[j + k] & 0x7F); } return out; };
  const dec87 = (src) => { const out = []; for (let i = 0; i < src.length; i += 8) { const a = src[i];
    for (let k = 0; k < 7 && i + 1 + k < src.length; k++) out.push(src[i + 1 + k] | ((a & (1 << (6 - k))) ? 0x80 : 0)); } return out; };
  const hearers = new Set();
  const device = { requests: [], answer(b) {
    if (b[4] !== 0x10) return;                                  // the OS update's RPC only; 7D 03 unanswered: no Multitone
    const body = dec87(Array.from(b.slice(6, b.length - 1))), seq = (body[0] << 8) | body[1], op = body[4];
    device.requests.push(op + ":" + seq);
    let p = null;
    if (op === 0x01) p = [0x2B, 3, 0x50, 0x51, 0x52, ...ascii("Digitone II"), 0];
    if (op === 0x02) p = [...ascii("0062"), 0, ...ascii("1.12"), 0];
    if (!p) return;
    const reply = Uint8Array.from([0xF0, 0, 0x20, 0x3C, 0x10, 0, ...enc87([0, 7, seq >> 8, seq & 255, op | 0x80, ...p]), 0xF7]);
    setTimeout(() => hearers.forEach((f) => f({ data: reply })), 2 + Math.random() * 8);
  } };
  window.__dn2 = device;
  function newAccess() {
    const ls = new Set(), mine = new Set();
    const fire = (port) => { const e = { port }; ls.forEach((f) => f(e)); if (access.onstatechange) access.onstatechange(e); };
    const port = (id, type) => ({ id, name: "Digitone II", type, state: "connected", connection: "closed",
      async open() { if (this.connection !== "open") { this.connection = "open"; fire(this); await new Promise((r) => setTimeout(r, 5)); } },   /* Chrome: a statechange on open */
      addEventListener(t, f) { if (t === "midimessage") { mine.add(f); hearers.add(f); } },
      removeEventListener(t, f) { mine.delete(f); hearers.delete(f); },
      send(b) { device.answer(Uint8Array.from(b)); } });
    const input = port("in-dn2", "input"), output = port("out-dn2", "output");
    const access = { inputs: new Map([[input.id, input]]), outputs: new Map([[output.id, output]]), onstatechange: null,
      addEventListener(t, f) { if (t === "statechange") ls.add(f); }, removeEventListener(t, f) { ls.delete(f); }, fire: () => fire(input) };
    (window.__accesses = window.__accesses || []).push(access);
    return access;
  }
  Object.defineProperty(navigator, "requestMIDIAccess", { value: async () => newAccess(), configurable: true });
  Object.defineProperty(navigator, "permissions", { value: { query: async () => ({ state: "granted" }) }, configurable: true });
})();`;

let b = null;
try {
  b = await openChrome(chrome);
  await b.inject(FAKE);
  await b.navigate(base + "installer.html");
  const ok1 = "window.multitoneFlasher && window.multitoneFlasher.state().dev === true";
  check("the installer's flasher connects (Ping and SoftwareVersion answered)", await b.waitFor(ok1, 4000),
    await b.evaluate("document.querySelector('#flasher [data-r=dev]').textContent"));
  // a second page on the same DN2: its own connection and flasher, auto-connecting at once
  await b.evaluate(`(() => { const c = document.createElement('span'), d = document.createElement('div'); document.querySelector('main').append(c, d);
    window.fl2 = MultitoneFlash.mount(d, { connection: MultitoneMidi.mount(c, { storageKey: 'second.auto' }) }); })()`);
  const ok2 = "window.fl2.state().dev === true";
  check("a second page on the same DN2 connects too", await b.waitFor(ok2, 4000), await b.evaluate("window.fl2.state().dev"));
  await sleep(2500);                                             // past any 2 s time-out of a dropped reply
  const noAnswer = "[...document.querySelectorAll('.mfl [data-r=dev]')].map((e) => e.textContent).join(' | ')";
  check("both still connected after 2.5 s: no 'no answer'", await b.evaluate(`${ok1} && ${ok2} && !/no answer/.test(${noAnswer})`), await b.evaluate(noAnswer));
  // statechange on every access (a port's connection changing): any re-ping must not break either page
  await b.evaluate("window.__accesses.forEach((a) => a.fire())");
  await sleep(2500);
  check("after a statechange: both still connected", await b.evaluate(`${ok1} && ${ok2} && !/no answer/.test(${noAnswer})`), await b.evaluate(noAnswer));
  const logs = await b.evaluate("[...document.querySelectorAll('.mfl [data-r=log]')].map((e) => e.textContent).join('')");
  check("no reply of the page's own was ignored", !/no answer to/.test(logs), logs.slice(0, 400));
  const reqs = await b.evaluate("window.__dn2.requests");
  const pings = reqs.filter((r) => r.startsWith("1:"));
  check("no ping twice with the same id from one page", new Set(pings).size === pings.length, reqs.join(" "));
  check("pings: one per page and connection, no idle re-pinging", pings.length <= 4, reqs.join(" "));
  check("no uncaught error", b.errors.length === 0, b.errors.join(" | "));
} catch (e) {
  check("the run", false, e instanceof Error ? e.message : String(e));
} finally {
  if (b) await b.close();
}
console.log(JSON.stringify({ base, checks }, null, 1));
process.exit(checks.some((c) => !c.ok) ? 1 : 0);
