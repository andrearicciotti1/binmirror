// BinMirror — operazioni sul pannello Progetto di Premiere (API UXP).
// Stesso contratto dell'helper Resolve (binmirror/resolve_helper.py):
//   snapshot(base)                → {project, bins:[{path,uid}], clips:[{uid,bin,file,name}], skipped, folder_uid}
//   apply(base, actions, dateField) → {results:[...], snapshot}
// Percorsi dei bin relativi al bin base, separati da "/".

function makeOps(ppro, opts) {
  opts = opts || {};
  const TYPE_CLIP = ppro.ProjectItem.TYPE_CLIP;
  const TYPE_BIN = ppro.ProjectItem.TYPE_BIN;

  const join = (a, b) => (a ? a + "/" + b : b);
  const split = (p) => String(p || "").split("/").filter(Boolean);
  const dirname = (p) => { const i = p.lastIndexOf("/"); return i > 0 ? p.slice(0, i) : "/"; };
  const basename = (p) => p.slice(p.lastIndexOf("/") + 1);

  async function project() {
    const p = opts.projectGuid
      ? await ppro.Project.getProject(ppro.Guid.fromString(opts.projectGuid))
      : await ppro.Project.getActiveProject();
    if (!p) throw new Error("Nessun progetto aperto in Premiere");
    return p;
  }

  async function idOf(item) {
    try { return String(await item.getId()); } catch (e) { return null; }
  }

  async function children(folder) {
    return (await folder.getItems()) || [];
  }

  function asFolder(item) { return ppro.FolderItem.cast(item); }
  function asClip(item) { return ppro.ClipProjectItem.cast(item); }

  // Esegue un'azione (o più) come UN passo annullabile. Le azioni si creano dentro lockedAccess.
  function run(proj, label, makeActions) {
    let ok = false;
    proj.lockedAccess(() => {
      ok = proj.executeTransaction((compound) => {
        for (const a of [].concat(makeActions())) if (a) compound.addAction(a);
      }, label);
    });
    return ok;
  }

  async function childBin(folder, name) {
    for (const it of await children(folder)) {
      if (it.type === TYPE_BIN && it.name === name) return asFolder(it);
    }
    return null;
  }

  async function folderAt(proj, path, create) {
    let f = asFolder(await proj.getRootItem());
    for (const name of split(path)) {
      let nxt = await childBin(f, name);
      if (!nxt) {
        if (!create) return null;
        const parent = f;
        if (!run(proj, "BinMirror: bin " + name, () => parent.createBinAction(name, false)))
          throw new Error("creazione del bin fallita: " + name);
        nxt = await childBin(f, name);
        if (!nxt) throw new Error("bin creato ma non trovato: " + name);
      }
      f = nxt;
    }
    return f;
  }

  async function clipInfo(item, rel) {
    const c = asClip(item);
    let file = "";
    try {
      if (c && !(await c.isSequence())) file = (await c.getMediaFilePath()) || "";
    } catch (e) { file = ""; }
    const info = { uid: await idOf(item), bin: rel, file, name: item.name };
    if (c && /\d+\.[A-Za-z0-9]+$/.test(file)) info.frames = await frameCount(c);
    return info;
  }

  // Fotogrammi di una clip (per le sequenze di immagini: Premiere dà solo il primo file).
  async function frameCount(c) {
    try {
      const fps = await (await c.getFootageInterpretation()).getFrameRate();
      const dur = await (await c.getMedia()).getDuration();
      return fps ? Math.round(dur.seconds * fps) : null;
    } catch (e) { return null; }
  }

  // Cammina l'albero una volta. Bin con "/" nel nome o fratelli omonimi: skipped, non si scende.
  async function walk(base) {
    const bins = [], clips = [], skipped = [];
    const binObj = {}, clipObj = {};
    async function rec(folder, rel) {
      const seen = new Set();
      for (const it of await children(folder)) {
        if (it.type === TYPE_BIN) {
          const name = it.name, p = join(rel, name);
          if (name.indexOf("/") >= 0) { skipped.push({ path: p, why: "slash" }); continue; }
          if (seen.has(name.toLowerCase())) { skipped.push({ path: p, why: "dup" }); continue; }
          seen.add(name.toLowerCase());
          const uid = await idOf(it);
          const f = asFolder(it);
          bins.push({ path: p, uid });
          binObj[uid || "path:" + p] = { folder: f, path: p, parent: folder };
          await rec(f, p);
        } else if (it.type === TYPE_CLIP) {
          const info = await clipInfo(it, rel);
          clips.push(info);
          if (info.uid) clipObj[info.uid] = { item: it, parent: folder, bin: rel };
        }
      }
    }
    await rec(base, "");
    return { bins, clips, skipped, binObj, clipObj };
  }

  async function snapshot(base) {
    const proj = await project();
    const baseFolder = await folderAt(proj, base, !!base);
    const w = await walk(baseFolder);
    return { project: proj.name, bins: w.bins, clips: w.clips, skipped: w.skipped,
             folder_uid: w.bins.every((b) => !!b.uid) };
  }

  // ── data di import nei metadati (campo Commento / Descrizione del pannello Progetto) ──
  const DATE_FIELDS = {
    Comments: "Column.PropertyText.Comment",
    Description: "Column.PropertyText.Description",
    Keywords: "Column.PropertyText.Comment",   // in Premiere non c'è un campo parole chiave
  };
  const NS = "http://ns.adobe.com/premierePrivateProjectMetaData/1.0/";

  function stampText(dateField, stamp) {
    return dateField === "Keywords" ? "BinMirror " + stamp : stamp;
  }

  async function stamp(proj, items, dateField, when) {
    const field = DATE_FIELDS[dateField];
    if (!field) return;
    for (const it of items) {
      try {
        const xml = (await ppro.Metadata.getProjectMetadata(it)) || "";
        const re = new RegExp("<premierePrivateProjectMetaData:" + field.replace(/\./g, "\\.") + ">([^<]*)<");
        const m = xml.match(re);
        if (m && m[1].trim()) continue;          // il campo ha già qualcosa: non tocco
        const value = stampText(dateField, when);
        const out = '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>' +
          '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
          '<rdf:Description rdf:about="" xmlns:premierePrivateProjectMetaData="' + NS + '">' +
          "<premierePrivateProjectMetaData:" + field + ">" + value + "</premierePrivateProjectMetaData:" + field + ">" +
          "</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end=\"w\"?>";
        run(proj, "BinMirror: data di import", () => ppro.Metadata.createSetProjectMetadataAction(it, out, [field]));
      } catch (e) { /* metadati non scrivibili: pazienza */ }
    }
  }

  function nowStamp() {
    const d = new Date(), z = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + z(d.getMonth() + 1) + "-" + z(d.getDate()) + " " + z(d.getHours()) + ":" + z(d.getMinutes());
  }

  // ── APPLY ────────────────────────────────────────────────────────────────
  async function apply(base, actions, dateField) {
    const proj = await project();
    const when = nowStamp();
    let baseFolder = await folderAt(proj, base, !!base);
    let idx = null;
    const index = async () => { if (!idx) idx = await walk(baseFolder); return idx; };
    const dirty = () => { idx = null; };
    const full = (rel) => (rel ? join(base, rel) : base);
    const ensure = async (rel) => folderAt(proj, full(rel), true);

    async function findBin(uid, rel) {
      const w = await index();
      if (uid && w.binObj[uid]) return w.binObj[uid];
      for (const k in w.binObj) if (w.binObj[k].path === rel) return w.binObj[k];
      return null;
    }
    async function binEmpty(folder) { return (await children(folder)).length === 0; }

    async function importFiles(files, rel, asStills) {
      const target = await ensure(rel);
      const before = new Set();
      for (const it of await children(target)) before.add(await idOf(it));
      const ok = await proj.importFiles(files, true, target, !!asStills);
      dirty();
      const fresh = [];
      for (const it of await children(target)) if (!before.has(await idOf(it))) fresh.push(it);
      return { ok, fresh, target };
    }

    async function one(a) {
      const k = a.kind;
      if (k === "create_bin") { await ensure(a.path); dirty(); return "ok"; }
      if (k === "move_bin") {
        const hit = await findBin(a.uid, a.from);
        if (!hit) return "bin non trovato";
        if (hit.path === a.to) return "già fatto";
        const parts = split(a.to), name = parts.pop(), parentRel = parts.join("/");
        const oldParentRel = split(hit.path).slice(0, -1).join("/");
        dirty();
        if (hit.folder.name !== name) {
          // In Premiere i bin si rinominano davvero (in Resolve no).
          if (!run(proj, "BinMirror: rinomina bin", () => hit.folder.createRenameBinAction(name)))
            return "rinomina fallita";
        }
        if (parentRel !== oldParentRel) {
          const dest = await ensure(parentRel);
          const from = hit.parent;
          if (!run(proj, "BinMirror: sposta bin", () => from.createMoveItemAction(hit.folder, dest)))
            return "spostamento del bin fallito";
        }
        return "ok";
      }
      if (k === "delete_bin") {
        const hit = await findBin(a.uid, a.path);
        if (!hit) return "già sparito";
        if (!(await binEmpty(hit.folder))) return "lasciato: non è vuoto";
        dirty();
        return run(proj, "BinMirror: togli bin", () => hit.parent.createRemoveItemAction(hit.folder))
          ? "ok" : "rimozione del bin fallita";
      }
      if (k === "import_timeline") {
        const path = a.file;   // pacchetto .fcpxml: Python passa già Info.fcpxml
        if (!/\.(xml|fcpxml|aaf|edl)$/i.test(path))
          return "non supportato in Premiere (" + basename(path) + ")";
        const r = await importFiles([path], a.bin || "", false);
        return r.ok ? "ok" : "import della timeline fallito";
      }
      if (k === "update_seq") {
        const w = await index();
        const hit = w.clipObj[a.uid];
        if (!hit) return "clip non trovata";
        // refreshMedia non rilegge i fotogrammi nuovi; ricollegare al primo fotogramma sì
        // (provato su Premiere 27.0: 8 → 10 fotogrammi, stessa clip).
        const c = asClip(hit.item);
        try { await c.changeMediaFilePath(a.file, true); } catch (e) { return "non aggiornata: " + e; }
        const n = await frameCount(c);
        return n == null || n >= a.end - a.start + 1 ? "ok"
          : "non aggiornata: Premiere non ha preso i fotogrammi nuovi (reimportala a mano)";
      }
      return "azione sconosciuta: " + k;
    }

    const GROUPED = new Set(["move_clip", "import", "import_seq", "relink", "delete_clips"]);
    const groupKey = (a) => (a.kind === "relink" ? dirname(a.file) : (a.bin || ""));

    async function group(kind, key, acts) {
      if (kind === "import" || kind === "import_seq") {
        const seq = kind === "import_seq";
        const out = [];
        // Le sequenze si importano una alla volta (numbered stills: un file per sequenza).
        const batches = seq ? acts.map((a) => [a]) : [acts];
        for (const b of batches) {
          const r = await importFiles(b.map((a) => a.file), key, seq);
          await stamp(proj, r.fresh, dateField, when);
          const got = new Set();
          for (const it of r.fresh) {
            const c = asClip(it);
            try { if (c) got.add(await c.getMediaFilePath()); } catch (e) {}
          }
          for (const a of b) {
            if (got.has(a.file) || (r.ok && r.fresh.length >= b.length)) out.push("ok");
            else out.push(seq ? "sequenza non importata" : "import non riuscito");
          }
        }
        return out;
      }
      const w = await index();
      const hits = acts.map((a) => w.clipObj[a.uid] || null);
      const out = hits.map((h) => (h ? null : "clip non trovata"));
      if (kind === "move_clip") {
        const dest = await ensure(key);
        dirty();
        const ok = run(proj, "BinMirror: sposta clip", () =>
          hits.filter(Boolean).map((h) => h.parent.createMoveItemAction(h.item, dest)));
        return out.map((r) => r || (ok ? "ok" : "spostamento fallito"));
      }
      if (kind === "delete_clips") {
        dirty();
        const ok = run(proj, "BinMirror: togli clip", () =>
          hits.filter(Boolean).map((h) => h.parent.createRemoveItemAction(h.item)));
        return out.map((r) => r || (ok ? "ok" : "rimozione fallita"));
      }
      // relink: uno per uno (changeMediaFilePath non è un'azione)
      for (let i = 0; i < acts.length; i++) {
        if (!hits[i]) continue;
        try {
          const c = asClip(hits[i].item);
          out[i] = (await c.changeMediaFilePath(acts[i].file, true)) ? "ok" : "relink fallito";
        } catch (e) { out[i] = "relink fallito: " + e; }
      }
      return out;
    }

    const results = new Array(actions.length).fill(null);
    let i = 0;
    while (i < actions.length) {
      const a = actions[i];
      if (GROUPED.has(a.kind)) {
        const key = groupKey(a);
        let j = i + 1;
        while (j < actions.length && actions[j].kind === a.kind && groupKey(actions[j]) === key) j++;
        let res;
        try { res = await group(a.kind, key, actions.slice(i, j)); }
        catch (e) { res = new Array(j - i).fill("errore: " + e); }
        for (let n = i; n < j; n++) results[n] = res[n - i];
        i = j;
      } else {
        try { results[i] = await one(a); } catch (e) { results[i] = "errore: " + e; }
        i++;
      }
    }
    return { results, snapshot: await snapshot(base) };
  }

  return { snapshot, apply, project };
}

if (typeof module !== "undefined") module.exports = { makeOps };
