"""Unit tests for replayfw (stdlib unittest). Run:  python3 -m unittest discover -s ops/camera-firmware/tests -v"""
import calendar
import copy
import json
import os
import shutil
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

import replayfw as fw  # noqa: E402
from fakecam import FakeCam, make_pak  # noqa: E402

NT17, NT15, POE = "IPC_NT17NA616MPW", "IPC_NT15NA416MPW", "IPC_NT15NA416MP"
FAST = dict(down_timeout=5, up_timeout=10, poll=0.1, settle=0)


def utc(y, mo, d, h, mi):
    return calendar.timegm((y, mo, d, h, mi, 0))


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="replayfw-test-")
        cls.real = fw.load_manifest()
        man = copy.deepcopy(cls.real)
        cls.paks = {}
        for hv, fam, size in ((NT17, "NT17", 4096 * 25 + 123), (NT15, "NT15", 4096 * 12 + 7)):
            path = os.path.join(cls.tmp, "%s_build.pak" % fam)
            sha = make_pak(path, fam, size, seed=1)
            b = man["boards"][hv]
            b["chunk_bytes"] = 4096
            b["upload_budget_s"] = 30
            b["build"].update(file=os.path.basename(path), vps1_path=path, sha256=sha, size=size)
            cls.paks[hv] = path
        cls.man = man
        cls.mpath = os.path.join(cls.tmp, "manifest.json")
        with open(cls.mpath, "w") as f:
            json.dump(man, f)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def cam(self, hv=NT17, firmver=None, replay=False, **kw):
        b = self.man["boards"][hv]
        firmver = firmver or (b["base_firmver"] if b.get("build") else "v3.0.0.4060_2208011510")
        ident = {}
        if b.get("build"):
            ident = {b["build"]["sha256"]: {"firmver": b["build"]["expected_firmver"],
                                            "files": b["build"]["expected_files_md5"]}}
        files = {p: "0" * 32 for p in (b.get("build") or {}).get("expected_files_md5", {})}
        c = FakeCam(hv, firmver, replay=replay, files=files, identities=ident, **kw)
        self.addCleanup(c.close)
        return c

    def target(self, cam):
        return fw.Target.from_host(cam.url, ssh_port=cam.ssh_port)


class TestPakAndManifest(Base):
    def test_real_manifest_boards_and_layouts(self):
        b17, b15 = self.real["boards"][NT17], self.real["boards"][NT15]
        self.assertEqual(b17["build"]["sha256"][:12], "f597ec303631")
        self.assertEqual(b15["build"]["sha256"][:12], "b310b2fd1388")
        self.assertEqual((b17["pak_layout"]["entries"], b15["pak_layout"]["entries"]), (13, 15))
        self.assertEqual(b17["chunk_bytes"], 491520)
        self.assertEqual(b17["upload_budget_s"], 250)
        self.assertIn("unsupported", self.real["boards"][POE])

    def test_layout_family_detected_from_bytes(self):
        self.assertEqual(fw.pak_layout_family(self.paks[NT17], self.man), "NT17")
        self.assertEqual(fw.pak_layout_family(self.paks[NT15], self.man), "NT15")
        junk = os.path.join(self.tmp, "junk.pak")
        with open(junk, "wb") as f:
            f.write(os.urandom(5000))
        self.assertIsNone(fw.pak_layout_family(junk, self.man))

    def test_cross_board_pak_refused_offline(self):
        with self.assertRaisesRegex(fw.Refused, "NT15 pak layout.*Cross-flashing"):
            fw.check_pak_for_board(self.paks[NT15], self.man, NT17)
        with self.assertRaisesRegex(fw.Refused, "NT17 pak layout"):
            fw.check_pak_for_board(self.paks[NT17], self.man, NT15)
        # same layout family, different board (cam2 PoE shares NT15's layout): not its build
        with self.assertRaises(fw.Refused):
            fw.check_pak_for_board(self.paks[NT15], self.man, POE)

    def test_tampered_pak_refused(self):
        bad = os.path.join(self.tmp, "tampered.pak")
        shutil.copy(self.paks[NT17], bad)
        with open(bad, "r+b") as f:
            f.seek(3000)
            f.write(b"\xff\xfe")
        with self.assertRaisesRegex(fw.Refused, "not a valid Duo 3 pak"):
            fw.check_pak_for_board(bad, self.man, NT17)

    def test_link_ports(self):
        t = fw.Target.from_link(3)
        self.assertEqual((t.http_base, t.ssh_port, t.key), ("http://127.0.0.1:20380", 20322, "link:3"))
        self.assertEqual(fw.Target.from_link(1).http_base, "http://127.0.0.1:20180")


class TestProtected(Base):
    def test_cam1_reads_only_in_amman_gaps(self):
        t = fw.Target.from_link(1)
        fw.check_protected(self.real, t, "read", now_utc=utc(2026, 12, 4, 0, 30))   # 03:30 Amman
        fw.check_protected(self.real, t, "read", now_utc=utc(2026, 12, 4, 10, 0))   # 13:00 Amman
        with self.assertRaisesRegex(fw.Refused, "Amman gaps"):
            fw.check_protected(self.real, t, "read", now_utc=utc(2026, 12, 4, 13, 35))  # 16:35 Amman: recording
        with self.assertRaisesRegex(fw.Refused, "never flashed"):
            fw.check_protected(self.real, t, "flash", now_utc=utc(2026, 12, 4, 0, 30))

    def test_cam2_blocked(self):
        with self.assertRaisesRegex(fw.Refused, "blocked"):
            fw.check_protected(self.real, fw.Target.from_link(2), "read")
        with self.assertRaisesRegex(fw.Refused, "blocked"):
            fw.check_protected(self.real, fw.Target.from_host("http://192.168.66.102"), "read")

    def test_cli_refuses_cam1_outside_gap_without_network(self):
        # the CLI checks the window before reading the password or touching the network
        import io
        import contextlib
        buf = io.StringIO()
        real_gm = fw.time.time
        fw.time.time = lambda: utc(2026, 12, 4, 13, 35)
        try:
            with contextlib.redirect_stdout(buf):
                rc = fw.main(["detect", "--link", "1"])
        finally:
            fw.time.time = real_gm
        self.assertEqual(rc, fw.EXIT_REFUSED)
        self.assertIn("Amman gaps", buf.getvalue())


class TestDetectPlan(Base):
    def test_detect_nt17_stock_no_session_leak(self):
        c = self.cam(NT17)
        d = fw.detect(self.target(c), "pw", self.man)
        self.assertEqual((d["hardVer"], d["build"], d["family"]), (NT17, 4989, "NT17"))
        self.assertFalse(d["replay_firmware"])
        self.assertEqual(len(c.sessions), 0)

    def test_detect_nt15_replay_banner(self):
        c = self.cam(NT15, replay=True)
        d = fw.detect(self.target(c), "pw", self.man)
        self.assertTrue(d["replay_firmware"])
        self.assertTrue(d["ssh_banner"].startswith("SSH-2.0-dropbear"))

    def test_logout_even_when_getdevinfo_fails(self):
        c = self.cam(NT17, devinfo_fail=True)
        with self.assertRaisesRegex(fw.CamError, "wrong auth form"):
            fw.detect(self.target(c), "pw", self.man)
        self.assertEqual(len(c.sessions), 0)

    def test_plan_picks_each_boards_own_pak(self):
        for hv, num in ((NT17, 5001), (NT15, 4893)):
            c = self.cam(hv)
            p = fw.plan(fw.detect(self.target(c), "pw", self.man), self.man)
            self.assertEqual(p["pak_sha256"], self.man["boards"][hv]["build"]["sha256"])
            self.assertEqual(p["name_number"], num)
            self.assertTrue(p["flash_name"].startswith(hv + ".%d_" % num))

    def test_board_mismatch_refused(self):
        c = self.cam(NT17)
        d = fw.detect(self.target(c), "pw", self.man)
        with self.assertRaisesRegex(fw.Refused, "never cross-flash"):
            fw.plan(d, self.man, board_override=NT15)
        with self.assertRaisesRegex(fw.Refused, "Cross-flashing"):
            fw.plan(d, self.man, pak_path=self.paks[NT15])

    def test_poe_board_unsupported(self):
        c = self.cam(POE)
        with self.assertRaisesRegex(fw.Refused, "No Replay build"):
            fw.plan(fw.detect(self.target(c), "pw", self.man), self.man)

    def test_stock_newer_than_base_refused(self):
        c = self.cam(NT17, firmver="v3.2.0.5770_2512231308")
        with self.assertRaisesRegex(fw.Refused, "DOWNGRADE"):
            fw.plan(fw.detect(self.target(c), "pw", self.man), self.man)

    def test_older_than_tested_refused(self):
        c = self.cam(NT15, firmver="v3.0.0.4060_2208011510")
        with self.assertRaisesRegex(fw.Refused, "oldest tested"):
            fw.plan(fw.detect(self.target(c), "pw", self.man), self.man)

    def test_plan_budget_with_real_sizes(self):
        d = {"hardVer": NT17, "detail": NT17 + "S38", "firmVer": "v3.2.0.4989_2509111449", "build": 4989}
        with self.assertRaisesRegex(fw.Refused, "budget"):
            fw.plan(d, self.real, throughput_mbps=2.0)          # 84 MB at 2 Mbit/s = 337 s > 250
        p = fw.plan(d, self.real, throughput_mbps=20.0)         # 34 s
        self.assertLess(p["projected_upload_s"], 250)
        self.assertEqual(p["chunks"], 172)


class TestFlash(Base):
    def probe(self, c):
        return lambda: c.files_md5()

    def test_nt17_flash_happy_path_md5_proven(self):
        c = self.cam(NT17)
        r = fw.flash(self.target(c), "pw", self.man, self.paks[NT17], NT17, md5_probe=self.probe(c), **FAST)
        self.assertEqual(r["stage"], "done")
        self.assertTrue(r["verify"]["proven"])
        self.assertEqual(r["verify"]["proof"], "file md5s")
        self.assertEqual(c.flashed_sha, self.man["boards"][NT17]["build"]["sha256"])
        self.assertTrue(r.get("final_chunk_dropped"))

    def test_nt15_flash_stock_to_replay_marker_proof(self):
        c = self.cam(NT15)
        r = fw.flash(self.target(c), "pw", self.man, self.paks[NT15], NT15, md5_probe=lambda: None, **FAST)
        self.assertTrue(r["verify"]["proven"])
        self.assertIn("was stock", r["verify"]["proof"])

    def test_wrong_pak_for_board_refused_before_prepare(self):
        c = self.cam(NT17)
        with self.assertRaisesRegex(fw.Refused, "Cross-flashing"):
            fw.flash(self.target(c), "pw", self.man, self.paks[NT15], NT17, **FAST)
        self.assertEqual(c.prepare_calls, 0)
        self.assertEqual(len(c.sessions), 0)

    def test_confirm_board_must_match(self):
        c = self.cam(NT17)
        with self.assertRaisesRegex(fw.Refused, "confirm-board"):
            fw.flash(self.target(c), "pw", self.man, self.paks[NT17], NT15, **FAST)
        self.assertEqual(c.prepare_calls, 0)

    def test_refused_name(self):
        c = self.cam(NT17, refuse_names=True)
        with self.assertRaisesRegex(fw.Refused, "rspCode -3"):
            fw.flash(self.target(c), "pw", self.man, self.paks[NT17], NT17, **FAST)
        self.assertEqual(c.chunk_attempts, 0)
        self.assertEqual(len(c.sessions), 0)

    def test_mid_upload_drop_is_retried(self):
        c = self.cam(NT17, drop_once={3, 9, 17})
        r = fw.flash(self.target(c), "pw", self.man, self.paks[NT17], NT17, md5_probe=self.probe(c), **FAST)
        self.assertTrue(r["verify"]["proven"])
        self.assertEqual(c.flashed_sha, self.man["boards"][NT17]["build"]["sha256"])

    def test_mid_upload_drop_that_persists_aborts_safely(self):
        c = self.cam(NT17, drop_always_from=7)
        with self.assertRaisesRegex(fw.FlashFailed, "chunk 8/26 failed") as cm:
            fw.flash(self.target(c), "pw", self.man, self.paks[NT17], NT17, chunk_retries=3, **FAST)
        self.assertTrue(cm.exception.result["aborted_before_final_chunk"])
        self.assertIsNone(c.flashed_sha)
        self.assertEqual(c.firmver, "v3.2.0.4989_2509111449")
        self.assertFalse(c.replay)
        self.assertEqual(len(c.sessions), 0)          # logged out
        self.assertIsNotNone(c.prepare_pending)       # a new prepare would get -31 until the camera reboots

    def test_250s_budget_aborts_before_final_chunk(self):
        man = copy.deepcopy(self.man)
        man["boards"][NT17]["upload_budget_s"] = 1.0
        c = self.cam(NT17, chunk_delay=0.08)           # 26 chunks * 0.08 s = ~2.1 s > 1 s
        t0 = time.time()
        with self.assertRaisesRegex(fw.FlashFailed, "^ABORT: projected"):
            fw.flash(self.target(c), "pw", man, self.paks[NT17], NT17, min_sample_chunks=5, **FAST)
        self.assertLess(time.time() - t0, 2.0)
        self.assertIsNone(c.flashed_sha)
        self.assertLess(len(c.chunks), 26)
        self.assertEqual(len(c.sessions), 0)

    def test_came_back_on_old_firmware(self):
        c = self.cam(NT17, comes_back="old")
        with self.assertRaisesRegex(fw.FlashFailed, "NOT proven.*old"):
            fw.flash(self.target(c), "pw", self.man, self.paks[NT17], NT17, md5_probe=lambda: None, **FAST)

    def test_came_back_old_md5_mismatch_on_update(self):
        c = self.cam(NT17, replay=True, comes_back="old")   # already ours; md5s stay the old build's
        with self.assertRaisesRegex(fw.FlashFailed, "DO NOT match"):
            fw.flash(self.target(c), "pw", self.man, self.paks[NT17], NT17, md5_probe=self.probe(c), **FAST)

    def test_camera_that_never_reboots_is_a_failure(self):
        c = self.cam(NT17, never_reboot=True)
        with self.assertRaisesRegex(fw.FlashFailed, "never went down"):
            fw.flash(self.target(c), "pw", self.man, self.paks[NT17], NT17, md5_probe=self.probe(c),
                     down_timeout=1, up_timeout=5, poll=0.1, settle=0)

    def test_update_without_ssh_key_is_not_proven(self):
        c = self.cam(NT17, replay=True)
        with self.assertRaisesRegex(fw.FlashFailed, "not proven: no SSH key"):
            fw.flash(self.target(c), "pw", self.man, self.paks[NT17], NT17, md5_probe=lambda: None, **FAST)

    def test_already_current_refused(self):
        c = self.cam(NT17, replay=True)
        c.files = dict(self.man["boards"][NT17]["build"]["expected_files_md5"])
        d = fw.detect(self.target(c), "pw", self.man)
        d["is_current_build"] = True
        with self.assertRaisesRegex(fw.Refused, "already runs"):
            fw.plan(d, self.man)


try:
    import fastapi  # noqa: F401
    from fastapi.testclient import TestClient
    HAVE_FASTAPI = True
except Exception:  # noqa: BLE001
    HAVE_FASTAPI = False


@unittest.skipUnless(HAVE_FASTAPI, "fastapi/httpx not installed")
class TestApi(Base):
    def client(self, cam_obj):
        from fastapi import FastAPI
        import api
        state = tempfile.mkdtemp(dir=self.tmp)
        os.environ["CAM_PASS"] = "pw"
        self.addCleanup(os.environ.pop, "CAM_PASS", None)
        app = FastAPI()
        app.include_router(api.make_router(
            manifest_path=self.mpath, state_dir=state, lock_dir=state, reocam=state, keys_file="/nonexistent",
            target_factory=lambda n: fw.Target.from_host(cam_obj.url, ssh_port=cam_obj.ssh_port),
            flash_kwargs=FAST))
        return TestClient(app), state

    def wait_job(self, cl, cam):
        for _ in range(200):
            j = cl.get("/firmware/%s/update" % cam).json()
            if j.get("state") not in ("running",):
                return j
            time.sleep(0.05)
        self.fail("job did not finish")

    def test_check_and_update_needs_confirm(self):
        c = self.cam(NT17)
        cl, _ = self.client(c)
        r = cl.get("/firmware/cam5/check").json()
        self.assertTrue(r["canUpdate"])
        self.assertEqual(r["plan"]["hardVer"], NT17)
        self.assertEqual(cl.post("/firmware/cam5/update", json={"board": NT17}).status_code, 400)
        self.assertEqual(cl.post("/firmware/cam5/update", json={"confirm": True}).status_code, 400)
        self.assertEqual(c.prepare_calls, 0)

    def test_update_wrong_board_job_refused(self):
        c = self.cam(NT17)
        cl, _ = self.client(c)
        self.assertEqual(cl.post("/firmware/cam5/update", json={"confirm": True, "board": NT15}).status_code, 202)
        j = self.wait_job(cl, "cam5")
        self.assertEqual(j["state"], "refused")
        self.assertEqual(c.prepare_calls, 0)

    def test_update_runs_and_is_marker_proven(self):
        c = self.cam(NT17)
        cl, _ = self.client(c)
        self.assertEqual(cl.post("/firmware/cam5/update", json={"confirm": True, "board": NT17}).status_code, 202)
        j = self.wait_job(cl, "cam5")
        self.assertEqual(j["state"], "done", j)
        self.assertTrue(j["result"]["verify"]["proven"])

    def test_busy_camera_refused(self):
        c = self.cam(NT17)
        cl, state = self.client(c)
        os.makedirs(os.path.join(state, "live-hold"))
        open(os.path.join(state, "live-hold", "cam5"), "w").close()
        r = cl.post("/firmware/cam5/update", json={"confirm": True, "board": NT17})
        self.assertEqual(r.status_code, 409)
        self.assertIn("busy", r.json()["detail"])

    def test_cam1_update_refused_without_network(self):
        from fastapi import FastAPI
        import api
        app = FastAPI()
        state = tempfile.mkdtemp(dir=self.tmp)
        app.include_router(api.make_router(manifest_path=self.mpath, state_dir=state, lock_dir=state, reocam=state))
        r = TestClient(app).post("/firmware/cam1/update", json={"confirm": True, "board": NT15})
        self.assertEqual(r.status_code, 409)
        self.assertIn("never flashed", r.json()["detail"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
