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
        with self.assertRaisesRegex(fw.Refused, "never contacted"):
            fw.check_protected(self.real, fw.Target.from_link(2), "read")
        with self.assertRaisesRegex(fw.Refused, "never contacted"):
            fw.check_protected(self.real, fw.Target.from_host("http://192.168.66.102"), "read")

    def test_cam3_address_read_only(self):
        for t in (fw.Target.from_link(3), fw.Target.from_host("http://192.168.66.103")):
            fw.check_protected(self.real, t, "read")
            with self.assertRaisesRegex(fw.Refused, "cam3: never flashed or written"):
                fw.check_protected(self.real, t, "flash")

    def test_cam3_by_identity_on_any_address(self):
        c = self.cam(NT17, uid="9527000LG5VXLIM6")          # cam3's UID, on an unprotected port
        d = fw.detect(self.target(c), "pw", self.real)       # reading is allowed
        self.assertEqual(d["uid"], "9527000LG5VXLIM6")
        with self.assertRaisesRegex(fw.Refused, r"UID 9527000LG5VXLIM6. is cam3"):
            fw.plan(d, self.real)
        with self.assertRaisesRegex(fw.Refused, "cam3"):
            fw.flash(self.target(c), "pw", self.man, self.paks[NT17], NT17, **FAST)
        self.assertEqual(c.prepare_calls, 0)

    def test_cam3_by_serial(self):
        c = self.cam(NT17, uid="9527000SOMEOTHER", serial="272870403932160")
        with self.assertRaisesRegex(fw.Refused, "serial 272870403932160"):
            fw.plan(fw.detect(self.target(c), "pw", self.real), self.real)

    def test_cam1_by_identity_reads_only_in_gaps(self):
        c = self.cam(NT15, uid="9527000IO6BZ1XD0")
        with self.assertRaisesRegex(fw.Refused, "Amman gaps"):
            fw.detect(self.target(c), "pw", self.real, now_utc=utc(2026, 12, 4, 13, 35))
        d = fw.detect(self.target(c), "pw", self.real, now_utc=utc(2026, 12, 4, 0, 30))
        with self.assertRaisesRegex(fw.Refused, "cam1: never flashed"):
            fw.plan(d, self.real, now_utc=utc(2026, 12, 4, 0, 30))

    def test_cam2_board_by_identity(self):
        c = self.cam(POE)
        with self.assertRaisesRegex(fw.Refused, "board IPC_NT15NA416MP.*never contacted"):
            fw.detect(self.target(c), "pw", self.real)

    def test_unknown_uid_refused_for_a_change(self):
        c = self.cam(NT17, uid=None)
        d = fw.detect(self.target(c), "pw", self.man)
        self.assertIsNone(d["uid"])
        with self.assertRaisesRegex(fw.Refused, "UID could not be read"):
            fw.plan(d, self.man)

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
        with self.assertRaisesRegex(fw.Refused, "never contacted"):
            fw.detect(self.target(c), "pw", self.man)
        d = {"hardVer": POE, "uid": "9527000NEWCAM001", "firmVer": "v3.0.0.4060_2208011510", "build": 4060}
        man = copy.deepcopy(self.man)
        man["protected_cameras"] = {}
        with self.assertRaisesRegex(fw.Refused, "No Replay build"):
            fw.plan(d, man)

    def test_stock_newer_than_base_refused(self):
        c = self.cam(NT17, firmver="v3.2.0.5770_2512231308")
        with self.assertRaisesRegex(fw.Refused, "DOWNGRADE"):
            fw.plan(fw.detect(self.target(c), "pw", self.man), self.man)

    def test_older_than_tested_refused(self):
        c = self.cam(NT15, firmver="v3.0.0.4060_2208011510")
        with self.assertRaisesRegex(fw.Refused, "oldest tested"):
            fw.plan(fw.detect(self.target(c), "pw", self.man), self.man)

    def test_plan_budget_with_real_sizes(self):
        d = {"hardVer": NT17, "detail": NT17 + "S38", "firmVer": "v3.2.0.4989_2509111449", "build": 4989,
             "uid": "9527000NEWCAM001"}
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

    def test_replay_camera_without_key_refused_before_prepare(self):
        c = self.cam(NT17, replay=True)                     # ours already, build unknown: no --ssh-key
        with self.assertRaisesRegex(fw.Refused, "build could not be read"):
            fw.flash(self.target(c), "pw", self.man, self.paks[NT17], NT17, **FAST)
        self.assertEqual(c.prepare_calls, 0)
        with self.assertRaisesRegex(fw.Refused, "build could not be read"):   # md5 read failed counts the same
            fw.flash(self.target(c), "pw", self.man, self.paks[NT17], NT17, md5_probe=lambda: None, **FAST)
        self.assertEqual(c.prepare_calls, 0)

    def test_final_chunk_error_replies_are_unknown_not_old_firmware(self):
        c = self.cam(NT17, final_error="reject")
        with self.assertRaisesRegex(fw.FlashFailed, "STATE UNKNOWN") as cm:
            fw.flash(self.target(c), "pw", self.man, self.paks[NT17], NT17, chunk_retries=2,
                     down_timeout=1, up_timeout=5, poll=0.1, settle=0)
        self.assertNotIn("keeps its old firmware", str(cm.exception))
        r = cm.exception.result
        self.assertTrue(r["final_chunk_error"])
        self.assertNotIn("aborted_before_final_chunk", r)

    def test_final_chunk_error_but_camera_flashed_is_proven_by_verify(self):
        c = self.cam(NT17, final_error="took")
        r = fw.flash(self.target(c), "pw", self.man, self.paks[NT17], NT17, chunk_retries=1,
                     md5_probe=lambda: c.files_md5(), **FAST)
        self.assertTrue(r["final_chunk_error"])
        self.assertTrue(r["verify"]["proven"])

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
    """The router starts fwjob.py as a separate process (systemd-run in production; a plain subprocess here)."""

    def client(self, cam_obj):
        from fastapi import FastAPI
        import api
        import subprocess
        state = tempfile.mkdtemp(dir=self.tmp)
        self.state = state
        os.environ["CAM_PASS"] = "pw"
        self.addCleanup(os.environ.pop, "CAM_PASS", None)
        self.procs = {}

        def spawn(cam, argv):
            self.procs[cam] = subprocess.Popen(argv)
            self.addCleanup(self.procs[cam].wait)

        def active(cam):
            p = self.procs.get(cam)
            return bool(p and p.poll() is None)

        app = FastAPI()
        app.include_router(api.make_router(
            manifest_path=self.mpath, state_dir=state, lock_dir=state, reocam=state, jobs_dir=state,
            kitpass_dir=state, env_file="", keys_file="/nonexistent", spawn=spawn, unit_active=active,
            target_factory=lambda n: fw.Target.from_host(cam_obj.url, ssh_port=cam_obj.ssh_port),
            job_extra_args=["--test-http", cam_obj.url, "--test-ssh-port", str(cam_obj.ssh_port),
                            "--test-flash-kwargs", json.dumps(FAST)]))
        return TestClient(app)

    def wait_job(self, cl, cam):
        for _ in range(400):
            j = cl.get("/firmware/%s/update" % cam).json()
            if j.get("state") not in ("starting", "running"):
                return j
            time.sleep(0.05)
        self.fail("job did not finish")

    def job(self, cam, name, **kw):
        os.makedirs(os.path.join(self.state, cam), exist_ok=True)
        with open(os.path.join(self.state, cam, name), "w") as f:
            json.dump(kw, f)

    def test_check_and_update_needs_confirm(self):
        c = self.cam(NT17)
        cl = self.client(c)
        r = cl.get("/firmware/cam15/check").json()
        self.assertTrue(r["canUpdate"], r)
        self.assertEqual(r["plan"]["hardVer"], NT17)
        self.assertEqual(cl.post("/firmware/cam15/update", json={"board": NT17}).status_code, 400)
        self.assertEqual(cl.post("/firmware/cam15/update", json={"confirm": True}).status_code, 400)
        self.assertEqual(c.prepare_calls, 0)

    def test_update_wrong_board_job_refused(self):
        c = self.cam(NT17)
        cl = self.client(c)
        self.assertEqual(cl.post("/firmware/cam15/update", json={"confirm": True, "board": NT15}).status_code, 202)
        j = self.wait_job(cl, "cam15")
        self.assertEqual(j["state"], "refused", j)
        self.assertEqual(c.prepare_calls, 0)

    def test_update_runs_as_its_own_process_and_is_proven(self):
        c = self.cam(NT17)
        cl = self.client(c)
        r = cl.post("/firmware/cam15/update", json={"confirm": True, "board": NT17})
        self.assertEqual(r.status_code, 202)
        self.assertEqual(r.json()["unit"], "replay-fw-cam15")
        j = self.wait_job(cl, "cam15")
        self.assertEqual(j["state"], "done", j)
        self.assertNotEqual(j["pid"], os.getpid())
        self.assertTrue(j["result"]["verify"]["proven"])

    def test_busy_live_hold(self):
        c = self.cam(NT17)
        cl = self.client(c)
        os.makedirs(os.path.join(self.state, "live-hold"))
        open(os.path.join(self.state, "live-hold", "cam15"), "w").close()
        r = cl.post("/firmware/cam15/update", json={"confirm": True, "board": NT17})
        self.assertEqual(r.status_code, 409)
        self.assertIn("busy", r.json()["detail"])

    def test_busy_real_hold_markers(self):
        # livehold.py writes <cam>.live, var_mode.py <cam>.<jobId>, the gap store <cam>.gapstore (2026-12-04)
        c = self.cam(NT17)
        cl = self.client(c)
        for d in ("live-hold", "var-only"):
            os.makedirs(os.path.join(self.state, d), exist_ok=True)
        for d, name in (("live-hold", "cam15.live"), ("var-only", "cam15.0123abcd4567"), ("live-hold", "cam15.gapstore")):
            p = os.path.join(self.state, d, name)
            open(p, "w").close()
            why = api_busy(self.state, "cam15")
            self.assertTrue(any(name in w for w in why), (name, why))
            r = cl.post("/firmware/cam15/update", json={"confirm": True, "board": NT17})
            self.assertEqual(r.status_code, 409, name)
            os.unlink(p)
        # cam1 is not cam15; a leftover state note alone is not a hold
        open(os.path.join(self.state, "live-hold", "cam15.live"), "w").close()
        open(os.path.join(self.state, "var-only", "cam1.bunnylive-was-active"), "w").close()
        self.assertEqual(api_busy(self.state, "cam1"), [])
        self.assertEqual(c.prepare_calls, 0)

    def test_busy_partial_and_test_assembled_jobs_are_finished(self):
        c = self.cam(NT17)
        self.client(c)
        for st in ("partial", "test-assembled"):
            self.job("cam15", "d4.json", status=st, requested={"start": "2026-01-01 18:00:00", "end": "2026-01-01 19:00:00"})
            self.assertEqual(api_busy(self.state, "cam15"), [], st)

    def test_busy_booking_ending_24_00(self):
        import api
        c = self.cam(NT17)
        self.client(c)
        self.job("cam15", "e5.json", status="done", requested={"start": "2026-01-01 23:00:00", "end": "2026-01-01 24:00:00"})
        now = api._amman_epoch("2026-01-01 23:50:00") + 20 * 60          # 00:10 Amman, inside the 30 min margin
        why = api.busy_reasons("cam15", self.state, self.state, self.state, now=now)
        self.assertTrue(any("booked window" in w for w in why), why)

    def test_busy_hq_job_not_finished(self):
        c = self.cam(NT17)
        cl = self.client(c)
        self.job("cam15", "a1.json", status="done", requested={"start": "2026-01-01 18:00:00", "end": "2026-01-01 19:00:00"})
        self.assertEqual(api_busy(self.state, "cam15"), [])
        for st in ("scheduled", "recording", "running", "queued", "downloading"):
            self.job("cam15", "b2.json", status=st)
            r = cl.post("/firmware/cam15/update", json={"confirm": True, "board": NT17})
            self.assertEqual(r.status_code, 409, st)
            self.assertIn("HQ job b2.json is %s" % st, r.json()["detail"])
        self.assertEqual(c.prepare_calls, 0)

    def test_busy_booking_window_within_30_min(self):
        import api
        c = self.cam(NT17)
        self.client(c)
        amman = time.gmtime(time.time() + fw.AMMAN_OFFSET_S + 20 * 60)        # booking starts in 20 min
        start = time.strftime("%Y-%m-%d %H:%M:%S", amman)
        end = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(time.time() + fw.AMMAN_OFFSET_S + 80 * 60))
        self.job("cam15", "c3.json", status="done", requested={"start": start, "end": end})
        self.assertTrue(any("booked window" in w for w in api.busy_reasons("cam15", self.state, self.state, self.state)))
        far = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(time.time() + fw.AMMAN_OFFSET_S + 3 * 3600))
        far2 = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(time.time() + fw.AMMAN_OFFSET_S + 4 * 3600))
        self.job("cam15", "c3.json", status="done", requested={"start": far, "end": far2})
        self.assertEqual(api.busy_reasons("cam15", self.state, self.state, self.state), [])

    def test_stale_running_state_reads_as_lost(self):
        import fwjob
        c = self.cam(NT17)
        cl = self.client(c)
        fwjob.write_state(os.path.join(self.state, "cam15.json"), {"camera": "cam15", "state": "running", "log": []})
        j = cl.get("/firmware/cam15/update").json()
        self.assertEqual(j["state"], "lost")
        self.assertIn("UNKNOWN", j["error"])

    def test_protected_cameras_refused_without_network(self):
        from fastapi import FastAPI
        import api
        app = FastAPI()
        state = tempfile.mkdtemp(dir=self.tmp)
        app.include_router(api.make_router(manifest_path=self.mpath, state_dir=state, lock_dir=state, reocam=state,
                                           jobs_dir=state, spawn=lambda c, a: self.fail("spawned"),
                                           unit_active=lambda c: False))
        cl = TestClient(app)
        for cam, board in (("cam1", NT15), ("cam3", NT17), ("cam2", NT15)):
            r = cl.post("/firmware/%s/update" % cam, json={"confirm": True, "board": board})
            self.assertEqual(r.status_code, 409, cam)
            self.assertIn(cam, r.json()["detail"])


def api_busy(state, cam):
    import api
    return api.busy_reasons(cam, state, state, state)


if __name__ == "__main__":
    unittest.main(verbosity=2)
