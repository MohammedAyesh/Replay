# Camera firmware: detect, plan, flash, verify

Tooling that puts Replay's firmware on Reolink Duo 3 cameras and keeps it updated. Python 3 standard library only
(`replayfw.py`), so it runs on vps1, on a PC on the camera's network, or as the reference for the native app.
`api.py` is a FastAPI router for vps1's control API. `manifest.json` lists our builds and the stock recovery paks.

**These cameras have no serial recovery.** A bad flash can only be fixed through a camera that still boots and
answers HTTP. Every check below exists because skipping it can brick a customer's camera.

## The two boards (never cross-flash)

| | NT17 (new cameras, cam3) | NT15 (cam1) |
|---|---|---|
| hardVer | `IPC_NT17NA616MPW` (item W750, chip NT98539A) | `IPC_NT15NA416MPW` |
| stock base | v3.2.0.4989_2509111449 | v3.0.0.4518_2501071706 |
| our build | pak 5000 "EARLY", 84,359,524 B, sha256 `f597ec30…` | v6.4 = pak 4891, 27,164,296 B, sha256 `b310b2fd…` |
| next flash NAME number | ≥ 5001 | ≥ 4893 |
| chunk | 480 KB (nginx 512 KB cap; 40 KB crashes the worker) | 40 KB (proven) |
| upload budget | **250 s** from UpgradePrepare (watchdog reboots ~5 min after it) | 300 s (v6.4 took 261 s) |
| pak layout | 13 sections, CRC tail from 1948 | 15 sections, CRC tail from 2244 |
| recovery (vps1) | `/root/cam3-recovery/` stock 4989 | `/root/cam1-recovery/` stock 4867, 4518 |

cam2 (PoE, `IPC_NT15NA416MP`, fw 4060) is a third board with no build: refused. GetDevInfo `firmVer` does not
change when our pak is flashed (only the app section changes), so it cannot tell stock from ours. Our firmware is
recognised by root SSH (dropbear) on port 22 / link port +22, by being on a Replay link at all, and exactly by the
md5 of `/mnt/app/device` and the boot hook (read-only over SSH with `--ssh-key`).

## Commands

```
python3 -I replayfw.py detect --link 3 --env-file /opt/replay/env
python3 -I replayfw.py plan   --link 3 --env-file /opt/replay/env [--pak FILE] [--throughput-mbps 20] [--board HARDVER]
python3 -I replayfw.py check-pak FILE [--board HARDVER]            # offline: sha256 + size + layout from the bytes
python3 -I replayfw.py flash  --host http://192.168.1.50 --password-stdin --pak FILE --confirm-board IPC_NT17NA616MPW
python3 -I replayfw.py verify --link 3 --env-file /opt/replay/env --ssh-key /root/.ssh/cam3_access
```

The password comes from `CAM_PASS`, `--password-stdin` or `--env-file`; never argv, never written anywhere.
Output is JSON. Exit codes: 0 ok, 2 refused (nothing written), 3 failed, 4 aborted before the final chunk.

## Safety checks (in order)

1. **Protected cameras** (manifest `protected_cameras`), matched by address (link N, field LAN IP) before any
   contact AND by identity after reading it (UID from GetP2p, serial and board from GetDevInfo), whatever host,
   port or link it is reached on. cam1 (UID `9527000IO6BZ1XD0`): read only in its Amman gaps 02:00–08:00 and
   12:00–16:00, never written (a1-patch owns cam1). cam2: never contacted; its UID is not recorded anywhere we can
   read, so it is matched by its board `IPC_NT15NA416MP`. cam3 (UID `9527000LG5VXLIM6`, serial `272870403932160`):
   read-only. A change to a camera whose UID cannot be read is refused. Amman time = UTC + 3 h, never the host clock.
2. **Board**: the camera's `hardVer` must be in the manifest with a build; `detail` must start with `hardVer`;
   `--board` / `--confirm-board` must equal it.
3. **The pak file itself**: sha256 and size must be the manifest's build for that exact board, and the pak's CRC
   must reproduce under that board's layout formula. A cam1 pak handed to an NT17 camera is refused from its bytes,
   whatever its name.
4. **Version**: stock newer than our base is refused (see below); older than the tested starting point is refused.
   The flash NAME number is `max(name_min, running build + 1)`.
5. **Budget**: with `--throughput-mbps`, the projected upload must fit in 90 % of the board's budget. During the
   flash the real rate is measured; it aborts before the final chunk once the projection exceeds the budget.
   An aborted, incomplete image is rejected and the camera reboots on its old firmware (safe).
6. **Sessions**: one login per step, `logout()` in a `finally`, never a re-login in a retry loop. A lost session
   mid-upload aborts.
7. **Proof**: dropped connections are never "accepted". The flash must see the camera go down and come back, then
   prove the build: file md5s over SSH, or (stock → Replay only) root SSH now answering where none did before.
   A camera already on Replay firmware is not flashed unless its running build was read (file md5s with
   `--ssh-key`); only a camera proven stock (no Replay SSH, not on a link) is flashed without the key. If the final
   chunk gets error replies, the outcome is UNKNOWN (never "kept old firmware"): the reboot watch and verify decide.
8. **API**: `POST /firmware/{cam}/update` needs `confirm: true` and `board` equal to the camera's hardVer. It
   refuses while an SD pull holds the camera's lock, a live or VAR hold exists, any HQ job in
   `/opt/replay/jobs/hq/<cam>/` is not done/failed/cancelled, or a booked window is within 30 min of now. The flash
   runs as its own process (`systemd-run --unit replay-fw-<cam>`, `fwjob.py`), not inside replay-control; it holds
   the per-camera and host-wide locks and writes `/run/replay-fw/<cam>.json`. A job still "running" whose unit is
   gone reads as `lost` (camera state unknown: run verify). The camera's own password (kitpass) is used when it has one.

## How a new camera gets our firmware

**Bench flash on the LAN (today's only route for a stock camera).**
1. Set the camera up once in the Reolink app (fresh 4989 units ship with every LAN port disabled until this is
   done), give it the admin password, and turn off automatic updates.
2. On a PC on the same network: `replayfw.py plan --host http://IP --password-stdin --pak <pak> --throughput-mbps <measured>`.
3. `replayfw.py flash --host http://IP --password-stdin --pak <pak> --confirm-board <hardVer> [--ssh-key …]`.
   ~1 min upload on a LAN, then about 6 min of flashing and reboot. Do not power-cycle during it.
4. Provision the Replay link (not in the pak, see below), then `verify --link N --ssh-key …`.

**Update over the link (a camera already on Replay firmware).** `GET /firmware/camN/check?throughputMbps=…`, then
`POST /firmware/camN/update {"confirm": true, "board": "<hardVer>"}` and poll `GET /firmware/camN/update`. The
84 MB NT17 image needs ≥ ~3 Mbit/s towards the camera to fit in 250 s; a phone hotspot often won't, so the plan
refuses and the flash aborts safely.

## Open questions and what blocks a remote first install

- **Stock newer than 4989.** Reolink publishes NT17 v3.2.0.5770. A camera that ships with it is refused: our pak
  would need a NAME above 5770 and would then downgrade loader/kernel/rootfs to 4989 on a unit with no serial
  recovery. Options: rebuild our app changes on the 5770 stock pak (the patched `device` is 4989-specific, so this
  is a port) and add it to the manifest as a second NT17 base, or prove a downgrade on a bench unit first.
  Check the firmware of the cameras we buy before they ship.
- **The Replay link is not in the pak.** cam3's link (`/mnt/para/replay/tun*.sh`, a key generated on the camera,
  `CAMN`, the keeper hook) and vps1's camtun key were set up by hand. A sellable build needs a first-boot enrolment
  that creates the camera's key and registers it with vps1.
- **One SSH key in every unit.** Pak 5000 carries cam3's `replay_authorized_keys`; every camera flashed with it
  would accept the same key. Needs a per-unit key or enrolment before selling.
- **A stock camera cannot be reached remotely.** Without our firmware there is no link; Reolink's P2P relay is
  ~0.5 Mbit/s and does not pass the upgrade API. First installs are bench flashes.
- **Which NT17 pak is the product build?** Pak 5000 is the latest cam3 build (includes an experimental early hook).
  The product owner picks; the manifest changes in one place.
- NT15 v6.4 expects the agent staged in `/mnt/para/agent/` (per-unit); a fresh NT15 camera flashed with it boots
  without the agent.

## Tests

`python3 -m unittest discover -s tests -v` (on vps1: `/opt/replay/venv/bin/python3`). A fake camera
(`tests/fakecam.py`) simulates both boards, the name gate, the session pool, mid-upload drops, slow uploads against
the budget, reboots, and coming back on the old firmware.

## Bench provisioning (`provision.py`)

After `flash` + `verify`, `provision.py` turns the camera into a sellable unit with no hand work. It runs **on
vps1**, so the fleet SSH key and every secret stay there. The bench PC only forwards the camera's ports:

```
bench PC:  ssh -N -R 127.0.0.1:19022:<camera-ip>:22 -R 127.0.0.1:19080:<camera-ip>:80 root@169.58.73.17
vps1:      python3 -I provision.py --ssh-port 19022 --http-port 19080 --fleet-key /root/.ssh/<fleet key> --dry-run
           python3 -I provision.py --ssh-port 19022 --http-port 19080 --fleet-key /root/.ssh/<fleet key>
```

Steps, each checking the real state first (a rerun skips what is done and resumes after a crash):
preflight (our device md5, boot hook, NT17, UID) → link number (camera's own `CAMN`, else the number reserved for
this UID, else the next free ≥ 10 across camtun keys, reolink-cli aliases, kits.json and kitpass) → reserve
`/etc/replay/kitpass/camN.json` (600: the camera's own generated admin password, uid, Wi-Fi `Replay-<last 6 of UID>` + 12-char password,
claim token) → camera `/mnt/para/replay/{tun.sh,tun_start.sh,tun.conf,tunhome/.ssh/known_hosts}` → camera's own
key (dropbearkey on the camera) → keeper starts the link → admin password: `ModifyUser` replaces the bench password
with the camera's own, used for every later step and the alias (the bench password is never stored) → `setup_camtun_vps1.sh camN "<pubkey>"` → auto-update off
→ wait for the link → reolink-cli alias at `127.0.0.1:<base+9>` (`--password-stdin`) → kits.json
`{"uid","user","via":"link","link":N,"passFile"}` → verify over the link (UID, JPEG snapshot, `vod search` or
the shell's recording folder) → Wi-Fi (last; a refusal fails the step, only a dropped connection counts as switching;
"verified" only when link N drops and comes back with the same UID and the new SSID, e.g. on a phone hotspot named
`Replay-<code>` at the bench) → sticker, marked "set, not yet verified" when the camera was not seen on it (UID, Wi-Fi, QR
`/kit?k=<token>`, a JSON line for the app).

`--dry-run` reads everything and prints every command it would run. Protected cameras are refused by link number and
by identity (preflight, before any write, even with no `CAMN`); an
existing alias or kits.json entry pointing elsewhere is never overwritten; a UID already in kits.json under another
camera stops the run. There is no API endpoint: a bench camera is not yet a `camN`, and the run needs the bench
PC's port forward.

Not yet proven on a real unit: `ModifyUser` and `SetWifi` on a Duo 3 4989 (parameter forms from the HTTP API docs), `SetWifi` (it may test-join the new SSID and refuse while it is absent),
and the keeper created from scratch on a camera that has none (cam3's has camera tuning in it; a new unit gets only
the link lines).

## The fleet key (what the next pak must change; nothing rebuilt here)

Pak 5000's `/mnt/app/replay_authorized_keys` is cam3's own key (`replay-cam3-access`, vps1 `/root/.ssh/cam3_access`).
cam3 also accepts the shared `cam_access` key, through `/mnt/para/replay/extra_authorized_keys`, which its keeper
adds. Every camera flashed with pak 5000 would accept cam3's key. The next NT17 pak (name ≥ 5001) must:
1. carry exactly one line in `/mnt/app/replay_authorized_keys`: a new dedicated fleet key generated on vps1
   (e.g. `/root/.ssh/replay_fleet`, ed25519), whose private half never leaves vps1. Not `cam_access` (a copy of
   its private half is on the laptop in `replay-ops/.keytransfer/`, and cam1/cam2 share it), not `cam3_access`.
   Use `no-agent-forwarding,no-X11-forwarding` options; do not rely on `from=` (dropbear support not checked).
2. leave the hook unchanged otherwise (it copies that file to tmpfs `/root/.ssh/authorized_keys` at boot); no
   `extra_authorized_keys` in the product.
3. get a manifest entry with its sha256/size and `/mnt/app/replay_authorized_keys` md5 under `expected_files_md5`,
   so `verify` proves the key that shipped. Rotating the fleet key means a reflash (the app squashfs is read-only).

## Unboxing a new camera with no Reolink app (`unbox.py`)

Runs before `replayfw.py flash` and `provision.py`, over the bench LAN only (no app, no Reolink cloud or relay):

```
# on vps1, reaching the bench LAN through ayeshpc (Windows: Python 3.11 + OpenSSH client, no reolink-cli)
BENCH_WIFI_PASS=… python3 -I unbox.py --uid <16-char UID from the box> --bench jump:meesh@100.79.29.23 \
    --subnet 192.168.0.0/24 --bench-ssid "<bench Wi-Fi>" --gateway 127.0.0.1:9100 --dry-run
```

`find` (reolink-cli discover on a local bench; a TCP scan for 9000/80 through the bench PC otherwise; a camera is
identified by reading its UID after login, at most 2 logins each, more than 6 candidates refused) → `wifi` (the
Reolink Wi-Fi QR `<QR><S>ssid</S><P>pass</P><C>last4 of UID</C></QR>` served from memory on the bench PC's
127.0.0.1:8765; wait until the UID appears) → `init` (factory blank password → a generated bench password over
Baichuan `users passwd --password-stdin`, kept only in `/run/replay-unbox/<UID>.json`, 0600) → `ports`
(`config set network`, HTTP and RTSP enabled, read-modify-write; proven by an HTTP Login/GetDevInfo/Logout) →
`autoupd` (off at once) → `handoff` (the replayfw/provision commands, with `--password-file` / `--bench-pass-file`).
Protected cameras are refused by identity before any write. `--dry-run` writes nothing.

Proven on cam3 (read-only): `config get network` returns `httpPort/httpsPort/onvifPort/rtmpPort/rtspPort/serverPort
{enable, port}` (cam3: serverPort 9000 enable 0, yet Baichuan answers on 9000), `users list`, `wifi get`, `info`
(Baichuan serial 150030463729664 differs from the HTTP serial 272870403932160; both are protected).

Assumed until the first real unit: that a fresh 4989 unit answers Baichuan on TCP 9000 with HTTP off (the whole
flow depends on it), that admin's factory password is blank and accepted for `users passwd`, that `config set
network` takes the object `config get` returns, and that a Duo 3 reads the Wi-Fi QR. `reolink-cli system upgrade`
(Baichuan flashing) is not used: no per-chunk abort before the 250 s watchdog, unknown handling of the NAME version
gate, unproven on NT17; the HTTP path is proven.

**Claim token.** The sticker token is the app's: create the kit first (admin, `POST /api/kits/manage {"name",
"cameraId": "camera<N>", "uid", "linkN"}` → `kit.token`, 24 hex), then run provision with `REPLAY_CLAIM_TOKEN` (or
`--claim-token-stdin`). Provision never mints a token; without one it prints the admin call instead of a sticker.
