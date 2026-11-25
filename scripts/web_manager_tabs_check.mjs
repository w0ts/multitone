/**
 * The device manager's tabs (site/manager.html + site/manager/main.js), clicked in a real headless Chrome
 * (scripts/web_cdp.mjs) against a laid-out site (scripts/make_site.sh OUT, served by python's http.server). Nothing
 * here opens a MIDI port: the browser's MIDI permission is never granted. (Wishes' check of the same name, for
 * Multitone's own site.)
 *
 *   node scripts/web_manager_tabs_check.mjs URL [--hang PATH] [--dnx]
 *     URL     the served manager.html
 *     --hang  hold this request (a URL suffix, e.g. manager/dnx/web/src/devicesource.js) unanswered for the whole
 *             run: the tabs must still switch (2026-11-25: one pending DNX request kept every tab but Samples dead)
 *     --dnx   the site has DNX (manager/dnx): each DNX tab must fill its panel, the Presets and Kits tabs show the
 *             bank buttons A..H (never a dropdown), and no request may fail
 *
 * The page opens on Firmware. Each tab is clicked with a real mouse event at its centre at once after the load; its
 * panel, and only its panel, must show. The WRITE switch puts the red edge on and off. Then a stored tab must come
 * back on a reload. No request may go to the Wishes site (the page depends on none of its files).
 * Prints one JSON report and exits 1 if a check fails, 2 if there is no Chrome.
 */
import { findChrome, openChrome } from "./web_cdp.mjs";

const args = process.argv.slice(2);
const url = args[0];
const hang = args.includes("--hang") ? args[args.indexOf("--hang") + 1] : null;
const withDnx = args.includes("--dnx");
const TABS = ["projects", "presets", "kits", "backup", "samples", "firmware"];
const DNX_TABS = ["projects", "presets", "kits", "backup"];
const KEY = "multitone.manager.tab";

const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
const visible = "[...document.querySelectorAll('.mpanel')].filter((p) => !p.hidden).map((p) => p.id).join(',')";

const chrome = findChrome();
if (!url || !chrome) {
  console.log(JSON.stringify({ skip: !url ? "usage: URL [--hang PATH] [--dnx]" : "no Chrome", checks }));
  process.exit(2);
}

async function banks(b, name) {
  const ok = await b.waitFor(`document.querySelectorAll('#p-${name} .banks .bankbtn').length === 8`, 8000);
  const got = await b.evaluate(`[...document.querySelectorAll('#p-${name} .banks .bankbtn')].map((x) => x.textContent).join('')`);
  const selects = await b.evaluate(`document.querySelectorAll('#p-${name} select').length`);
  check(`${name}: bank buttons A..H, no dropdown`, ok && got === "ABCDEFGH" && selects === 0, `buttons ${got}, selects ${selects}`);
}

let b = null;
try {
  b = await openChrome(chrome);
  if (hang) await b.hold(hang);
  await b.navigate(url);
  check("the page opens on Firmware", await b.waitFor(`(${visible}) === 'p-firmware'`, 2000), await b.evaluate(visible));
  const head = await b.evaluate(`(() => { const h = document.querySelector('header.site');
    return h.querySelector('h1').textContent.trim() + ' | ' + [...h.querySelectorAll('nav.site a')].map((a) => a.getAttribute('href')).join(' '); })()`);
  check("the header: w0ts / Multitone, About, Installer, Manager and Convert, GitHub",
    /^w0ts \/ Multitone.* \| about\.html installer\.html manager\.html convert\.html https:\/\/github\.com\/w0ts\/multitone$/.test(head), head);   // (switcher.js adds its project list to the h1)
  check("tab order: Firmwares first, then Projects, Presets, Kits, Backup, Samples",
    (await b.evaluate("[...document.querySelectorAll('.mtab')].map((t) => t.dataset.panel).join(',')")) === "firmware,projects,presets,kits,backup,samples");
  for (const name of TABS) {
    await b.click(`.mtab[data-panel=${name}]`);
    const ok = await b.waitFor(`(${visible}) === 'p-${name}' && document.querySelector('.mtab[aria-selected=true]')?.dataset.panel === '${name}'`, 2000);
    check(`click ${name}: its panel shows`, ok, `visible: ${await b.evaluate(visible)}`);
    if (withDnx && !hang && DNX_TABS.includes(name)) {
      const filled = await b.waitFor(`!!document.querySelector('#p-${name} section')`, 8000);
      check(`${name}: DNX fills the panel`, filled, await b.evaluate(`document.querySelector('#p-${name}').innerText.slice(0, 120)`));
      if (name === "presets" || name === "kits") await banks(b, name);
    }
    if (name === "samples") {
      check("samples: the sample import is in the tab", await b.evaluate("!!document.querySelector('#p-samples #xfer') && !!document.querySelector('#outSel')"));
    }
    if (name === "firmware" && hang !== "manager/main.js") {   // (the Firmwares tab's panel comes with main.js)
      const fw = await b.waitFor("document.querySelector('#mtPanel').childNodes.length > 0", 4000);
      check("firmware: the Firmwares tab's flasher mounts", fw && await b.evaluate("document.querySelector('#mtPanel').classList.contains('mfl')"),
        await b.evaluate("document.querySelector('#mtPanel').innerText.slice(0, 120)"));
    }
  }
  await b.click("#writeSw");
  const on = await b.waitFor("document.body.classList.contains('writing')", 2000);
  await b.click("#writeSw");
  const off = await b.waitFor("!document.body.classList.contains('writing')", 2000);
  check("WRITE: the red edge on, then off", on && off);
  await b.evaluate(`localStorage.setItem('${KEY}', 'kits')`);
  await b.reload();
  check("a stored tab (kits) shows after a reload", await b.waitFor(`(${visible}) === 'p-kits'`, 2000), await b.evaluate(visible));
  await b.evaluate(`localStorage.removeItem('${KEY}')`);
  check("no uncaught error", b.errors.length === 0, b.errors.join(" | "));
  const wishes = b.requests.filter((r) => /\/\/w0ts\.github\.io\/dn2-wishes\//.test(r));
  check("nothing fetched from the Wishes site", wishes.length === 0, wishes.join(" | "));
  if (withDnx && !hang) check("no failed request", b.failed.length === 0, b.failed.join(" | "));
} catch (e) {
  check("the run", false, e instanceof Error ? e.message : String(e));
} finally {
  if (b) await b.close();
}
console.log(JSON.stringify({ url, hang, dnx: withDnx, checks }, null, 1));
process.exit(checks.some((c) => !c.ok) ? 1 : 0);
