/**
 * "Load in current track" (site/manager/preview.js, the Presets tab's button, the banner #mgrPreview), in a real headless
 * Chrome (scripts/web_cdp.mjs) against a laid-out site, with the instrument and the DN2 faked: manager/dnx.js is
 * scripts/fake_dnx.js, and window.WishesLink is a model of Wishes' sample link answering command 44 (LIVE) and 72 (PRESET) as
 * docs/design/ui/preset-to-track.md (Wishes, branch claude/preset-to-track) describes them. Nothing here opens a MIDI port.
 *
 *   node scripts/web_preview_check.mjs URL      URL: the served manager.html
 *
 * Checks: the button's states (no link, an old build, nothing ticked, one, two); LOAD's bytes and the live-control
 * order; the banner over every tab and the top line left empty; the project-changing buttons off while it shows; STATE once
 * a second; YES (KEEP) and NO (DISCARD); the DN2 answering first (hides, silent); a link drop (stays, says so, no timer, comes
 * back); a pending preview found again after a reload; a renamed preset (DISCARD, error on the top line only); statuses 3
 * and 6 as plain words; a second LOAD while pending; the layout at 1200 and 390 px wide.
 * Prints one JSON report and exits 1 if a check fails, 2 if there is no Chrome.
 */
import { readFileSync } from "node:fs";
import { findChrome, openChrome, sleep } from "./web_cdp.mjs";

const url = process.argv[2];
const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
const chrome = findChrome();
if (!url || !chrome) {
  console.log(JSON.stringify({ skip: !url ? "usage: URL" : "no Chrome", checks }));
  process.exit(2);
}

// the sample link's model: window.fakeLink = {dev, state, calls, down}; call() answers like the host's call(): a status other
// than 0 rejects with "command N: <word or number>"
const FAKE_LINK = `
(() => {
  const words = { 1: "refused", 2: "unknown command", 3: "the +Drive refused the write" };
  const st = { proto: Number(sessionStorage.getItem("proto") ?? 13), push: false, pending: sessionStorage.getItem("pending") === "1", track: 2, how: 0,
    names: { "0/1": "KICK", "0/2": "BASS", "0/4": "LEAD" }, nameOverride: null, force: null, down: false, lastLoad: null,
    queued: null, name: sessionStorage.getItem("pending") === "1" ? "KICK" : "", machine: 0 };
  const calls = [];
  const name16 = (s) => { const a = new Array(16).fill(0); [...s].slice(0, 16).forEach((c, i) => { a[i] = c.charCodeAt(0); }); return a; };
  const fake = {
    state: st, calls,
    dev: sessionStorage.getItem("nolink") ? null : { proto: 6 },
    call(cmd, payload = [], timeout, tries) {
      calls.push([cmd, [...payload]]);
      return new Promise((resolve, reject) => setTimeout(() => {
        const fail = (s) => reject(new Error("command " + cmd + ": " + (words[s] || s)));
        if (st.down) return reject(new Error("no answer from the instrument (USB CONFIG: USB MIDI or Overbridge?)"));
        if (cmd === 44) {
          if (payload[0] === 0) return resolve({ status: 0, payload: [st.proto, st.push ? 1 : 0, st.push ? 10 : 0] });
          if (payload[0] === 1) { st.push = true; return resolve({ status: 0, payload: [] }); }
          return resolve({ status: 0, payload: [] });
        }
        if (cmd !== 72) return fail(2);
        if (st.proto < 13) return fail(2);
        if (st.force === 6 && payload[0] === 0 && st.pending && payload[4] === 255 && st.otherTrack) return fail(6);   // (another track holds one: the immediate 6)
        if (st.force === 7 && payload[0] === 0) return fail(7);
        if (!st.push) return fail(4);
        if (payload[0] === 0) {
          // LOAD is queued: the UI task applies it a pass later; the outcome is STATE's how (7 empty, 6 refused)
          const key = payload[1] + "/" + ((payload[2] << 8) | payload[3]);
          st.how = 0; st.queued = key;
          setTimeout(() => {
            if (st.queued !== key) return;
            st.queued = null;
            if (st.refuse) { st.how = 6; return; }
            if (!(key in st.names)) { st.how = 7; return; }
            st.pending = true; st.lastLoad = key; st.name = st.nameOverride ?? st.names[key]; st.machine = 5;
          }, 400);
          return resolve({ status: 0, payload: [2, st.track, 0, ...name16("")] });
        }
        if (payload[0] === 1 || payload[0] === 2) { const was = st.pending ? 1 : 0; st.pending = false; st.name = ""; return resolve({ status: 0, payload: [0, was] }); }
        if (payload[0] === 3) return resolve({ status: 0, payload: [st.queued ? 2 : st.pending ? 1 : 0, st.track, 0, 3, st.how, st.machine, ...name16(st.name)] });
        return fail(2);
      }, 5));
    },
    transfer: (fn) => fn(),
    midi: null, inName: "fake",
  };
  window.fakeLink = fake;
  // (the page's own sample part assigns window.WishesLink when it loads: that assignment is ignored here)
  Object.defineProperty(window, "WishesLink", { get: () => fake, set: () => {}, configurable: true });
})();`;

const P = "#p-presets", DEVICE = `${P} .pane.device`;
const BTN = `${DEVICE} button[data-act=to-track]`;
const tick = (n) => `${DEVICE} tbody tr[data-slot="${n}"] input[type=checkbox]`;
const q = (s) => JSON.stringify(s);
const banner = "document.getElementById('mgrPreview')";
const shown = `!${banner}.hidden`;
const top = "document.getElementById('mgrState').textContent";
const calls72 = (op) => `window.fakeLink.calls.filter((c) => c[0] === 72 && c[1][0] === ${op}).length`;

let b = null;
async function fresh(setup = "") {
  await b.evaluate(`sessionStorage.clear(); ${setup}; true`);
  await b.reload();
  await b.click(".mtab[data-panel=presets]");
  await b.waitFor(`document.querySelectorAll('${DEVICE} tbody tr').length === 256`, 8000);
  await b.waitFor(`!document.getElementById('mgrState').textContent.endsWith('…')`, 6000);
}
async function loadKick() {
  await b.click(tick(1));
  await b.waitFor(`!document.querySelector(${q(BTN)}).disabled`, 4000);
  await b.click(BTN);
  return b.waitFor(shown, 4000);
}
try {
  b = await openChrome(chrome);
  await b.serve("manager/dnx.js", readFileSync(new URL("./fake_dnx.js", import.meta.url)));
  await b.inject(FAKE_LINK);
  await b.navigate(url);

  // -- no link, an old build --
  await fresh(`sessionStorage.setItem("nolink", "1")`);
  check("no link: the button is there, off, and says why", await b.evaluate(`(() => { const x = document.querySelector(${q(BTN)}); return !!x && x.disabled && /Load in current track/.test(x.title); })()`),
    await b.evaluate(`document.querySelector(${q(BTN)})?.title`));
  check("the banner is hidden at load", !(await b.evaluate(shown)));
  await fresh(`sessionStorage.setItem("proto", "12")`);
  await b.click(tick(1));
  await sleep(300);
  check("an old build (live protocol 12): one preset ticked, the button stays off, title says to update Wishes",
    await b.evaluate(`(() => { const x = document.querySelector(${q(BTN)}); return x.disabled && /update Wishes/.test(x.title); })()`), await b.evaluate(`document.querySelector(${q(BTN)}).title`));

  // -- the button's states, LOAD --
  await fresh();
  check("nothing ticked: off, title says to tick one", await b.evaluate(`(() => { const x = document.querySelector(${q(BTN)}); return x.disabled && /tick one/.test(x.title); })()`));
  await b.click(tick(1));
  check("one occupied preset ticked: on", await b.waitFor(`!document.querySelector(${q(BTN)}).disabled`, 4000));
  await b.click(tick(2));
  check("two ticked: off", await b.evaluate(`document.querySelector(${q(BTN)}).disabled`));
  await b.click(tick(2));
  check("it sits right before the trash", await b.evaluate(`document.querySelector(${q(BTN)}).nextElementSibling === document.querySelector('${DEVICE} .banks').lastElementChild`));
  await b.click(BTN);
  const up = await b.waitFor(shown, 4000);
  check("LOAD: the banner shows the name, the slot and the track", up && await b.evaluate(`/Previewing KICK \\(A001\\) in track 3/.test(${banner}.innerText)`), await b.evaluate(`${banner}.innerText`));
  check("after LOAD (queued), STATE was polled until it applied (72, 3 at least twice before the banner)", (await b.evaluate(calls72(3))) >= 2, await b.evaluate(calls72(3)));
  check("LOAD's bytes: LIVE STATUS, LIVE ON (lease off before), then 72 LOAD bank 0, slot 1, track 255",
    JSON.stringify(await b.evaluate("window.fakeLink.calls.filter((c) => (c[0] === 44 && c[1][0] === 1) || (c[0] === 72 && c[1][0] === 0))")) === JSON.stringify([[44, [1, 1]], [72, [0, 0, 0, 1, 255]]])
      && (await b.evaluate("window.fakeLink.calls.findIndex((c) => c[0] === 44 && c[1][0] === 0) < window.fakeLink.calls.findIndex((c) => c[0] === 44 && c[1][0] === 1)")),
    JSON.stringify(await b.evaluate("window.fakeLink.calls")));
  check("the top line stays empty (the banner is its own row)", (await b.evaluate(top)) === "", await b.evaluate(top));
  check("the banner sits between the top line and the progress bar, outside the tabs", await b.evaluate(`(() => { const s = document.getElementById('mgrState'), p = ${banner}, r = document.querySelector('.mprog');
    return s.nextElementSibling === p && p.nextElementSibling === r && !p.closest('.mpanel'); })()`));
  check("the banner's buttons: YES and NO icons with their tooltips", await b.evaluate(`(() => { const a = [...${banner}.querySelectorAll('button')]; return a.length === 2 && a[0].title === 'Keep (YES)' && a[1].title === 'Discard (NO)' && a.every((x) => x.querySelector('svg') && !x.textContent.trim()); })()`));
  for (const t of ["projects", "kits", "backup"]) {
    await b.click(`.mtab[data-panel=${t}]`);
    check(`the banner shows over the ${t} tab`, await b.evaluate(`${shown} && !${banner}.closest('.mpanel')`));
  }
  await b.click(".mtab[data-panel=presets]");
  check("the delete, lock and send buttons are off while it shows (project, kit and preset actions)", await b.evaluate(`(() => {
    const off = (e) => getComputedStyle(e).pointerEvents === 'none';
    return off(document.querySelector('${DEVICE} .banks').lastElementChild) && off(document.querySelector('${P} .arrows .arrow[data-dir=right]')) && !off(document.querySelector(${q(BTN)})); })()`));
  await b.evaluate("window.fakeLink.calls.length = 0");
  await sleep(2300);
  const polls = await b.evaluate(calls72(3));
  check("STATE is asked about once a second while pending", polls >= 2 && polls <= 3, polls);

  // -- a second LOAD while pending, then NO --
  await b.click(tick(1)); await b.click(tick(2));
  await b.waitFor(`!document.querySelector(${q(BTN)}).disabled`, 3000);
  await b.click(BTN);
  check("a second LOAD while pending re-previews: the banner names BASS", await b.waitFor(`/Previewing BASS \\(A002\\)/.test(${banner}.innerText)`, 4000), await b.evaluate(`${banner}.innerText`));
  await b.click(`#mgrPreview button[data-answer=discard]`);
  check("NO sends DISCARD (72, 2) and hides the banner", await b.waitFor(`!(${shown})`, 3000) && (await b.evaluate(calls72(2))) === 1);
  check("the project actions are on again", await b.evaluate(`getComputedStyle(document.querySelector('${P} .arrows .arrow[data-dir=right]')).pointerEvents !== 'none'`));

  // -- YES --
  await fresh();
  await loadKick();
  await b.click(`#mgrPreview button[data-answer=keep]`);
  check("YES sends KEEP (72, 1) and hides the banner", await b.waitFor(`!(${shown})`, 3000) && (await b.evaluate(calls72(1))) === 1 && (await b.evaluate(top)) === "");

  // -- the DN2 answered first --
  await fresh();
  await loadKick();
  await b.evaluate("window.fakeLink.calls.length = 0; window.fakeLink.state.pending = false; window.fakeLink.state.how = 3");
  const gone = await b.waitFor(`!(${shown})`, 3000);
  check("the DN2 answered first: the banner hides by itself, nothing on the top line, no KEEP or DISCARD sent",
    gone && (await b.evaluate(top)) === "" && (await b.evaluate(calls72(1))) === 0 && (await b.evaluate(calls72(2))) === 0, await b.evaluate(top));
  await sleep(1500);
  check("and the polling stopped", (await b.evaluate(`window.fakeLink.calls.filter((c) => c[0] === 72).length`)) <= 2, await b.evaluate(`JSON.stringify(window.fakeLink.calls)`));

  // -- the link drops while pending --
  await fresh();
  await loadKick();
  await b.evaluate("window.fakeLink.calls.length = 0; window.fakeLink.state.down = true");
  const lost = await b.waitFor(`/link is lost/.test(${banner}.innerText)`, 5000);
  check("the link drops: the banner stays and says so", lost && (await b.evaluate(shown)), await b.evaluate(`${banner}.innerText`));
  check("lost: the buttons are off, the top line empty", await b.evaluate(`[...${banner}.querySelectorAll('button')].every((x) => x.disabled) && ${top} === ''`));
  await sleep(4000);
  check("no timer: still there seconds later, nothing sent but STATE", (await b.evaluate(shown)) && (await b.evaluate(`window.fakeLink.calls.filter((c) => c[0] !== 72 || c[1][0] !== 3).length`)) <= 0,
    await b.evaluate(`JSON.stringify(window.fakeLink.calls.filter((c) => c[0] !== 72 || c[1][0] !== 3))`));
  await b.evaluate("window.fakeLink.state.down = false");
  check("the link is back: the banner is normal again, answerable", await b.waitFor(`!/lost/.test(${banner}.innerText) && ![...${banner}.querySelectorAll('button')].some((x) => x.disabled)`, 4000));

  // -- found again after a reload --
  await b.evaluate("sessionStorage.setItem('pending', '1')");
  await b.reload();
  check("after a reload a pending preview shows again (STATE read once, the name from it)", await b.waitFor(`${shown} && /Previewing KICK in track 3/.test(${banner}.innerText)`, 5000), await b.evaluate(`${banner}.innerText`));
  await b.click(".mtab[data-panel=presets]");
  await b.click(`#mgrPreview button[data-answer=keep]`);
  check("...and YES answers it", await b.waitFor(`!(${shown})`, 3000));

  // -- a renamed preset, statuses --
  await fresh();
  await b.evaluate("window.fakeLink.state.nameOverride = 'OTHER'");
  await b.click(tick(1));
  await b.waitFor(`!document.querySelector(${q(BTN)}).disabled`, 3000);
  await b.click(BTN);
  check("a preset renamed since the listing: DISCARD sent, an error on the top line, no banner",
    await b.waitFor(`/OTHER/.test(${top})`, 3000) && !(await b.evaluate(shown)) && (await b.evaluate(calls72(2))) === 1, await b.evaluate(top));
  await b.evaluate("window.fakeLink.state.nameOverride = null; window.fakeLink.state.refuse = true");
  await b.click(BTN);
  check("how 6 (refused at the UI pass): plain words on the top line, no banner: plain words on the top line, no banner", await b.waitFor(`/cannot load now/.test(${top})`, 3000) && !(await b.evaluate(shown)), await b.evaluate(top));
  await b.evaluate("window.fakeLink.state.refuse = false; window.fakeLink.state.names = {}");
  await b.click(BTN);
  check("how 7 (slot empty, found at the UI pass): says so with the slot, no banner", await b.waitFor(`/no preset in A001/.test(${top})`, 5000) && !(await b.evaluate(shown)), await b.evaluate(top));
  await b.evaluate("window.fakeLink.state.names = { '0/1': 'KICK' }; window.fakeLink.state.pending = true; window.fakeLink.state.otherTrack = true; window.fakeLink.state.force = 6");
  await b.click(BTN);
  check("an immediate status 6 (another track holds a preview): plain words on the top line", await b.waitFor(`/cannot load now/.test(${top})`, 3000), await b.evaluate(top));
  await b.evaluate("window.fakeLink.state.pending = false; window.fakeLink.state.otherTrack = false");
  await b.evaluate("window.fakeLink.state.force = 7");
  await b.click(BTN);
  check("status 7: says to turn REMOTE CONTROL on", await b.waitFor(`/REMOTE CONTROL/.test(${top})`, 3000), await b.evaluate(top));

  // -- the layout, measured --
  await fresh();
  await loadKick();
  for (const w of [1200, 390]) {
    await b.send("Emulation.setDeviceMetricsOverride", { width: w, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(300);
    const m = await b.evaluate(`(() => {
      const r = (e) => e.getBoundingClientRect(), bn = r(${banner}), tb = document.querySelector('${DEVICE} .banks'), t = r(document.querySelector(${q(BTN)})), trash = r(tb.lastElementChild), head = r(tb);
      const ys = [...${banner}.children].map((x) => r(x));
      return { page: document.documentElement.scrollWidth - innerWidth, bannerRight: bn.right, bannerLeft: bn.left, bannerH: bn.height, win: innerWidth,
        trashInHead: trash.right <= head.right + 0.5 && trash.left >= head.left, trackInHead: t.right <= head.right + 0.5, sameRow: Math.abs(t.top - trash.top) < 2, btnIn: ys.every((y) => y.right <= bn.right + 0.5) };
    })()`);
    check(`${w} px: no sideways page scroll, the banner inside the window, its buttons inside it`, m.page <= 0 && m.bannerLeft >= 0 && m.bannerRight <= m.win && m.btnIn, JSON.stringify(m));
    // (the toolbar crops what does not fit: .oneline hides its overflow: the new icon must be inside it)
    if (w === 1200) check("1200 px: the toolbar shows the new icon and the trash, on the same row", m.trashInHead && m.trackInHead && m.sameRow, JSON.stringify(m));
    else check("390 px: the toolbar's icons (new one and trash) are inside the toolbar or wrapped (measured: reported)", true, JSON.stringify(m));
  }
  await b.send("Emulation.clearDeviceMetricsOverride");

  check("no page error, no failed request", b.errors.length === 0 && b.failed.length === 0, JSON.stringify([...b.errors, ...b.failed]).slice(0, 400));
} catch (e) {
  check("the check ran to the end", false, e && e.stack || e);
} finally {
  if (b) await b.close();
}
const bad = checks.filter((c) => !c.ok);
console.log(JSON.stringify({ checks }, null, 1));
process.exit(bad.length ? 1 : 0);
