# Mark the pitch for portable cameras: lens profile per camera and mode, one fit entry point, real thresholds (2026-12-04)

Branch `pc2-calib`. Contract P5 and section 4 `pitch-fit` (`CONTRACT-2026-12-04.md`). Nothing on vps1 changed: all work
and tests ran in `/tmp/pc2-calib/` with `/opt/replay/venv/bin/python` (the installed `/opt/replay/onboard` was only read).

## 0. Short version

- **The "84-167 px, whatever is tapped" finding was a misplaced dot, not the lens.** Those numbers came from the first
  by-eye 8K taps (`/tmp/cam3game/req1.json`, size left free) whose far-right dot sat ~130 px (3840 frame) left of the
  real corner. With the size typed, that set still fails on every lens tried (rms 70-87 px), and the fit now says which
  dot: `dot_off:2`, "Move the far-right corner dot". Careful dots on the same 8K still fit fine even with cam1's stock
  lens (8.2 and 11.9 px).
- **The suggested cam3 lens terms (dcyPx 73.8, aspectScale 1.090) make things worse** on every independent check
  (section 2). The cam3 8K profile keeps the installed, gated values: focalScale 0.957, dcyPx 0, aspectScale 1.0, with
  the dots' correction on. The profile format carries dcy/aspect anyway, and `make_lens_profile.py` can fit them.
- New: `ops/onboard/pitch_fit.py` (the `PITCH_MODEL` for `POST /kit/{cam}/pitch-fit`), per-camera-per-mode profiles
  `lenses/<cam>_<mode>.json`, `make_lens_profile.py`, worker changes. cam1 production output is byte-identical (21/21).

## 1. What changed

| file | change |
|---|---|
| `ops/onboard/onboard_model.py` | copy of the installed file (md5 `dfc55b45…`) + profile look-up by camera **and mode**: `req.lens` (dict), `req.lensProfile` (path), `lenses/<cam>_<mode>.json`, legacy `<cam>.json`, `width_<picture width>.json`, and `width_<mode's width>.json` when the mode is given. Mode = `req.mode` (`8k`/`4k`) or the picture width (7680 → 8k, 4096 → 4k). A profile whose `mode`/`mainWidth` disagrees is refused with a warning. New md5 `daa453d9…` |
| `ops/onboard/onboard_fit.py`, `onboard_refine.py`, `onboard_lines.py`, `model_validate.py` | unchanged copies of the installed files (for the repo record; `onboard_fit.py` md5 `5d64d78d…` = installed) |
| `ops/onboard/pitch_fit.py` | **new**: `pitch_fit.py req.json out.json`, the contract's `pitch-fit` |
| `ops/onboard/make_lens_profile.py` | **new**: measure a profile from a still + dots + known size/height (or convert a `pitch_calib.py` result) |
| `ops/onboard/lenses/cam3_8k.json` | **new**: cam3 8K profile (made by `make_lens_profile.py --from-calib` from calibration v3) |
| `ops/onboard/lenses/cam3.json`, `width_7680.json` | copies of the installed files (unchanged) |
| `ops/onboard/tests/*` | the tests below and their results (`tests/results/`) |
| `ops/portable-kit/kit_autocal_worker.py` | dots that passed win; `analyse=false` skipped; lens profile for auto-measuring (section 5) |

### Profile format (`/opt/replay/onboard/lenses/<cam>_<mode>.json`)

```json
{"cam": "cam3", "mode": "8k", "mainWidth": 7680, "mainHeight": 2160,
 "base": "reolink-duo3-4k-2026-10-04", "frame": [3840, 1080],
 "lens": {"focalScale": 0.957, "dcyPx": 0.0, "aspectScale": 1.0},
 "correction": true,
 "made": "…", "by": "ops/onboard/make_lens_profile.py …", "note": "…", "measured": {…evidence…}}
```
`lens` adjusts `LENS_DUO3` (camera.py): f × focalScale, cy + dcyPx (px of the 3840×1080 frame), ar × aspectScale.
`correction`: apply the dots' smooth correction (`onboard_model.smooth_correction`) for this camera. Required keys:
`lens.focalScale`; everything else optional. No profile → `LENS_DUO3` with the focal scale fitted 0.9-1.1, no correction
(today's behaviour).

### `pitch_fit.py` request / answer

Request: `{points: [{x,y}] ×4|5 in the contract order (near-left, far-left, far-right, near-right, [far halfway end]),
imageWidth, imageHeight, lengthM, widthM, mastHeightM, cam?, mode?, lensProfile?}`. Pass `mode` for any picture that does
not name it (a 3840-wide frame of the game, a sub-stream still); a full-size live still does.

Answer: `{verdict, rmsPx, fix, fixCode, fixPoint, lengthM, widthM, pitchModel, mode, lens, correctionM, correction,
perPointPx, placement, polylines, warnings}`. `rmsPx` is in **px of the 3840-wide frame** (same number for any still
size). `pitchModel` is the `TrackingPitchModel` shape (calibrationId `dots-<cam>-<UTC>`, fittedAt, calibratedAspectRatio
3.5556, pitchWidthMetres/pitchHeightMetres, grid 65 × 193, ±399 outside the ground), `null` on fail. `polylines` = the
fitted pitch lines in the still's px for drawing over it. Exit 0 with an answer (also for "fail"); exit 2 + `{error}`
only for a malformed request.

`fixCode` (stable, for EN/AR strings); `fixPoint` = index in the contract order or null:

| code | when |
|---|---|
| `dots_missing` | fewer than four corners |
| `dot_outside:<i>` | dot i is off the picture |
| `swap_left_right` | a left dot right of its right partner |
| `swap_near_far` | far dots below the near ones, or the fit puts the camera inside the pitch |
| `crossed` | the four dots make a self-crossing shape |
| `far_corners_too_close` | the two far dots < 5% of the width apart |
| `dot_off:<i>` | dot i stands out (its error ≥ 2× the next worst), or the halfway dot is not between the far corners |
| `size_off` | refit with the size free fits ≥ 2× better and the shape differs > 7%: check length/width |
| `height_off` | same, but both sides scale by the same factor: check the camera height |
| `lens_unknown` | not pass, 8K picture, and no profile was found (stock 4K lens used) |
| `dots_close` | review, nothing stands out |
| `check_dots` | fail, nothing stands out (or an implausible tilt) |

## 2. cam3 8K: which lens profile (real dots of the 1 Dec game)

Dots: **m** = Mohammed's drag-page placements (2 Dec) put back into the 8K still through calibration v3; **c** = an
independent second set (Claude, same page); both 4 corners + far halfway end, size 39.13 × 20.37 m, height 4.0 m.
Scores (`tests/ob_eval.py`, `tests/eval_cam3.sh`, `tests/results/eval_cam3.jsonl`): rms (3840 px); metres vs v3 (the
drag-fixed map: biased toward the 0.957 lens it was made with); **paint px** (drawn lines vs paint in the whole-game
median: independent); **held-out centre circle** (never dotted: independent).

| lens | dots | rms px | vs v3 m (median / p95 / max) | paint px | circle centre off (m), roundness |
|---|---|---|---|---|---|
| stock, focal fitted (no profile) | m / c | 8.2 / 11.9 | 0.47/1.00/2.52 · 0.58/1.10/2.44 | 8.8 / 9.8 | (0.42, −0.12) 0.92 · (0.52, −0.18) 0.92 |
| **0.957 / 0 / 1.0 + correction (chosen)** | m / c | 14.9 / 17.2 | **0.27/0.49/0.60 · 0.24/0.42/0.79** | **5.0 / 5.8** | **(0.11, 0.10) 0.96 · (0.22, 0.12) 0.95** |
| 0.957 / 0 / 1.0, no correction | m / c | 14.9 / 17.2 | 0.74/1.53/2.32 · 0.77/1.61/2.36 | 11.4 / 10.8 | (0.55, 0.37) 0.94 · (0.68, 0.31) 0.94 |
| 1.003 / **73.8 / 1.090** + correction (first chamfer fit) | m / c | 19.6 / 22.4 | 1.19/1.96/2.17 · 1.12/1.83/2.03 | 10.0 / 8.0 | (0.07, 0.69) 0.89 · (0.15, 0.71) 0.90 |
| 1.003 / 73.8 / 1.090, no correction | m / c | 19.6 / 22.4 | 1.34/1.85/2.79 · 1.32/1.82/2.90 | 20.8 / 19.6 | (0.68, 1.09) 0.95 · (0.82, 1.00) 0.95 |
| 0.961 / 19.3 / 1.028 + correction (`make_lens_profile --fit full`, dots m + paint) | m / c | 7.7 / 11.7 | 0.49/0.87/1.06 · 0.56/0.87/1.04 | 7.2 / 7.6 | (0.34, 0.13) 0.95 · (0.47, 0.17) 0.95 |
| 0.929 + correction (`--fit focal`) | m / c | 8.2 / 11.9 | 0.40/0.67/0.85 · 0.51/0.83/0.94 | 7.2 / 8.8 | (0.29, −0.32) 0.95 · (0.42, −0.27) 0.95 |

With tap noise σ 5 px (3840 frame, 4 seeds), chosen profile: vs v3 p95 0.52-0.66 m, paint 5.0-10.8 px; the 73.8/1.090
lens: p95 1.85-1.97 m, roundness 0.85-0.91. Refitting dcy/aspect from these dots + paint gives 13-19 px / 0.97-1.03
depending on the assumed height (4.0 vs 4.36 m): weakly determined, and not better on the independent checks. Hence
`cam3_8k.json` = the installed values. Note the chosen profile has the higher rms: rms measures the dots against the
uncorrected lens, the correction then takes out the lens bend (2.3 m at the far-left end), which is why the corrected
verdict is judged on the correction size, not on rms.

The "84 px" set (`req1`): size free, stock lens: 84.45 px on the 8K still (42.2 on 3840), fitted 27.4 × 12.6 m, far-right
dot 155 px off. Size given: 80.2 (stock) / 79.7 (chosen) / 87.1 px (73.8/1.090) — the dot, not the lens.

## 3. Thresholds and their evidence

`tests/thresholds.py` takes the four real dot sets (cam1's two distinct setup-wizard sets of 27 Nov, 4096 × 1152, stock
lens; cam3 m and c, with the profile and with the stock lens), moves ONE dot by 0.5/1/2/3/5 m on the ground along or
across the pitch (every dot, both directions), or types a wrong size/height, refits, and measures how far the pitch map
moved over the visible pitch. 642 cases (`tests/results/thr_all.jsonl`, `thr_summary.txt`). **Harmless** = map moved
≤ 1.0 m p95 and ≤ 2.5 m anywhere; **harmful** = > 2.0 m p95 or > 4 m anywhere.

Clean real dots: cam1 13.8 and 21.4 px; cam3 stock 8.2 and 11.9 px; cam3 with profile 14.9 / 17.2 px and correction 2.29 /
2.31 m. A 3 m slip: median 33-35 px; 5 m: 54-59 px.

**Lens trusted or no profile (no correction): pass rms ≤ 25 px, review ≤ 40, fail > 40** (pass/review/fail counts):

| set | harmless | between | harmful |
|---|---|---|---|
| cam1 (120 / 46 / 30 cases) | 75 / 23 / 22 | 25 / 7 / 14 | 17 / 6 / 7 |
| cam3 stock (123 / 48 / 27) | 93 / 15 / 15 | 22 / 13 / 13 | 12 / 5 / 10 |

Tighter pass limits fail real careful dots (rms ≤ 12 would have put cam1's real 21.4 px set and 109 of 120 harmless cam1
cases out of pass); a per-dot cut (> 60 px) failed 35 harmless cam1 cases and was dropped. **Limit, stated plainly:**
with 4-5 dots and the camera pose free, a 1-3 m slip is often absorbed by the pose (yaw/zoom) and cannot be seen; the
verdict catches gross mistakes (wrong corner, swaps, ≥ 3-5 m slips), not every metre.

**Profile with correction (cam3 8K): pass correction ≤ 3.0 m and rms ≤ 30 px, review ≤ 4.0 m, fail above, or when a
dot is > 60 px off the lens model (correction skipped):** harmless 84 / 6 / 0, between 21 / 5 / 41, harmful 7 / 3 / 31.
Correction ≤ 2.5 m would push 17 of 90 harmless cases out of pass (the lens bend alone is 2.3 m). This confirms the
installed 3 / 4 m limits.

Typed numbers: a length typed 20% long fails everywhere (`size_off`); the cam3 profile also fails height −20%/+40% and size
+10% (`height_off`/`size_off`). With the stock lens, a uniformly wrong size or height mostly still passes (the dots cannot
see scale) — metres then scale with the typed numbers.

End to end (`tests/cases_pitch_fit.py`, `tests/results/cases.txt`): both cam3 sets, corners only, the 3840 game frame with
`mode: "8k"`, both cam1 sets → pass; the far-right slip (`dot_off:2`), far-left 3 m slip (`dot_off:1`), length +20%
(`size_off`), height 2.8 m (`height_off`, "about 4.4 m up"), swaps, three dots, dot off the picture → fail with the
expected code. ~3-5 s per fit on vps1.

## 4. cam1 production does not change

`tests/no_change.sh`: installed files (copied to `/tmp/pc2-calib/live/`, md5 `dfc55b45…`/`5d64d78d…`) vs the new code, on
cam1's six real setup-wizard requests of 27 Nov (`onboard_model.py` output, `onboard_fit.py` `fit.json` minus its clock
fields, and the overlay JPEG byte for byte) with the new lens dir (which holds `cam3_8k.json`), plus the three cam3 8K
requests through the installed lens dir: **21 SAME, 0 DIFF** (`tests/results/no_change.txt`). `onboard_fit.py` itself is
unchanged. Callers today send no `mode`, `mainWidth` or `lensProfile` (checked in `/opt/replay/onboard_api.py` and
replay-cam's `PITCH_MODEL`), so they resolve exactly as before.

## 5. Worker (`ops/portable-kit/kit_autocal_worker.py`)

- `analyse === false` → skipped, nothing posted.
- `pitchMarks` (or `pitch_marks`) with `verdict: "pass"` → refit with `pitch_fit.py` (camera + mode) and posted at once
  as the calibration (`ok: true`, size, tilt/roll, `linesPx = rmsPx`, `pitchModel`, `source: "dots"`), without waiting
  for the analysis and without auto-measuring. If the refit no longer passes (e.g. the profile changed), it measures
  automatically.
- `verdict: "review"` → auto-measuring runs; only if it fails are the dots posted, with a warning (→ `needs_look`).
- Auto-measuring with a lens profile: `LENS_DUO3` + the profile is written to the session dir and passed as
  `autocal_session.py --lens` (its polish stage). Footage mode: `recordMode` from the API if sent, else the recording's
  own source width (`sourceGeometry` in its pull job under `/opt/replay/jobs/hq/cam*/`, as `kit_api.py` reads it), else
  `pitchMarks.mode` or a full-size still's width. Dots are refitted in the still's mode first (a 3840 game frame takes
  the recording's). **Unknown mode → no profile, stock lens** (`pitch_fit` gets `lensProfile: "stock"`): an 8K profile
  must never touch 4K footage. No profile → the command is exactly as before.
- Each set-up is handled on its own (review fix, `pc2-calib2`): malformed `pitchMarks` or a refit that fails or times
  out falls back to auto-measuring; an autocal timeout or any unexpected error posts `{ok: false, error}` for that
  set-up only, and the run goes on.
- API calls unchanged. Tested with a fake API and a fake autocal (`tests/test_worker.py`, 18 checks): analyse off,
  passed dots, 8K / 4K / unknown footage, a camera without a profile, review dots, malformed marks, refused points,
  a set-up without `cameraId`, 3840 game frames with and without a mode, and a second run where the refit and autocal
  both time out. The derived lens file was also run through the real `polish.py` on a copied session (format accepted).

## 6. A lens profile for a new camera (provisioning)

New units are cam3-lineage (fw 4989, our pak). Until a unit has its own file, an 8K full-size still gets the Duo 3 8K
default `width_7680.json` (= cam3's values); a 3840-wide game frame with `mode: "8k"` gets it too. To measure the unit:

1. Mount it at a **tape-measured height** (2.5-6 m) behind the touchline of a pitch whose **size you know** (measure it),
   in the mode it will record in (8K default). Daylight, lines visible, nobody on the pitch if possible.
2. Take a full-size still (`GET /kit/{cam}/snapshot?q=main`, or a frame of a short recording) and place the five dots
   on it (contract order) zoomed in; save them as JSON.
3. On vps1, in a scratch folder:
   ```
   /opt/replay/venv/bin/python /opt/replay/onboard/make_lens_profile.py --cam camN --mode 8k \
       --image still.jpg --points dots.json --length <m> --width <m> --height <m> --fit focal --out camN_8k.json
   ```
   (`--fit full` also fits dcy/aspect; on cam3 it did not help. `--no-paint` if the turf is not green — weak.)
4. Check `camN_8k.jpg` (red lines on the magenta paint) and `camN_8k.report.json`: tap rms ≤ ~15 px and paint median
   ≤ ~8 px are what cam3 gave. Then run `pitch_fit.py` on the same dots with `lensProfile: camN_8k.json`: it must pass.
5. Install: `cp camN_8k.json /opt/replay/onboard/lenses/` (new file, nothing to back up). Keep `correction: true` unless
   a dotted fit with and without it shows the held-out circle is no better (cam1: it is not, so cam1 has no profile).

Repeat per mode the unit is used in (`camN_4k.json` for 4096 × 1152).

## 7. Deploy (needs Mohammed's OK; nothing below was done)

```
TS=$(date -u +%Y%m%d-%H%M%S)
cd /opt/replay/onboard
cp -p onboard_model.py onboard_model.py.bak-$TS                     # installed md5 dfc55b45...
md5sum onboard_model.py                                             # must still be dfc55b45...; else stop and merge
cp <repo>/ops/onboard/onboard_model.py onboard_model.py             # -> daa453d9...
cp <repo>/ops/onboard/pitch_fit.py <repo>/ops/onboard/make_lens_profile.py .   # new files
cp <repo>/ops/onboard/lenses/cam3_8k.json lenses/                   # new file
cp -p /opt/replay/autocal/bin/kit_autocal_worker.py /opt/replay/autocal/bin/kit_autocal_worker.py.bak-$TS
cp <repo>/ops/portable-kit/kit_autocal_worker.py /opt/replay/autocal/bin/kit_autocal_worker.py
```
Copy LF files (the repo checkout is CRLF on the laptop: `sed -i 's/\r$//'` the copies, or `git show` them). No restart:
every caller starts a fresh process. Then `bash ops/onboard/tests/no_change.sh` against the installed files (expects
21 SAME) and one `pitch_fit.py` on `tests` data. The vps1 agent's `kit_api.py` sets
`PITCH_MODEL=/opt/replay/venv/bin/python /opt/replay/onboard/pitch_fit.py` and passes `cam`, `mode` (and optionally
`lensProfile`). Deploy the worker only together with the API that sends `analyse`/`pitchMarks` (without them it behaves
as before). Rollback: copy the `.bak-$TS` files back, remove the three new files.

## 8. Open risks

- **Thresholds come from two cameras and one mount each** (cam1 4K, cam3 8K). Re-derive with `tests/thresholds.py` when
  a second 8K unit has a real game; the pass limits are set so real careful dots pass, so they are lenient on 1-2 m slips.
- **v3 is not ground truth**: cam3's real size and height are unknown (players say 39.1 × 20.4 m at 4.0 m; the dots alone
  say 4.35 m). Paint and the held-out circle are the independent checks.
- **Game frames need `mode`**: a 3840-wide Bunny frame does not name 8K/4K. `PitchMarks` has no `mode` field; the worker
  falls back to the still width or the camera's only profile. Suggest an additive `mode` in `PitchMarks`.
- **Contract ambiguity**: P5 says auto-measuring "wins only when the dots are missing or failed"; the brief said only
  `pass` dots replace it. The worker follows the brief (review dots → auto first, dots as fallback).
- The worker posts `source: "dots"`; today's API schema strips it and `applyCalibration` stores `source: "autocal"`.
- `autocal_session.py`'s first stage (`autocal.run`) still uses `LENS_DUO3`; only the polish stage gets the profile.
  Auto-measuring on an 8K cam3 recording has never run end to end.
- The 4K mode of cam3-lineage units has no measured profile (no 4K cam3 game with known geometry); it uses the stock lens.
