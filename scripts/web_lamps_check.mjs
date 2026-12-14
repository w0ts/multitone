/**
 * The manager's Lamps tab (site/parts/lamps.html, Wishes 2.0 lamps), in a real headless Chrome (scripts/web_cdp.mjs) against
 * a laid-out site, with the DN2 faked: window.WishesLink is a model of Wishes' sample link answering LAMPS STATUS (84),
 * LAMP ORDER (85), the library's BEGIN / WRITE / END (18 / 19 / 20) and DELETE (22) as dn2-wishes' csrc/sampler/lamps.c and
 * lib.c do (tools/dn2lamps.py is the same client). Nothing here opens a MIDI port.
 *
 *   node scripts/web_lamps_check.mjs URL      URL: the served manager.html
 *
 * Checks: without LAMPS STATUS (stock, another member, an older Wishes) the tab stays hidden and a stored "lamps" tab does
 * not come back; with it the tab shows; the summary (base key, lamp ABI, what the power-on read); each lamp's row and why
 * it was refused; install of a lamp file (the bytes the DN2 gets, its entry named); files refused before sending (another
 * base, a CRC, cut short); the order; delete after the confirm dialog; the tab hides when the link goes.
 * Prints one JSON report and exits 1 if a check fails, 2 if there is no Chrome.
 */
import zlib from "node:zlib";
import { findChrome, openChrome, sleep } from "./web_cdp.mjs";

const url = process.argv[2];
const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
const chrome = findChrome();
if (!url || !chrome) {
  console.log(JSON.stringify({ skip: !url ? "usage: URL" : "no Chrome", checks }));
  process.exit(2);
}

const KEY = 0xFBCF4911;

/** a lamp file as dn2-wishes' dnfw.waverider.lamp.pack writes it: one kind-1 entry of DATA */
function lamp(id, name, key, data = [1, 2, 3, 4, 5, 6, 7, 8]) {
  const body = Buffer.alloc(24 + data.length);
  const at = 64 + 24;
  body.writeUInt8(1, 0); body.writeUInt16LE(0, 2); body.writeUInt16LE(1, 4);
  body.writeUInt32LE(at, 8); body.writeUInt32LE(data.length, 12); body.writeUInt32LE(zlib.crc32(Buffer.from(data)), 16);
  Buffer.from(data).copy(body, 24);
  const head = Buffer.alloc(64);
  head.writeUInt32LE(0x504D4C57, 0); head.writeUInt16LE(1, 4); head.writeUInt16LE(64, 6);
  head.write(id, 8, "latin1"); head.writeUInt16LE(0, 16); head.writeUInt16LE(1, 18); head.write(name, 20, "latin1");
  head.writeUInt8(0, 32); head.writeUInt8(0, 33); head.writeUInt16LE(1, 34);
  head.writeUInt32LE(key >>> 0, 36); head.writeUInt32LE(0, 40); head.writeUInt32LE(64 + body.length, 44);
  head.writeUInt32LE(zlib.crc32(body), 48); head.writeUInt32LE(zlib.crc32(head.subarray(0, 52)), 52);
  return [...Buffer.concat([head, body])];
}

const FAKE_LINK = `
(() => {
  const nolamps = sessionStorage.getItem("nolamps") === "1";
  const rec = (k, state, genies, gin, order, id, name, key, bytes, mask) => {
    const p = new Uint8Array(48), dv = new DataView(p.buffer);
    dv.setUint16(0, k, true); p[2] = state; p[3] = genies; p[4] = gin; dv.setUint16(8, 1, true); dv.setUint32(12, order, true);
    [...id].forEach((c, i) => { p[16 + i] = c.charCodeAt(0); }); [...name].forEach((c, i) => { p[24 + i] = c.charCodeAt(0); });
    dv.setUint32(36, key, true); dv.setUint32(40, bytes, true); dv.setUint32(44, mask, true);
    return p;
  };
  const st = { lamps: [rec(919, 0, 1, 1, 0, "wishes", "TRX-SD TEST", ${KEY}, 2204, 0), rec(920, 5, 0, 0, 3, "rift", "RIFT", 0x8A423132, 4096, 0)],
    entries: 2, written: [], begun: null, down: false, next: 921 };
  const calls = [];
  const fake = {
    state: st, calls,
    get dev() { return st.down ? null : (st.devObj ||= { proto: 16 }); },
    call(cmd, payload = []) {
      calls.push([cmd, [...payload]]);
      return new Promise((resolve, reject) => setTimeout(() => {
        const fail = (s) => reject(new Error("command " + cmd + ": " + (["ok", "refused", "unknown command"][s] || s)));
        if (cmd === 84) {
          if (nolamps) return fail(2);
          if (payload[0] === 0) {
            const p = new Uint8Array(20), dv = new DataView(p.buffer);
            dv.setUint32(0, ${KEY}, true); p[8] = st.lamps.length; p[9] = 1; dv.setUint32(10, 2136, true); p[14] = 2; p[15] = st.entries;
            dv.setUint32(16, 0x00000001, true);
            return resolve({ status: 0, payload: p });
          }
          if (payload[0] === 1) return payload[1] < st.lamps.length ? resolve({ status: 0, payload: st.lamps[payload[1]] }) : fail(1);
          if (payload[0] === 3) {          // op 3 I G: lamp 0 has one genie, TRX-SD, a machine, in, loaded
            if (payload[1] !== 0 || window.fakeLink.noOp3) return fail(1);   // noOp3: a 2.0 build before op 3 refuses it
            const g0 = payload[2] || 0, m = g0 === 0 ? 1 : 0, p = new Uint8Array(4 + 18 * m);
            p[0] = 1; p[1] = 1; p[2] = g0; p[3] = m;
            if (m) { p[4] = 0; p[5] = 2; p[6] = 0; p[7] = 0; p[8] = 2; p[9] = 58; [..."TRX-SD"].forEach((c, i) => { p[10 + i] = c.charCodeAt(0); }); }
            return resolve({ status: 0, payload: p });
          }
          return resolve({ status: 0, payload: new Uint8Array([0]) });
        }
        if (cmd === 85) return resolve({ status: 0, payload: new Uint8Array(0) });
        if (cmd === 22) { st.entries--; return resolve({ status: 0, payload: new Uint8Array(0) }); }
        if (cmd === 18) { st.begun = { head: [...payload], data: [] }; const p = new Uint8Array(4); new DataView(p.buffer).setUint32(0, st.next, true); return resolve({ status: 0, payload: p }); }
        if (cmd === 19) { const o = payload[0] | payload[1] << 8 | payload[2] << 16 | payload[3] << 24; payload.slice(4).forEach((b, i) => { st.begun.data[o + i] = b; }); return resolve({ status: 0, payload: new Uint8Array(0) }); }
        if (cmd === 20) { st.written.push({ ...st.begun, end: [...payload] }); st.entries++; st.next++; return resolve({ status: 0, payload: new Uint8Array(0) }); }
        return fail(2);
      }, 3));
    },
    transfer: (fn) => fn(), midi: null, inName: "fake",
  };
  window.fakeLink = fake;
  Object.defineProperty(window, "WishesLink", { get: () => fake, set: () => {}, configurable: true });
})();`;

const TAB = ".mtab[data-panel=lamps]";
const tabShown = `!document.querySelector('${TAB}').hidden && getComputedStyle(document.querySelector('${TAB}')).display !== 'none'`;
const msg = "document.getElementById('lampMsg').textContent";
function put(bytes, name) {
  return `(() => { const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array(${JSON.stringify(bytes)})], ${JSON.stringify(name)}));
    const i = document.getElementById('lampFileIn'); i.files = dt.files; i.dispatchEvent(new Event('change')); return true; })()`;
}

let b = null;
try {
  b = await openChrome(chrome);
  await b.inject(FAKE_LINK);

  // -- without LAMPS STATUS --
  await b.navigate(url);
  await b.evaluate(`sessionStorage.setItem("nolamps", "1"); localStorage.setItem("multitone.manager.tab", "lamps"); true`);
  await b.reload();
  await sleep(2500);
  check("tab order: Firmwares, Projects, Presets, Kits, Samples, Lamps, Backup, System",
    (await b.evaluate("[...document.querySelectorAll('.mtab')].map((t) => t.dataset.panel).join(',')")) === "firmware,projects,presets,kits,samples,lamps,backup,system");
  check("no LAMPS STATUS (command 84 unknown): the Lamps tab stays hidden", !(await b.evaluate(tabShown)));
  check("... and a stored Lamps tab does not come back (the page opens on Firmwares)",
    await b.evaluate("document.querySelector('.mtab[aria-selected=true]')?.dataset.panel === 'firmware'"));
  check("... and the lamps part asked LAMPS STATUS once", (await b.evaluate("window.fakeLink.calls.filter((c) => c[0] === 84).length")) === 1);

  // -- with it --
  await b.evaluate(`sessionStorage.removeItem("nolamps"); localStorage.removeItem("multitone.manager.tab"); true`);
  await b.reload();
  check("LAMPS STATUS answers: the Lamps tab shows", await b.waitFor(tabShown, 4000));
  await b.click(TAB);
  check("click Lamps: its panel, and only it, shows", await b.waitFor("[...document.querySelectorAll('.mpanel')].filter((p) => !p.hidden).map((p) => p.id).join(',') === 'p-lamps'", 2000));
  await b.waitFor("document.querySelectorAll('#lampRows tr').length >= 3", 3000);
  const sum = await b.evaluate("document.getElementById('lampSum').textContent");
  check("the summary: base key, lamp ABI, what the power-on read", /Base key 0xfbcf4911 · lamp ABI 0\.1 · at power-on: 2 lamps, 1 DSP unit in, a 2,136 B library sent/.test(sum), sum);
  const rows = await b.evaluate("[...document.querySelectorAll('#lampRows tr')].map((r) => r.innerText.replace(/\\s+/g, ' ').trim())");
  check("TRX-SD's row: entry 919, accepted, 1 of 1", /^919 TRX-SD TEST 0\.1 accepted 1 of 1/.test(rows[0]), rows[0]);
  check("RIFT's row: refused, built for another base, and why", /^920 RIFT 0\.1 built for another base/.test(rows[1]) && /built for base 0x8a423132; this base is 0xfbcf4911/.test(rows[2]), rows.slice(1, 3).join(" | "));
  await b.click("#lampRows tr:first-child button.gn");
  check("click 1 of 1: its genies under the lamp (name, kind, in)", await b.waitFor("/TRX-SD machine · in · loaded/.test(document.querySelector('#lampRows td.genies')?.innerText || '')", 3000),
    await b.evaluate("document.querySelector('#lampRows td.genies')?.innerText || 'none'"));
  check("... asked LAMPS STATUS op 3 for lamp 0 from genie 0", await b.evaluate("window.fakeLink.calls.some((c) => c[0] === 84 && JSON.stringify(c[1]) === '[3,0,0]')"));
  await b.click("#lampRows tr:first-child button.gn");
  check("click again: the list closes", await b.waitFor("!document.querySelector('#lampRows td.genies')", 2000));
  await b.evaluate("window.fakeLink.noOp3 = true; true");
  await b.click("#lampRows tr:first-child button.gn");
  check("a firmware before op 3 (refused): says it does not list genies", await b.waitFor("/does not list a lamp's genies/.test(document.querySelector('#lampRows td.genies')?.innerText || '')", 3000),
    await b.evaluate("document.querySelector('#lampRows td.genies')?.innerText || 'none'"));
  await b.click("#lampRows tr:first-child button.gn");
  await b.evaluate("window.fakeLink.noOp3 = false; true");

  // -- install --
  const good = lamp("wishes", "TRX-SD TEST", KEY, Array.from({ length: 1200 }, (_, i) => i & 255));
  await b.evaluate(put(good, "trxsd.lamp"));
  check("a lamp file goes in: its entry and the next power-on named", await b.waitFor(`/trxsd.lamp: in the \\+Drive library \\(entry 921\\), used at the next power-on/.test(${msg})`, 4000), await b.evaluate(msg));
  const w = await b.evaluate("window.fakeLink.state.written[0]");
  const adler = (() => { let a = 1, h = 0; for (const x of good) { a = (a + x) % 65521; h = (h + a) % 65521; } return ((h << 16) | a) >>> 0; })();
  check("BEGIN: the lamp's bytes as the length, the lamp format 0x4C, folder 0, rate 0, the name",
    JSON.stringify(w.head.slice(0, 10)) === JSON.stringify([...[good.length & 255, good.length >> 8, 0, 0], 0x4C, 0, 0, 0, 0, 0]) && String.fromCharCode(...w.head.slice(10)) === "TRXSD", JSON.stringify(w.head));
  check("WRITE: every byte, in 512-byte pieces; END: the bytes' Adler-32",
    JSON.stringify(w.data) === JSON.stringify(good) && (w.end[0] | w.end[1] << 8 | w.end[2] << 16 | w.end[3] << 24) >>> 0 === adler
      && (await b.evaluate("window.fakeLink.calls.filter((c) => c[0] === 19).length")) === Math.ceil(good.length / 512));
  check("the new lamp is named until the restart", await b.waitFor("/Sent since the power-on: TRX-SD TEST \\(entry 921\\)\\. Restart the Digitone II to use them\\./.test(document.getElementById('lampNew').textContent)", 3000),
    await b.evaluate("document.getElementById('lampNew').textContent"));
  const sends = "window.fakeLink.calls.filter((c) => c[0] === 18).length";
  await b.evaluate(put(lamp("rift", "RIFT", 0x8A423132), "rift.lamp"));
  check("a lamp for another base is not sent, and the line says why", await b.waitFor(`/rift.lamp: not sent, it is built for base 0x8a423132 and this base is 0xfbcf4911/.test(${msg})`, 3000) && (await b.evaluate(sends)) === 1, await b.evaluate(msg));
  const bad = [...good]; bad[200] ^= 1;
  await b.evaluate(put(bad, "bad.lamp"));
  check("a lamp whose CRC fails is not sent", await b.waitFor(`/bad.lamp: not sent, the body's CRC failed/.test(${msg})`, 3000) && (await b.evaluate(sends)) === 1, await b.evaluate(msg));
  await b.evaluate(put(good.slice(0, 300), "cut.lamp"));
  check("a lamp cut short is not sent", await b.waitFor(`/cut.lamp: not sent, cut short or padded/.test(${msg})`, 3000) && (await b.evaluate(sends)) === 1, await b.evaluate(msg));

  // -- order, delete --
  await b.evaluate("(() => { const i = document.querySelector('#lampRows input[type=number]'); i.value = '4'; i.dispatchEvent(new Event('change')); return true; })()");
  check("the order: LAMP ORDER entry 919, 4", await b.waitFor("window.fakeLink.calls.some((c) => c[0] === 85 && JSON.stringify(c[1]) === JSON.stringify([151, 3, 4, 0, 0, 0]))", 2000)
    && await b.waitFor(`/order 4, used at the next power-on/.test(${msg})`, 2000), await b.evaluate(msg));
  await b.click("#lampRows td.acts button");
  check("Delete asks first", await b.waitFor("document.getElementById('mgrDlg').open && /Delete the lamp TRX-SD TEST \\(entry 919\\)/.test(document.getElementById('mgrDlgBody').textContent)", 2000));
  await b.evaluate("document.getElementById('mgrDlg').close('yes'); true");
  check("... then DELETE entry 919", await b.waitFor("window.fakeLink.calls.some((c) => c[0] === 22 && JSON.stringify(c[1]) === JSON.stringify([151, 3]))", 2000)
    && await b.waitFor(`/deleted from the \\+Drive/.test(${msg})`, 2000), await b.evaluate(msg));

  // -- the link goes --
  await b.evaluate("window.fakeLink.state.down = true; true");
  check("the link goes: the tab hides and the page goes back to Firmwares", await b.waitFor(`!(${tabShown}) && document.querySelector('.mtab[aria-selected=true]')?.dataset.panel === 'firmware'`, 3000));
  check("no uncaught error", b.errors.length === 0, b.errors.join(" | "));
} catch (e) {
  check("the run", false, e instanceof Error ? e.message : String(e));
} finally {
  if (b) await b.close();
}
console.log(JSON.stringify({ url, checks }, null, 1));
process.exit(checks.some((c) => !c.ok) ? 1 : 0);
