"""READ-ONLY: kit_api.py's link-camera routes against a real camera on a Replay link and the real MediaMTX relay.

    cd /tmp/pc2-vps1 && LINK_N=3 /opt/replay/venv/bin/python3 tests/live_kitapi_link.py

The camera is presented to kit_api as a link kit camera through a TEMP kits.json (cam3 is one of Replay's own
cameras, so for this test only it is taken out of kit_api's DEFAULT_HOSTS in memory). Status, snapshot sub + main,
the live view (sub and main) through the relay, the file proxy. No camera setting, no kits.json, no alias changes.
"""
import json
import os
import re
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import kit_api as ka  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

N = int(os.environ.get("LINK_N", "3"))
if N == 1:
    h = time.gmtime(time.time() + 10800).tm_hour
    if not (12 <= h < 16 or 2 <= h < 8):
        sys.exit("cam1 is recording now: reads only 12:00-16:00 and 02:00-08:00 Amman")
cam = "cam%d" % N
d = tempfile.mkdtemp(dir="/tmp/pc2-vps1")
ka.KITS_FILE = os.path.join(d, "kits.json")
json.dump({cam: {"uid": "LIVECHECK", "user": "admin", "via": "link", "link": N}}, open(ka.KITS_FILE, "w"))
ka.DEFAULT_HOSTS = {k: v for k, v in ka.DEFAULT_HOSTS.items() if k != cam}
ka.DEFAULT_PASS_ENV = {}
ka._key = lambda: "k"
app = FastAPI()
app.include_router(ka.router)
c = TestClient(app)
H = {"x-api-key": "k"}
try:
    t = time.time()
    print("status", json.dumps(c.get("/kit/%s/status" % cam, headers=H).json()), "%.1f s" % (time.time() - t))
    for q in ("sub", "main"):
        t = time.time()
        r = c.get("/kit/%s/snapshot" % cam, params={"q": q}, headers=H)
        print("snapshot", q, r.status_code, r.headers.get("content-type"), len(r.content), "bytes", "%.1f s" % (time.time() - t))
    for s in ("sub", "main"):
        t = time.time()
        st = c.post("/kit/%s/preview" % cam, params={"stream": s}, headers=H).json()
        if st["state"] != "ready":
            time.sleep(5)
            st = c.get("/kit/%s/preview" % cam, params={"stream": s}, headers=H).json()
        print("preview", s, json.dumps(st), "%.1f s" % (time.time() - t))
        m = c.get("/kit/%s/preview/index.m3u8" % cam, params={"stream": s}, headers=H)
        uri = [l for l in m.text.splitlines() if l and not l.startswith("#")][0]
        print("  index.m3u8", m.status_code, m.headers["content-type"], "->", uri, "|",
              (re.search(r"CODECS=\"[^\"]+\",RESOLUTION=\S+?,", m.text) or [""])[0])
        name, qs = uri.split("?", 1)
        params = dict(p.split("=", 1) for p in qs.split("&"))
        segs = []
        for i in range(2):
            v = c.get("/kit/%s/preview/%s" % (cam, name), params=params, headers=H)
            segs.append(re.findall(r"([A-Za-z0-9_]+_seg(\d+)\.mp4)\?([^\s]+)", v.text)[-1])
            if i == 0:
                time.sleep(8)
        print("  media playlist newest segment %s -> %s after 8 s: %s" % (
            segs[0][1], segs[1][1], "ADVANCING" if int(segs[1][1]) > int(segs[0][1]) else "STUCK"))
        sp = dict(p.split("=", 1) for p in segs[1][2].split("&"))
        g = c.get("/kit/%s/preview/%s" % (cam, segs[1][0]), params=sp, headers=H)
        print("  segment", g.status_code, g.headers["content-type"], len(g.content), "bytes")
finally:
    os.remove(ka.KITS_FILE)
    os.rmdir(d)
