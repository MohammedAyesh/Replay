"""Tests for the 2026-12-04 fixes in control.py (RTMP start route, cancel marker), scheduled_pull.py and
scheduled_resume.py (a cancelled booking is never resumed or written over).

    cd <dir holding control.py, scheduled_pull.py, scheduled_resume.py> && \
        /opt/replay/venv/bin/python3 tests/test_vps1_pull_fixes.py -v

Every script runs as a copy whose /opt, /run, /var/log paths are rewritten into a temp dir (asserted), and
control.py's sibling routers (var_api, kit_api, ...) are stubs. No camera, no Bunny, no systemctl, no real job JSON;
the only processes started or killed are the test's own (python sleepers and a fake rtmp_relay.sh).
TEST_TMP (default /tmp) is where the temp dirs go.
"""
import importlib.util
import json
import logging
import os
import signal
import subprocess
import sys
import tempfile
import time
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PY = sys.executable
TMP = tempfile.mkdtemp(prefix="vps1-pull-fixes-", dir=os.environ.get("TEST_TMP", "/tmp"))
KEY = "testkey-123"
FORBIDDEN = ("/opt/replay/jobs", "/opt/reocam/rescue", "/opt/reocam/var-only", "/run/lock", "/var/log",
             "/opt/replay/rtmp", "/opt/replay/ftplive", "/root/.local", "/opt/replay/env",
             "/opt/replay/scheduled_pull.py", "/opt/replay/sdpull_cli_job.py", "/opt/replay/var_mode.py")


def sandbox_copy(name, sb, rewrite, check=FORBIDDEN):
    src = open(os.path.join(ROOT, name)).read()
    for a, b in rewrite:
        src = src.replace(a, b.format(sb=sb))
    for bad in check:
        assert bad not in src, "%s still names %s" % (name, bad)
    dst = os.path.join(sb, name)
    open(dst, "w").write(src)
    os.chmod(dst, 0o755)
    return dst


def new_sandbox():
    sb = tempfile.mkdtemp(dir=TMP)
    for d in ("jobs/hq/cam3", "rescue", "lock", "cache", "var-only", "rtmp", "ftplive", "analysis"):
        os.makedirs(os.path.join(sb, d))
    return sb


def dead_pid():
    p = subprocess.Popen(["true"])
    p.wait()
    return p.pid


def write_job(sb, cam, job, age=None, **d):
    p = os.path.join(sb, "jobs/hq", cam, job + ".json")
    os.makedirs(os.path.dirname(p), exist_ok=True)
    json.dump(dict({"jobId": job, "cam": cam}, **d), open(p, "w"))
    if age:
        t = time.time() - age
        os.utime(p, (t, t))
    return p


def read_job(sb, cam, job):
    return json.load(open(os.path.join(sb, "jobs/hq", cam, job + ".json")))


# ── scheduled_pull.py ────────────────────────────────────────────────────────────

class TestScheduledPullCancel(unittest.TestCase):
    REWRITE = [("/opt/replay/jobs/hq", "{sb}/jobs/hq"), ("/run/lock/", "{sb}/lock/"),
               ("/root/.local/bin/reolink-cli", "/bin/false"), ("/var/log/replay-", "{sb}/log-"),
               ("/opt/replay/sdpace", "{sb}/none"), ("/opt/replay/venv/bin/python3", PY),
               ("/opt/replay/sdpull_cli_job.py", "{sb}/none"), ("/opt/replay/var_mode.py", "{sb}/none")]

    def start(self, sb, job):
        # cam3: no VAR; a window a day ahead, so the copy only ever sits in its "scheduled" wait loop
        sandbox_copy("scheduled_pull.py", sb, self.REWRITE)
        amman = time.time() + 3 * 3600 + 86400
        s = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(amman))
        e = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(amman + 3600))
        env = dict(os.environ, SDPULL_CACHE=os.path.join(sb, "cache"), SCHED_POLL_SECONDS="1")
        p = subprocess.Popen([PY, os.path.join(sb, "scheduled_pull.py"), "cam3", s, e, "t", job], env=env,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        self.addCleanup(lambda: p.poll() is None and os.killpg(p.pid, signal.SIGKILL))
        return p

    def wait_status(self, sb, job, status, p, timeout=20):
        for _ in range(int(timeout / 0.1)):
            try:
                if read_job(sb, "cam3", job).get("status") == status:
                    return
            except (OSError, ValueError):
                pass
            self.assertIsNone(p.poll(), "scheduled_pull exited early")
            time.sleep(0.1)
        self.fail("job never reached %s" % status)

    def test_normal_booking_still_waits_and_writes(self):
        sb = new_sandbox()
        p = self.start(sb, "sp0")
        self.wait_status(sb, "sp0", "scheduled", p)
        first = read_job(sb, "cam3", "sp0")["updatedAt"]
        time.sleep(2.5)
        self.assertNotEqual(read_job(sb, "cam3", "sp0")["updatedAt"], first, "keeps flushing while it waits")
        os.kill(p.pid, signal.SIGTERM)
        p.wait(10)
        d = read_job(sb, "cam3", "sp0")
        self.assertEqual((d["status"], d["message"]), ("scheduled", "stopped"))

    def test_cancelled_json_is_not_resumed(self):
        sb = new_sandbox()
        write_job(sb, "cam3", "sp1", status="cancelled", phase="cancelled", message="cancelled before the match")
        p = self.start(sb, "sp1")
        p.wait(20)
        self.assertEqual(p.returncode, 0)
        self.assertEqual(read_job(sb, "cam3", "sp1")["status"], "cancelled")

    def test_never_writes_over_a_cancel(self):
        sb = new_sandbox()
        p = self.start(sb, "sp2")
        self.wait_status(sb, "sp2", "scheduled", p)
        # control.py's cancel: the marker first ...
        marker = os.path.join(sb, "jobs/hq/cam3/sp2.cancelling")
        open(marker, "w").write("x\n")
        before = open(os.path.join(sb, "jobs/hq/cam3/sp2.json")).read()
        time.sleep(2.5)
        self.assertEqual(open(os.path.join(sb, "jobs/hq/cam3/sp2.json")).read(), before, "flushed over the marker")
        # ... then the cancelled JSON, and the marker goes
        write_job(sb, "cam3", "sp2", status="cancelled", phase="cancelled")
        os.unlink(marker)
        time.sleep(2.5)
        self.assertEqual(read_job(sb, "cam3", "sp2")["status"], "cancelled")
        os.kill(p.pid, signal.SIGTERM)          # its SIGTERM handler flushes too
        p.wait(10)
        self.assertEqual(read_job(sb, "cam3", "sp2")["status"], "cancelled")

    def test_marker_alone_stops_a_relaunch(self):
        sb = new_sandbox()
        write_job(sb, "cam3", "sp3", status="scheduled", phase="scheduled")
        open(os.path.join(sb, "jobs/hq/cam3/sp3.cancelling"), "w").write("x\n")
        p = self.start(sb, "sp3")
        p.wait(20)
        self.assertEqual(p.returncode, 0)
        self.assertNotIn("pid", read_job(sb, "cam3", "sp3"))


# ── scheduled_resume.py ──────────────────────────────────────────────────────────

class TestScheduledResume(unittest.TestCase):
    def run_resume(self, sb):
        rec = os.path.join(sb, "launched.log")
        fake = os.path.join(sb, "fake_launch.py")
        open(fake, "w").write("#!%s\nimport sys\nopen(%r, 'a').write(' '.join(sys.argv[1:]) + '\\n')\n" % (PY, rec))
        os.chmod(fake, 0o755)
        rewrite = [("/opt/replay/jobs/hq", "{sb}/jobs/hq"), ("/var/log/replay-", "{sb}/log-"),
                   ("/opt/replay/scheduled_pull.py", fake), ("/opt/replay/venv/bin/python3", PY),
                   ("/opt/replay/sdpull_cli_job.py", fake)]
        script = sandbox_copy("scheduled_resume.py", sb, rewrite)
        r = subprocess.run([PY, script], capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        time.sleep(1.0)                       # the launches are detached
        return open(rec).read().split("\n") if os.path.exists(rec) else []

    def test_cancelling_jobs_are_not_relaunched(self):
        sb = new_sandbox()
        req = {"start": "2026-12-04 18:00:00", "end": "2026-12-04 19:00:00"}
        dead = dead_pid()
        write_job(sb, "cam3", "r_sched", age=600, status="scheduled", pid=dead, requested=req)
        write_job(sb, "cam3", "r_rec_mark", age=600, status="recording", pid=dead, requested=req)
        open(os.path.join(sb, "jobs/hq/cam3/r_rec_mark.cancelling"), "w").write("x\n")
        write_job(sb, "cam3", "r_cancelling", age=600, status="cancelling", pid=dead, requested=req)
        write_job(sb, "cam3", "r_cancelled", age=600, status="cancelled", pid=dead, requested=req)
        write_job(sb, "cam3", "r_cli", age=600, status="running", source="cli", pid=dead, requested=req)
        write_job(sb, "cam3", "r_cli_mark", age=600, status="running", source="cli", pid=dead, requested=req)
        open(os.path.join(sb, "jobs/hq/cam3/r_cli_mark.cancelling"), "w").write("x\n")
        launched = " ".join(self.run_resume(sb))
        self.assertIn("r_sched", launched)              # unchanged: a dead booking is relaunched
        self.assertIn("r_cli", launched.replace("r_cli_mark", ""))
        for job in ("r_rec_mark", "r_cancelling", "r_cancelled", "r_cli_mark"):
            self.assertNotIn(job, launched)
        self.assertEqual(read_job(sb, "cam3", "r_cli_mark").get("relaunches"), None)


# ── control.py ───────────────────────────────────────────────────────────────────

STUBS = ("var_api", "clip_export_api", "analysis_quote_api", "gapstore_api", "kit_api", "onboard_api")
FAKE_RELAY = """#!/bin/bash
# fake rtmp_relay.sh: record what it was given, then stay alive like ffmpeg would
printf '%s\\n' "$#" "$@" > "{sb}/relay.args"
env > "{sb}/relay.env"
exec sleep 30
"""


def load_control(sb):
    rewrite = [("/opt/replay/env", "{sb}/env"), ("/opt/replay/jobs/hq", "{sb}/jobs/hq"),
               ("/opt/reocam/rescue", "{sb}/rescue"), ("/opt/reocam/var-only", "{sb}/var-only"),
               ("/opt/replay/rtmp", "{sb}/rtmp"), ("/var/log/replay-", "{sb}/log-"),
               ("/opt/replay/ftplive", "{sb}/ftplive"), ("/opt/replay/var_mode.py", "{sb}/none")]
    open(os.path.join(sb, "env"), "w").write("CONTROL_KEY=%s\n" % KEY)
    path = sandbox_copy("control.py", sb, rewrite, check=())
    from fastapi import APIRouter
    saved = {n: sys.modules.get(n) for n in STUBS}
    try:
        for n in STUBS:
            m = types.ModuleType(n)
            m.router = APIRouter()
            sys.modules[n] = m
        spec = importlib.util.spec_from_file_location("control_under_test_%d" % id(sb), path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    finally:
        for n, m in saved.items():
            if m is None:
                sys.modules.pop(n, None)
            else:
                sys.modules[n] = m
    return mod


class TestControl(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        cls.sb = new_sandbox()
        cls.c = load_control(cls.sb)
        cls.cl = TestClient(cls.c.app)
        relay = os.path.join(cls.sb, "ftplive/rtmp_relay.sh")
        open(relay, "w").write(FAKE_RELAY.replace("{sb}", cls.sb))
        os.chmod(relay, 0o755)

    def setUp(self):
        # restreaming is off unless RTMP_RESTREAM_ENABLED=1 (2026-12-04); these tests run with it on
        p = mock.patch.dict(os.environ, {"RTMP_RESTREAM_ENABLED": "1"})
        p.start()
        self.addCleanup(p.stop)
        try:
            os.unlink(os.path.join(self.sb, "relay.args"))
        except OSError:
            pass

    def tearDown(self):
        self.cl.post("/live/rtmp/stop/cam1", headers={"x-api-key": KEY})

    def relay_args(self):
        lines = open(os.path.join(self.sb, "relay.args")).read().split("\n")
        n = int(lines[0])
        return lines[1:1 + n]

    def test_rtmp_start_is_off_unless_enabled(self):
        h = {"x-api-key": KEY}
        body = {"rtmp_url": "rtmp://a.example/live", "stream_key": "SECRET-off"}
        for flag in (None, "", "0", "true"):
            env = dict(os.environ)
            env.pop("RTMP_RESTREAM_ENABLED", None)
            if flag is not None:
                env["RTMP_RESTREAM_ENABLED"] = flag
            with mock.patch.dict(os.environ, env, clear=True):
                r = self.cl.post("/live/rtmp/start/cam1", headers=h, json=body)
                self.assertEqual(r.status_code, 409, flag)
                self.assertEqual(r.json(), {"detail": "Streaming to YouTube or Facebook isn't available yet."})
                self.assertEqual(self.cl.post("/live/rtmp/start/cam1", json=body).status_code, 401)
                self.assertEqual(self.cl.get("/live/rtmp/status/cam1", headers=h).json()["running"], False)
        self.assertFalse(os.path.exists(os.path.join(self.sb, "relay.args")), "no relay was started")
        self.assertFalse(os.path.exists(os.path.join(self.sb, "rtmp/cam1.pid")))

    def test_rtmp_stop_still_kills_a_relay_when_disabled(self):
        h = {"x-api-key": KEY}
        r = self.cl.post("/live/rtmp/start/cam1", headers=h, json={"rtmp_url": "rtmp://a/l", "stream_key": "k"})
        self.assertEqual(r.json()["state"], "running", r.text)
        pid = int(open(os.path.join(self.sb, "rtmp/cam1.pid")).read())
        with mock.patch.dict(os.environ, {"RTMP_RESTREAM_ENABLED": "0"}):
            self.assertTrue(self.cl.get("/live/rtmp/status/cam1", headers=h).json()["running"])
            self.assertEqual(self.cl.post("/live/rtmp/stop/cam1", headers=h).json()["state"], "off")
        for _ in range(50):
            try:
                os.kill(pid, 0)
                if open("/proc/%d/stat" % pid).read().split(") ")[1].startswith("Z"):
                    break
            except (ProcessLookupError, OSError):
                break
            time.sleep(0.1)
        else:
            self.fail("the relay is still running after stop")

    def test_rtmp_start_route_is_rtmp_start_and_authenticated(self):
        routes = {(r.path, tuple(sorted(r.methods))): r.endpoint.__name__ for r in self.c.app.routes
                  if hasattr(r, "methods")}
        self.assertEqual(routes[("/live/rtmp/start/{cam}", ("POST",))], "rtmp_start")
        self.assertNotIn("_pan_live_edge_time", routes.values())
        self.assertEqual(self.cl.post("/live/rtmp/start/cam1", json={"rtmp_url": "rtmp://a/live",
                                                                     "stream_key": "k"}).status_code, 401)

    def test_rtmp_start_key_in_body(self):
        r = self.cl.post("/live/rtmp/start/cam1", headers={"x-api-key": KEY},
                         json={"rtmp_url": "rtmp://a.example/live2/", "stream_key": "SECRET-body"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["state"], "running", r.json())
        self.assertNotIn("SECRET-body", r.text)
        self.assertNotIn("SECRET-body", open(os.path.join(self.sb, "rtmp/cam1.json")).read())
        args = self.relay_args()
        self.assertEqual(args[0], "cam1")
        self.assertEqual(args[2:4], ["rtmp://a.example/live2", "SECRET-body"])   # rtmp_relay.sh takes argv only
        self.assertEqual(self.cl.post("/live/rtmp/start/cam1", headers={"x-api-key": KEY},
                                      json={"rtmp_url": "rtmp://a/live", "stream_key": "x"}).status_code, 409)

    def test_rtmp_start_query_still_works(self):
        r = self.cl.post("/live/rtmp/start/cam1", headers={"x-api-key": KEY},
                         params={"rtmp_url": "rtmp://b.example/app", "stream_key": "SECRET-query"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.relay_args()[2:4], ["rtmp://b.example/app", "SECRET-query"])

    def test_rtmp_start_needs_url_and_key(self):
        h = {"x-api-key": KEY}
        self.assertEqual(self.cl.post("/live/rtmp/start/cam1", headers=h).status_code, 422)
        self.assertEqual(self.cl.post("/live/rtmp/start/cam1", headers=h, json={"rtmp_url": "rtmp://a/l"}).status_code, 422)
        self.assertEqual(self.cl.post("/live/rtmp/start/camX", headers=h,
                                      json={"rtmp_url": "rtmp://a/l", "stream_key": "k"}).status_code, 404)

    def test_access_log_redacts_stream_key(self):
        rec = logging.LogRecord("uvicorn.access", logging.INFO, __file__, 1, '%s - "%s %s HTTP/%s" %d',
                                ("127.0.0.1:5000", "POST",
                                 "/live/rtmp/start/cam1?rtmp_url=rtmp%3A%2F%2Fa%2Flive&stream_key=SECRET-q&x=1",
                                 "1.1", 200), None)
        self.assertTrue(logging.getLogger("uvicorn.access").filter(rec))
        msg = rec.getMessage()
        self.assertNotIn("SECRET-q", msg)
        self.assertIn("stream_key=REDACTED&x=1", msg)
        self.assertIn("rtmp_url=rtmp%3A%2F%2Fa%2Flive", msg)

    def test_cancel_marks_before_killing_and_clears_after(self):
        job = "c%011d" % (os.getpid() % 10 ** 11)
        path = write_job(self.sb, "cam3", job, status="scheduled", phase="scheduled", videoId=None,
                         requested={"start": "2026-12-05 18:00:00", "end": "2026-12-05 19:00:00"})
        marker = path[:-5] + ".cancelling"
        sleeper = subprocess.Popen([PY, "-c", "import time; time.sleep(60)", "scheduled_pull.py", job],
                                   start_new_session=True)
        self.addCleanup(lambda: sleeper.poll() is None and sleeper.kill())
        time.sleep(0.3)
        seen = []
        real_killpg = os.killpg
        own_group = os.getpgid(sleeper.pid)

        def killpg(g, s):
            seen.append(os.path.exists(marker))
            if g == own_group:              # only ever the test's own sleeper
                real_killpg(g, s)

        with mock.patch.object(os, "killpg", killpg):
            r = self.cl.delete("/record-hq/cam3/%s" % job, headers={"x-api-key": KEY})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(seen, "the job's process was found and killed")
        self.assertTrue(all(seen), "the marker exists before anything is killed")
        sleeper.wait(10)
        self.assertEqual(read_job(self.sb, "cam3", job)["status"], "cancelled")
        self.assertFalse(os.path.exists(marker), "the marker goes once the JSON says cancelled")
        # delivered / already cancelled: unchanged answers, no marker
        write_job(self.sb, "cam3", job + "d", status="done")
        self.assertEqual(self.cl.delete("/record-hq/cam3/%sd" % job, headers={"x-api-key": KEY}).status_code, 409)
        self.assertEqual(self.cl.delete("/record-hq/cam3/%s" % job, headers={"x-api-key": KEY}).json()["status"],
                         "cancelled")
        self.assertFalse(os.path.exists(marker))

    def test_cancel_always_ends_cancelled_when_cleanup_fails(self):
        # VAR was on (its marker exists) and var_mode.py stop times out; the Bunny delete cannot run either
        # (the sandbox env has no BUNNY_STREAM_LIB). The job must still end "cancelled", without the marker.
        job = "f%011d" % (os.getpid() % 10 ** 11)
        path = write_job(self.sb, "cam3", job, status="recording", phase="recording", videoId="vid-123",
                         requested={"start": "2026-12-05 18:00:00", "end": "2026-12-05 19:00:00"})
        open(os.path.join(self.sb, "var-only", "cam3.%s" % job), "w").write(job)
        real_run = subprocess.run

        def run(argv, *a, **kw):
            if argv and str(argv[0]).endswith("none") and "stop" in argv:     # the rewritten var_mode.py
                raise subprocess.TimeoutExpired(argv, 180)
            return real_run(argv, *a, **kw)

        with mock.patch.object(subprocess, "run", run):
            r = self.cl.delete("/record-hq/cam3/%s" % job, headers={"x-api-key": KEY})
        self.assertEqual(r.status_code, 200, r.text)            # the app reads non-2xx as "couldn't cancel"
        self.assertEqual(r.json()["status"], "cancelled")
        probs = " | ".join(r.json()["cancelProblems"])
        self.assertIn("VAR stop failed", probs)
        self.assertIn("Bunny delete", probs)
        d = read_job(self.sb, "cam3", job)
        self.assertEqual((d["status"], d["phase"]), ("cancelled", "cancelled"))
        self.assertEqual(len(d["cancelProblems"]), 2, d)
        self.assertFalse(os.path.exists(path[:-5] + ".cancelling"))
        # asking again answers with the cancelled job
        self.assertEqual(self.cl.delete("/record-hq/cam3/%s" % job, headers={"x-api-key": KEY}).json()["status"],
                         "cancelled")

    def test_cancel_that_cannot_write_the_json_is_a_5xx_and_keeps_the_marker(self):
        from fastapi.testclient import TestClient
        job = "w%011d" % (os.getpid() % 10 ** 11)
        path = write_job(self.sb, "cam3", job, status="scheduled", phase="scheduled", videoId=None,
                         requested={"start": "2026-12-05 18:00:00", "end": "2026-12-05 19:00:00"})
        real_replace = os.replace

        def replace(src, dst):
            if dst == path:
                raise OSError(28, "No space left on device")
            return real_replace(src, dst)

        cl = TestClient(self.c.app, raise_server_exceptions=False)
        with mock.patch.object(os, "replace", replace):
            r = cl.delete("/record-hq/cam3/%s" % job, headers={"x-api-key": KEY})
        self.assertEqual(r.status_code, 500)
        self.assertEqual(read_job(self.sb, "cam3", job)["status"], "scheduled")
        self.assertTrue(os.path.exists(path[:-5] + ".cancelling"), "not cancelled: the marker keeps it from resuming")
        r = cl.delete("/record-hq/cam3/%s" % job, headers={"x-api-key": KEY})     # asking again completes it
        self.assertEqual((r.status_code, r.json()["status"]), (200, "cancelled"))
        self.assertFalse(os.path.exists(path[:-5] + ".cancelling"))


if __name__ == "__main__":
    unittest.main(warnings="ignore")
