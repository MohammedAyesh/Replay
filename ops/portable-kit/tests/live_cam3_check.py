"""READ-ONLY live check of a Replay-link camera (cam3 on link 3), for pc2-vps1. Run on vps1:

    cd /tmp/pc2-vps1 && /opt/replay/venv/bin/python3 tests/live_cam3_check.py [--main N] [--bench]

Changes nothing on the camera or on vps1 outside /tmp/pc2-vps1/live (deleted at the end unless --keep):
  * reolink-cli info / storage status / raw 114 (UID) / vod search, over --host 127.0.0.1:<base+9>, password from
    /opt/replay/env CAM_PASS into an env var (never argv)
  * HTTP Login -> GetDevInfo / GetHddInfo / GetWifi / GetWifiSignal / Snap (sub and main) -> Logout (in a finally)
  * the MediaMTX relay's link<N>sub playlist, twice, 8 s apart: it must advance
  * `vod download` of ONE finished sub file through linkpull.download(): reolink-cli first, the shell on refusal
  * --main N: N consecutive finished MAIN files over the shell, joined, and (--bench) the 8K -> 3840 downscale timed
"""
import json
import os
import re
import resource
import shutil
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import linkpull  # noqa: E402

N = int(os.environ.get("LINK_N", "3"))
BASE = 20000 + 100 * N
LINK = {"cam": "cam%d" % N, "n": N, "baichuan": BASE + 9, "ssh": BASE + 22, "rtsp": BASE + 54, "http": BASE + 80}
OUT = "/tmp/pc2-vps1/live"
CLI = "/root/.local/bin/reolink-cli"
args = sys.argv[1:]
NMAIN = int(args[args.index("--main") + 1]) if "--main" in args else 0


def cam_pass():
    v = None
    for line in open("/opt/replay/env"):
        if line.startswith("CAM_PASS="):
            v = line.split("=", 1)[1].strip().strip('"').strip("'")
    return v


ENV = {**os.environ, "HOME": "/root", "REOLINK_PASSWORD": cam_pass()}


def cli(*a, timeout=120):
    p = subprocess.run([CLI, "--host", "127.0.0.1:%d" % LINK["baichuan"], "--user", "admin",
                        "--gateway-addr", "127.0.0.1:9100", *a], capture_output=True, timeout=timeout, env=ENV)
    out = p.stdout.decode("utf-8", "replace").strip()
    d = json.loads(out.splitlines()[-1]) if out else {"ok": False, "error": {"message": p.stderr.decode()[-200:]}}
    if not d.get("ok"):
        e = d.get("error") or {}
        raise RuntimeError("%s: %s" % (e.get("code"), e.get("message")))
    return d["data"]


def amman_today():
    return time.strftime("%Y-%m-%d", time.gmtime(time.time() + 10800))


def http_checks():
    H = "http://127.0.0.1:%d" % LINK["http"]

    def call(cmd, param, token=None, action=None):
        b = {"cmd": cmd, "param": param}
        if action is not None:
            b["action"] = action
        r = urllib.request.Request("%s/api.cgi?cmd=%s%s" % (H, cmd, "&token=" + token if token else ""),
                                   data=json.dumps([b]).encode(), headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(r, timeout=8) as f:
            return json.loads(f.read())[0]
    r = call("Login", {"User": {"Version": "0", "userName": "admin", "password": ENV["REOLINK_PASSWORD"]}})
    print("http login code", r.get("code"))
    tok = r["value"]["Token"]["name"]
    try:
        dev = call("GetDevInfo", {}, tok, 0)["value"]["DevInfo"]
        hdd = call("GetHddInfo", {}, tok, 0)["value"]["HddInfo"][0]
        sig = call("GetWifiSignal", {"channel": 0}, tok, 0).get("value")
        print("http firmVer", dev.get("firmVer"), "| hdd capacity MB", hdd.get("capacity"), "free MB", hdd.get("size"),
              "| wifiSignal", sig)
        for q, extra in (("sub", "&width=1536&height=432"), ("main", "")):
            u = "%s/cgi-bin/api.cgi?cmd=Snap&channel=0&rs=pc2%d&token=%s%s" % (H, int(time.time()), tok, extra)
            t = time.time()
            with urllib.request.urlopen(u, timeout=25) as f:
                data = f.read()
            p = os.path.join(OUT, "snap_%s.jpg" % q)
            open(p, "wb").write(data)
            wh = subprocess.run([linkpull.FFPROBE, "-v", "error", "-show_entries", "stream=width,height", "-of",
                                 "csv=p=0", p], capture_output=True, text=True).stdout.strip()
            print("snapshot %-4s %s %d bytes %s in %.1f s" % (q, f.headers.get("Content-Type"), len(data), wh, time.time() - t))
    finally:
        print("http logout code", call("Logout", {}, tok).get("code"))


def relay_check():
    B = "http://127.0.0.1:8898/link%dsub" % N
    m = urllib.request.urlopen(B + "/index.m3u8", timeout=40).read().decode()
    v = [l for l in m.splitlines() if l.startswith("video")][0]
    seqs = []
    for i in range(2):
        pl = urllib.request.urlopen(B + "/" + v, timeout=30).read().decode()
        segs = re.findall(r"_seg(\d+)\.mp4", pl)
        seqs.append(int(segs[-1]))
        if i == 0:
            time.sleep(8)
    print("relay link%dsub: %s, newest segment %d -> %d after 8 s: %s" % (
        N, re.search(r"RESOLUTION=\S+?,", m).group(0) if "RESOLUTION" in m else "?", seqs[0], seqs[1],
        "ADVANCING" if seqs[1] > seqs[0] else "STUCK"))


def finished(stream):
    d = cli("vod", "search", "--from", amman_today() + "T00:00:00", "--to", amman_today() + "T23:59:59",
            "--stream", stream, "--limit", "500", timeout=120)
    items = sorted(d.get("items", []), key=lambda x: x["startTime"])
    print("vod search %s: %d items, newest %s %s..%s" % (stream, len(items), items[-1]["name"], items[-1]["startTime"],
                                                          items[-1]["endTime"]))
    return items[:-1]          # the newest one is still being written


def ffprobe_summary(p):
    r = subprocess.run([linkpull.FFPROBE, "-v", "error", "-show_entries",
                        "stream=codec_name,width,height,r_frame_rate:format=duration,size", "-of", "json", p],
                       capture_output=True, text=True)
    d = json.loads(r.stdout)
    return {"streams": [{k: s.get(k) for k in ("codec_name", "width", "height", "r_frame_rate") if s.get(k)}
                        for s in d["streams"]], "duration": float(d["format"]["duration"]), "bytes": int(d["format"]["size"])}


def cpu_children():
    u = resource.getrusage(resource.RUSAGE_CHILDREN)
    return u.ru_utime + u.ru_stime


def cam1_gap_ok():
    """cam1 (link 1) is read only in its recording gaps, 12:00-16:00 and 02:00-08:00 Amman (another session owns it)."""
    h = time.gmtime(time.time() + 10800).tm_hour
    return 12 <= h < 16 or 2 <= h < 8


def main():
    if N == 1 and not cam1_gap_ok():
        sys.exit("cam1 is recording now (Amman %s): reads only 12:00-16:00 and 02:00-08:00 Amman"
                 % time.strftime("%H:%M", time.gmtime(time.time() + 10800)))
    if N == 1 and NMAIN:
        sys.exit("no main-file pulls from cam1")
    os.makedirs(OUT, exist_ok=True)
    if "--frame" in args:      # kit_api /kit/{cam}/frame against a real Bunny recording (read-only), then stop
        import kit_api
        kit_api._key = lambda: "k"
        guid = args[args.index("--frame") + 1]
        t = time.time()
        r = kit_api.kit_frame("cam10", video=guid, t=30.0, x_api_key="k")
        p = os.path.join(OUT, "frame.jpg")
        open(p, "wb").write(r.body)
        wh = subprocess.run([linkpull.FFPROBE, "-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0",
                             p], capture_output=True, text=True).stdout.strip()
        print("frame of %s at 30 s: %d bytes, %s, %.1f s, headers %s" % (guid, len(r.body), wh, time.time() - t,
                                                                          dict(r.headers)))
        shutil.rmtree(OUT, ignore_errors=True)
        return
    try:
        info = cli("info")
        print("cli info:", info.get("model"), info.get("firmware"), info.get("name"))
        st = cli("storage", "status")["items"][0]
        print("cli storage: total %.1f GB, free %.2f GB" % (st["totalGB"], st["remainGB"]))
        raw = json.dumps(cli("raw", "114"))
        print("cli raw 114 uid:", (re.search(r"<uid>([A-Z0-9]+)</uid>", raw) or [None, "?"])[1][:4] + "...")
        http_checks()
        relay_check()
        subs = finished("sub")
        seg = subs[-1]
        dst = os.path.join(OUT, seg["name"] + ".sub.mp4")
        t = time.time()

        def via_cli():
            cli("vod", "download", seg["name"], "-o", dst, "--stream", "sub", timeout=600)
        if "--no-shell" in args:
            via_cli()
            how = "cli"
        else:
            how = linkpull.download(LINK, seg["name"], dst, "sub", via_cli)
        took = time.time() - t
        s = ffprobe_summary(dst)
        print("sub file %s (search %s..%s, %d bytes listed) via %s: %d bytes in %.1f s (%.2f MB/s), ffprobe %s" % (
            seg["name"], seg["startTime"], seg["endTime"], seg["fileSize"], how, os.path.getsize(dst), took,
            os.path.getsize(dst) / 1e6 / took, json.dumps(s)))
        if NMAIN:
            mains = finished("main")[-NMAIN:]
            parts = []
            for it in mains:
                p = os.path.join(OUT, it["name"] + ".main.mp4")
                t = time.time()
                linkpull.shell_fetch(LINK, it["name"], p, "main")
                el = time.time() - t
                print("main %s %d bytes (listed %d) in %.1f s = %.2f MB/s" % (it["name"], os.path.getsize(p),
                                                                           it["fileSize"], el, os.path.getsize(p) / 1e6 / el))
                parts.append(p)
            lst = os.path.join(OUT, "list.txt")
            open(lst, "w").write("".join("file '%s'\n" % p for p in parts))
            joined = os.path.join(OUT, "joined.mp4")
            subprocess.run([linkpull.FFMPEG, "-nostdin", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", lst,
                            "-c", "copy", joined], check=True)
            for p in parts:
                os.remove(p)
            print("joined main:", json.dumps(ffprobe_summary(joined)))
            if "--bench" in args:
                for codec in [c for c in os.environ.get("BENCH_CODECS", "libx264,libx265").split(",") if c]:
                    out = os.path.join(OUT, "scaled_%s.mp4" % codec)
                    load0 = os.getloadavg()[0]
                    c0 = cpu_children()
                    r = linkpull.downscale(joined, out, codec=codec)
                    cpu = cpu_children() - c0
                    print("downscale %s: %s; cpu %.0f s (%.2f cores avg); %.2f x realtime; load1 before %.1f after %.1f"
                          % (codec, json.dumps(r), cpu, cpu / max(r["seconds"], 0.1), r["srcSec"] / r["seconds"],
                             load0, os.getloadavg()[0]))
                    print("  scaled:", json.dumps(ffprobe_summary(out)))
                    os.remove(out)
    finally:
        if "--keep" not in args:
            shutil.rmtree(OUT, ignore_errors=True)
            print("cleaned", OUT)


if __name__ == "__main__":
    main()
