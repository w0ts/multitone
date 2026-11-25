/* SPDX-License-Identifier: AGPL-3.0-or-later
 * The installer's build, in Python (Pyodide) off the page's thread: Wishes' builder-worker.js, with the mod list
 * ["multitone"] alone. The code bundle is the one multitone.json lists (Wishes' scripts/web_bundle.py --multitone:
 * dnfw with dnfw.mods.multitone and multitone_code.json, and tools/patcher/dn2patch.py); the only other input is the
 * user's own Elektron OS 1.12 file.
 * In:  {zip: url, zipSha, modVersion, dn2Sha, stock: bytes}
 * Out: {log: text} ... then {done: bytes} or {error: text}. The page checks the result itself (multitone-install.js).
 * PENDING (the Multitone session, branch claude/multitone-s1): web_bundle.py --multitone and dn2patch.build's mod
 * list. Until then multitone.json lists nothing and this worker is never started; a bundle without the mod list stops
 * with a plain message below. */
const PYODIDE = "https://cdn.jsdelivr.net/pyodide/v0.27.7/full/";
importScripts(PYODIDE + "pyodide.js");

let py = null;
let tree = null;      // {sha, dir}: the unpacked code, kept between builds

async function hex(buf) {
  const h = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function fetchChecked(url, sha, what) {
  const r = await fetch(url, { cache: "no-cache" });
  if (!r.ok) throw new Error("could not fetch " + what + " (" + r.status + ")");
  const b = new Uint8Array(await r.arrayBuffer());
  if ((await hex(b)) !== sha) throw new Error(what + "'s sha256 is not the one multitone.json lists; stopping");
  return b;
}

function shortError(err) {
  const msg = String(err && err.message || err);
  const m = msg.match(/(PatchError|ModError|VersionError): (.*)/);
  if (m) return m[2];
  if (msg.includes("Traceback")) {
    const lines = msg.trim().split("\n");
    const k = lines.findLastIndex(l => /^\w*(Error|Exception)\b/.test(l));
    return (k >= 0 ? lines.slice(k) : lines.slice(-1)).join(" ");
  }
  return msg;
}

self.onmessage = async (e) => {
  const d = e.data;
  const log = (t) => self.postMessage({ log: t });
  try {
    if (!py) {
      log("Loading Python (Pyodide, once)...");
      py = await loadPyodide({ indexURL: PYODIDE });
      await py.loadPackage(["numpy", "lzma"]);
      py.setStdout({ batched: log });
      py.setStderr({ batched: log });
    }
    if (!tree || tree.sha !== d.zipSha) {
      log("Fetching the build code...");
      const zip = await fetchChecked(d.zip, d.zipSha, "the build code");
      const dir = "/tree" + Date.now();
      py.FS.mkdirTree(dir + "/code");
      py.unpackArchive(zip, "zip", { extractDir: dir + "/code" });
      py.FS.writeFile(dir + "/VERSION", d.modVersion + "\n");
      tree = { sha: d.zipSha, dir };
    }
    const run = "/run" + Date.now();
    py.FS.mkdirTree(run + "/in");
    py.FS.writeFile(run + "/in/dn2", d.stock);
    log("Building Multitone (stage 1)...");
    py.globals.set("TREE", tree.dir);
    py.globals.set("RUN", run);
    py.globals.set("DN2SHA", d.dn2Sha);
    py.runPython(`
import sys, pathlib, hashlib, inspect
for m in [m for m in sys.modules if m == "dnfw" or m.startswith("dnfw.") or m == "dn2patch"]:
    del sys.modules[m]
sys.path = [p for p in sys.path if not p.startswith("/tree")]
sys.path.insert(0, TREE + "/code")
import dn2patch
dn2patch.WORK = pathlib.Path(RUN + "/work")
STOCK = dn2patch.unzip(pathlib.Path(RUN + "/in/dn2").read_bytes(), (".syx",))
if hashlib.sha256(STOCK).hexdigest() != DN2SHA:
    raise dn2patch.PatchError("the Digitone II file is not Elektron's OS 1.12 (another OS, or a modified file). Multitone is built only from the stock OS 1.12 file.")
if "mods" not in inspect.signature(dn2patch.build).parameters:
    raise dn2patch.PatchError("this code bundle's dn2patch.build takes no mod list yet (pending on Multitone's side): nothing built")
dn2patch.build(RUN + "/in/dn2", None, None, RUN + "/out.syx", mods=["multitone"])
`);
    const out = py.FS.readFile(run + "/out.syx");
    try { py.FS.unlink(run + "/out.syx"); } catch (_) { /* the page has the bytes */ }
    self.postMessage({ done: out }, [out.buffer]);
  } catch (err) {
    self.postMessage({ error: shortError(err) });
  }
};
