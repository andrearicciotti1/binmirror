"""Ponte verso Adobe Premiere Pro: stesso contratto di resolve_bridge (snapshot / apply).

Premiere non si comanda da fuori come Resolve. Dentro Premiere gira il pannello UXP
«BinMirror» (premiere/panel): legge le richieste che scriviamo nella sua cartella dati,
le esegue con l'API UXP e scrive la risposta accanto. Solo file, niente rete.

Cartella dati del pannello (una per versione di Premiere):
  ~/Library/Application Support/Adobe/UXP/PluginsStorage/PPRO/<versione>/External/<id>/PluginData
Il pannello aggiorna vivo.json ogni 2 secondi: si usa la cartella col battito più recente.
"""
import glob
import json
import os
import re
import time
import uuid

from .resolve_bridge import ResolveError, ResolveSnapshot

PLUGIN_ID = "com.andrearicciotti.binmirror"
STORAGE = os.path.expanduser("~/Library/Application Support/Adobe/UXP/PluginsStorage/PPRO")
ALIVE_SECONDS = 8


class PremiereError(ResolveError):
    pass


def data_folders():
    """[(cartella, età del battito in secondi, contenuto di vivo.json)], la più fresca prima."""
    out = []
    pattern = os.path.join(os.environ.get("BINMIRROR_PPRO_STORAGE", STORAGE),
                           "*", "*", PLUGIN_ID + "*", "PluginData")
    for d in glob.glob(pattern):
        alive = os.path.join(d, "vivo.json")
        try:
            with open(alive, encoding="utf-8") as f:
                info = json.load(f)
            age = time.time() - os.path.getmtime(alive)
        except (OSError, ValueError):
            continue
        out.append((d, age, info))
    out.sort(key=lambda x: x[1])
    return out


def panel_folder():
    folders = data_folders()
    if not folders or folders[0][1] > ALIVE_SECONDS:
        raise PremiereError(
            "il pannello BinMirror in Premiere non risponde. Apri Premiere con un progetto: il "
            "pannello parte da solo. Se l'hai appena installato, riavvia Premiere; se ancora non "
            "va, aprilo da Finestra › Estensioni UXP › BinMirror.")
    return folders[0][0]


def _write_atomic(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f)
    os.replace(tmp, path)


def call(op, timeout=120, **kwargs):
    folder = panel_folder()
    rid = uuid.uuid4().hex
    req = os.path.join(folder, "richiesta.json")
    resp = os.path.join(folder, "risposta-%s.json" % rid)
    _write_atomic(req, dict(op=op, id=rid, ts=time.time(), **kwargs))
    end = time.time() + timeout
    started = False
    while time.time() < end:
        if os.path.isfile(resp):
            try:
                with open(resp, encoding="utf-8") as f:
                    res = json.load(f)
            except ValueError:
                time.sleep(0.1)     # ancora in scrittura
                continue
            try:
                os.remove(resp)
            except OSError:
                pass
            if not res.get("ok"):
                raise PremiereError(res.get("err", "errore sconosciuto"))
            return res
        if not started and not os.path.isfile(req):
            started = True          # il pannello l'ha presa
        time.sleep(0.15)
    if not started:
        try:
            os.remove(req)          # mai presa: non la lascio lì a partire più tardi
        except OSError:
            pass
        raise PremiereError("il pannello BinMirror non ha preso la richiesta (Premiere occupata "
                            "o con una finestra di dialogo aperta?)")
    if op == "apply":
        raise PremiereError("Premiere non ha finito in tempo: una parte delle modifiche potrebbe "
                            "essere già fatta. Rianalizza prima di riapplicare.")
    raise PremiereError("Premiere non risponde (timeout)")


_FRAME = re.compile(r"^(.*?)(\d+)(\.[A-Za-z0-9]+)$")
SEQ_MIN = 5


def _as_sequence(path, cache, frames=None):
    """Premiere dà di una sequenza di immagini il percorso del primo fotogramma
    («shot_0001.exr»); il motore la vuole come Resolve: «shot_[0001-0020].exr».
    È una sequenza se nella cartella ci sono almeno SEQ_MIN fotogrammi consecutivi."""
    m = _FRAME.match(os.path.basename(path or ""))
    if not m:
        return path
    d = os.path.dirname(path)
    if d not in cache:
        try:
            cache[d] = set(os.listdir(d))
        except OSError:
            cache[d] = set()
    names = cache[d]
    prefix, digits, ext = m.groups()
    pad, n = len(digits), int(digits)
    end = n
    while "%s%0*d%s" % (prefix, pad, end + 1, ext) in names:
        end += 1
    if end - n + 1 < SEQ_MIN or "%s%0*d%s" % (prefix, pad, n - 1, ext) in names:
        return path
    if frames:
        end = n + int(frames) - 1      # quelli che Premiere ha davvero (la sequenza può essere cresciuta)
    return os.path.join(d, "%s[%0*d-%0*d]%s" % (prefix, pad, n, pad, end, ext))


def _fix(data):
    cache = {}
    for c in data.get("clips", []):
        c["file"] = _as_sequence(c.get("file", ""), cache, c.pop("frames", None))
    return data


def snapshot(base=""):
    return ResolveSnapshot(_fix(call("snapshot", base=base)))


def apply(actions, base="", date_field=""):
    acts = []
    for a in actions:
        a = dict(a)
        if a["kind"] == "import_timeline" and os.path.isdir(a["file"]):
            a["file"] = os.path.join(a["file"], "Info.fcpxml")   # pacchetto .fcpxml di Resolve 21
        acts.append(a)
    res = call("apply", base=base, actions=acts, date_field=date_field, timeout=900)
    return res["results"], ResolveSnapshot(_fix(res["snapshot"]))


# ── installazione del pannello (come fa l'installatore di Adobe) ──────────────

UXP = os.path.expanduser("~/Library/Application Support/Adobe/UXP")


def panel_source():
    here = os.path.dirname(os.path.abspath(__file__))
    import sys
    roots = [os.path.join(os.path.dirname(here), "premiere", "panel")]
    if getattr(sys, "frozen", False):
        roots.insert(0, os.path.join(getattr(sys, "_MEIPASS", ""), "premiere_panel"))
    for r in roots:
        if os.path.isfile(os.path.join(r, "manifest.json")):
            return r
    raise PremiereError("pannello Premiere non trovato nell'app")


def installed_version():
    try:
        with open(os.path.join(UXP, "PluginsInfo/v1/premierepro.json"), encoding="utf-8") as f:
            for p in json.load(f).get("plugins", []):
                if p.get("pluginId") == PLUGIN_ID:
                    return p.get("versionString")
    except (OSError, ValueError):
        pass
    return None


def install_panel():
    """Copia il pannello tra i plugin UXP dell'utente e lo registra per Premiere.
    Il registro originale resta accanto come .bak. Ritorna la versione installata."""
    import shutil
    src = panel_source()
    with open(os.path.join(src, "manifest.json"), encoding="utf-8") as f:
        version = json.load(f)["version"]
    ext = os.path.join(UXP, "Plugins/External")
    os.makedirs(ext, exist_ok=True)
    name = "%s_%s" % (PLUGIN_ID, version)
    for old in os.listdir(ext):
        if old.startswith(PLUGIN_ID + "_"):
            shutil.rmtree(os.path.join(ext, old), ignore_errors=True)
    shutil.copytree(src, os.path.join(ext, name))

    reg = os.path.join(UXP, "PluginsInfo/v1/premierepro.json")
    obj = {"plugins": []}
    if os.path.isfile(reg):
        with open(reg, encoding="utf-8") as f:
            raw = f.read()
        try:
            obj = json.loads(raw)
        except ValueError:
            raise PremiereError("il registro dei plugin di Premiere è illeggibile, non lo "
                                "modifico (%s)" % reg)
        with open(reg + ".bak", "w", encoding="utf-8") as f:
            f.write(raw)
    plugins = [p for p in obj.get("plugins", []) if p.get("pluginId") != PLUGIN_ID]
    plugins.append({"hostMinVersion": "25.6.0", "name": "BinMirror",
                    "path": "$localPlugins/External/" + name, "pluginId": PLUGIN_ID,
                    "status": "enabled", "type": "uxp", "versionString": version})
    obj["plugins"] = plugins
    os.makedirs(os.path.dirname(reg), exist_ok=True)
    _write_atomic(reg, obj)
    return version
