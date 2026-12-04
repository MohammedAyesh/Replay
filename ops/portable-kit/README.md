# Portable kits on vps1

Three pieces, installed together by `install.sh` (it changes vps1: run only with Mohammed's go-ahead):

- `kit_api.py`: mounted into `control.py`. `GET /kit/<cam>/status`, `GET /kit/<cam>/snapshot`
  (the Check the view picture), `POST /kit/<cam>/wifi` (Reolink SetWifi, read-modify-write).
  Kit camera addresses come from `/etc/replay/kits.json`; cam1–cam3 keep 192.168.66.x.
- `kit_autocal_worker.py`: cron `*/10`. Asks the app for set-ups whose footage and analysis are
  in (`/api/worker/kit-setups/pending`), runs `autocal_session.py` with the mast height that was
  typed at set-up (and never the saved pitch size, so the app's 3% check means something), and
  posts the result back. Uses `REPLAY_API_BASE` and `ANALYSIS_WORKER_KEY` from
  `/etc/replay/gpu-worker.env`.
- `/etc/replay/kits.json`: created empty.

Until this is installed the app still works: the preview says it isn't switched on, the online
check says it can't check from here, and set-ups wait in "Measuring".

A kit's recordings are always queued for analysis (lib/liveAnalysis.ts, `isKitField`), whatever
"Analyse bookings during the match" says: autocal needs the player boxes, and the stats are the point.

## Low-quality live preview (2026-11-18)

`kit_preview.py` + `replay-kitpreview@.service` + preview routes in `kit_api.py`; install with `install_preview.sh`.
The app's "Watch live (low quality)" buttons (view check, recording screen, console camera cards) call
`POST /api/kits/:kitId/preview` → vps1 `POST /kit/<cam>/preview`, then play `/api/kits/:kitId/preview/index.m3u8`.

- vps1 connects straight to the camera when TCP 9000 answers over WireGuard ("direct"), else through Reolink's
  P2P relay by UID ("cloud", ~0.3–0.5 Mbps: the 1536×432 H.264 sub stream only). `"via": "cloud"` in kits.json forces cloud.
- UID: `kits.json` `{"cam4": {"uid": "..."}}`, else read from the camera's `GetP2p` once and cached in
  `/var/lib/replay-kitpreview/uids.json`. A kit that has never been on our network needs its UID typed into kits.json.
- neolink runs from the Docker image `quantumentangledandy/neolink:latest` (bundles GStreamer) as uid 65534 on
  RTSP 127.0.0.1:186NN; ffmpeg copies the sub stream to HLS in `/run/replay-kitpreview/<cam>/hls`.
- Stops 60 s after the last request, at 30 min, or when the stream drops. Log: `/var/log/replay-kitpreview.log`.
- Measured on cam1: direct ready in ~30 s; cloud ready in 33 s, 72 s of video per 60 s watched, 0.28 Mbps.

## Connecting a new camera from the app (2026-11-18)

Owners and managers: Console → Cameras → Add camera. They first set the camera up in the Reolink app
(password, WiFi), then type a name, the camera's Reolink ID (UID) and its password. The app gives it the next
free `cameraN` (10 and up; 1–9 stay Replay's own) and calls vps1 `POST /kit/cameraN/register`, which writes
`kits.json` `{uid, user, via: "cloud", passFile}` and the password to `/etc/replay/kitpass/camN.json` (0600). The
password is never stored in the app's database. The dialog then opens the live preview as the check; "ID & password"
on the camera card re-registers. Replay's own cameras (cam1–cam3) can't be registered over. A refused password stops
the preview at once (Reolink locks logins after repeated failures). Cloud-only cameras have no snapshot, WiFi change
or SD pull: status reports `reason: "cloud"`.

## Full quality for connected cameras: router or FTP (2026-11-18) — RETIRED, never deployed

> 2026-12-04: superseded by the Replay link (below). Rule (Mohammed): a new camera is never reached through a router
> or FTP. `kitnet.py`, `kitftp.py`, `ftp_window_job.py`, `install_fullquality.sh`, `control.py.vps1` and
> `sdpull_cli_job.py.vps1` were never installed on vps1 (none of them is in /opt/replay) and must not be. The live
> copies of the pull scripts are in `ops/vps1-pull/`.

On each connected camera's card (camera10+), owners and managers get **Full quality → Set up**:

- **Connect a router** (`kitnet.py`, `POST|DELETE /kit/camN/router`): a WireGuard peer per kit. Kit n gets tunnel
  10.99.0.(128+n) and LAN 10.199.n.0/24; the user uploads the one-time .conf in their GL.iNet router, turns on
  "Allow remote access to LAN" and sets the router's LAN address to 10.199.n.1. `replay-kitnet.timer` (2 min) re-adds
  peers after a wg0 restart, finds the camera behind the router (UID over HTTP, else the only host on TCP 9000), adds
  the reolink-cli alias `camN` and sets kits.json `pull: "cli"`: bookings then pull the card like cam1.
  Security: private key never stored on vps1; client routes only 10.99.0.1; chain REPLAY-KITNET (top of INPUT) lets a
  kit only answer connections vps1 opened; REPLAY-KITNET-FWD keeps kits off each other and Jordan Galaxy. Peers live in
  /etc/replay/kitnet/, never wg0.conf.
- **Send clips by FTP** (`kitftp.py`, `POST|DELETE /kit/camN/ftp`): user `reoftp_camN`, 24-char password shown once,
  `/etc/vsftpd_user_conf/reoftp_camN` forces TLS for logins and data, live-hold marker keeps clips out of the public
  hourly archive. Bookings (`pull: "ftp"`) run `ftp_window_job.py`, which reserves the window's clips, hard-links them and
  hands over to `sdpull_cli_job.py` with `SDPULL_FILES` (files mode skips the camera search; trim/assemble/8K/upload
  unchanged). Storage cap per camera: 8 GB / 24 h (`KITFTP_MAX_GB`, `KITFTP_MAX_HOURS`); under 12 GB free disk the
  oldest unreserved kit clips go first.
- Install: `install_fullquality.sh` (checks control.py / sdpull_cli_job.py are the expected versions first; vsftpd
  config rolls back by itself if vsftpd won't start). `control.py.vps1` / `sdpull_cli_job.py.vps1` are the edited copies.
- `GET /kit/camN/link`: what the app shows (router connected / camera found / last FTP clip).

## Replay Cameras v2: cameras on a Replay link (2026-12-04)

Contract: `docs/portable-cameras/CONTRACT-2026-12-04.md` section 4. A camera flashed with Replay's firmware dials vps1
itself (user `camtun`, key added by `setup_camtun_vps1.sh camN`) and opens reverse forwards on 127.0.0.1,
base = 20000 + 100·N: +9 Baichuan (reolink-cli), +22 the camera's root shell, +54 RTSP, +80 HTTP API, +90 agent.
Its kits.json entry is `{"camN": {"uid": "...", "user": "admin", "via": "link", "link": N}}` (the name's number is the
link number; `provision` writes it). Replay's own cam1–cam3 are never treated as kit cameras, even on a link.

| Route (kit_api.py) | Link camera | Cloud camera |
|---|---|---|
| `GET /kit/camN/status` | `{online, reason, via:"link", link, recording, sd:{totalGB,freeGB}, firmware, ssid, signal, network}`: link = tunnel up; HTTP API on base+80 (one login, logged out); recording = a file on the card ends within 3 min (reolink-cli `vod search`, sub). Cached 15 s. reason `offline` (tunnel down) or `login` (password refused). | `{online:false, reason:"cloud", via:"cloud", link:false}` |
| `GET /kit/camN/snapshot?q=main\|sub` | HTTP `cmd=Snap` on base+80 (sub = 1536×432), else `reolink-cli snapshot`. Default `main` = the full panorama, as before. | 409 |
| `POST /kit/camN/provision {uid, link}` | admin: key present, link up, UID read over the link (Baichuan 114, else HTTP GetP2p) must match, then reolink-cli alias `camN → 127.0.0.1:<base+9>` (`device add/update --password-stdin`, password from `/etc/replay/kitpass/camN.json`, else CAM_PASS) and the kits.json entry. Idempotent (`alias: "kept"`). Refuses cam1–cam3, a UID in use, a name that is not `cam<link>`. Says when the relay has no `link<N>` path yet (`systemctl restart replay-live-relay`). | — |
| `POST/GET/DELETE /kit/camN/preview?stream=sub\|main` | MediaMTX relay `127.0.0.1:8898/link<N>[sub]/` (on demand). `{state: ready\|starting\|offline\|error, via:"link", message, stream}`. DELETE is a no-op (the relay drops the camera 30 s after its last viewer). | neolink (kit_preview.py), sub only; `main` → 409 |
| `GET /kit/camN/preview/<file>?stream=&session=` | proxies the relay (`^[A-Za-z0-9_.-]{1,80}$`, no `..`), follows MediaMTX's cookie-check redirect, passes `session` (hex/dash only). Playlists are rewritten so every URI carries `stream=<s>`: the player's relative requests keep saying which stream they are. | `index.m3u8`, `seg_NNNNNN.ts` as before |
| `POST /kit/camN/pitch-fit` | the app's dots (a list in the contract order: near-left, far-left, far-right, near-right[, far halfway]; a dict is converted) → pc2-calib's `/opt/replay/onboard/pitch_fit.py` with `cam` and `mode` (mode from the body; else pitch_fit takes it from a full-size still's width). It picks the lens itself (`lenses/<cam>_<mode>.json`, then the defaults) and its answer `{verdict, rmsPx (3840-frame px), fix, fixCode, fixPoint, lengthM, widthM, pitchModel, polylines, ...}` goes to the app unchanged. 400 for a malformed body (or pitch_fit's exit 2), 409 busy (two fits at a time), 502 if it crashes. | same |
| `GET /kit/camN/frame?video=<guid>&t=<s>` | JPEG of the Stream recording at t: master playlist read with the Stream Referer, the largest rendition's media playlist handed to system ffmpeg 6.1.1. `X-Recording-Mode: 8k\|4k` when the pull job recorded the camera's geometry (a 3840-wide frame of an 8K game must be fitted in 8K mode). | same |

`register` on a link camera keeps it on its link (only its password changes, and the alias gets it too).

**SD pull** (`record-hq` → `sdpull_cli_job.py` / `scheduled_pull.py`, unchanged contract): control.py already routes a
link camera there once its alias points at the link. `linkpull.py` then downloads each segment with reolink-cli and,
when the firmware refuses (`device rejected command 13`, fw 4989), reads the finished file off the card over the
camera's shell (`/mnt/sda/Mp4Record/*/Rec{M,S}0?_<YYYYMMDD>_<HHMMSS>_*.mp4`, never `_000000_`; only digits and M/S
reach the shell); after one refusal the job goes straight to the shell. If the assembled file is wider than 3840
(8K mode, 7680×2160) it is scaled to 3840×1080 (libx264 veryfast CRF 20, `nice 15`, 4 threads, audio copied, output
duration checked) before the ordinary Bunny upload and status-4 polling. The job JSON gains `link`, `fetchedVia`,
`sourceGeometry`, `scaled`. For cam1–cam3 `linkpull.link_info()` is None and both scripts run exactly as before
(asserted by the tests). One pull per camera: the existing `/run/lock/sdpull-<cam>.pull.lock`.

**Measured on vps1, 2026-12-04, real cam3 footage over link 3** (fw v3.2.0.4989, pak 5000, 8K mode: HEVC 7680×2160
25 fps ~12.8 Mbps, 2-minute files of ~193 MB; load average 7–9 on 8 vCPU at the time):
- shell `recfile` pull of three finished main files: 3.67 / 4.82 / 4.30 MB/s (2.3–3x real time); exact byte sizes.
- reolink-cli `vod download` of a sub file **worked** on this firmware today (13.0 MB in 7.4–17 s): the
  2026-12-01 "command 13" refusal was not seen. The shell fallback stays for the units that refuse.
- 8K → 3840×1080, 360.2 s of footage, libx264 veryfast CRF 20, 4 threads, nice 15: **640.9 s wall (0.56x real
  time), 1931 CPU-s (3.0 cores)**, 81.8 MB out (1.8 Mbps), duration 360.24 s. A 90-minute game ≈ 2.7 h of scaling.
- Where the time goes (60 s excerpt, same conditions): decode only 81 s wall / 139 CPU-s; decode+lanczos 95 s;
  decode+bilinear 82 s; x264 veryfast 106 s; x264 superfast+bilinear 120 s (7x bigger file); x265 ultrafast 110 s
  (526 CPU-s); x264 veryfast with 6 threads 80 s. **Software HEVC decode of 8K is the floor (~0.75x real time on a
  busy vps1)**: no encoder setting makes this fast. Recording the kit cameras in 4K mode (4096×1152, which Bunny
  takes as is: no scaling at all) or scaling on a rented GPU is the real fix (see risks in the final report).

**Tests** (no camera, no systemctl, nothing outside a temp dir; see the docstrings):
- `tests/test_pc2_vps1.py`: 26 tests, kit_api routes against fake camera / relay / reolink-cli / shell, pitch-fit
  through pc2-calib's pitch_fit.py (a copy of ops/onboard in `/tmp/pc2-vps1/onboard`, temp lens dir) on projected
  dots, linkpull, and `sdpull_cli_job.py` + `scheduled_pull.py` run end to end as sandboxed copies (shell fallback,
  8K scaled, resume without rescaling, cam2/cam3 unchanged).
  `cd /tmp/pc2-vps1 && /opt/replay/venv/bin/python3 tests/test_pc2_vps1.py -v`
- `tests/live_pitch_fit.py <still.jpg> <dots.json>`: the route on a real still and real dots (read-only). cam3, live
  7680×2160 still + the 1 Dec game dots: pass, rms 14.94 px, correction 2.29 m (4 corners: pass 16.03); the 3840 game
  frame with mode 8k: same answer; far-right dot 150 px off: fail, `dot_off:2`, rms 38.36.
- `tests/live_cam3_check.py` (read-only, real camera): `LINK_N=3 ... [--main 3 --bench]`;
  cam1 only in its gaps (12:00–16:00, 02:00–08:00 Amman; the script refuses otherwise, and refuses main pulls):
  `LINK_N=1 /opt/replay/venv/bin/python3 tests/live_cam3_check.py --no-shell`. `--frame <guid>` checks `/frame`.
- `tests/live_kitapi_link.py` (read-only): the kit_api link routes against a real link camera and the real relay.

### Deploy (coordinator, after Mohammed's OK)

1. On the laptop, copy the repo's `ops/` folder as it is in the branch (CRLF is fine: the script strips CR and checks
   every file's md5 against the tested version, so a wrong or edited file is refused):
   `scp -r ops root@169.58.73.17:/tmp/pc2-vps1-deploy-ops` (or `git archive <branch> ops | ssh ... tar -x -C ...`).
2. On vps1: `bash /tmp/pc2-vps1-deploy-ops/portable-kit/install_link.sh /tmp/pc2-vps1-deploy-ops`. It refuses if the
   live `kit_api.py` / `sdpull_cli_job.py` / `scheduled_pull.py` / `onboard/onboard_model.py` are not the versions this
   was built on, or if any new file already exists; backs each replaced file up as `*.bak-YYYYMMDD-HHMMSS-link`;
   installs `kit_api.py`, `linkpull.py`, `sdpull_cli_job.py`, `scheduled_pull.py` into /opt/replay and
   `onboard_model.py`, `pitch_fit.py`, `make_lens_profile.py`, `lenses/cam3_8k.json` into /opt/replay/onboard;
   restarts replay-control and prints the rollback line. control.py and the autocal worker are not changed here.
   Pulls already running keep the code they started with. Afterwards pc2-calib's check:
   `bash ops/onboard/tests/no_change.sh` (expects 21 SAME).
3. Per camera, once it dials in (`setup_camtun_vps1.sh camN` / `prepare_replay_link.sh` already done):
   `systemctl restart replay-live-relay` if the relay has no `link<N>` yet, then
   `curl -X POST -H "x-api-key: $KEY" -H 'Content-Type: application/json' -d '{"uid":"<UID>","link":N}' http://127.0.0.1:8080/kit/camN/provision`.
4. Check: `GET /kit/camN/status` (link true, online true), `POST /kit/camN/preview?stream=sub` → ready,
   `POST /record-hq/camN` for a short past window → job JSON `fetchedVia`, `scaled` (8K) and Bunny status 4.

### Review fixes (2026-12-04, pc2-vps1c)

- `register` MERGES the password into `/etc/replay/kitpass/camN.json` (provision.py keeps the uid, link, Wi-Fi and
  claim token there; an unreadable file is never overwritten: 500). A camera vps1 can reach over HTTP gets the new
  password tried first (one login, logged out; refused → 409, nothing saved). A Replay-link camera keeps Replay's
  password: a password change for it is refused with 409 and a plain message; register without a password is a no-op.
- `POST /kit/cam1..3/wifi` → 409 (Replay's own cameras are never changed from here).
- 8K scaling: one at a time on vps1 (host-wide flock `/run/lock/replay-linkscale.lock`, `LINKPULL_SCALE_LOCK`). A job
  that has to wait shows `paused: "scale-queue"` and "waiting to prepare: another game is being made 3840 wide first
  (N min so far)"; it gives up after 24 h (`LINKPULL_SCALE_WAIT_HOURS`). Time limit per scaling = max(6 h, 5 × the
  footage): a 3-hour game gets 15 h. cam1–cam3 never reach this code.
- Preview states (every response also has `reason`: `"password" | "offline" | "unreachable" | "relay" | null`, a stable code for the app), every one with a plain `message` except `ready`: link cameras `ready | starting | offline | error`,
  cloud cameras `ready | starting | failed | stopped`, DELETE `stopped` (`kit_api.PREVIEW_STATES`). Treat any other
  state as failed with a retry.
- `/frame`'s recording-mode lookup is cached per video id (a hit for good, a miss for 2 minutes).
