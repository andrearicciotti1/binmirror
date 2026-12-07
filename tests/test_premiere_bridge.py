"""Ponte Premiere: protocollo a file con un pannello finto e percorsi delle sequenze."""
import json
import os
import shutil
import tempfile
import threading
import time
import unittest

from binmirror import premiere_bridge as pb


class FakePanel(threading.Thread):
    def __init__(self, data):
        super().__init__(daemon=True)
        self.data, self.stop = data, False

    def run(self):
        req = os.path.join(self.data, "richiesta.json")
        while not self.stop:
            with open(os.path.join(self.data, "vivo.json"), "w") as f:
                json.dump({"ts": time.time()}, f)
            if os.path.isfile(req):
                with open(req) as f:
                    r = json.load(f)
                os.remove(req)
                snap = {"project": "P", "bins": [], "clips": [], "skipped": []}
                res = {"ok": True, **snap} if r["op"] == "snapshot" else \
                    {"ok": True, "results": ["ok"] * len(r["actions"]), "snapshot": snap}
                with open(os.path.join(self.data, "risposta-%s.json" % r["id"]), "w") as f:
                    json.dump(res, f)
            time.sleep(0.05)


class TestPremiereBridge(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.data = os.path.join(self.tmp, "27", "External", pb.PLUGIN_ID, "PluginData")
        os.makedirs(self.data)
        os.environ["BINMIRROR_PPRO_STORAGE"] = self.tmp

    def tearDown(self):
        os.environ.pop("BINMIRROR_PPRO_STORAGE", None)
        shutil.rmtree(self.tmp)

    def test_no_panel(self):
        with self.assertRaises(pb.PremiereError):
            pb.snapshot("")

    def test_roundtrip(self):
        p = FakePanel(self.data)
        p.start()
        try:
            self.assertEqual(pb.snapshot("").project, "P")
            res, snap = pb.apply([{"kind": "create_bin", "path": "A"}])
            self.assertEqual(res, ["ok"])
        finally:
            p.stop = True

    def test_sequence_path(self):
        d = os.path.join(self.tmp, "VFX")
        os.makedirs(d)
        for n in range(1, 11):
            open(os.path.join(d, "s_%04d.png" % n), "w").close()
        first = os.path.join(d, "s_0001.png")
        self.assertEqual(pb._as_sequence(first, {}), os.path.join(d, "s_[0001-0010].png"))
        # Premiere ha ancora 8 fotogrammi: la sequenza è cresciuta
        self.assertEqual(pb._as_sequence(first, {}, 8), os.path.join(d, "s_[0001-0008].png"))
        # un fotogramma in mezzo non è l'inizio di una sequenza
        mid = os.path.join(d, "s_0005.png")
        self.assertEqual(pb._as_sequence(mid, {}), mid)


if __name__ == "__main__":
    unittest.main()
