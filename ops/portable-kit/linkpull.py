"""linkpull.py - SD-card pulls from cameras on a Replay link (2026-12-04, Replay Cameras v2).

Imported by sdpull_cli_job.py and scheduled_pull.py (both in /opt/replay). Replay's own cameras (cam1-cam3) never
come through here: link_info() returns None for them and for every camera that is not a Replay-link kit camera, and
the callers then run exactly as before.

A Replay-link camera runs Replay's firmware and dials vps1 itself as user camtun, opening reverse forwards on
127.0.0.1, base = 20000 + 100*N: +9 Baichuan (reolink-cli), +22 the camera's root shell, +54 RTSP, +80 HTTP, +90 agent.

Two ways to get one recording off its SD card, in this order:
  1. reolink-cli `vod download <name>` through its alias camN (control.py only routes a kit camera here once the
     alias points at 127.0.0.1:<base+9>).
  2. Firmware 4989 (the cam3 lineage new cameras get) refuses that ("device rejected command 13 (400)"). Then the
     finished file is read straight off the card over the camera's shell (`recfile`, the same fixed read-only op the
     Replay Cameras app uses, cam-firmware/docs/cam3-4989-refuses-reolink-cli-recording-download-command-13-...):
        /mnt/sda/Mp4Record/<YYYY-MM-DD>/Rec{M,S}0?_<YYYYMMDD>_<HHMMSS>_<HHMMSS>_*.mp4
     The in-progress file has _000000_ in its name and is never read. A `vod search` name is "01" + YYYYMMDD +
     HHMMSS in camera (Amman) time, the same digits as the file name. Only those digits and M/S reach the shell.
     Once the CLI has refused, the rest of the job goes straight to the shell (no 3 x 4 s of refusals per segment).

downscale(): Bunny Stream rejects 7680x2160 (status 5). A link camera recording in 8K mode is made 3840x1080
(<= 3840 wide, 32:9 kept) on vps1's CPU before upload: niced, thread-capped, system ffmpeg 6.1.1, output checked
against the source's duration.
"""
import json
import os
import re
import subprocess
import threading
import time

KITS_FILE = os.environ.get("LINKPULL_KITS_FILE", "/etc/replay/kits.json")
CAMTUN_KEYS = os.environ.get("LINKPULL_CAMTUN_KEYS", "/var/lib/camtun/.ssh/authorized_keys")
CAM_KEY = os.environ.get("LINKPULL_CAM_KEY", "/root/.ssh/cam_access")
LINK_BASE = int(os.environ.get("LINKPULL_LINK_BASE", "20000"))
PRODUCTION = {"cam1", "cam2", "cam3"}
FFMPEG = os.environ.get("LINKPULL_FFMPEG", "/usr/bin/ffmpeg")       # 6.1.1: /opt/ffmpeg7 is for muxing only
FFPROBE = os.environ.get("LINKPULL_FFPROBE", "/usr/bin/ffprobe")
SSH = os.environ.get("LINKPULL_SSH", "ssh")
MAX_WIDTH = 3840
SCALE_THREADS = int(os.environ.get("LINKPULL_SCALE_THREADS", "4"))
SCALE_CODEC = os.environ.get("LINKPULL_SCALE_CODEC", "libx264")      # see README: measured on vps1, x265 too slow
SCALE_CRF = os.environ.get("LINKPULL_SCALE_CRF", "20")
SCALE_PRESET = os.environ.get("LINKPULL_SCALE_PRESET", "veryfast")
SCALE_NICE = os.environ.get("LINKPULL_SCALE_NICE", "15")
SCALE_LOCK = os.environ.get("LINKPULL_SCALE_LOCK", "/run/lock/replay-linkscale.lock")   # one scaling per host
SCALE_POLL = float(os.environ.get("LINKPULL_SCALE_POLL", "15"))
SCALE_WAIT_H = float(os.environ.get("LINKPULL_SCALE_WAIT_HOURS", "24"))
SCALE_TIMEOUT_FACTOR = float(os.environ.get("LINKPULL_SCALE_TIMEOUT_FACTOR", "5"))

_NAME = re.compile(r"^01(\d{8})(\d{6})$")
_refused = threading.Event()        # this process saw the camera refuse `vod download`


def _short(cam):
    return str(cam).strip().replace("camera", "cam")


def kit_entry(cam):
    short = _short(cam)
    try:
        kits = json.load(open(KITS_FILE))
    except (OSError, ValueError):
        return {}
    return kits.get(short) or kits.get(short.replace("cam", "camera", 1)) or {}


def has_link_key(short):
    """setup_camtun_vps1.sh authorised this camera's key (the line ends with ' camN'), as control.py checks."""
    try:
        return any(line.rstrip().endswith(" " + short) for line in open(CAMTUN_KEYS))
    except OSError:
        return False


def link_info(cam):
    """{"n", "ssh", "baichuan", ...} for a Replay-link kit camera, else None (cam1-cam3: always None)."""
    short = _short(cam)
    m = re.fullmatch(r"cam(\d{1,3})", short)
    if not m or short in PRODUCTION:
        return None
    e = kit_entry(short)
    if e.get("via") != "link":
        return None
    try:
        n = int(e.get("link"))
    except (TypeError, ValueError):
        return None
    if n != int(m.group(1)) or not has_link_key(short):
        return None
    b = LINK_BASE + 100 * n
    return {"cam": short, "n": n, "baichuan": b + 9, "ssh": b + 22, "rtsp": b + 54, "http": b + 80, "agent": b + 90}


def refused(err):
    """True when the error text is the firmware refusing the download (not a network hiccup)."""
    s = str(err).lower()
    return "command 13" in s or "rejected command" in s


def recfile_script(name, stream):
    """The camera-side shell for one finished recording, or None if the name is not a vod-search name."""
    m = _NAME.fullmatch(str(name))
    if not m or stream not in ("main", "sub"):
        return None
    s = "S" if stream == "sub" else "M"
    ymd, hms = m.group(1), m.group(2)
    return ("f=$(ls /mnt/sda/Mp4Record/*/Rec%s0?_%s_%s_*.mp4 2>/dev/null | grep -v '_000000_' | head -1); "
            "[ -n \"$f\" ] && cat \"$f\"" % (s, ymd, hms))


def shell_fetch(link, name, dst, stream="main", timeout=1800):
    """Read one finished recording off the card into dst. Raises RuntimeError. Returns the byte count."""
    script = recfile_script(name, stream)
    if not script:
        raise RuntimeError("not a recording name: %r" % (name,))
    cmd = [SSH, "-n", "-i", CAM_KEY, "-p", str(link["ssh"]),
           "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null",
           "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15",
           "-o", "ServerAliveCountMax=4", "root@127.0.0.1", script]
    with open(dst, "wb") as out:
        try:
            p = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.PIPE, timeout=timeout)
        except subprocess.TimeoutExpired:
            raise RuntimeError("shell read timed out after %d s" % timeout)
    got = os.path.getsize(dst)
    if p.returncode != 0 or not got:
        err = " ".join(l for l in p.stderr.decode("utf-8", "replace").splitlines()
                       if l.strip() and "REPLAYDIAG" not in l and "Permanently added" not in l)
        raise RuntimeError("shell read failed (rc %d, %d bytes) %s" % (p.returncode, got, err[-160:]))
    with open(dst, "rb") as f:
        head = f.read(12)
    if head[4:8] != b"ftyp":
        raise RuntimeError("shell read returned something that is not an MP4")
    return got


def download(link, name, dst, stream, cli_download):
    """One recording into dst: reolink-cli (cli_download(), the caller's own call) unless this camera already refused
    it in this process, then the shell. Returns "cli" or "shell". Raises on failure."""
    if not _refused.is_set():
        try:
            cli_download()
            return "cli"
        except Exception as e:
            if not refused(e):
                raise
            _refused.set()
            try:
                os.remove(dst)
            except OSError:
                pass
    shell_fetch(link, name, dst, stream)
    return "shell"


# ------------------------------------------------------------------------------------------------ 8K -> <= 3840
def probe(path):
    """(width, height, codec, duration seconds) of the first video stream; (0, 0, None, 0.0) if unreadable."""
    try:
        r = subprocess.run(["timeout", "60", FFPROBE, "-v", "error", "-select_streams", "v:0",
                            "-show_entries", "stream=width,height,codec_name:format=duration", "-of", "json", path],
                           capture_output=True)
        d = json.loads(r.stdout.decode("utf-8", "replace") or "{}")
        s = (d.get("streams") or [{}])[0]
        return int(s.get("width") or 0), int(s.get("height") or 0), s.get("codec_name"), \
            float((d.get("format") or {}).get("duration") or 0.0)
    except Exception:
        return 0, 0, None, 0.0


def needs_scale(width):
    return width > MAX_WIDTH


def geometry_ok(geom):
    """A link camera's assembled file Bunny will take: "w,h" no wider than 4096 (4K mode or the scaled 8K)."""
    try:
        w, h = [int(x) for x in str(geom).split(",")[:2]]
    except ValueError:
        return False
    return 0 < w <= 4096 and 0 < h <= 2160


def scale_cmd(src, dst, threads=None, codec=None):
    threads = int(threads or SCALE_THREADS)
    codec = codec or SCALE_CODEC
    v = ["-c:v", codec, "-preset", SCALE_PRESET, "-crf", SCALE_CRF, "-pix_fmt", "yuv420p"]
    if codec == "libx265":
        v += ["-x265-params", "pools=%d:frame-threads=2:log-level=error" % threads, "-tag:v", "hvc1"]
    else:
        v += ["-threads", str(threads)]
    return ["nice", "-n", str(SCALE_NICE), FFMPEG, "-nostdin", "-y", "-v", "error", "-threads", str(threads),
            "-i", src, "-map", "0:v:0", "-map", "0:a?",
            "-vf", "scale='min(%d,iw)':-2:flags=lanczos" % MAX_WIDTH, *v,
            "-c:a", "copy", "-movflags", "+faststart", dst]


def scale_timeout(src_seconds):
    """How long one scaling may run: measured 0.56x real time on a busy vps1 (README), so 5x the footage leaves room
    for a slower day; never under 6 h. A 3-hour game gets 15 h."""
    return max(6 * 3600.0, SCALE_TIMEOUT_FACTOR * float(src_seconds or 0))


def _scale_lock(on_wait=None):
    """Take the host-wide scaling lock (one 8K scaling at a time on vps1: each takes ~3 cores for hours). Waits,
    calling on_wait(seconds waited) every SCALE_POLL s and on_wait(-1) once it has the lock after waiting;
    RuntimeError after SCALE_WAIT_H. Returns the open lock file."""
    import fcntl
    os.makedirs(os.path.dirname(SCALE_LOCK), exist_ok=True)
    lk = open(SCALE_LOCK, "a")
    t0, told = time.time(), False
    while True:
        try:
            fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if on_wait and told:
                try:
                    on_wait(-1)     # waited, and now it is our turn
                except Exception:
                    pass
            return lk
        except BlockingIOError:
            waited = time.time() - t0
            if waited > SCALE_WAIT_H * 3600:
                lk.close()
                raise RuntimeError("waited %.0f h for another game's scaling to finish" % (waited / 3600))
            if on_wait:
                told = True
                try:
                    on_wait(waited)
                except Exception:
                    pass
            time.sleep(SCALE_POLL)


def downscale(src, dst, threads=None, codec=None, timeout=None, on_wait=None):
    """src (7680x2160) -> dst (3840x1080). Returns {seconds, waitedSec, srcSec, outSec, width, height, codec, bytes}.
    Only one scaling runs on the host at a time (others wait for the lock, on_wait tells their caller). Raises
    RuntimeError when ffmpeg fails, runs past scale_timeout(), or the output is not as long as the source."""
    w0, h0, _, d0 = probe(src)
    timeout = timeout or scale_timeout(d0)
    t_wait = time.time()
    lk = _scale_lock(on_wait)
    try:
        waited = time.time() - t_wait
        t = time.time()
        try:
            r = subprocess.run(scale_cmd(src, dst, threads, codec), capture_output=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            raise RuntimeError("scaling took longer than %d s" % timeout)
        took = time.time() - t
    finally:
        lk.close()                  # closing the file releases the lock
    if r.returncode != 0:
        raise RuntimeError("scaling failed: " + r.stderr.decode("utf-8", "replace")[-300:])
    w, h, c, d = probe(dst)
    if not w or w > MAX_WIDTH or (d0 > 0 and not (d0 * 0.99 - 1 <= d <= d0 * 1.01 + 1)):
        raise RuntimeError("scaled file is %dx%d, %.1f s; the source is %dx%d, %.1f s" % (w, h, d, w0, h0, d0))
    return {"seconds": round(took, 1), "waitedSec": round(waited, 1), "srcSec": round(d0, 2), "outSec": round(d, 2),
            "width": w, "height": h, "codec": c, "bytes": os.path.getsize(dst), "from": "%dx%d" % (w0, h0)}
