"""pc2-vps1 tests: kit_api.py (Replay-link cameras, pitch-fit through pc2-calib's pitch_fit.py), linkpull.py, and the
SD pull (sdpull_cli_job.py / scheduled_pull.py) for a Replay-link camera end to end, against fakes.

    cd /tmp/pc2-vps1 && /opt/replay/venv/bin/python3 tests/test_pc2_vps1.py -v

Layout: /tmp/pc2-vps1/{kit_api,linkpull,sdpull_cli_job,scheduled_pull}.py + tests/ + onboard/ (a copy of
ops/onboard: pitch_fit.py, onboard_model.py, lenses/; or PC2_ONBOARD=<dir>).
No real camera, no systemctl, nothing written outside a temp dir: kits.json, the camtun keys, the reolink-cli
aliases, the relay config and lens profiles are temp files; reolink-cli and the camera shell are fake executables;
the pull scripts run as copies whose /opt, /run and /etc paths are rewritten into the temp dir (asserted). They read
/opt/replay/env (read-only) and stop before Bunny (SDPULL_TEST_NO_PUBLISH=1). The pitch fit runs pitch_fit.py from the
onboard copy (reading /opt/replay/autocal/src only), on dots made by projecting a known pitch.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)
sys.path.insert(0, HERE)

import fakes  # noqa: E402

TMP = tempfile.mkdtemp(prefix="pc2t-", dir="/tmp/pc2-vps1")
FFMPEG = "/usr/bin/ffmpeg"
FFPROBE = "/usr/bin/ffprobe"
KEY = "testkey-123"
PASSWORD = "not-the-real-one"
UID = "9527000TESTUID10"


def sh(*a, **kw):
    return subprocess.run(list(a), check=True, capture_output=True, **kw)


def probe(p):
    r = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_entries",
                        "stream=width,height:format=duration", "-of", "json", p], capture_output=True, text=True)
    d = json.loads(r.stdout)
    return d["streams"][0]["width"], d["streams"][0]["height"], float(d["format"]["duration"])


def media():
    """Two 8K 6-second 'recordings' (H.264 + AAC, like a Duo 3 file's layout) and two JPEGs."""
    m = os.path.join(TMP, "media")
    if os.path.isdir(m):
        return m
    os.makedirs(m)
    for name, src in (("big.jpg", "7680x2160"), ("small.jpg", "1536x432")):
        sh(FFMPEG, "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=%s" % src, "-frames:v", "1",
           os.path.join(m, name))
    for i, start in enumerate(("100000", "100006")):
        sh(FFMPEG, "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=7680x2160:rate=25",
           "-f", "lavfi", "-i", "sine=frequency=%d" % (440 + 100 * i), "-t", "6", "-c:v", "libx264",
           "-preset", "ultrafast", "-g", "25", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
           os.path.join(m, "20261204%s.M.mp4" % start))
    return m


class KitApiBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import kit_api
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        cls.ka = ka = kit_api
        cls.d = d = tempfile.mkdtemp(dir=TMP)
        cls.m = media()
        ka._key = lambda: KEY
        ka.KITS_FILE = os.path.join(d, "kits.json")
        ka.KITPASS_DIR = os.path.join(d, "kitpass")
        ka.CAMTUN_KEYS = os.path.join(d, "authorized_keys")
        ka.CLI_ALIASES = os.path.join(d, "aliases.toml")
        ka.RELAY_CFG = os.path.join(d, "relay.yml")
        ka.JOBS_DIR = os.path.join(d, "jobs")
        ka.SYSTEMCTL = "/bin/true"
        ka.CLI = fakes.write_exe(os.path.join(d, "reolink-cli"), fakes.FAKE_CLI)
        cls.base = fakes.free_base()
        ka.LINK_BASE = cls.base
        cls.ports = ka._ports(10)
        os.environ["FAKE_CLI_CFG"] = os.path.join(d, "cli.json")
        os.environ["FAKE_CLI_LOG"] = cls.cli_log = os.path.join(d, "cli.log")
        cls.cli_cfg({"aliases": ka.CLI_ALIASES, "uid": UID, "jpeg": os.path.join(cls.m, "big.jpg"), "items": []})
        open(ka.CLI_ALIASES, "w").write('[cameras.cam3]\nhost = "192.168.66.103:9000"\nuser = "admin"\n')
        open(ka.CAMTUN_KEYS, "w").write("".join('restrict ssh-ed25519 AAAA %s\n' % c for c in ("cam1", "cam3", "cam10")))
        open(ka.RELAY_CFG, "w").write("paths:\n  link1:\n  link3:\n  link10:\n    source: x\n  link10sub:\n")
        cls.write_kits({"cam10": {"uid": UID, "user": "admin", "via": "link", "link": 10},
                        "cam11": {"uid": "9527000TESTUID11", "via": "cloud", "passFile": os.path.join(ka.KITPASS_DIR, "cam10.json")},
                        "cam12": {"uid": "9527000TESTUID12", "via": "link", "link": 13}})
        os.makedirs(ka.KITPASS_DIR)
        json.dump({"password": PASSWORD}, open(os.path.join(ka.KITPASS_DIR, "cam10.json"), "w"))
        cls.cam = fakes.FakeCamera(cls.ports["http"], PASSWORD, os.path.join(cls.m, "big.jpg"),
                                   os.path.join(cls.m, "small.jpg"), UID)
        cls.baichuan = fakes.Listener(cls.ports["baichuan"])
        cls.relay = fakes.FakeRelay()
        ka.RELAY = cls.relay.url
        app = FastAPI()
        app.include_router(ka.router)
        cls.c = TestClient(app)

    @classmethod
    def tearDownClass(cls):
        cls.cam.close()
        cls.baichuan.close()
        cls.relay.close()

    @classmethod
    def cli_cfg(cls, cfg):
        json.dump(cfg, open(os.environ["FAKE_CLI_CFG"], "w"))

    @classmethod
    def write_kits(cls, kits):
        json.dump(kits, open(cls.ka.KITS_FILE, "w"))
        cls.ka._status_cache.clear()

    def get(self, path, **kw):
        return self.c.get(path, headers={"x-api-key": KEY}, **kw)

    def post(self, path, body=None, **kw):
        return self.c.post(path, headers={"x-api-key": KEY}, json=body or {}, **kw)


class TestLinkCameras(KitApiBase):
    def setUp(self):
        self.write_kits({"cam10": {"uid": UID, "user": "admin", "via": "link", "link": 10, "passFile":
                                   os.path.join(self.ka.KITPASS_DIR, "cam10.json")},
                         "cam11": {"uid": "9527000TESTUID11", "via": "cloud", "passFile": os.path.join(self.ka.KITPASS_DIR, "cam10.json")},
                         "cam12": {"uid": "9527000TESTUID12", "via": "link", "link": 13},
                         "cam3": {"uid": "X", "via": "link", "link": 3}})

    def test_link_detection(self):
        ka = self.ka
        self.assertEqual(ka._link("camera10")["http"], self.base + 1080)
        self.assertIsNone(ka._link("cam11"))                 # cloud
        self.assertIsNone(ka._link("cam3"))                  # Replay's own camera is never a kit camera
        self.assertIsNone(ka._link("cam1"))
        with self.assertRaises(Exception):                   # named cam12 but on link 13
            ka._link("cam12")
        self.assertEqual(ka._camera("cam10")[0], "127.0.0.1:%d" % self.ports["http"])
        self.assertEqual(ka._camera("cam1")[0], "192.168.66.101")    # unchanged

    def test_auth(self):
        self.assertEqual(self.c.get("/kit/cam10/status").status_code, 401)
        self.assertEqual(self.c.get("/kit/cam10/status", headers={"x-api-key": "wrong"}).status_code, 401)

    def test_status_online(self):
        now = time.gmtime(time.time() + 10800)
        end = time.strftime("%Y-%m-%dT%H:%M:%S", now)
        self.cli_cfg({"aliases": self.ka.CLI_ALIASES, "uid": UID, "jpeg": os.path.join(self.m, "big.jpg"),
                      "items": [{"name": "01x", "startTime": end[:11] + "00:00:00", "endTime": end}]})
        lo, lout = self.cam.logins, self.cam.logouts
        r = self.get("/kit/camera10/status").json()
        self.assertEqual(r, {"online": True, "reason": None, "via": "link", "link": True, "recording": True,
                             "sd": {"totalGB": 59.0, "freeGB": 1.5}, "firmware": "v3.2.0.4989_2509111449",
                             "ssid": "Replay-ABCD", "signal": 3, "network": "Wifi"})
        self.assertEqual(self.cam.logins - lo, 1)
        self.assertEqual(self.cam.logouts - lout, 1, "every login is logged out")
        self.get("/kit/camera10/status")                     # cached: no second login
        self.assertEqual(self.cam.logins - lo, 1)
        last = json.loads(open(self.cli_log).read().splitlines()[-1])
        self.assertTrue(last["pw"], "password goes through the environment")
        self.assertNotIn(PASSWORD, json.dumps(last["argv"]), "password never in argv")
        self.assertIn("127.0.0.1:%d" % self.ports["baichuan"], last["argv"])

    def test_status_not_recording_and_offline(self):
        self.cli_cfg({"aliases": self.ka.CLI_ALIASES, "uid": UID, "jpeg": os.path.join(self.m, "big.jpg"),
                      "items": [{"name": "01x", "startTime": "2026-01-01T00:00:00", "endTime": "2026-01-01T00:02:00"}]})
        self.assertFalse(self.get("/kit/cam10/status").json()["recording"])
        old = self.ka.LINK_BASE
        try:
            self.ka.LINK_BASE = old + 300            # nothing listens there: the tunnel is down
            self.ka._status_cache.clear()
            r = self.get("/kit/cam10/status").json()
            self.assertEqual((r["online"], r["reason"], r["link"]), (False, "offline", False))
        finally:
            self.ka.LINK_BASE = old

    def test_status_cloud(self):
        self.assertEqual(self.get("/kit/cam11/status").json(), {"online": False, "reason": "cloud", "via": "cloud",
                                                                "link": False})

    def test_snapshot(self):
        lo, lout = self.cam.logins, self.cam.logouts
        r = self.get("/kit/cam10/snapshot", params={"q": "sub"})
        self.assertEqual((r.status_code, r.headers["content-type"]), (200, "image/jpeg"))
        self.assertEqual(r.content, open(os.path.join(self.m, "small.jpg"), "rb").read())
        r = self.get("/kit/cam10/snapshot")                  # default = main, full size
        self.assertEqual(r.content, open(os.path.join(self.m, "big.jpg"), "rb").read())
        self.assertEqual(self.cam.snaps[-2:], ["1536", "main"])
        self.assertEqual(self.cam.logins - lo, self.cam.logouts - lout)
        self.assertEqual(self.get("/kit/cam10/snapshot", params={"q": "x"}).status_code, 400)

    def test_preview_link(self):
        r = self.post("/kit/cam10/preview", params={"stream": "sub"}).json()
        self.assertEqual(r, {"via": "link", "stream": "sub", "state": "ready", "message": None, "reason": None})
        self.assertEqual(self.post("/kit/cam10/preview").json()["stream"], "sub")       # sub by default
        self.assertEqual(self.get("/kit/cam10/preview", params={"stream": "main"}).json()["state"], "ready")
        m = self.get("/kit/cam10/preview/index.m3u8", params={"stream": "sub"})
        self.assertEqual(m.status_code, 200)
        self.assertIn("mpegurl", m.headers["content-type"])
        self.assertIn("video1_stream.m3u8?session=abc-123-def&stream=sub", m.text)
        self.assertIn('URI="audio2_stream.m3u8?session=abc-123-def&stream=sub"', m.text)
        v = self.get("/kit/cam10/preview/video1_stream.m3u8", params={"session": "abc-123-def", "stream": "sub"})
        self.assertIn('URI="x_video1_init.mp4?session=abc-123-def&stream=sub"', v.text)
        s = self.get("/kit/cam10/preview/x_video1_seg7.mp4", params={"session": "abc-123-def", "stream": "main"})
        self.assertEqual((s.status_code, s.headers["content-type"], s.text), (200, "video/mp4", "SEGMENT-link10"))
        self.assertIn("/link10/x_video1_seg7.mp4?session=abc-123-def", self.relay.requests)
        # a bad session is dropped, not passed on; bad names never reach the relay
        n = len(self.relay.requests)
        self.get("/kit/cam10/preview/x_video1_seg7.mp4", params={"session": "a&b=c", "stream": "sub"})
        self.assertTrue(self.relay.requests[-1].endswith("/link10sub/x_video1_seg7.mp4"))
        for bad in ("..", "a..b.m3u8", "index.html%3F", "x" * 81):
            self.assertEqual(self.get("/kit/cam10/preview/" + bad).status_code, 404, bad)
        self.assertEqual(len(self.relay.requests), n + 1)
        self.assertEqual(self.get("/kit/cam10/preview/index.m3u8", params={"stream": "big"}).status_code, 400)
        self.assertEqual(self.c.delete("/kit/cam10/preview", headers={"x-api-key": KEY}).json()["state"], "stopped")

    def test_preview_link_without_relay_path(self):
        self.write_kits({"cam10": {"uid": UID, "via": "link", "link": 10}})
        cfg = open(self.ka.RELAY_CFG).read()
        try:
            open(self.ka.RELAY_CFG, "w").write("paths:\n  link3:\n")
            r = self.post("/kit/cam10/preview").json()
            self.assertEqual(r["state"], "error")
            self.assertIn("Ask Replay", r["message"])
            self.assertEqual(r["reason"], "relay")
            self.assertIn(r["state"], self.ka.PREVIEW_STATES)
        finally:
            open(self.ka.RELAY_CFG, "w").write(cfg)

    def test_preview_reasons(self):
        ka = self.ka
        ka.PREVIEW_ROOT = os.path.join(self.d, "preview")
        os.makedirs(os.path.join(ka.PREVIEW_ROOT, "cam11"), exist_ok=True)
        for raw, reason in (("password", "password"), ("offline", "offline"),
                            ("The camera didn't answer", "unreachable"),
                            ("The camera isn't reachable and its Reolink UID isn't known yet", "unreachable"),
                            ("The stream dropped", None), (None, None)):
            json.dump({"state": "failed", "via": "cloud", "message": raw},
                      open(os.path.join(ka.PREVIEW_ROOT, "cam11", "state.json"), "w"))
            r = self.get("/kit/cam11/preview").json()
            self.assertEqual((r["state"], r["reason"]), ("failed", reason), raw)
            self.assertTrue(r["message"] and r["message"] not in ("password", "offline"), r)    # a sentence
        old = ka.LINK_BASE
        try:
            ka.LINK_BASE = old + 300                     # tunnel down
            r = self.post("/kit/cam10/preview").json()
            self.assertEqual((r["state"], r["reason"]), ("offline", "offline"))
        finally:
            ka.LINK_BASE = old
        r = self.c.delete("/kit/cam10/preview", headers={"x-api-key": KEY}).json()
        self.assertEqual((r["state"], r["reason"]), ("stopped", None))

    def test_preview_cloud_main_refused(self):
        self.assertEqual(self.post("/kit/cam11/preview", params={"stream": "main"}).status_code, 409)


class TestProvision(KitApiBase):
    def setUp(self):
        self.write_kits({"cam10": {"uid": UID, "via": "cloud", "passFile": "/etc/replay/kitpass/cam10.json",
                                   "host": "10.199.10.5", "router": True},
                         "cam20": {"uid": "9527000OTHERUID0", "via": "cloud"}})
        open(self.ka.CLI_ALIASES, "w").write('[cameras.cam3]\nhost = "192.168.66.103:9000"\nuser = "admin"\n')
        self.cli_cfg({"aliases": self.ka.CLI_ALIASES, "uid": UID, "jpeg": os.path.join(self.m, "big.jpg")})
        self.kp = os.path.join(self.ka.KITPASS_DIR, "cam10.json")
        self.record = {"password": PASSWORD, "uid": UID, "link": 10, "claimToken": "tok-10",
                       "wifi": {"ssid": "Replay-UID10", "password": "wifi-pass-10"}, "createdAt": "2026-12-04T10:00:00+00:00"}
        json.dump(self.record, open(self.kp, "w"))

    def test_provision_and_idempotent(self):
        r = self.post("/kit/camera10/provision", {"uid": "9527-000T-ESTU-ID10", "link": 10})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json(), {"ok": True, "camera": "cam10", "link": 10, "uid": UID, "alias": "added",
                                    "relay": True, "message": None})
        e = json.load(open(self.ka.KITS_FILE))["cam10"]
        self.assertEqual(e, {"uid": UID, "user": "admin", "via": "link", "link": 10,
                             "passFile": os.path.join(self.ka.KITPASS_DIR, "cam10.json")})
        self.assertEqual(self.ka._alias_host("cam10"), "127.0.0.1:%d" % self.ports["baichuan"])
        self.assertEqual(self.ka._alias_host("cam3"), "192.168.66.103:9000", "production alias untouched")
        log = open(self.cli_log).read()
        self.assertNotIn(PASSWORD, log)
        r2 = self.post("/kit/cam10/provision", {"uid": UID, "link": 10}).json()
        self.assertEqual(r2["alias"], "kept")
        self.assertEqual(json.load(open(self.ka.KITS_FILE))["cam10"], e)
        # the link camera now answers as one
        self.assertEqual(self.ka._link("cam10")["n"], 10)
        # a link camera keeps Replay's password: the app cannot change it, and provision.py's record is untouched
        r3 = self.post("/kit/cam10/register", {"uid": UID, "password": "something-else"})
        self.assertEqual(r3.status_code, 409)
        self.assertIn("Replay's password", r3.json()["detail"])
        self.assertEqual(json.load(open(self.kp)), self.record)
        self.assertEqual(self.post("/kit/cam10/register", {"uid": UID}).json(), {"ok": True, "camera": "cam10", "via": "link"})
        self.assertEqual(json.load(open(self.ka.KITS_FILE))["cam10"]["via"], "link")
        self.assertEqual(json.load(open(self.kp)), self.record)
        self.assertEqual(self.post("/kit/cam10/register", {"uid": "9527000SOMEONE01", "password": "x"}).status_code, 409)

    def test_register_merges_and_tests_password(self):
        kp20 = os.path.join(self.ka.KITPASS_DIR, "cam20.json")
        json.dump({"password": "old", "claimToken": "keep-me", "wifi": {"ssid": "Replay-X", "password": "w"}}, open(kp20, "w"))
        r = self.post("/kit/cam20/register", {"uid": "9527000OTHERUID0", "password": "new-one"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(json.load(open(kp20)), {"password": "new-one", "claimToken": "keep-me",
                                                 "wifi": {"ssid": "Replay-X", "password": "w"}})
        self.assertEqual(oct(os.stat(kp20).st_mode & 0o777), "0o600")
        # a camera vps1 reaches over HTTP: the new password is tried first (one login, logged out)
        self.write_kits({"cam21": {"uid": "9527000OTHERUID1", "via": "cloud",
                                   "host": "127.0.0.1:%d" % self.ports["http"]}})
        kp21 = os.path.join(self.ka.KITPASS_DIR, "cam21.json")
        json.dump({"password": PASSWORD, "claimToken": "t21"}, open(kp21, "w"))
        lo, lout = self.cam.logins, self.cam.logouts
        bad = self.post("/kit/cam21/register", {"uid": "9527000OTHERUID1", "password": "wrong"})
        self.assertEqual((bad.status_code, bad.json()["detail"]), (409, "The camera refused that password."))
        self.assertEqual(json.load(open(kp21)), {"password": PASSWORD, "claimToken": "t21"}, "nothing saved")
        self.assertEqual(json.load(open(self.ka.KITS_FILE))["cam21"]["host"], "127.0.0.1:%d" % self.ports["http"])
        ok = self.post("/kit/cam21/register", {"uid": "9527000OTHERUID1", "password": PASSWORD})
        self.assertEqual(ok.status_code, 200, ok.text)
        self.assertEqual((self.cam.logins - lo, self.cam.logouts - lout), (1, 1))
        self.assertEqual(json.load(open(kp21))["claimToken"], "t21")
        # an unreadable record is never overwritten
        open(kp20, "w").write("{not json")
        self.assertEqual(self.post("/kit/cam20/register", {"uid": "9527000OTHERUID0", "password": "x2"}).status_code, 500)
        self.assertEqual(open(kp20).read(), "{not json")

    def test_wifi_refused_for_replay_cameras(self):
        for cam in ("cam1", "camera2", "cam3"):
            r = self.post("/kit/%s/wifi" % cam, {"ssid": "x", "password": "12345678"})
            self.assertEqual(r.status_code, 409, cam)

    def test_refusals(self):
        self.assertEqual(self.post("/kit/cam3/provision", {"uid": UID, "link": 3}).status_code, 409)
        self.assertEqual(self.post("/kit/cam10/provision", {"uid": UID, "link": 11}).status_code, 400)
        self.assertEqual(self.post("/kit/cam10/provision", {"uid": "short", "link": 10}).status_code, 400)
        self.assertEqual(self.post("/kit/cam14/provision", {"uid": UID, "link": 14}).status_code, 409)   # no key
        r = self.post("/kit/cam10/provision", {"uid": "9527000WRONGUID0", "link": 10})
        self.assertEqual(r.status_code, 409)
        self.assertIn(UID, r.json()["detail"])
        self.assertEqual(json.load(open(self.ka.KITS_FILE))["cam10"]["via"], "cloud", "nothing written on refusal")
        self.assertIsNone(self.ka._alias_host("cam10"))
        self.write_kits({"cam10": {"uid": "X", "via": "cloud"}, "cam20": {"uid": UID, "via": "cloud"}})
        self.assertEqual(self.post("/kit/cam10/provision", {"uid": UID, "link": 10}).status_code, 409)  # uid in use


class TestPitchFit(KitApiBase):
    """POST /kit/{cam}/pitch-fit through pc2-calib's pitch_fit.py (a copy of ops/onboard in ONBOARD, its lens dir a
    temp dir), on dots made by projecting a known 40 x 20 m pitch seen from 4 m."""
    ONBOARD = os.environ.get("PC2_ONBOARD", os.path.join(ROOT, "onboard"))

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.ka.PITCH_FIT = os.path.join(cls.ONBOARD, "pitch_fit.py")
        os.environ["ONBOARD_LENS_DIR"] = cls.ka_lens = os.path.join(cls.d, "onboard-lenses")
        os.makedirs(cls.ka_lens, exist_ok=True)
        sys.path.insert(0, "/opt/replay/autocal/src")
        sys.path.insert(0, cls.ONBOARD)
        import numpy as np
        import onboard_model as M
        from camera import make_R, project
        assert os.path.dirname(os.path.abspath(M.__file__)) == os.path.abspath(cls.ONBOARD), M.__file__
        L, W, H = 40.0, 20.0, 4.0
        lens = M.lens_fs(1.0)
        R = make_R(0.0, np.radians(22), 0.0)
        C = np.array([L / 2, -(W + 3.0), H])
        X = np.array([0, 0, L, L, L / 2]); Y = np.array([W, 0, 0, W, 0])   # contract order + far halfway
        x, y, _ = project(lens, R, C, X, Y)
        cls.px3840 = [(float(a), float(b)) for a, b in zip(x, y)]

    def dots(self, w, h, n=5):
        return [{"x": a * w / 3840, "y": b * h / 1080} for a, b in self.px3840[:n]]

    def fit(self, w, h, points, **kw):
        body = {"points": points, "imageWidth": w, "imageHeight": h, "lengthM": 40, "widthM": 20, "mastHeightM": 4,
                "source": "live", **kw}
        return self.post("/kit/cam10/pitch-fit", body)

    def test_pass_4k(self):
        r = self.fit(4096, 1152, self.dots(4096, 1152))
        self.assertEqual(r.status_code, 200, r.text)
        j = r.json()
        for k in ("verdict", "rmsPx", "fix", "fixCode", "fixPoint", "lengthM", "widthM", "pitchModel", "polylines"):
            self.assertIn(k, j)
        self.assertEqual((j["verdict"], j["fix"], j["fixCode"], j["mode"]), ("pass", None, None, "4k"))
        self.assertLess(j["rmsPx"], 2.0)
        self.assertAlmostEqual(j["lengthM"], 40.0, 1)
        pm = j["pitchModel"]
        self.assertEqual((len(pm["grid"]), len(pm["grid"][0])), (65, 193))
        self.assertAlmostEqual(pm["calibratedAspectRatio"], 3840 / 1080, 3)
        self.assertTrue(pm["calibrationId"].startswith("dots-cam10-"))
        fx, fy = self.px3840[1]                       # the far-left corner's image point maps back to (0, 0) m
        cell = pm["grid"][round(fy / 1080 * 64)][round(fx / 3840 * 192)]
        self.assertLess(abs(cell["x"]) + abs(cell["y"]), 3.0, cell)
        # the dict form of the points gives the same answer
        d = dict(zip(("nearLeft", "farLeft", "farRight", "nearRight", "halfwayFar"), self.dots(4096, 1152)))
        self.assertEqual(self.fit(4096, 1152, d).json()["verdict"], "pass")

    def test_8k_lens_profile_by_cam_and_mode(self):
        prof = json.load(open(os.path.join(self.ONBOARD, "lenses", "cam3_8k.json")))
        prof["cam"] = "cam10"
        p = os.path.join(self.ka_lens, "cam10_8k.json")
        json.dump(prof, open(p, "w"))
        try:
            j = self.fit(7680, 2160, self.dots(7680, 2160, 4)).json()
            self.assertEqual(j["mode"], "8k")
            self.assertIn("cam10_8k", j["lens"])
            self.assertIn(j["verdict"], ("pass", "review", "fail"))
            # a 3840-wide frame of the game names no mode: the caller's mode=8k picks the same profile
            j2 = self.fit(3840, 1080, self.dots(3840, 1080, 4), mode="8k").json()
            self.assertEqual((j2["mode"], j2["verdict"]), ("8k", j["verdict"]))
            self.assertIn("cam10_8k", j2["lens"])
        finally:
            os.remove(p)

    def test_misplaced_dot(self):
        p = self.dots(4096, 1152, 4)
        p[2] = {"x": p[2]["x"] + 260, "y": p[2]["y"] + 40}    # far-right dot well off its corner
        j = self.fit(4096, 1152, p).json()
        self.assertIn(j["verdict"], ("review", "fail"))
        self.assertTrue(j["fixCode"])
        self.assertTrue(j["fix"])

    def test_swapped_order(self):
        p = self.dots(4096, 1152, 4)
        p[0], p[1] = p[1], p[0]                               # near-left and far-left swapped
        j = self.fit(4096, 1152, p).json()
        self.assertEqual(j["verdict"], "fail")
        self.assertIsNone(j["pitchModel"])
        self.assertTrue(j["fixCode"])

    def test_bad_input(self):
        self.assertEqual(self.fit(4096, 1152, self.dots(4096, 1152, 3)).status_code, 400)
        self.assertEqual(self.fit(4096, 1152, self.dots(4096, 1152), mode="6k").status_code, 400)
        b = {"points": self.dots(4096, 1152, 4), "imageWidth": 4096, "imageHeight": 1152, "lengthM": 40, "widthM": 50,
             "mastHeightM": 4}
        self.assertEqual(self.post("/kit/cam10/pitch-fit", b).status_code, 400)

    def test_frame_validation(self):
        self.assertEqual(self.get("/kit/cam10/frame", params={"video": "not-a-guid", "t": 3}).status_code, 400)
        self.assertEqual(self.get("/kit/cam10/frame", params={"video": "0" * 8 + "-0000-0000-0000-" + "0" * 12,
                                                              "t": -1}).status_code, 400)

    def test_recording_mode_lookup(self):
        g = "11111111-2222-3333-4444-555555555555"
        os.makedirs(os.path.join(self.ka.JOBS_DIR, "cam10"), exist_ok=True)
        os.makedirs(os.path.join(self.ka.JOBS_DIR, "cam3"), exist_ok=True)
        json.dump({"videoId": g, "sourceGeometry": "7680,2160"}, open(os.path.join(self.ka.JOBS_DIR, "cam10", "a.json"), "w"))
        json.dump({"videoId": "x", "sourceGeometry": "4096,1152"}, open(os.path.join(self.ka.JOBS_DIR, "cam3", "b.json"), "w"))
        self.assertEqual(self.ka._recording_mode(g), "8k")
        self.assertIsNone(self.ka._recording_mode("x"))       # production cameras' jobs are not scanned
        os.remove(os.path.join(self.ka.JOBS_DIR, "cam10", "a.json"))
        self.assertEqual(self.ka._recording_mode(g), "8k", "cached per video id: no second scan")
        self.assertIsNone(self.ka._recording_mode("y"))
        json.dump({"videoId": "y", "sourceGeometry": "4096,1152"}, open(os.path.join(self.ka.JOBS_DIR, "cam10", "c.json"), "w"))
        self.assertIsNone(self.ka._recording_mode("y"), "a recent miss is cached too")
        self.ka._modes["y"] = (0, None)                  # ... for 2 minutes
        self.assertEqual(self.ka._recording_mode("y"), "4k")


class TestLinkpull(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import linkpull
        cls.lp = lp = linkpull
        cls.d = d = tempfile.mkdtemp(dir=TMP)
        cls.m = media()
        lp.KITS_FILE = os.path.join(d, "kits.json")
        lp.CAMTUN_KEYS = os.path.join(d, "keys")
        lp.SSH = fakes.write_exe(os.path.join(d, "ssh"), fakes.FAKE_SSH)
        lp.SCALE_LOCK = os.path.join(d, "scale.lock")       # never /run/lock in a test
        lp.SCALE_POLL = 0.2
        os.environ["FAKE_SSH_FILES"] = cls.m
        os.environ["FAKE_SSH_LOG"] = os.path.join(d, "ssh.log")
        json.dump({"cam10": {"via": "link", "link": 10}, "cam11": {"via": "cloud"}, "cam12": {"via": "link", "link": 13},
                   "cam3": {"via": "link", "link": 3}, "cam14": {"via": "link", "link": 14}}, open(lp.KITS_FILE, "w"))
        open(lp.CAMTUN_KEYS, "w").write("k cam3\nk cam10\nk cam12\n")

    def setUp(self):
        self.lp._refused.clear()

    def test_link_info(self):
        lp = self.lp
        self.assertEqual(lp.link_info("camera10"), {"cam": "cam10", "n": 10, "baichuan": 21009, "ssh": 21022,
                                                     "rtsp": 21054, "http": 21080, "agent": 21090})
        for cam in ("cam1", "cam2", "cam3", "cam11", "cam12", "cam14", "cam99", "../x"):
            self.assertIsNone(lp.link_info(cam), cam)

    def test_recfile_script(self):
        s = self.lp.recfile_script("0120261204161858", "sub")
        self.assertIn("RecS0?_20261204_161858_*.mp4", s)
        self.assertIn("grep -v '_000000_'", s)
        self.assertIn("RecM0?_", self.lp.recfile_script("0120261204161858", "main"))
        for bad in ("0120261204161858; rm -rf /", "01202612041618", "x", "0120261204161858\n", "$(id)"):
            self.assertIsNone(self.lp.recfile_script(bad, "main"), bad)
        self.assertIsNone(self.lp.recfile_script("0120261204161858", "ext"))

    def test_download_paths(self):
        lp, link = self.lp, self.lp.link_info("cam10")
        dst = os.path.join(self.d, "a.mp4")
        calls = []

        def cli_ok():
            calls.append("cli")
            shutil.copy(os.path.join(self.m, "20261204100000.M.mp4"), dst)
        self.assertEqual(lp.download(link, "0120261204100000", dst, "main", cli_ok), "cli")

        def cli_refuse():
            calls.append("cli")
            open(dst, "w").write("junk")
            raise RuntimeError("NETWORK_ERROR: device rejected command 13 (400)")
        self.assertEqual(lp.download(link, "0120261204100006", dst, "main", cli_refuse), "shell")
        self.assertEqual(os.path.getsize(dst), os.path.getsize(os.path.join(self.m, "20261204100006.M.mp4")))
        n = len(calls)
        self.assertEqual(lp.download(link, "0120261204100000", dst, "main", cli_refuse), "shell")
        self.assertEqual(len(calls), n, "after a refusal the CLI is not asked again")
        ssh = open(os.environ["FAKE_SSH_LOG"]).read()
        self.assertIn("-p 21022", ssh)
        self.assertIn("root@127.0.0.1", ssh)
        lp._refused.clear()

        def cli_net():
            raise RuntimeError("NETWORK_ERROR: timed out")
        with self.assertRaises(RuntimeError):                 # a network error is the caller's retry, not the shell's
            lp.download(link, "0120261204100000", dst, "main", cli_net)
        lp._refused.set()
        with self.assertRaises(RuntimeError):                 # not on the card
            lp.download(link, "0120261204235959", dst, "main", cli_net)

    def test_geometry(self):
        self.assertTrue(self.lp.geometry_ok("3840,1080"))
        self.assertTrue(self.lp.geometry_ok("4096,1152"))
        self.assertFalse(self.lp.geometry_ok("7680,2160"))
        self.assertFalse(self.lp.geometry_ok("unknown"))

    def test_scale_lock_one_at_a_time(self):
        import fcntl
        import threading
        self.assertEqual(self.lp.scale_timeout(3 * 3600), 54000.0)      # a 3-hour game: 15 h
        self.assertEqual(self.lp.scale_timeout(600), 6 * 3600.0)
        holder = open(self.lp.SCALE_LOCK, "a")
        fcntl.flock(holder, fcntl.LOCK_EX)          # another job is scaling
        seen, out = [], {}
        th = threading.Thread(target=lambda: out.update(r=self.lp.downscale(
            os.path.join(self.m, "20261204100000.M.mp4"), os.path.join(self.d, "q.mp4"), threads=2,
            on_wait=seen.append)))
        th.start()
        time.sleep(1.5)
        self.assertTrue(th.is_alive() and seen and seen[-1] >= 0, "waits while the lock is held")
        self.assertFalse(os.path.exists(os.path.join(self.d, "q.mp4")), "nothing scaled while waiting")
        holder.close()
        th.join(120)
        self.assertEqual(seen[-1], -1, "told when its turn came")
        self.assertGreater(out["r"]["waitedSec"], 1.0)
        self.assertEqual(out["r"]["width"], 3840)

    def test_downscale(self):
        src = os.path.join(self.m, "20261204100000.M.mp4")
        out = os.path.join(self.d, "s.mp4")
        r = self.lp.downscale(src, out, threads=2)
        self.assertEqual((r["width"], r["height"], r["from"]), (3840, 1080, "7680x2160"))
        self.assertAlmostEqual(r["outSec"], r["srcSec"], delta=0.2)
        a = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_name",
                            "-of", "csv=p=0", out], capture_output=True, text=True).stdout.strip()
        self.assertEqual(a, "aac", "audio kept")


# ── the pull scripts, end to end, as sandboxed copies ───────────────────────────────────

class TestPullScripts(unittest.TestCase):
    REWRITE = [("/opt/replay/jobs/hq", "{sb}/jobs/hq"), ("/opt/reocam/rescue", "{sb}/rescue"),
               ("/run/lock/", "{sb}/lock/"), ("/root/.local/bin/reolink-cli", "{sb}/reolink-cli"),
               ("/opt/replay/analysis/live", "{sb}/analysis"), ("/opt/replay/sdpace", "{sb}/sdpace"),
               ("/etc/reocam/collections.json", "{sb}/collections.json"), ("/opt/replay/streamless.py", "{sb}/none"),
               ("/opt/replay/uhd_sweep.py", "{sb}/none"), ("/var/log/replay-", "{sb}/log-"),
               ("/opt/replay/sdpull_cli_job.py", "{sb}/sdpull_cli_job.py"), ("/opt/replay/var_mode.py", "{sb}/none")]
    FORBIDDEN = ("/opt/replay/jobs", "/opt/reocam/rescue", "/run/lock", "/root/.local", "/var/log",
                 "/opt/replay/sdpull_cli_job.py", "/etc/reocam")

    @classmethod
    def setUpClass(cls):
        cls.m = media()

    def sandbox(self, cam, items, download="refuse"):
        sb = tempfile.mkdtemp(dir=TMP)
        for d in ("jobs/hq", "rescue", "lock", "cache", "analysis"):
            os.makedirs(os.path.join(sb, d))
        for name in ("sdpull_cli_job.py", "scheduled_pull.py"):
            src = open(os.path.join(ROOT, name)).read()
            for a, b in self.REWRITE:
                src = src.replace(a, b.format(sb=sb))
            for bad in self.FORBIDDEN:
                self.assertNotIn(bad, src, "%s still names %s" % (name, bad))
            open(os.path.join(sb, name), "w").write(src)
        shutil.copy(os.path.join(ROOT, "linkpull.py"), sb)
        fakes.write_exe(os.path.join(sb, "reolink-cli"), fakes.FAKE_CLI)
        fakes.write_exe(os.path.join(sb, "ssh"), fakes.FAKE_SSH)
        files = os.path.join(sb, "files")
        os.makedirs(files)
        for it in items:     # the CLI's files are named by the vod-search name
            p = os.path.join(self.m, "%s.M.mp4" % it["name"][2:])
            if os.path.exists(p):
                shutil.copy(p, os.path.join(files, it["name"] + ".mp4"))
        json.dump({"items": items, "download": download, "files": files, "aliases": os.path.join(sb, "a.toml")},
                  open(os.path.join(sb, "cli.json"), "w"))
        json.dump({"cam10": {"uid": UID, "via": "link", "link": 10}}, open(os.path.join(sb, "kits.json"), "w"))
        open(os.path.join(sb, "keys"), "w").write("k cam10\nk cam3\n")
        env = {**os.environ, "SDPULL_CACHE": os.path.join(sb, "cache"), "SDPULL_TEST_NO_PUBLISH": "1",
               "SDPULL_PROBE_SECONDS": "2", "SDPULL_SWEEP_PASS_SLEEP": "1", "SDPULL_SWEEP_DEADLINE": "4",
               "SDPULL_RETRY_BACKOFF": "0.1", "SCHED_POLL_SECONDS": "2", "SCHED_MIN_FREE_MB": "1000",
               "LINKPULL_KITS_FILE": os.path.join(sb, "kits.json"), "LINKPULL_CAMTUN_KEYS": os.path.join(sb, "keys"),
               "LINKPULL_SSH": os.path.join(sb, "ssh"), "LINKPULL_CAM_KEY": "/dev/null", "LINKPULL_SCALE_THREADS": "2",
               "FAKE_CLI_CFG": os.path.join(sb, "cli.json"), "FAKE_CLI_LOG": os.path.join(sb, "cli.log"),
               "FAKE_SSH_FILES": self.m, "FAKE_SSH_LOG": os.path.join(sb, "ssh.log"),
               "LINKPULL_SCALE_LOCK": os.path.join(TMP, "scale.lock"), "LINKPULL_SCALE_POLL": "0.3"}
        return sb, env

    ITEMS = [{"name": "0120261204100000", "startTime": "2026-12-04T10:00:00", "endTime": "2026-12-04T10:00:06"},
             {"name": "0120261204100006", "startTime": "2026-12-04T10:00:06", "endTime": "2026-12-04T10:00:12"},
             {"name": "0120261204100012", "startTime": "2026-12-04T10:00:12", "endTime": "2026-12-04T10:00:18"}]

    def items(self):
        out = []
        for it in self.ITEMS:
            p = os.path.join(self.m, "%s.M.mp4" % it["name"][2:])
            out.append(dict(it, fileSize=os.path.getsize(p) if os.path.exists(p) else 1000))
        return out

    def run_job(self, sb, env, script, cam, job):
        r = subprocess.run(["/opt/replay/venv/bin/python3", os.path.join(sb, script), cam, "2026-12-04 10:00:01",
                            "2026-12-04 10:00:11", "test %s" % cam, job], env=env, capture_output=True, timeout=600)
        st = json.load(open(os.path.join(sb, "jobs/hq", cam, job + ".json")))
        return r, st

    def test_link_camera_shell_and_scale(self):
        sb, env = self.sandbox("cam10", self.items()[:2], download="refuse")
        r, st = self.run_job(sb, env, "sdpull_cli_job.py", "cam10", "t10a")
        self.assertEqual(st["status"], "test-assembled", r.stderr.decode()[-2000:])
        self.assertEqual(st["link"], 10)
        self.assertEqual(st["fetchedVia"], {"shell": 2})
        self.assertEqual(st["sourceGeometry"], "7680,2160")
        self.assertEqual((st["scaled"]["width"], st["scaled"]["height"]), (3840, 1080))
        w, h, d = probe(st["keptFile"])
        self.assertEqual((w, h), (3840, 1080))
        self.assertAlmostEqual(d, 10.0, delta=1.5)            # 10:00:01-10:00:11, cut on keyframes
        self.assertEqual(json.load(open(os.path.join(sb, "rescue/job_t10a/final.json")))["scaledFrom"], "7680x2160")
        cli = open(env["FAKE_CLI_LOG"]).read()
        self.assertEqual(cli.count('"download"'), 1, "the CLI is asked once, then the shell takes over")
        # rerun of the same job id: resumes from final.mp4, does not scale twice, still knows it was 8K
        r, st = self.run_job(sb, env, "sdpull_cli_job.py", "cam10", "t10a")
        self.assertEqual(st["status"], "test-assembled", r.stderr.decode()[-2000:])
        self.assertEqual(st.get("resumedAssembly"), "final")
        self.assertNotIn("scaled", st)
        self.assertEqual(st["sourceGeometry"], "7680,2160")

    def test_link_camera_waits_for_the_host_scaling_lock(self):
        import fcntl
        sb, env = self.sandbox("cam10", self.items()[:2], download="refuse")
        holder = open(env["LINKPULL_SCALE_LOCK"], "a")
        fcntl.flock(holder, fcntl.LOCK_EX)           # another game is being scaled
        p = subprocess.Popen(["/opt/replay/venv/bin/python3", os.path.join(sb, "sdpull_cli_job.py"), "cam10",
                              "2026-12-04 10:00:01", "2026-12-04 10:00:11", "test q", "t10q"], env=env,
                             stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        jp = os.path.join(sb, "jobs/hq/cam10/t10q.json")
        seen = None
        for _ in range(600):
            try:
                st = json.load(open(jp))
            except (OSError, ValueError):
                st = {}
            if "waiting to prepare" in (st.get("message") or ""):
                seen = st
                break
            if p.poll() is not None:
                break
            time.sleep(0.2)
        try:
            self.assertIsNotNone(seen, "the job says it is waiting while another scaling runs")
            self.assertEqual((seen["phase"], seen["paused"]), ("scale", "scale-queue"))
        finally:
            holder.close()
        p.wait(300)
        st = json.load(open(jp))
        self.assertEqual(st["status"], "test-assembled", p.stderr.read().decode()[-1500:])
        self.assertIsNone(st.get("paused"))
        self.assertGreater(st["scaled"]["waitedSec"], 0)

    def test_production_camera_unchanged(self):
        sb, env = self.sandbox("cam2", self.items()[:2], download="ok")
        r, st = self.run_job(sb, env, "sdpull_cli_job.py", "cam2", "t2a")
        self.assertEqual(st["status"], "test-assembled", r.stderr.decode()[-2000:])
        for k in ("link", "fetchedVia", "sourceGeometry", "scaled"):
            self.assertNotIn(k, st)
        self.assertEqual(probe(st["keptFile"])[:2], (7680, 2160), "cam1-cam3 8K still goes to streamless, unscaled")
        self.assertFalse(os.path.exists(env["FAKE_SSH_LOG"]), "no shell for Replay's own cameras")
        # and a production camera whose CLI refuses fails as before (no shell fallback)
        sb, env = self.sandbox("cam3", self.items()[:2], download="refuse")
        env["SDPULL_ATTEMPTS"] = "1"
        r, st = self.run_job(sb, env, "sdpull_cli_job.py", "cam3", "t3a")
        self.assertEqual(st["status"], "failed")
        self.assertFalse(os.path.exists(env["FAKE_SSH_LOG"]))

    def test_scheduled_pull_link_camera(self):
        sb, env = self.sandbox("cam10", self.items(), download="refuse")
        r, st = self.run_job(sb, env, "scheduled_pull.py", "cam10", "t10s")
        self.assertEqual(st["status"], "test-assembled", r.stderr.decode()[-2000:] + r.stdout.decode()[-2000:])
        self.assertTrue(st.get("scheduled"))
        self.assertEqual(sorted(st["cachedSegments"]), ["0120261204100000", "0120261204100006"])
        self.assertEqual(st["segments"]["done"], 2)
        self.assertEqual(probe(st["keptFile"])[:2], (3840, 1080))
        self.assertGreaterEqual(open(env["FAKE_SSH_LOG"]).read().count("root@127.0.0.1"), 2)


if __name__ == "__main__":
    unittest.main(warnings="ignore")
