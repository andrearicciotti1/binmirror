// BinMirror — pannello per Premiere Pro.
// L'app BinMirror scrive richiesta.json nella cartella dati di questo pannello; il pannello la
// esegue sul pannello Progetto (ops.js) e risponde con risposta-<id>.json. Solo file, niente rete.
// vivo.json, aggiornato ogni 2 secondi, dice all'app che il pannello è aperto.

const ppro = require("premierepro");
const uxp = require("uxp");
const { localFileSystem } = uxp.storage;
const { makeOps } = require("./ops.js");
const ops = makeOps(ppro);

let folder = null;
let busy = false;
let lastText = "";

async function dataFolder() {
  if (!folder) folder = await localFileSystem.getDataFolder();
  return folder;
}

async function writeJSON(name, obj) {
  const f = await dataFolder();
  const tmp = await f.createFile(name + ".tmp", { overwrite: true });
  await tmp.write(JSON.stringify(obj));
  try { await f.renameEntry(tmp, name, { overwrite: true }); }
  catch (e) { const file = await f.createFile(name, { overwrite: true }); await file.write(JSON.stringify(obj)); }
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text == null ? "" : String(text);
}

function setStatus(text, cls) {
  const el = document.getElementById("status");
  el.textContent = text;
  el.className = "pill" + (cls ? " " + cls : "");
}

async function heartbeat() {
  let name = null;
  try { const p = await ppro.Project.getActiveProject(); name = p ? p.name : null; } catch (e) {}
  setText("project", name ? "Progetto: " + name : "Nessun progetto aperto");
  if (!busy) setStatus(name ? "PRONTO" : "IN ATTESA", name ? "on" : "");
  try {
    await writeJSON("vivo.json", { ts: Date.now(), project: name, busy, panel: "0.5.0",
                                   host: uxp.host ? uxp.host.version : null });
  } catch (e) { setText("error", "Cartella dati non scrivibile: " + e); }
}

function describe(req, res) {
  if (req.op === "snapshot") return "Analisi fatta: " + res.clips.length + " clip, " + res.bins.length + " bin";
  if (req.op === "apply") {
    const ok = res.results.filter((r) => String(r).startsWith("ok") || r === "già fatto").length;
    return "Applicate " + ok + " modifiche su " + res.results.length;
  }
  return req.op;
}

async function poll() {
  if (busy) return;
  let entry;
  try { entry = await (await dataFolder()).getEntry("richiesta.json"); } catch (e) { return; }
  busy = true;
  let req = null;
  try {
    req = JSON.parse(await entry.read());
    await entry.delete();        // presa: l'app lo vede e aspetta la risposta
  } catch (e) {
    busy = false;
    return;                      // ancora in scrittura: al giro dopo
  }
  setStatus("LAVORO…", "busy");
  let res;
  try {
    if (req.op === "ping") res = { ok: true };
    else if (req.op === "snapshot") res = Object.assign({ ok: true }, await ops.snapshot(req.base || ""));
    else if (req.op === "apply") res = Object.assign({ ok: true }, await ops.apply(req.base || "", req.actions || [], req.date_field || ""));
    else res = { ok: false, err: "op sconosciuta: " + req.op };
    if (res.ok) lastText = describe(req, res);
    setText("error", "");
  } catch (e) {
    res = { ok: false, err: String(e && e.message ? e.message : e) };
    setText("error", res.err);
  }
  try { await writeJSON("risposta-" + req.id + ".json", res); } catch (e) { setText("error", "Risposta non scritta: " + e); }
  if (lastText) setText("last", lastText);
  busy = false;
  heartbeat();
}

document.getElementById("open").addEventListener("click", async () => {
  try { await uxp.shell.openPath("/Applications/BinMirror.app"); }
  catch (e) { setText("error", "Non riesco ad aprire BinMirror: " + e); }
});

heartbeat();
setInterval(heartbeat, 2000);
setInterval(poll, 300);
