/**
 * Fast transfer (site/manager/fastlink.js) in the Samples tab, in a real headless Chrome against a FAKE DN2: its Web MIDI and
 * WebUSB injected before the page's scripts. The fake keeps the firmware's rules (csrc/usbfs/usbtmp.c, usbxfer.c): a switch
 * refused for 2 s after a message with the pause bit, the ports gone and back at a switch, blocks checked and in order.
 * Nothing here opens a MIDI port or a USB device.   node scripts/web_fast_check.mjs SITE_URL
 *
 * Prints one JSON report; exits 1 if a check fails, 2 without Chrome.
 */
import { findChrome, openChrome } from "./web_cdp.mjs";
import { FAKE } from "./web_fake_fast.mjs";

const base = process.argv[2], checks = [], chrome = findChrome();
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
if (!base || !chrome) { console.log(JSON.stringify({ skip: base ? "no Chrome" : "usage: SITE_URL", checks })); process.exit(2); }

// a stereo file: FRAMES frames, both sides different
const DROP = (frames) => `(async () => {
  const { wavBytes } = await import("/manager/samplesback.js");
  const pcm = new Int16Array(2 * ${frames}); for (let i = 0; i < pcm.length; i++) pcm[i] = (i * (i & 1 ? 331 : 977)) % 20000 - 10000;
  window.__pcm = new Uint8Array(pcm.buffer);
  const dt = new DataTransfer();
  DataTransferItem.prototype.webkitGetAsEntry = function () { const f = this.getAsFile(); return { isFile: true, name: f.name, file: (ok) => ok(f) }; };
  dt.items.add(new File([wavBytes(window.__pcm, 2, 1)], "Long Pad.wav"));
  document.querySelector("#p-samples .pane.device").dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt })); })()`;
const SAME = "(() => { const e = window.__dn2.entries[0], w = window.__pcm; return !!e && e.fmt === 2 && e.data.length === w.length && w.every((v, i) => v === e.data[i]); })()";
const LINE = "[...document.querySelectorAll('#p-samples .note')].map((n) => n.textContent).find((t) => /sent|stopped/.test(t)) || ''";
let b = null;
try {
  b = await openChrome(chrome);
  await b.inject(FAKE);
  const start = async (cfg, frames) => {
    await b.navigate(base + "manager.html");
    await b.evaluate(`localStorage.setItem("fake.fast", ${JSON.stringify(JSON.stringify(cfg))}); localStorage.removeItem("multitone.midi.auto"); localStorage.setItem("multitone.samples.sub", "lib")`);
    await b.reload();
    await b.click(".mtab[data-panel=samples]");
    await b.waitFor("window.WishesLink?.dev?.lib && window.MultitoneFw && document.querySelector('#p-samples .pane.device') && /samples? in/.test(document.querySelector('#p-samples').innerText.replace('of 2,048 ', ''))", 15000);
    await b.evaluate("window.__x.held = false; window.__dn2.asked.length = 0");
    await b.evaluate(DROP(frames));
  };
  const answer = async (yes) => { const up = await b.waitFor("document.getElementById('mgrDlg').open", 8000); await b.click(`#mgrDlg button[value=${yes ? "yes" : "no"}]`); return up; };
  const end = (ms = 30000) => b.waitFor(`/\\d of \\d sent/.test(${LINE}) && ${LINE}`, ms);
  const x = () => b.evaluate("({ ...window.__x, writes: window.__dn2.asked.filter((c) => c === 19).length, entries: window.__dn2.entries.length })");
  const BIG = 800001;

  await start({}, BIG);
  check("the first time: the page asks before the browser's own list", await answer(true));
  let line = await end(), s = await x();
  check("sent as blocks: both sides byte for byte, no sample message by MIDI", (await b.evaluate(SAME)) && s.writes === 0 && s.blocks === 49, JSON.stringify(s));
  check("the browser's list opened by the click", s.asked === 1 && s.active);
  check("there and back: USB TRANSFER, then the mode before", String(s.switches) === "18,5" && s.mode === 5 && s.open === false, String(s.switches));
  check("a lease, so the DN2 comes back by itself if the page goes", s.lease === 180);
  check("no message while the DN2 was off the USB", s.cut === 0, s.cut);
  check("the engine held while it sent; the way back waited for it", s.held && s.refused.every((r) => r === 8) && s.refused.length > 0, String(s.refused));
  check("the last line says it, with its speed", /^1 of 1 sent by fast transfer, [\d.]+ MB\/s\.$/.test(line), line);

  await start({ granted: true, bad: 1 }, BIG);
  line = await end(); s = await x();
  check("chosen before: nothing asked", s.asked === 0 && !(await b.evaluate("document.getElementById('mgrDlg').open")));
  check("a damaged block: the sample sent again, whole", (await b.evaluate(SAME)) && s.stops === 1 && s.entries === 1, `${line} ${JSON.stringify(s)}`);

  await start({ granted: true, bad: 2 }, BIG);
  line = await end(); s = await x();
  check("damaged twice: failed, nothing kept, back in its mode", /^0 of 1 sent, 1 failed/.test(line) && s.entries === 0 && s.mode === 5, line);

  await start({ granted: true, slow: 1 }, BIG);
  await b.waitFor("window.__x.blocks > 4", 10000);
  await b.evaluate("[...document.querySelectorAll('#p-samples button')].find((e) => e.textContent === 'Stop').click()");
  line = await end(); s = await x();
  check("Stop inside a sample: ended there, nothing kept, back in its mode", /^0 of 1 sent, stopped\.$/.test(line) && s.entries === 0 && s.blocks < 49 && s.mode === 5, `${line} ${s.blocks}`);

  await start({ granted: true }, 5000);
  line = await end(); s = await x();
  check("a small send: by MIDI, no switch", (await b.evaluate(SAME)) && s.switches.length === 0 && s.writes > 0 && line === "1 of 1 sent.", line);

  for (const [cfg, want, name] of [[{ old: 1 }, /By MIDI: this firmware has no fast transfer\./, "a firmware that does not offer it"], [{ old: 2 }, /By MIDI: this firmware has no fast transfer\./, "a firmware without the command"],
    [{ busy: 10 }, /By MIDI: a program is using the DN2's USB audio\./, "USB audio in use"]]) {
    await start(cfg, 600000);
    line = await end(60000); s = await x();
    check(`${name}: sent by MIDI, the reason said`, (await b.evaluate(SAME)) && want.test(line) && s.switches.length === 0, line);
  }
  // USB audio in use: said before anything is sent, asked before a long send by MIDI, gone once the audio stops
  const NOTE = "(() => { const n = document.querySelector('#p-samples [data-notice=usb-audio]'); return !!n && n.offsetHeight > 0 && n.textContent; })()";
  const STATUS = "[...document.querySelectorAll('#p-samples .note')].map((n) => n.textContent).find((t) => /Nothing sent/.test(t)) || ''";
  await start({ busy: 9, granted: true }, 2200000);
  const asked = await b.waitFor("document.getElementById('mgrDlg').open && document.getElementById('mgrDlgBody').innerText", 8000);
  check("a long send with USB audio in use: asked first, with the reason and the time", /streaming audio over USB/.test(asked) && /Overbridge/.test(asked) && /about 1 minutes?\b/.test(asked), asked);
  await b.click("#mgrDlg button[value=no]");
  line = await b.waitFor(`${STATUS}`, 5000); s = await x();
  check("Cancel there: nothing sent, no switch", /^Nothing sent: /.test(line) && s.writes === 0 && s.entries === 0 && s.switches.length === 0, line);
  const note = await b.waitFor(NOTE, 5000);
  check("the notice says what to stop", /USB audio is in use/.test(note) && /Overbridge/.test(note) && /sound output/.test(note), note);
  await b.evaluate("window.__x.busy = 0");
  check("the audio stopped: the notice goes by itself", await b.waitFor(`!${NOTE}`, 8000));
  await b.evaluate(DROP(BIG));
  line = await end(); s = await x();
  check("... and the next send is fast", /by fast transfer/.test(line) && String(s.switches) === "18,5", line);

  await start({}, 600000);
  await answer(false);
  line = await end(60000); s = await x();
  check("Cancel: the DN2 back in its mode, sent by MIDI", (await b.evaluate(SAME)) && String(s.switches) === "18,5" && s.writes > 0 && /By MIDI: not allowed in the browser\./.test(line), line);
  check("no uncaught error", b.errors.length === 0, b.errors.join(" | "));
} catch (e) {
  check("the run", false, e instanceof Error ? e.stack : String(e));
} finally {
  if (b) await b.close();
}
console.log(JSON.stringify({ base, checks }, null, 1));
process.exit(checks.some((c) => !c.ok) ? 1 : 0);
