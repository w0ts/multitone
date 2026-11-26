/**
 * A headless Chrome driven over its DevTools protocol, for the site's page checks (web_manager_tabs_check.mjs; taken
 * from Wishes' scripts/web_cdp.mjs). Dependency-free: node's own WebSocket and fetch. The browser runs with a fresh profile in a
 * temporary folder (removed by close()), no proxy, and is never granted MIDI: nothing here opens a MIDI port.
 * Chrome: $CHROME, else Google Chrome, else Playwright's Chrome for Testing; findChrome() returns null without one.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const cands = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"];
  const pw = join(homedir(), "Library", "Caches", "ms-playwright");
  if (existsSync(pw)) {
    for (const d of readdirSync(pw).filter((n) => n.startsWith("chromium-")).sort().reverse()) {
      cands.push(join(pw, d, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"));
    }
  }
  return cands.find((c) => existsSync(c)) || null;
}

/** -> {send, evaluate, waitFor, inject, navigate, reload, click, hold, serve, shot, errors, failed, requests, close} on one page */
export async function openChrome(chrome) {
  const profile = mkdtempSync(join(tmpdir(), "multitone-cdp-"));
  const proc = spawn(chrome, ["--headless=new", "--no-proxy-server", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: "ignore" });
  const portFile = join(profile, "DevToolsActivePort");
  let port = null;
  for (let i = 0; i < 200 && !port; i++) {
    if (existsSync(portFile)) port = readFileSync(portFile, "utf8").split("\n")[0] || null;
    if (!port) await sleep(50);
  }
  if (!port) { proc.kill(); rmSync(profile, { recursive: true, force: true }); throw new Error("Chrome gave no DevTools port"); }
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const ws = new WebSocket(pages.find((p) => p.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

  let nextId = 1;
  const pending = new Map();
  const listeners = [];
  const errors = [];
  const failed = [];
  const requests = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(`${p.method}: ${m.error.message}`)); else p.resolve(m.result);
      return;
    }
    for (const l of [...listeners]) {
      if (l.method !== m.method) continue;
      if (l.once) listeners.splice(listeners.indexOf(l), 1);
      l.fn(m.params);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject, method });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expression, ms) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await evaluate(expression);
      if (v || Date.now() > end) return v;
      await sleep(50);
    }
  };
  const loaded = () => new Promise((resolve) => listeners.push({ method: "Page.loadEventFired", once: true, fn: resolve }));
  listeners.push({ method: "Runtime.exceptionThrown", fn: (p) => errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text) });
  listeners.push({ method: "Network.responseReceived", fn: (p) => { if (p.response.status >= 400) failed.push(`${p.response.status} ${p.response.url}`); } });
  listeners.push({ method: "Network.requestWillBeSent", fn: (p) => requests.push(p.request.url) });
  listeners.push({ method: "Network.loadingFailed", fn: (p) => { if (!p.canceled) failed.push(`${p.errorText} (request ${p.requestId})`); } });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("Network.setCacheDisabled", { cacheDisabled: true });

  return {
    send, evaluate, waitFor, errors, failed, requests,
    /** hold every request whose URL ends with `suffix` unanswered (Fetch.requestPaused is never answered) */
    hold: (suffix) => send("Fetch.enable", { patterns: [{ urlPattern: `*${suffix}` }] }),
    /** answer every request whose URL ends with `suffix` with BODY (a fake module, for example) instead of the server */
    async serve(suffix, body, contentType = "text/javascript") {
      listeners.push({ method: "Fetch.requestPaused", fn: (p) => {
        if (!p.request.url.split("?")[0].endsWith(suffix)) return;
        send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: contentType }, { name: "Cache-Control", value: "no-store" }],
          body: Buffer.from(body).toString("base64") }).catch(() => {});
      } });
      await send("Fetch.enable", { patterns: [{ urlPattern: `*${suffix}` }] });
    },
    /** run SOURCE in every new document before its own scripts (a fake navigator.requestMIDIAccess, for example) */
    inject: (source) => send("Page.addScriptToEvaluateOnNewDocument", { source }),
    async navigate(url) { const l = loaded(); await send("Page.navigate", { url }); await l; },
    async reload() { const l = loaded(); await send("Page.reload", { ignoreCache: true }); await l; },
    /** a real mouse click at the centre of the element `selector` (scrolled into view first) */
    async click(selector) {
      const at = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({block: "center"});
        const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      for (const type of ["mousePressed", "mouseReleased"]) {
        await send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: 1 });
      }
    },
    /** a PNG of the page (fullPage: the whole document) -> Buffer */
    async shot(fullPage = true) {
      const r = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: fullPage });
      return Buffer.from(r.data, "base64");
    },
    async close() {
      try { ws.close(); } catch { /* closed */ }
      proc.kill();
      await sleep(300);
      rmSync(profile, { recursive: true, force: true });
    },
  };
}
