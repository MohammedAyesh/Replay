"""Tests for unbox.py: a factory unit (blank password, HTTP/RTSP off, not on the LAN until it reads the Wi-Fi QR)."""
import io
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

import replayfw as fw  # noqa: E402
import unbox as ub  # noqa: E402
from fakecam import FakeCam  # noqa: E402

NT17 = "IPC_NT17NA616MPW"
UID = "9527000NEWUNIT01"
BENCH_SSID, BENCH_PASS = "Bench home", "benchwifi123"


class FakeCli(ub.Cli):
    """reolink-cli emulated on FakeCam fields (Baichuan side); the real Cli parsing and dry-run code still runs."""

    def __init__(self, bench, dry=False):
        super().__init__(cli="reolink-cli", dry=dry, would=[])
        self.bench = bench
        self.logins = 0

    def _run(self, host, port, password, args, stdin=None, write=False, timeout=90):
        if write and self.dry:
            return super()._run(host, port, password, args, stdin=stdin, write=write)
        cam = self.bench.by_bc.get((host, port))
        if cam is None or not cam.on_lan:
            return {"ok": False, "error": "connect timeout"}
        self.logins += 1
        if password != cam.password:
            return {"ok": False, "error": "login failed (401)"}
        a = list(args)
        if a == ["login"]:
            return {"ok": True, "data": {}}
        if a == ["raw", "114"]:
            return {"ok": True, "data": {"body": "<Uid><uid>%s</uid></Uid>" % cam.uid}}
        if a == ["info"]:
            return {"ok": True, "data": {"hardware_version": cam.hardver, "firmware": cam.firmver,
                                         "serial": "150030463729999", "model": "Reolink Duo 3 WiFi"}}
        if a[:3] == ["users", "passwd", "admin"]:
            cam.password = stdin.strip()
            cam.http_writes.append("passwd")
            return {"ok": True, "data": {}}
        if a == ["config", "get", "network"]:
            return {"ok": True, "data": {"path": "network", "value": json.loads(json.dumps(cam.network))}}
        if a[:3] == ["config", "set", "network"]:
            cam.network = json.loads(a[a.index("--value") + 1])
            cam.http_enabled = bool(cam.network["httpPort"]["enable"])
            cam.http_writes.append("network")
            return {"ok": True, "data": {}}
        return {"ok": False, "error": "unsupported %s" % a}

    def _run_plain(self, args):
        return {"ok": True, "data": [{"ip": ip, "uid": c.uid} for ip, c in self.bench.cams.items() if c.on_lan]}


class FakeBench(ub.LocalBench):
    def __init__(self, cams, dry=False, join_after=0.3):
        super().__init__(would=[], dry=dry)
        self.cams = cams                                   # ip -> FakeCam
        self.by_bc = {("bc-" + ip, 9000): c for ip, c in cams.items()}
        self.join_after = join_after
        self.qr_shown = []

    def scan(self, subnet, ports=(9000, 80)):
        return {ip: [9000] + ([80] if c.http_enabled else []) for ip, c in self.cams.items() if c.on_lan}

    def endpoint(self, ip, port):
        if port == 9000:
            return "bc-" + ip, 9000
        return "127.0.0.1", self.cams[ip].port

    def show_qr(self, html):
        if self.dry:
            return super().show_qr(html)
        payload = json.loads(re.search(r"text:(\"(?:[^\"\\]|\\.)*\")", html).group(1))
        self.qr_shown.append(payload)
        for c in self.cams.values():
            want = "<QR><S>%s</S><P>%s</P><C>%s</C></QR>" % (BENCH_SSID, BENCH_PASS, c.uid[-4:])
            if payload == want:
                c.qr_seen = payload
                threading.Timer(self.join_after, lambda c=c: setattr(c, "on_lan", True)).start()
        return "http://fake-qr/"

    def hide_qr(self):
        self.qr_hidden = True


class TestUnbox(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="unbox-test-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.state = os.path.join(self.tmp, "run", "replay-unbox")
        self.man = fw.load_manifest()

    def factory_cam(self, uid=UID, on_lan=False, password=""):
        c = FakeCam(NT17, "v3.2.0.4989_2509111449", password=password, uid=uid, http_enabled=False)
        c.autoupgrade = 1
        c.on_lan = on_lan
        self.addCleanup(c.close)
        return c

    def run_unbox(self, cams, dry=False, label=UID, ethernet=False, wifi_wait_s=5, given=None):
        self.bench = FakeBench(cams, dry=dry)
        self.cli = FakeCli(self.bench, dry=dry)
        self.buf = io.StringIO()
        u = ub.Unbox(label, self.bench, self.cli, self.man, subnet="192.168.0.0/24", ethernet=ethernet,
                     bench_ssid=BENCH_SSID, bench_wifi_pass=BENCH_PASS, dry=dry,
                     out=lambda s: self.buf.write(s + "\n"), state_dir=self.state, wifi_wait_s=wifi_wait_s, poll=0.1,
                     given_password=given,
                     http_factory=lambda h, p: fw.Target("http://%s:%d" % (h, p), h, 0, "host"))
        return u, u.run()

    def steps(self, u):
        return [(n, s) for (n, s, _m) in u.report]

    def test_factory_wifi_unit_to_ready_and_rerun_is_idempotent(self):
        cam = self.factory_cam()
        u, ok = self.run_unbox({"192.168.0.50": cam})
        self.assertTrue(ok, self.buf.getvalue())
        self.assertEqual(cam.qr_seen, "<QR><S>Bench home</S><P>benchwifi123</P><C>IT01</C></QR>")
        st_path = os.path.join(self.state, UID + ".json")
        self.assertEqual(stat.S_IMODE(os.stat(st_path).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(self.state).st_mode), 0o700)
        with open(st_path) as f:
            st = json.load(f)
        self.assertEqual(len(st["password"]), 20)
        self.assertEqual(cam.password, st["password"])              # the factory blank password is gone
        self.assertTrue(cam.http_enabled)
        self.assertEqual((cam.network["httpPort"]["enable"], cam.network["rtspPort"]["enable"]), (1, 1))
        self.assertEqual(cam.network["onvifPort"]["enable"], 0)     # read-modify-write: only HTTP and RTSP changed
        self.assertEqual(cam.autoupgrade, 0)
        self.assertIn(("handoff", "next"), self.steps(u))
        out = self.buf.getvalue()
        self.assertNotIn(st["password"], out)
        self.assertNotIn(BENCH_PASS, out)
        self.assertEqual(len(cam.sessions), 0)
        writes = list(cam.http_writes)
        u2, ok2 = self.run_unbox({"192.168.0.50": cam})
        self.assertTrue(ok2, self.buf.getvalue())
        self.assertEqual(cam.http_writes, writes)
        self.assertIn(("init", "done"), self.steps(u2))
        self.assertIn(("ports", "done"), self.steps(u2))
        self.assertIn(("autoupd", "done"), self.steps(u2))
        self.assertNotIn("wifi", [n for (n, _s) in self.steps(u2)])

    def test_dry_run_on_a_wired_factory_unit_changes_nothing(self):
        cam = self.factory_cam(on_lan=True)
        u, ok = self.run_unbox({"192.168.0.50": cam}, dry=True, ethernet=True)
        self.assertTrue(ok, self.buf.getvalue())
        self.assertEqual((cam.password, cam.http_enabled, cam.http_writes), ("", False, []))
        self.assertFalse(os.path.exists(self.state))
        out = self.buf.getvalue()
        self.assertIn("WOULD: reolink-cli --host bc-192.168.0.50:9000 users passwd admin --password-stdin", out)
        self.assertIn("config set network", out)
        self.assertIn(("init", "WOULD"), self.steps(u))
        self.assertIn(("ports", "WOULD"), self.steps(u))

    def test_dry_run_wifi_unit_shows_the_qr_step_only(self):
        cam = self.factory_cam()
        u, ok = self.run_unbox({"192.168.0.50": cam}, dry=True)
        self.assertTrue(ok)
        self.assertIn(("wifi", "QR"), self.steps(u))
        self.assertIsNone(cam.qr_seen)
        self.assertEqual(cam.http_writes, [])

    def test_unknown_password_is_refused_with_reset_advice(self):
        cam = self.factory_cam(on_lan=True, password="someone-elses")
        u, ok = self.run_unbox({"192.168.0.50": cam}, ethernet=True)
        self.assertFalse(ok)
        self.assertIn("factory-reset", u.report[-1][2])
        self.assertEqual(cam.http_writes, [])
        self.assertLessEqual(self.cli.logins, 2)                    # at most bench + blank: no lockout stacking

    def test_protected_uid_never_written(self):
        cam = self.factory_cam(uid="9527000LG5VXLIM6", on_lan=True)  # cam3's UID, even in factory state
        u, ok = self.run_unbox({"192.168.0.50": cam}, label="9527000LG5VXLIM6", ethernet=True)
        self.assertFalse(ok)
        self.assertIn("cam3", u.report[-1][2])
        self.assertEqual((cam.password, cam.http_writes), ("", []))

    def test_other_uid_on_the_lan_is_not_touched(self):
        cam = self.factory_cam(uid="9527000SOMEONE99", on_lan=True)
        u, ok = self.run_unbox({"192.168.0.50": cam}, ethernet=True)
        self.assertFalse(ok)
        self.assertEqual(u.report[-1][0], "find")
        self.assertEqual((cam.password, cam.http_writes), ("", []))

    def test_qr_not_read_times_out_and_hides_the_page(self):
        cam = self.factory_cam(uid="9527000NEWUNIT99")              # label says ...01: the QR's last4 won't match
        cam2 = self.factory_cam(uid=UID)
        cam2.uid = UID
        u, ok = self.run_unbox({"192.168.0.51": cam}, wifi_wait_s=1)
        self.assertFalse(ok)
        self.assertEqual(u.report[-1][0], "wifi")
        self.assertTrue(self.bench.qr_hidden)

    def test_too_many_candidates_refused(self):
        cams = {"192.168.0.%d" % i: self.factory_cam(uid="9527000OTHER%04d" % i, on_lan=True) for i in range(10, 18)}
        bench = FakeBench(cams)
        bench.kind = "jump"                                         # no discover: the scan finds 8 Baichuan hosts
        cli = FakeCli(bench)
        u = ub.Unbox(UID, bench, cli, self.man, subnet="192.168.0.0/24", ethernet=True, out=lambda s: None,
                     state_dir=self.state)
        self.assertFalse(u.run())
        self.assertIn("give --ip", u.report[-1][2])
        self.assertEqual(cli.logins, 0)

    def test_qr_payload(self):
        self.assertEqual(ub.wifi_qr_payload("Net", "pw12345678", "9527000IO6BZ1XD0"),
                         "<QR><S>Net</S><P>pw12345678</P><C>1XD0</C></QR>")
        with self.assertRaises(ub.Stop):
            ub.wifi_qr_payload("a<b", "x", UID)
        html = ub.qr_page(ub.wifi_qr_payload("Net", "pw", UID), "Net")
        self.assertIn(ub.QR_JS, html)
        self.assertIn("CorrectLevel.L", html)


if __name__ == "__main__":
    unittest.main(verbosity=2)
