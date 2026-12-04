#!/opt/replay/venv/bin/python
"""thr_summary.py <thresholds.jsonl> - what the verdict signals look like for harmless vs harmful dot errors.

A case is HARMLESS when the fitted map moves <= 1.0 m (p95) from the clean dots' map, HARMFUL when it moves > 2.0 m
(p95) or > 4 m anywhere. For each family of sets (cam1 stock lens; cam3 with its profile + correction; cam3 stock) it
prints, per misplacement size, the median signals, then scores candidate thresholds: how many harmful cases would
pass, how many harmless ones would fail.
"""
import json
import sys
from collections import defaultdict

import numpy as np

rows = [json.loads(l) for l in open(sys.argv[1]) if '"error"' not in l]
fam = lambda r: "cam1" if r["set"].startswith("cam1") else ("cam3+profile" if r["set"].endswith("profile") else "cam3 stock")


def mag(w):
    if w == "clean":
        return "clean"
    if w.startswith(("size", "length", "height")):
        return w
    return "dot %s m" % w.split()[-2].lstrip("XY+-")


def harmless(r):
    return r["movedM"][1] <= 1.0 and r["movedM"][2] <= 2.5


def harmful(r):
    return r["movedM"][1] > 2.0 or r["movedM"][2] > 4.0


for f in ("cam1", "cam3+profile", "cam3 stock"):
    R = [r for r in rows if fam(r) == f]
    print("\n== %s (%d cases)" % (f, len(R)))
    g = defaultdict(list)
    for r in R:
        g[mag(r["what"])].append(r)
    for k in sorted(g, key=lambda s: (not s.startswith("clean"), not s.startswith("dot"), float(s.split()[1]) if s.startswith("dot") else 0, s)):
        rr = g[k]
        med = lambda key: np.median([x[key] for x in rr if x.get(key) is not None]) if any(x.get(key) is not None for x in rr) else float("nan")
        mv = np.array([x["movedM"] for x in rr])
        v3 = [x["vsV3"][1] for x in rr if x.get("vsV3")]
        print("  %-14s n=%3d  rms med %6.1f (max %6.1f)  worst med %6.1f  corr med %5.2f | map moved p95 med %5.2f max %5.2f | harmful %3d | vsV3 p95 med %s" % (
            k, len(rr), med("rms"), max(x["rms"] for x in rr), med("worstPx"), med("corrM"), np.median(mv[:, 1]), mv[:, 2].max(),
            sum(harmful(x) for x in rr), ("%.2f" % np.median(v3)) if v3 else "-"))
    dots = [r for r in R if r["what"] == "clean" or r["what"].split()[0] in ("nearLeft", "farLeft", "farRight", "nearRight", "halfwayFar")]
    good = [r for r in dots if harmless(r)]; bad = [r for r in dots if harmful(r)]
    print("  dot cases: harmless %d, harmful %d, between %d" % (len(good), len(bad), len(dots) - len(good) - len(bad)))
    if f == "cam3+profile":
        for mp in (1.5, 2.5, 3.0, 3.5):
            for rp in (20, 30, 40):
                ok = lambda r: r["corrM"] is not None and r["corrM"] <= mp and r["rms"] <= rp
                print("   pass if corr <= %.1f m and rms <= %2d px: harmful passing %3d/%d, harmless not passing %3d/%d" % (
                    mp, rp, sum(ok(r) for r in bad), len(bad), sum(not ok(r) for r in good), len(good)))
    else:
        for rp in (6, 8, 10, 12, 15, 20):
            print("   pass if rms <= %2d px: harmful passing %3d/%d, harmless not passing %3d/%d" % (
                rp, sum(r["rms"] <= rp for r in bad), len(bad), sum(r["rms"] > rp for r in good), len(good)))
        for rp in (20, 25, 30, 40):
            print("   fail if rms > %2d px: harmless failing %3d/%d, harmful not failing %3d/%d" % (
                rp, sum(r["rms"] > rp for r in good), len(good), sum(r["rms"] <= rp for r in bad), len(bad)))


# ---- three-way outcome of candidate rules (the shape pitch_fit.judge uses) ----
def cls(r):
    return "harmless" if harmless(r) else ("harmful" if harmful(r) else "between")


def stock_rule(a, b, wmax=60.0):
    return lambda r: "fail" if (r["rms"] > b or r["worstPx"] > wmax) else ("review" if r["rms"] > a else "pass")


def corr_rule(mp, mr, rmax):
    def f(r):
        if r["corrM"] is None:
            return "fail"            # correction skipped: a dot > 60 px off the lens model
        if r["corrM"] <= mp and r["rms"] <= rmax:
            return "pass"
        return "review" if r["corrM"] <= mr else "fail"
    return f


def show(name, R, rule):
    t = defaultdict(int)
    for r in R:
        t[(cls(r), rule(r))] += 1
    print("  %-34s" % name + "  ".join("%s: %3d/%3d/%3d" % (c, t[(c, "pass")], t[(c, "review")], t[(c, "fail")])
                                       for c in ("harmless", "between", "harmful")) + "   (pass/review/fail)")


print("\n== three-way outcomes on dot misplacements (+ clean)")
for f in ("cam1", "cam3 stock"):
    R = [r for r in rows if fam(r) == f and not r["what"].startswith(("size", "length", "height"))]
    print(f)
    for a, b in ((12, 30), (20, 40), (25, 40), (25, 50), (30, 60)):
        show("pass<=%d, fail>%d or a dot>60" % (a, b), R, stock_rule(a, b))
        show("pass<=%d, fail>%d (no dot rule)" % (a, b), R, stock_rule(a, b, 1e9))
        show("pass<=%d, fail>%d or a dot>90" % (a, b), R, stock_rule(a, b, 90))
R = [r for r in rows if fam(r) == "cam3+profile" and not r["what"].startswith(("size", "length", "height"))]
print("cam3+profile")
for mp, mr, rmax in ((2.5, 3.5, 30), (3.0, 4.0, 30), (3.0, 4.0, 40), (2.5, 4.0, 30)):
    show("corr<=%.1f & rms<=%d pass, corr<=%.1f review" % (mp, rmax, mr), R, corr_rule(mp, mr, rmax))
print("\n== typed numbers wrong (what the verdict says; these move the metres by design)")
for f in ("cam1", "cam3+profile", "cam3 stock"):
    for r in rows:
        if fam(r) == f and r["what"].startswith(("size", "length", "height")):
            rule = corr_rule(3.0, 4.0, 30) if f == "cam3+profile" else stock_rule(25, 40)
            print("  %-14s %-16s %-12s rms %5.1f corr %-5s -> %s" % (f, r["set"], r["what"], r["rms"], r["corrM"], rule(r)))
