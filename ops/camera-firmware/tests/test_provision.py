"""Tests for provision.py against the fake camera (HTTP), a fake camera shell (a temp /mnt/para) and a fake vps1 root."""
import hashlib
import io
import json
import os
import shutil
import stat
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

import provision as pv  # noqa: E402
import replayfw as fw  # noqa: E402
from fakecam import FakeCam  # noqa: E402

NT17, NT15 = "IPC_NT17NA616MPW", "IPC_NT15NA416MPW"
PW = "S3cretCamPass!"
HOSTKEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKEVPS1HOSTKEY"
TOKEN = "0123456789abcdef01234567"     # the app's kit token (24 hex), from POST /api/kits/manage


class FakeShell(pv.CamShell):
    def __init__(self, para, device, hook=True, dry=False):
        super().__init__("fake", 0, "nokey", dry=dry)
        self.para, self.device, self.hook = para, device, hook
        self.writes = 0
        self.kicked = False

    def f(self, p):
        return os.path.join(self.para, p.lstrip("/"))

    def rd(self, p):
        try:
            with open(self.f(p), encoding="utf-8") as h:
                return h.read()
        except OSError:
            return None

    def state(self):
        R = pv.R
        conf = self.rd(R + "/tun.conf") or ""
        keeper = self.rd(pv.KEEPER)
        pub = (self.rd(R + "/tun_key.pub") or "").strip()
        st = {"hook": "1" if self.hook else "0", "keeper": "yes" if keeper is not None else "no",
              "keeperline": str((keeper or "").count("tun_start.sh")),
              "camn": next((l[5:] for l in conf.splitlines() if l.startswith("CAMN=")), ""),
              "key": "yes" if pub else "no", "pub": pub, "device": self.device, "hookmd5": "x", "para_free_kb": "9000"}
        for name, p in (("tun.sh", R + "/tun.sh"), ("tun_start.sh", R + "/tun_start.sh"), ("tun.conf", R + "/tun.conf"),
                        ("known_hosts", R + "/tunhome/.ssh/known_hosts")):
            t = self.rd(p)
            st["md5_" + name] = hashlib.md5(t.encode()).hexdigest() if t is not None else ""
        return st

    def _w(self, p, text):
        os.makedirs(os.path.dirname(self.f(p)), exist_ok=True)
        with open(self.f(p), "w", encoding="utf-8") as h:
            h.write(text)
        self.writes += 1

    def put(self, path, content, mode):
        if self.dry:
            self.would.append("camera: put " + path)
            return
        self._w(path, content)

    def gen_key(self):
        if self.dry:
            self.would.append("camera: dropbearkey")
            return None
        if not self.rd(pv.R + "/tun_key.pub"):
            self._w(pv.R + "/tun_key.pub", "ssh-ed25519 AAAAFAKECAMKEY%s\n" % os.urandom(4).hex())
        return self.state()["pub"]

    def ensure_keeper(self, exists):
        if self.dry:
            self.would.append("camera: keeper")
            return
        self._w(pv.KEEPER, (self.rd(pv.KEEPER) or "#!/bin/sh\n") + "\n".join(pv.KEEPER_LINES) + "\n")

    def kick_link(self):
        if self.dry:
            self.would.append("camera: kick")
            return
        self.kicked = True


class FakeVps(pv.Vps):
    def __init__(self, root, cam, shell, dry=False):
        super().__init__(root=root, dry=dry)
        self.cam_obj, self.shell = cam, shell
        self.link_ok = True
        self.fail_camtun_once = False
        self.link_cam = None
        self.has_recordings = True

    def setup_camtun(self, cam, pub):
        if self.dry:
            return super().setup_camtun(cam, pub)
        if self.fail_camtun_once:
            self.fail_camtun_once = False
            raise pv.Stop("simulated crash in setup_camtun")
        lines = [l for l in (self.read(self.AK) or "").splitlines() if not l.endswith(" " + cam)]
        lines.append('restrict,port-forwarding,command="/bin/false" %s %s' % (pub, cam))
        self._write_file(self.AK, "\n".join(lines) + "\n")

    def add_alias(self, cam, n, password):
        if self.dry:
            return super().add_alias(cam, n, password)
        self.alias_password = password
        t = (self.read(self.ALIASES) or "") + '\n[cameras.%s]\nhost = "127.0.0.1:%d"\nuser = "admin"\n' % (
            cam, pv.base(n) + 9)
        self._write_file(self.ALIASES, t, 0o600)

    def listening(self, port):
        n = (port - 20000) // 100
        st = self.shell.state()
        return (self.link_ok and not self.cam_obj.is_down() and st["camn"] == str(n) and self.authorized_pub("cam%d" % n) == st["pub"]
                and (self.shell.kicked or int(st["keeperline"]) > 0))

    def link_target(self, n):
        c = self.link_cam or self.cam_obj
        return fw.Target.from_host(c.url, ssh_port=c.ssh_port)

    def recordings(self, n, password):
        return "fake vod search: 3 files" if self.has_recordings else None


def wfile(path, text):
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def rjson(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def tree_digest(root):
    h = hashlib.sha256()
    for d, _, fs in sorted(os.walk(root)):
        for f in sorted(fs):
            p = os.path.join(d, f)
            h.update(p.encode())
            with open(p, "rb") as x:
                h.update(x.read())
    return h.hexdigest()


class TestProvision(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="provision-test-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.man = fw.load_manifest()
        self.device = self.man["boards"][NT17]["build"]["expected_files_md5"]["/mnt/app/device"]
        self.root = os.path.join(self.tmp, "vps1")
        self.para = os.path.join(self.tmp, "cam")
        w = lambda p, t: (os.makedirs(os.path.dirname(os.path.join(self.root, p)), exist_ok=True),
                          wfile(os.path.join(self.root, p), t))
        w("var/lib/camtun/.ssh/authorized_keys",
          'restrict,port-forwarding ssh-ed25519 AAAAONE cam1\nrestrict,port-forwarding ssh-ed25519 AAAATHREE cam3\n')
        w("root/.config/reolink-cli/aliases.toml", "".join('[cameras.cam%d]\nhost = "192.168.66.10%d:9000"\n\n' % (i, i)
                                                           for i in (1, 2, 3)))
        w("etc/replay/kits.json", json.dumps({"cam10": {"uid": "9527000OTHERUID1", "via": "cloud"}}))
        w("etc/replay/kitpass/cam10.json", json.dumps({"password": "x"}))
        w("etc/ssh/ssh_host_ed25519_key.pub", HOSTKEY + " root@vps1\n")

    def make(self, dry=False, hv=NT17, device=None, hook=True, link_number=None, man=None, wifi_wait_s=3,
             claim_token=TOKEN, **camkw):
        self.cam = getattr(self, "cam", None) or FakeCam(hv, self.man["boards"][hv]["base_firmver"], replay=True,
                                                          password=PW, **camkw)
        self.addCleanup(self.cam.close)
        self.shell = getattr(self, "shell", None) or FakeShell(self.para, device or self.device, hook=hook)
        self.shell.dry, self.shell.would = dry, []
        self.vps = FakeVps(self.root, self.cam, self.shell, dry=dry)
        self.buf = io.StringIO()
        t = fw.Target.from_host(self.cam.url, ssh_port=self.cam.ssh_port)
        p = pv.Provision(t, self.shell, self.vps, PW, man or self.man, dry=dry, link_number=link_number,
                         out=lambda s: self.buf.write(s + "\n"), link_wait_s=0.5, poll=0.05, wifi_wait_s=wifi_wait_s,
                         claim_token=claim_token)
        return p

    def status(self, p, step):
        return [s for (n, s, _m) in p.report if n == step]

    def test_full_apply_then_idempotent(self):
        p = self.make(wifi_drop_s=0.4)
        self.assertTrue(p.run(), self.buf.getvalue())
        self.assertEqual(p.n, 11)                                   # 1,3 camtun; 1-3 aliases; 10 kits -> 11
        kp_path = os.path.join(self.root, "etc/replay/kitpass/cam11.json")
        self.assertEqual(stat.S_IMODE(os.stat(kp_path).st_mode), 0o600)
        kp = rjson(kp_path)
        self.assertEqual((kp["uid"], kp["link"], kp["wifi"]["ssid"]), (self.cam.uid, 11, "Replay-TUID01"))
        self.assertEqual(len(kp["wifi"]["password"]), 12)
        kits = rjson(os.path.join(self.root, "etc/replay/kits.json"))
        self.assertEqual(kits["cam11"], {"uid": self.cam.uid, "user": "admin", "via": "link", "link": 11,
                                         "passFile": "/etc/replay/kitpass/cam11.json"})
        self.assertEqual(kits["cam10"]["via"], "cloud")             # untouched
        self.assertEqual(self.vps.alias_host("cam11"), "127.0.0.1:21109")
        self.assertEqual(self.vps.authorized_pub("cam11"), self.shell.state()["pub"])
        self.assertIn("CAMN=11", self.shell.rd(pv.R + "/tun.conf"))
        self.assertIn(HOSTKEY, self.shell.rd(pv.R + "/tunhome/.ssh/known_hosts"))
        self.assertEqual(self.cam.autoupgrade, 0)
        self.assertEqual(self.cam.wifi["ssid"], "Replay-TUID01")
        self.assertEqual(self.cam.wifi["password"], kp["wifi"]["password"])
        self.assertEqual(self.cam.wifi["freq"], 1)                  # read-modify-write kept the other fields
        # the camera's own admin password: set on the camera, kept only in kitpass, used for the alias
        self.assertEqual(len(kp["password"]), 20)
        self.assertNotEqual(kp["password"], PW)
        self.assertEqual(self.cam.password, kp["password"])
        self.assertEqual(self.vps.alias_password, kp["password"])
        with open(kp_path) as f:
            self.assertNotIn(PW, f.read())
        self.assertEqual(self.status(p, "wifi")[-1], "done")
        self.assertEqual(self.status(p, "sticker"), ["ok"])
        self.assertIn('"wifiVerified": true', self.buf.getvalue())
        out = self.buf.getvalue()
        self.assertIn("/kit?k=%s" % kp["claimToken"], out)
        self.assertNotIn(PW, out)
        self.assertEqual(len(self.cam.sessions), 0)
        # rerun: every step already done, nothing written
        before, writes, http = tree_digest(self.root), self.shell.writes, list(self.cam.http_writes)
        p2 = self.make()
        self.assertTrue(p2.run(), self.buf.getvalue())
        self.assertEqual((tree_digest(self.root), self.shell.writes, self.cam.http_writes), (before, writes, http))
        for step in ("reserve", "camera-files", "camera-key", "camera-keeper", "admin-password", "vps-camtun", "autoupgrade",
                     "link-up", "vps-alias", "vps-kits", "wifi"):
            self.assertEqual(self.status(p2, step), ["done"], step)
        self.assertIn("/kit?k=%s" % kp["claimToken"], self.buf.getvalue())   # same token on the sticker

    def test_resume_after_crash_keeps_link_and_secrets(self):
        p = self.make()
        self.vps.fail_camtun_once = True
        self.assertFalse(p.run())
        self.assertEqual(self.status(p, "vps-camtun"), ["STOP"])
        kp1 = rjson(os.path.join(self.root, "etc/replay/kitpass/cam11.json"))
        p2 = self.make()
        self.assertTrue(p2.run(), self.buf.getvalue())
        self.assertEqual(p2.n, 11)
        kp2 = rjson(os.path.join(self.root, "etc/replay/kitpass/cam11.json"))
        self.assertEqual((kp1["wifi"], kp1["claimToken"]), (kp2["wifi"], kp2["claimToken"]))

    def test_reserved_uid_reuses_its_number_when_camera_has_none(self):
        os.makedirs(os.path.join(self.root, "etc/replay/kitpass"), exist_ok=True)
        wfile(os.path.join(self.root, "etc/replay/kitpass/cam14.json"), 
            json.dumps({"uid": "9527000TESTUID01", "password": PW}))
        p = self.make()
        self.assertTrue(p.run(), self.buf.getvalue())
        self.assertEqual(p.n, 14)

    def test_dry_run_writes_nothing_and_prints_commands(self):
        before = tree_digest(self.root)
        p = self.make(dry=True)
        p.run()
        out = self.buf.getvalue()
        self.assertEqual(tree_digest(self.root), before)
        self.assertEqual((self.shell.writes, self.cam.http_writes), (0, []))
        self.assertIn("WOULD: vps1: write /etc/replay/kitpass/cam11.json (mode 600)", out)
        self.assertIn("WOULD: vps1$ /root/setup_camtun_vps1.sh cam11", out)
        self.assertIn("device add cam11 --host 127.0.0.1:21109 --user admin --password-stdin", out)
        self.assertIn("SetAutoUpgrade", out)
        self.assertIn("SetWifi", out)
        self.assertNotIn(PW, out)

    def test_taken_or_protected_link_number_refused(self):
        p = self.make(link_number=10)
        self.assertFalse(p.run())
        self.assertIn("already taken", p.report[-1][2])
        self.shell = None
        p = self.make(link_number=3)
        self.assertFalse(p.run())
        self.assertIn("already taken", p.report[-1][2])

    def test_camera_on_protected_link_is_never_written(self):
        os.makedirs(os.path.join(self.para, "mnt/para/replay"), exist_ok=True)
        wfile(os.path.join(self.para, "mnt/para/replay/tun.conf"), "HOST=169.58.73.17\nCAMN=3\n")
        before = tree_digest(self.root)
        p = self.make()
        self.assertFalse(p.run())
        self.assertIn("production camera cam3", p.report[-1][2])
        self.assertEqual((tree_digest(self.root), self.shell.writes), (before, 0))

    def test_not_our_firmware(self):
        p = self.make(device="653f1f7eec47a3a2977d836c8173a26c")
        self.assertFalse(p.run())
        self.assertIn("not our build", p.report[-1][2])

    def test_no_boot_hook(self):
        p = self.make(hook=False)
        self.assertFalse(p.run())
        self.assertIn("flash our firmware first", p.report[-1][2])

    def test_nt15_refused(self):
        p = self.make(hv=NT15)
        self.assertFalse(p.run())
        self.assertIn("NT17", p.report[-1][2])

    def test_uid_already_in_kits_elsewhere(self):
        wfile(os.path.join(self.root, "etc/replay/kits.json"), 
            json.dumps({"cam10": {"uid": "9527000TESTUID01", "via": "cloud"}}))
        p = self.make()
        self.assertFalse(p.run())
        self.assertIn("already in kits.json as cam10", p.report[-1][2])
        self.shell = None
        p = self.make(dry=True)
        p.run()
        self.assertIn("REFUSE", [s for (_n, s, _m) in p.report])
        self.assertEqual(self.status(p, "sticker"), ["preview"])     # dry run continued to the end

    def test_link_never_comes_up(self):
        p = self.make()
        self.vps.link_ok = False
        self.assertFalse(p.run())
        self.assertEqual(p.report[-1][0], "link-up")
        self.assertIsNone(self.vps.alias_host("cam11"))
        self.assertNotIn("cam11", rjson(os.path.join(self.root, "etc/replay/kits.json")))

    def test_wrong_camera_on_the_link(self):
        p = self.make()
        other = FakeCam(NT17, self.man["boards"][NT17]["base_firmver"], replay=True, password=PW,
                        uid="9527000SOMEONEEL")
        self.addCleanup(other.close)
        self.vps.link_cam = other
        self.assertFalse(p.run())
        self.assertEqual(p.report[-1][0], "verify")
        self.assertIn("wrong camera", p.report[-1][2])
        self.assertEqual(self.cam.wifi["ssid"], "Bench")             # Wi-Fi is the last step: not reached

    def test_alias_conflict_not_overwritten(self):
        # this camera's UID already reserved link 14, but someone pointed alias cam14 elsewhere
        os.makedirs(os.path.join(self.root, "etc/replay/kitpass"), exist_ok=True)
        wfile(os.path.join(self.root, "etc/replay/kitpass/cam14.json"), 
            json.dumps({"uid": "9527000TESTUID01", "password": PW}))
        with open(os.path.join(self.root, "root/.config/reolink-cli/aliases.toml"), "a") as f:
            f.write('[cameras.cam14]\nhost = "10.0.0.5:9000"\n')
        p = self.make()
        self.assertFalse(p.run())
        self.assertEqual(p.report[-1][0], "vps-alias")
        self.assertEqual(self.vps.alias_host("cam14"), "10.0.0.5:9000")
        self.assertNotIn("cam14", rjson(os.path.join(self.root, "etc/replay/kits.json")))


    def test_wifi_refusal_fails_the_step_and_prints_no_sticker(self):
        p = self.make(setwifi_refuse=True)
        self.assertFalse(p.run())
        self.assertEqual(p.report[-1][:2], ("wifi", "STOP"))
        self.assertIn("refused SetWifi", p.report[-1][2])
        self.assertNotIn("sticker", [n for (n, _s, _m) in p.report])

    def test_wifi_not_seen_on_new_network_marks_sticker_unverified(self):
        p = self.make(wifi_wait_s=0.5)                     # the fake keeps answering: never seen leaving
        self.assertTrue(p.run(), self.buf.getvalue())
        self.assertEqual(self.status(p, "wifi")[-1], "unverified")
        self.assertEqual(self.status(p, "sticker"), ["UNVERIFIED"])
        self.assertIn('"wifiVerified": false', self.buf.getvalue())
        self.assertIn("set, not yet verified", self.buf.getvalue())

    def test_protected_uid_refused_before_any_write_even_without_camn(self):
        before = tree_digest(self.root)
        p = self.make(uid="9527000LG5VXLIM6")              # cam3's UID on a bench port, no tun.conf
        self.assertFalse(p.run())
        self.assertEqual(p.report[-1][0], "preflight")
        self.assertIn("cam3", p.report[-1][2])
        self.assertEqual((tree_digest(self.root), self.shell.writes, self.cam.http_writes), (before, 0, []))

    def test_cam1_uid_refused_even_inside_its_read_window(self):
        man = json.loads(json.dumps(self.man))
        man["protected_cameras"]["cam1"]["amman_windows"] = ["00:00-24:00"]
        p = self.make(hv=NT17, uid="9527000IO6BZ1XD0", man=man)
        self.assertFalse(p.run())
        self.assertIn("cam1: never flashed or written", p.report[-1][2])
        self.assertEqual((self.shell.writes, self.cam.http_writes), (0, []))

    def test_modify_user_refused_stops_and_keeps_bench_password(self):
        p = self.make(modify_refuse=True)
        self.assertFalse(p.run())
        self.assertEqual(p.report[-1][0], "admin-password")
        self.assertEqual(self.cam.password, PW)


    def test_sticker_needs_the_apps_token_and_never_mints_one(self):
        os.makedirs(os.path.join(self.root, "etc/replay/kitpass"), exist_ok=True)
        wfile(os.path.join(self.root, "etc/replay/kitpass/cam14.json"), json.dumps(
            {"uid": "9527000TESTUID01", "password": "x" * 20, "claimToken": "minted-by-old-provision"}))
        p = self.make(claim_token=None)
        self.assertTrue(p.run(), self.buf.getvalue())
        self.assertEqual(self.status(p, "sticker"), ["NO TOKEN"])
        out = self.buf.getvalue()
        self.assertNotIn("/kit?k=", out)
        self.assertIn("POST /api/kits/manage", out)
        self.assertNotIn("claimToken", rjson(os.path.join(self.root, "etc/replay/kitpass/cam14.json")))
        # later, with the app's token: stored with its source and printed on the sticker
        self.shell = None
        p2 = self.make()
        self.assertTrue(p2.run(), self.buf.getvalue())
        kp = rjson(os.path.join(self.root, "etc/replay/kitpass/cam14.json"))
        self.assertEqual((kp["claimToken"], kp["claimTokenSource"]), (TOKEN, "app"))
        self.assertIn("/kit?k=%s" % TOKEN, self.buf.getvalue())


if __name__ == "__main__":
    unittest.main(verbosity=2)
