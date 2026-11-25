/**
 * Admin identity board for Claim Match.
 *
 * A row is a proposed person and each part is a frame-bounded piece of a
 * tracker track. Automatic grouping is deliberately conservative: it compares
 * a new piece with every compatible piece in a row, not only the row's last
 * piece. Drag edits become same/different constraints and survive recompute.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useParams } from "wouter";
import { useAuth } from "@/lib/auth";
import type { ClaimIdentityBinding, TrackingIdentity, TrackingManifest } from "@workspace/api-client-react";
import { identityMapMatchesBundle } from "@/lib/claim-match-identities";
import { partitionPinned, reattachPinned } from "@/lib/pin-vouched";
import {
  restoreAcceptedBoard,
  type IdentityBoardDecision,
  type IdentityBoardPart,
  type IdentityBoardRow,
  type IdentityBoardSnapshot,
} from "@/lib/identity-board-state";

const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");
async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${basePath}/api${path}`, { ...init, credentials: "include" });
  if (!res.ok) throw new Error(`${path} -> ${res.status}`);
  return res.json() as Promise<T>;
}
async function get<T>(path: string): Promise<T> {
  return request<T>(path);
}

type Box = { frame: number; x: number; y: number; w: number; h: number };
type Track = { id: string; label?: string | null; startFrame: number; endFrame: number; boxes: Box[] };
type Segment = { segmentIndex: number; tracks: Track[] };
type Sprite = { f: number; j: string };
type Part = IdentityBoardPart;
type Row = IdentityBoardRow;
type Decision = IdentityBoardDecision;
type Drag =
  | { kind: "crop" | "row"; rowId: string; trackId?: string; frame?: number }
  | { kind: "parked"; decisionKey: string };
type HistoryEntry = { rows: Row[]; decisions: Decision[]; same: Set<string>; different: Set<string> };
type BoardSnapshot = IdentityBoardSnapshot;
type Crop = {
  trackId: string;
  frame: number;
  j?: string;
  boundary?: boolean;
  join?: { left: string; right: string };
};
type Issue = { rowId: string; message: string };

const K_PER_ROW = 14;
const MAX_GAP_SECONDS = 8;
const MAX_SPEED_MPS = 8;

function partKey(part: Part) {
  return `${part.trackId}:${part.fromFrame}-${part.toFrame}`;
}

function decisionKey(decision: Decision) {
  return `${decision.trackId}:${decision.fromFrame}-${decision.toFrame}`;
}

function pairKey(a: Part, b: Part) {
  const left = partKey(a);
  const right = partKey(b);
  return left < right ? `${left}|${right}` : `${right}|${left}`;
}

function boxAt(track: Track | undefined, frame: number): Box | null {
  if (!track?.boxes.length) return null;
  const boxes = track.boxes;
  let lo = 0;
  let hi = boxes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (boxes[mid].frame < frame) lo = mid + 1;
    else hi = mid;
  }
  const current = boxes[lo];
  const before = lo > 0 ? boxes[lo - 1] : current;
  return Math.abs(before.frame - frame) < Math.abs(current.frame - frame) ? before : current;
}

function segmentClock(trackId: string, manifest: TrackingManifest | null) {
  const index = /^s(\d+):/.exec(trackId)?.[1];
  const segment = index === undefined ? undefined : manifest?.segments?.find((item) => item.index === Number(index));
  const fps = segment?.frameRate && segment.frameRate > 0
    ? segment.frameRate
    : manifest?.frameRate && manifest.frameRate > 0 ? manifest.frameRate : 20;
  return { fps, startFrame: segment?.startFrame ?? 0, startSeconds: segment?.startSeconds ?? 0, hasSegment: Boolean(segment) };
}

function frameSeconds(trackId: string, frame: number, manifest: TrackingManifest | null) {
  const clock = segmentClock(trackId, manifest);
  return clock.hasSegment
    ? clock.startSeconds + (frame - clock.startFrame) / clock.fps
    : frame / clock.fps;
}

function partStartSeconds(part: Part, manifest: TrackingManifest | null) {
  return frameSeconds(part.trackId, part.fromFrame, manifest);
}

function partEndSeconds(part: Part, manifest: TrackingManifest | null) {
  return frameSeconds(part.trackId, part.toFrame + 1, manifest);
}

function overlaps(a: Part, b: Part, manifest: TrackingManifest | null) {
  return partStartSeconds(a, manifest) < partEndSeconds(b, manifest)
    && partStartSeconds(b, manifest) < partEndSeconds(a, manifest);
}

/** Elapsed span, rather than the sum of pieces (scattered appearances are long spans). */
function rowSpanSeconds(row: Row, manifest: TrackingManifest | null) {
  if (!row.parts.length) return 0;
  return Math.max(...row.parts.map((part) => partEndSeconds(part, manifest)))
    - Math.min(...row.parts.map((part) => partStartSeconds(part, manifest)));
}

function fmt(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function validTracks(all: Record<string, Track>) {
  return Object.values(all).filter((track) => track.boxes.length > 0);
}

function canReach(a: Part, b: Part, tracks: Record<string, Track>, manifest: TrackingManifest | null) {
  const earlier = partStartSeconds(a, manifest) <= partStartSeconds(b, manifest) ? a : b;
  const later = earlier === a ? b : a;
  const gap = frameSeconds(later.trackId, later.fromFrame, manifest)
    - frameSeconds(earlier.trackId, earlier.toFrame, manifest);
  if (gap <= 0 || gap > MAX_GAP_SECONDS) return false;
  const from = boxAt(tracks[earlier.trackId], earlier.toFrame);
  const to = boxAt(tracks[later.trackId], later.fromFrame);
  if (!from || !to) return false;
  const metresPerPixel = 1.75 / Math.max(from.h, 1);
  const distance = Math.hypot(
    to.x + to.w / 2 - (from.x + from.w / 2),
    to.y + to.h - (from.y + from.h),
  ) * metresPerPixel;
  return distance / Math.max(gap, 0.05) <= MAX_SPEED_MPS;
}

function stableRowId(parts: Part[], index: number) {
  const first = [...parts].sort((a, b) => a.fromFrame - b.fromFrame)[0];
  return first ? `p-${first.trackId}-${first.fromFrame}` : `p-${index + 1}`;
}

function findPriorRow(parts: Part[], priorRows: Row[]) {
  const partSet = new Set(parts.map(partKey));
  return priorRows
    .map((row) => ({ row, score: row.parts.filter((part) => partSet.has(partKey(part))).length }))
    .sort((a, b) => b.score - a.score)[0]?.row;
}

function buildRows(
  all: Record<string, Track>,
  manifest: TrackingManifest | null,
  pieces: Part[],
  same: Set<string>,
  different: Set<string>,
  priorRows: Row[],
): Row[] {
  const usable = new Set(validTracks(all).map((track) => track.id));
  const input = pieces.filter((part) => usable.has(part.trackId) && part.fromFrame <= part.toFrame);
  const parent = new Map(input.map((part) => [partKey(part), partKey(part)]));
  const find = (key: string): string => {
    let root = parent.get(key) ?? key;
    while (parent.get(root) && parent.get(root) !== root) root = parent.get(root)!;
    let cursor = key;
    while (parent.get(cursor) && parent.get(cursor) !== root) {
      const next = parent.get(cursor)!;
      parent.set(cursor, root);
      cursor = next;
    }
    return root;
  };
  const union = (a: string, b: string) => {
    if (!parent.has(a) || !parent.has(b)) return;
    const left = find(a);
    const right = find(b);
    if (left !== right) parent.set(right, left);
  };
  for (const pair of same) {
    const [a, b] = pair.split("|");
    union(a, b);
  }

  const components = new Map<string, Part[]>();
  for (const part of input) {
    const root = find(partKey(part));
    (components.get(root) ?? (components.set(root, []), components.get(root)!)).push(part);
  }
  const ordered = [...components.values()].sort((a, b) =>
    Math.min(...a.map((part) => part.fromFrame)) - Math.min(...b.map((part) => part.fromFrame)),
  );
  const groups: Part[][] = [];
  for (const component of ordered) {
    const candidates = groups.map((group, index) => {
      const blocked = component.some((a) => group.some((b) =>
        overlaps(a, b, manifest) || different.has(pairKey(a, b)),
      ));
      if (blocked) return null;
      const links = component.flatMap((a) => group.map((b) => canReach(a, b, all, manifest) ? 1 : 0)).reduce((sum, value) => sum + value, 0);
      if (!links) return null;
      const distance = component.reduce((sum, a) => sum + Math.min(
        ...group.map((b) => canReach(a, b, all, manifest)
          ? Math.abs(partStartSeconds(a, manifest) - partEndSeconds(b, manifest))
          : Number.POSITIVE_INFINITY),
      ), 0);
      return { index, score: distance / Math.max(1, links) };
    }).filter((candidate): candidate is { index: number; score: number } => Boolean(candidate));
    const best = candidates.sort((a, b) => a.score - b.score)[0];
    if (best) groups[best.index].push(...component);
    else groups.push(component);
  }

  return groups.map((parts, index) => {
    const prior = findPriorRow(parts, priorRows);
    return {
      id: prior?.id ?? stableRowId(parts, index),
      name: prior?.name ?? "",
      parts: parts.sort((a, b) => a.fromFrame - b.fromFrame || a.trackId.localeCompare(b.trackId)),
    };
  });
}

/**
 * Regroup everything EXCEPT what a player has personally vouched for.
 *
 * buildRows regroups every part by reachability, claim rows included, and the
 * server refuses any save that moves a vouched frame off its claim row (409,
 * "human-vouched fragment") -- so once one player had claimed, Recompute and
 * Save were both dead on that recording until every claim was released. The
 * board froze exactly when someone wanted to tidy it. The pure parts live in
 * lib/pin-vouched and are tested there.
 */
function buildRowsPinned(
  all: Record<string, Track>,
  manifest: TrackingManifest | null,
  pieces: Part[],
  same: Set<string>,
  different: Set<string>,
  priorRows: Row[],
  bindings: ClaimIdentityBinding[],
): Row[] {
  const { pinned, free } = partitionPinned(pieces, bindings);
  if (!pinned.size) return buildRows(all, manifest, pieces, same, different, priorRows);
  return reattachPinned(
    buildRows(all, manifest, free, same, different, priorRows),
    pinned,
    priorRows,
    (id, name, parts) => ({ id, name, parts }),
  );
}

function autoRows(all: Record<string, Track>, manifest: TrackingManifest) {
  const pieces = validTracks(all).map((track) => ({
    trackId: track.id,
    fromFrame: track.startFrame,
    toFrame: track.endFrame,
  }));
  return buildRows(all, manifest, pieces, new Set(), new Set(), []);
}

function deriveConstraints(rows: Row[]) {
  const same = new Set<string>();
  const different = new Set<string>();
  for (const row of rows) {
    for (let i = 0; i < row.parts.length; i++) {
      for (let j = i + 1; j < row.parts.length; j++) same.add(pairKey(row.parts[i], row.parts[j]));
    }
  }
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      for (const a of rows[i].parts) {
      for (const b of rows[j].parts) if (a.trackId === b.trackId
        && !(a.fromFrame <= b.toFrame && b.fromFrame <= a.toFrame)) different.add(pairKey(a, b));
      }
    }
  }
  return { same, different };
}

function mergeIntervals(intervals: Array<[number, number]>) {
  const sorted = intervals.filter(([start, end]) => end >= start).sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const interval of sorted) {
    const last = merged.at(-1);
    if (last && interval[0] <= last[1] + 1) last[1] = Math.max(last[1], interval[1]);
    else merged.push([...interval]);
  }
  return merged;
}

function mergeSeconds(intervals: Array<[number, number]>) {
  const sorted = intervals.filter(([start, end]) => end > start).sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const interval of sorted) {
    const last = merged.at(-1);
    if (last && interval[0] <= last[1] + 1e-6) last[1] = Math.max(last[1], interval[1]);
    else merged.push([...interval]);
  }
  return merged;
}

function metrics(rows: Row[], tracks: Record<string, Track>, manifest: TrackingManifest | null) {
  const allIntervals: Array<[number, number]> = [];
  const assignedIntervals: Array<[number, number]> = [];
  let unassignedPieces = 0;
  for (const track of validTracks(tracks)) {
    const clock = segmentClock(track.id, manifest);
    const covered = mergeIntervals(rows.flatMap((row) => row.parts
      .filter((part) => part.trackId === track.id)
      .map((part) => [Math.max(part.fromFrame, track.startFrame), Math.min(part.toFrame, track.endFrame)] as [number, number])));
    allIntervals.push([
      frameSeconds(track.id, track.startFrame, manifest),
      frameSeconds(track.id, track.endFrame + 1, manifest),
    ]);
    assignedIntervals.push(...covered.map(([start, end]) => [
      frameSeconds(track.id, start, manifest),
      frameSeconds(track.id, end + 1, manifest),
    ] as [number, number]));
    let cursor = track.startFrame;
    for (const [start, end] of covered) {
      if (start > cursor) unassignedPieces++;
      cursor = Math.max(cursor, end + 1);
    }
    if (cursor <= track.endFrame) unassignedPieces++;
  }
  const total = mergeSeconds(allIntervals).reduce((sum, [start, end]) => sum + end - start, 0);
  const assigned = mergeSeconds(assignedIntervals).reduce((sum, [start, end]) => sum + end - start, 0);
  return {
    assignedSeconds: assigned,
    assignedPercent: total ? (assigned / total) * 100 : 0,
    unassignedPieces,
    singlePieceRows: rows.filter((row) => row.parts.length === 1).length,
  };
}

function rowIssues(rows: Row[], tracks: Record<string, Track>, manifest: TrackingManifest | null): Issue[] {
  const issues: Issue[] = [];
  for (const row of rows) {
    const parts = [...row.parts].sort((a, b) => partStartSeconds(a, manifest) - partStartSeconds(b, manifest));
    for (let i = 1; i < parts.length; i++) {
      if (overlaps(parts[i - 1], parts[i], manifest)) {
        issues.push({ rowId: row.id, message: "overlapping pieces" });
      } else if (!canReach(parts[i - 1], parts[i], tracks, manifest)) {
        issues.push({ rowId: row.id, message: "pieces are not reachable/coexistent" });
      }
    }
  }
  return issues;
}

function serializeBoard(rows: Row[], decisions: Decision[], same: Set<string>, different: Set<string>) {
  return JSON.stringify({
    rows: rows.map((row) => ({
      id: row.id,
      name: row.name,
      parts: [...row.parts].sort((a, b) => partKey(a).localeCompare(partKey(b))),
    })).sort((a, b) => a.id.localeCompare(b.id)),
    decisions: [...decisions].sort((a, b) => decisionKey(a).localeCompare(decisionKey(b))),
    same: [...same].sort(),
    different: [...different].sort(),
  });
}

function addUnique(items: Crop[], item: Crop) {
  if (!items.some((current) => current.trackId === item.trackId && current.frame === item.frame)) items.push(item);
}

export default function IdentityBoard() {
  const params = useParams<{ id: string }>();
  const recordingId = Number(params.id);
  const [, setLocation] = useLocation();
  const { user, isAdmin, isLoading } = useAuth();
  const [manifest, setManifest] = useState<TrackingManifest | null>(null);
  const [tracks, setTracks] = useState<Record<string, Track>>({});
  const [sprites, setSprites] = useState<Record<string, Sprite[]>>({});
  const [rows, setRows] = useState<Row[]>([]);
  const [decisions, setDecisions] = useState<Decision[]>([]);
  const [status, setStatus] = useState("Loading…");
  const [drag, setDrag] = useState<Drag | null>(null);
  const [flash, setFlash] = useState("");
  const [saving, setSaving] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [same, setSame] = useState<Set<string>>(new Set());
  const [different, setDifferent] = useState<Set<string>>(new Set());
  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(null);
  const acceptedBoard = useRef<BoardSnapshot | null>(null);
  const [spriteCoverage, setSpriteCoverage] = useState<Array<{ name: string; ok: boolean; reason?: string }>>([]);
  const [bindings, setBindings] = useState<ClaimIdentityBinding[]>([]);
  /** What the identity map looked like when this board loaded. Echoed on save. */
  const identitiesFingerprintRef = useRef<string | null>(null);
  const nameBeforeEdit = useRef(new Map<string, string>());
  const cropCache = useRef(new Map<string, Crop[]>());
  const spriteReference = useRef(sprites);

  const duration = manifest?.duration ?? 1;
  const isDirty = savedSnapshot !== null && savedSnapshot !== serializeBoard(rows, decisions, same, different);

  useEffect(() => {
    if (spriteReference.current !== sprites) {
      spriteReference.current = sprites;
      cropCache.current.clear();
    }
  }, [sprites]);

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!isDirty) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [isDirty]);

  const userId = user?.id ?? null;
  useEffect(() => {
    if (!userId || !isAdmin || !recordingId) return;
    let cancelled = false;
    (async () => {
      try {
        const claim = await get<{ manifest: TrackingManifest; identitiesFingerprint?: string }>(`/recordings/${recordingId}/claim-match`);
        if (cancelled) return;
        setManifest(claim.manifest);
        identitiesFingerprintRef.current = claim.identitiesFingerprint ?? null;
        try {
          setBindings(await get<ClaimIdentityBinding[]>(`/admin/recordings/${recordingId}/claim-match/bindings`));
        } catch {
          setBindings([]);
        }
        const all: Record<string, Track> = {};
        const spr: Record<string, Sprite[]> = {};
        const coverage: Array<{ name: string; ok: boolean; reason?: string }> = [];
        for (const entry of claim.manifest.segments) {
          setStatus(`Loading ${entry.name}…`);
          const segment = await get<Segment>(`/recordings/${recordingId}/claim-match/segments/${entry.index}`);
          for (const track of segment.tracks) if (track.boxes.length) all[track.id] = track;
          try {
            const segmentSprites = await get<Record<string, Sprite[]>>(`/recordings/${recordingId}/claim-match/sprites/${entry.index}`);
            const matched = Object.keys(segmentSprites).filter((key) => segment.tracks.some((track) => track.id === key)).length;
            Object.assign(spr, segmentSprites);
            coverage.push(matched > 0
              ? { name: entry.name, ok: true }
              : { name: entry.name, ok: false, reason: `${Object.keys(segmentSprites).length} strips but none match this segment's track ids (e.g. ${Object.keys(segmentSprites)[0] ?? "-"} vs ${segment.tracks[0]?.id ?? "-"})` });
          } catch (error) {
            coverage.push({ name: entry.name, ok: false, reason: error instanceof Error && error.message.endsWith("404") ? "bundle carried no sprites for it" : (error instanceof Error ? error.message : "failed") });
          }
          if (cancelled) return;
        }
        const saved = claim.manifest.identities ?? [];
        const savedDecisions = (claim.manifest.identityDecisions ?? []) as Decision[];
        const usableSavedMap = saved.length > 0 && identityMapMatchesBundle(claim.manifest);
        const loadedRows = usableSavedMap
          ? saved.map((identity: TrackingIdentity) => ({ id: identity.id, name: identity.name ?? "", parts: identity.parts }))
          : autoRows(all, claim.manifest);
        const decisionKeys = new Set(savedDecisions.map(decisionKey));
        const initialRows = loadedRows
          .map((row) => ({ ...row, parts: row.parts.filter((part) => !decisionKeys.has(partKey(part))) }))
          .filter((row) => row.parts.length > 0);
        const initialConstraints = usableSavedMap ? deriveConstraints(initialRows) : { same: new Set<string>(), different: new Set<string>() };
        setTracks(all);
        setSprites(spr);
        setSpriteCoverage(coverage);
        setRows(initialRows);
        setDecisions(savedDecisions);
        setSame(initialConstraints.same);
        setDifferent(initialConstraints.different);
        setHistory([]);
        setSavedSnapshot(serializeBoard(initialRows, savedDecisions, initialConstraints.same, initialConstraints.different));
        acceptedBoard.current = {
          rows: initialRows.map((row) => ({ ...row, parts: row.parts.map((part) => ({ ...part })) })),
          decisions: savedDecisions.map((decision) => ({ ...decision })),
          same: new Set(initialConstraints.same),
          different: new Set(initialConstraints.different),
        };
        setStatus(saved.length > 0 && !usableSavedMap
          ? "Saved identity map does not match this tracking bundle. It was not applied; recompute and save a new map."
          : "");
      } catch (error) {
        setStatus(error instanceof Error ? error.message : "Could not load");
      }
    })();
    return () => { cancelled = true; };
  }, [userId, isAdmin, recordingId]);

  const releaseBinding = async (binding: ClaimIdentityBinding) => {
    const claimantName = binding.claimantName ?? "this claimant";
    const claimedAt = binding.claimedAt
      ? new Date(binding.claimedAt).toLocaleString()
      : "an unknown time";
    const confirmed = window.confirm(
      `Release ${claimantName}'s claim, made ${claimedAt}? This clears their human-vouched fragment lock and may allow the identity grouping to change.`,
    );
    if (!confirmed) return;

    setSaving(true);
    try {
      const released = await request<ClaimIdentityBinding>(`/admin/claim-match/bindings/${binding.id}/release`, {
        method: "POST",
      });
      setBindings((current) => current.map((binding) => binding.id === released.id ? released : binding));
      flashMessage("Vouched fragment released. The next identity-map save may regroup it.");
    } catch {
      flashMessage("Could not release this vouched fragment.", true);
    } finally {
      setSaving(false);
    }
  };

  const sortedRows = useMemo(() => [...rows].sort((a, b) => rowSpanSeconds(b, manifest) - rowSpanSeconds(a, manifest)), [rows, manifest]);
  const mainRows = useMemo(() => sortedRows.filter((row) => rowSpanSeconds(row, manifest) >= 20), [sortedRows, manifest]);
  const fragments = useMemo(() => sortedRows.filter((row) => rowSpanSeconds(row, manifest) < 20)
    .sort((a, b) => partStartSeconds(a.parts[0], manifest) - partStartSeconds(b.parts[0], manifest)), [sortedRows, manifest]);
  const issues = useMemo(() => rowIssues(rows, tracks, manifest), [rows, tracks, manifest]);
  const boardMetrics = useMemo(() => metrics(rows, tracks, manifest), [rows, tracks, manifest]);
  const parked = useMemo(
    () => decisions.filter((decision) => decision.action === "parked").sort((a, b) => a.fromFrame - b.fromFrame || decisionKey(a).localeCompare(decisionKey(b))),
    [decisions],
  );

  const cropsForRow = useCallback((row: Row): Crop[] => {
    const cacheKey = row.parts.map(partKey).sort().join("|");
    const cached = cropCache.current.get(cacheKey);
    if (cached) return cached;
    const items: Crop[] = [];
    const sortedParts = [...row.parts].sort((a, b) => a.fromFrame - b.fromFrame);
    const regular: Crop[] = [];
    for (const part of sortedParts) {
      const strips = (sprites[part.trackId] ?? []).filter((sprite) => sprite.f >= part.fromFrame && sprite.f <= part.toFrame);
      if (strips.length) strips.forEach((sprite) => regular.push({ trackId: part.trackId, frame: sprite.f, j: sprite.j }));
      else regular.push({ trackId: part.trackId, frame: part.fromFrame });
    }
    regular.sort((a, b) => a.frame - b.frame);
    if (regular.length <= K_PER_ROW) regular.forEach((item) => addUnique(items, item));
    else {
      const step = (regular.length - 1) / (K_PER_ROW - 1);
      for (let index = 0; index < K_PER_ROW; index++) addUnique(items, regular[Math.round(index * step)]);
    }
    for (let index = 1; index < sortedParts.length; index++) {
      const previous = sortedParts[index - 1];
      const current = sortedParts[index];
      const previousStrips = (sprites[previous.trackId] ?? []).filter((sprite) => sprite.f >= previous.fromFrame && sprite.f <= previous.toFrame);
      const currentStrips = (sprites[current.trackId] ?? []).filter((sprite) => sprite.f >= current.fromFrame && sprite.f <= current.toFrame);
      const before = previousStrips.slice(-2);
      const after = currentStrips.slice(0, 2);
      const join = { left: partKey(previous), right: partKey(current) };
      (before.length ? before : [{ f: previous.toFrame, j: "" }]).forEach((sprite) =>
        addUnique(items, { trackId: previous.trackId, frame: sprite.f, j: sprite.j, boundary: true, join }));
      (after.length ? after : [{ f: current.fromFrame, j: "" }]).forEach((sprite) =>
        addUnique(items, { trackId: current.trackId, frame: sprite.f, j: sprite.j, boundary: true, join }));
    }
    items.sort((a, b) => a.frame - b.frame || Number(Boolean(a.boundary)) - Number(Boolean(b.boundary)));
    cropCache.current.set(cacheKey, items);
    return items;
  }, [sprites]);

  const partForCrop = (row: Row, crop: Crop) =>
    row.parts.find((part) => part.trackId === crop.trackId && part.fromFrame <= crop.frame && crop.frame <= part.toFrame);

  const partScope = (part: Part) => {
    const start = fmt(frameSeconds(part.trackId, part.fromFrame, manifest));
    const end = fmt(frameSeconds(part.trackId, part.toFrame + 1, manifest));
    const track = tracks[part.trackId];
    const whole = track && track.startFrame === part.fromFrame && track.endFrame === part.toFrame;
    return `Fragment ${start}–${end} (${part.toFrame - part.fromFrame + 1} frames). ${
      whole ? "This crop represents the whole tracked fragment." : "This crop is a sample from the full tracked fragment."
    }`;
  };

  const decidePart = (rowId: string, crop: Crop, action: Decision["action"]) => {
    const row = rows.find((candidate) => candidate.id === rowId);
    const part = row && partForCrop(row, crop);
    if (!row || !part) return;
    const verb = action === "parked" ? "move this fragment to the holding panel" : "delete this fragment as a non-player";
    if (!window.confirm(`You are about to ${verb}.\n\n${partScope(part)}\n\nThis action applies to the whole fragment, not just the sampled thumbnail.`)) return;
    const nextRows = rows
      .map((candidate) => candidate.id === rowId
        ? { ...candidate, parts: candidate.parts.filter((current) => partKey(current) !== partKey(part)) }
        : candidate)
      .filter((candidate) => candidate.parts.length > 0);
    const nextDecisions = [
      ...decisions.filter((decision) => decisionKey(decision) !== partKey(part)),
      { ...part, action },
    ];
    commit(
      nextRows,
      action === "parked" ? `Parked ${partScope(part)}` : `Deleted ${partScope(part)}`,
      [],
      [],
      nextDecisions,
    );
  };

  const deleteParked = (decision: Decision) => {
    if (!window.confirm(`Delete this parked fragment as a non-player?\n\n${partScope(decision)}\n\nThis applies to the whole fragment.`)) return;
    const nextDecisions = decisions.map((current) =>
      decisionKey(current) === decisionKey(decision) ? { ...current, action: "deleted" as const } : current);
    commit(rows, `Deleted ${partScope(decision)}`, [], [], nextDecisions);
  };

  const moveParkedToRow = (decision: Decision, rowId: string) => {
    const target = rows.find((row) => row.id === rowId);
    if (!target || decision.action !== "parked") return;
      if (target.parts.some((part) => overlaps(part, decision, manifest))) {
      flashMessage("That fragment overlaps the target row in time and cannot be assigned there.", true);
      return;
    }
    const nextRows = rows.map((row) => row.id === rowId
      ? { ...row, parts: [...row.parts, decision].sort((a, b) => a.fromFrame - b.fromFrame) }
      : row);
    const nextDecisions = decisions.filter((current) => decisionKey(current) !== decisionKey(decision));
    const sameAdd = target.parts.map((part) => pairKey(part, decision));
    commit(nextRows, `Moved ${partScope(decision)} to ${target.name || target.id}`, sameAdd, [], nextDecisions);
  };

  const joinBoundary = (row: Row, join: { left: string; right: string }) => {
    const left = row.parts.find((part) => partKey(part) === join.left);
    const right = row.parts.find((part) => partKey(part) === join.right);
    if (!left || !right) return;
    const merged = left.trackId === right.trackId && left.toFrame + 1 >= right.fromFrame
      ? { ...left, fromFrame: Math.min(left.fromFrame, right.fromFrame), toFrame: Math.max(left.toFrame, right.toFrame) }
      : null;
    const nextRows = merged
      ? rows.map((candidate) => candidate.id !== row.id ? candidate : {
        ...candidate,
        parts: candidate.parts
          .filter((part) => partKey(part) !== partKey(left) && partKey(part) !== partKey(right))
          .concat(merged)
          .sort((a, b) => a.fromFrame - b.fromFrame),
      })
      : rows;
    commit(nextRows, merged ? "Joined adjacent pieces into one fragment" : `Joined the two pieces into ${row.name || row.id}`, [pairKey(left, right)]);
  };

  const suggestionFor = useCallback((row: Row): Row | null => {
    let best: { row: Row; score: number } | null = null;
    for (const candidate of sortedRows) {
      if (candidate.id === row.id) continue;
      if (candidate.parts.some((a) => row.parts.some((b) => overlaps(a, b, manifest)))) continue;
      const links = row.parts.flatMap((a) => candidate.parts.map((b) => canReach(a, b, tracks, manifest)
        ? Math.abs(partStartSeconds(a, manifest) - partEndSeconds(b, manifest))
        : Number.POSITIVE_INFINITY));
      const score = Math.min(...links);
      if (Number.isFinite(score) && (!best || score < best.score)) best = { row: candidate, score };
    }
    return best?.row ?? null;
  }, [manifest, sortedRows, tracks]);

  const flashMessage = useCallback((message: string, warning = false) => {
    setFlash(`${warning ? "Warning: " : ""}${message}`);
    window.setTimeout(() => setFlash(""), 3500);
  }, []);

  const commit = useCallback((
    next: Row[],
    message: string,
    sameAdd: string[] = [],
    differentAdd: string[] = [],
    nextDecisions = decisions,
  ) => {
    const nextSame = new Set(same);
    const nextDifferent = new Set(different);
    sameAdd.forEach((key) => {
      nextSame.add(key);
      nextDifferent.delete(key);
    });
    differentAdd.forEach((key) => {
      nextDifferent.add(key);
      nextSame.delete(key);
    });
    setHistory((historyEntries) => [...historyEntries.slice(-30), {
      rows,
      decisions: decisions.map((decision) => ({ ...decision })),
      same: new Set(same),
      different: new Set(different),
    }]);
    const recomputed = buildRowsPinned(tracks, manifest, next.flatMap((row) => row.parts), nextSame, nextDifferent, next, bindings);
    setSame(nextSame);
    setDifferent(nextDifferent);
    setRows(recomputed);
    setDecisions(nextDecisions);
    flashMessage(message);
  }, [bindings, decisions, different, flashMessage, manifest, rows, same, tracks]);

  const undo = () => {
    const previous = history.at(-1);
    if (!previous) return;
    setHistory((entries) => entries.slice(0, -1));
    setRows(previous.rows);
    setDecisions(previous.decisions);
    setSame(previous.same);
    setDifferent(previous.different);
    flashMessage("Undid the last edit");
  };

  const moveTail = (fromId: string, trackId: string, frame: number, toId: string) => {
    const from = rows.find((row) => row.id === fromId);
    if (!from || fromId === toId) return;
    const part = from.parts.find((candidate) => candidate.trackId === trackId && candidate.fromFrame <= frame && frame <= candidate.toFrame);
    if (!part) return;
    const head: Part | null = frame > part.fromFrame ? { ...part, toFrame: frame - 1 } : null;
    const tail: Part = { trackId, fromFrame: frame, toFrame: part.toFrame };
    const to = toId === "new" ? null : rows.find((row) => row.id === toId);
    if (to && to.parts.some((candidate) => overlaps(candidate, tail, manifest))) {
      flashMessage("Those two pieces overlap in time — they cannot be one person", true);
      return;
    }
    const next = rows.map((row) => {
      if (row.id === fromId) return { ...row, parts: row.parts.flatMap((candidate) => candidate === part ? (head ? [head] : []) : [candidate]) };
      if (to && row.id === toId) return { ...row, parts: [...row.parts, tail].sort((a, b) => a.fromFrame - b.fromFrame) };
      return row;
    });
    if (!to) next.push({ id: `p-${trackId}-${frame}`, name: "", parts: [tail] });
    const differentAdd: string[] = [];
    if (head) differentAdd.push(pairKey(head, tail));
    const sameAdd = to ? to.parts.map((candidate) => pairKey(candidate, tail)) : [];
    const at = fmt(frameSeconds(trackId, frame, manifest));
    commit(next, to ? `Moved ${at} onwards to ${to.name || to.id}` : `Split off a new person from ${at}`, sameAdd, differentAdd);
  };

  const mergeRows = (fromId: string, toId: string) => {
    const from = rows.find((row) => row.id === fromId);
    const to = rows.find((row) => row.id === toId);
    if (!from || !to || from === to) return;
    if (from.parts.some((a) => to.parts.some((b) => overlaps(a, b, manifest)))) {
      flashMessage("Those two pieces overlap in time — they cannot be one person", true);
      return;
    }
    const next = rows.filter((row) => row.id !== fromId).map((row) =>
      row.id === toId ? { ...row, parts: [...row.parts, ...from.parts].sort((a, b) => a.fromFrame - b.fromFrame) } : row,
    );
    commit(next, `Merged into ${to.name || to.id}`, from.parts.flatMap((a) => to.parts.map((b) => pairKey(a, b))));
  };

  const recompute = useCallback((message = "Recomputed grouping from the current constraints") => {
    const next = buildRowsPinned(tracks, manifest, rows.flatMap((row) => row.parts), same, different, rows, bindings);
    const before = new Map(rows.flatMap((row) => row.parts.map((part) => [partKey(part), row.id] as const)));
    const moved = next.flatMap((row) => row.parts).filter((part) => before.get(partKey(part)) !== rowIdForPart(next, part)).length;
    setHistory((historyEntries) => [...historyEntries.slice(-30), {
      rows,
      decisions: decisions.map((decision) => ({ ...decision })),
      same: new Set(same),
      different: new Set(different),
    }]);
    setRows(next);
    flashMessage(`${message}${moved ? ` · ${moved} piece${moved === 1 ? "" : "s"} moved` : ""}`);
  }, [bindings, decisions, different, flashMessage, manifest, rows, same, tracks]);

  const rename = (id: string, name: string) => setRows((current) => current.map((row) => row.id === id ? { ...row, name } : row));
  const finishRename = (id: string) => {
    const before = nameBeforeEdit.current.get(id);
    const current = rows.find((row) => row.id === id)?.name;
    nameBeforeEdit.current.delete(id);
    if (before !== undefined && current !== before) {
      setHistory((entries) => [...entries.slice(-30), {
        rows,
        decisions: decisions.map((decision) => ({ ...decision })),
        same: new Set(same),
        different: new Set(different),
      }]);
      flashMessage(`Renamed ${id}`);
    }
  };

  const save = async () => {
    const next = buildRowsPinned(tracks, manifest, rows.flatMap((row) => row.parts), same, different, rows, bindings);
    setSaving(true);
    const restoreAccepted = () => {
      if (!acceptedBoard.current) return;
      const restored = restoreAcceptedBoard(acceptedBoard.current);
      setRows(restored.rows);
      setDecisions(restored.decisions);
      setSame(restored.same);
      setDifferent(restored.different);
      setSavedSnapshot(serializeBoard(restored.rows, restored.decisions, restored.same, restored.different));
    };
    try {
      const saveMap = () => fetch(
        `${basePath}/api/admin/recordings/${recordingId}/identities`,
        {
          method: "PUT",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            bundleFingerprint: String(manifest?.provenance?.bundleFingerprint ?? ""),
            identitiesFingerprint: identitiesFingerprintRef.current ?? undefined,
            identities: next.map((row) => ({ id: row.id, name: row.name || null, parts: row.parts })),
            identityDecisions: decisions,
          }),
        },
      );
      const res = await saveMap();
      if (res.status === 409) {
        const body = await res.json().catch(() => null) as {
          error?: string;
          code?: string;
          lockedClaims?: number;
          lockedFragments?: number;
          requiresRelease?: boolean;
        } | null;
        if (body?.code === "identities_changed") {
          restoreAccepted();
          flashMessage(
            "Not saved: a player claimed themselves on this recording after you opened the board. Reload the board to see their row, then redo your change.",
            true,
          );
          return;
        }
        if (body?.requiresRelease) {
          restoreAccepted();
          flashMessage(
            `Change was not saved: ${body.lockedFragments ?? "A"} human-vouched fragment${body.lockedFragments === 1 ? "" : "s"} are locked. Release the affected claim before moving them.`,
            true,
          );
          return;
        } else {
          throw new Error(body?.error || "save -> 409");
        }
      }
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error || `save -> ${res.status}`);
      }
      const savedBody = await res.json().catch(() => null) as { identitiesFingerprint?: string } | null;
      if (savedBody?.identitiesFingerprint) identitiesFingerprintRef.current = savedBody.identitiesFingerprint;
      const acceptedConstraints = deriveConstraints(next);
      const accepted = {
        rows: next.map((row) => ({ ...row, parts: row.parts.map((part) => ({ ...part })) })),
        decisions: decisions.map((decision) => ({ ...decision })),
        same: acceptedConstraints.same,
        different: acceptedConstraints.different,
      };
      acceptedBoard.current = accepted;
      setRows(next);
      setSame(accepted.same);
      setDifferent(accepted.different);
      setSavedSnapshot(serializeBoard(next, decisions, accepted.same, accepted.different));
      flashMessage(`Saved ${next.length} people and refreshed grouping`);
    } catch (error) {
      restoreAccepted();
      flashMessage(`Change was not saved: ${error instanceof Error ? error.message : "Save failed"}`, true);
    } finally {
      setSaving(false);
    }
  };

  const leave = () => {
    if (isDirty && !window.confirm("You have unsaved identity edits. Leave without saving?")) return;
    setLocation("/admin");
  };

  const onDropRow = (toId: string) => {
    if (!drag) return;
    if (drag.kind === "parked") {
      const decision = decisions.find((candidate) => decisionKey(candidate) === drag.decisionKey);
      if (decision) moveParkedToRow(decision, toId);
    } else if (drag.kind === "row") {
      if (toId === "new") flashMessage("That row is already a separate person. Drag a crop to split it, or merge it into another row.", true);
      else mergeRows(drag.rowId, toId);
    } else if (drag.trackId && drag.frame !== undefined) moveTail(drag.rowId, drag.trackId, drag.frame, toId);
    setDrag(null);
  };

  if (isLoading) return <main className="idb"><p className="idb-status">Loading…</p></main>;
  if (!user || !isAdmin) return <main className="idb"><p className="idb-status">Admin only.</p></main>;

  const renderRow = (row: Row, compact: boolean) => {
    const crops = cropsForRow(row);
    const span = rowSpanSeconds(row, manifest);
    const suggestion = suggestionFor(row);
    const issue = issues.find((item) => item.rowId === row.id);
    return (
      <div
        key={row.id}
        className={`idb-row ${drag && drag.kind !== "parked" && drag.rowId !== row.id ? "is-target" : ""} ${issue ? "is-inconsistent" : ""}`}
        onDragOver={(event) => { if (drag && drag.kind !== "parked" && drag.rowId !== row.id) event.preventDefault(); }}
        onDrop={(event) => { event.preventDefault(); onDropRow(row.id); }}
        data-testid={`idb-row-${row.id}`}
      >
        <div className="idb-handle" draggable onDragStart={() => setDrag({ kind: "row", rowId: row.id })} onDragEnd={() => setDrag(null)} title="Drag the whole row onto another row to merge">
          <input
            className="idb-name"
            value={row.name}
            placeholder={row.id}
            onFocus={() => nameBeforeEdit.current.set(row.id, row.name)}
            onChange={(event) => rename(row.id, event.target.value)}
            onBlur={() => finishRename(row.id)}
            onClick={(event) => event.stopPropagation()}
          />
          <span className="idb-meta">{fmt(span)} · {row.parts.length} piece{row.parts.length === 1 ? "" : "s"}{issue ? ` · ${issue.message}` : ""}</span>
          <div className="idb-timeline" aria-hidden="true">
            {row.parts.map((part, index) => (
              <span key={`${partKey(part)}-${index}`} style={{ left: `${(partStartSeconds(part, manifest) / duration) * 100}%`, width: `${Math.max(0.3, ((partEndSeconds(part, manifest) - partStartSeconds(part, manifest)) / duration) * 100)}%` }} />
            ))}
          </div>
          {suggestion && (
            <button type="button" className="idb-suggest" onClick={() => mergeRows(row.id, suggestion.id)}>
              → {suggestion.name || suggestion.id}
            </button>
          )}
        </div>
        <div className="idb-strip">
          {crops.map((crop, index) => (
            <div
              key={`${crop.trackId}-${crop.frame}-${index}`}
              className={`idb-crop ${crop.boundary ? "is-boundary" : ""} ${drag?.kind === "crop" && drag.trackId === crop.trackId && drag.frame === crop.frame ? "is-dragging" : ""}`}
              draggable
              onDragStart={() => setDrag({ kind: "crop", rowId: row.id, trackId: crop.trackId, frame: crop.frame })}
              onDragEnd={() => setDrag(null)}
              title={`${fmt(frameSeconds(crop.trackId, crop.frame, manifest))} · ${crop.trackId} — thumbnail sample of the full fragment; drag to say "someone else from here"`}
            >
              {crop.join && (
                <button
                  type="button"
                  className="idb-join-marker"
                  onPointerDown={(event) => event.stopPropagation()}
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    joinBoundary(row, crop.join!);
                  }}
                  title="Join the two neighboring pieces"
                >
                  JOIN
                </button>
              )}
              {crop.j ? <img src={`data:image/jpeg;base64,${crop.j}`} alt="" /> : <span className="idb-nocrop" />}
              <small>{fmt(frameSeconds(crop.trackId, crop.frame, manifest))}</small>
              {partForCrop(row, crop) && (
                <span
                  className="idb-crop-actions"
                  onPointerDown={(event) => event.stopPropagation()}
                  onMouseDown={(event) => event.stopPropagation()}
                >
                  <button type="button" title="Remove the entire underlying fragment from this person" onClick={(event) => { event.stopPropagation(); decidePart(row.id, crop, "parked"); }}>
                    Remove from this person
                  </button>
                  <button type="button" onClick={(event) => { event.stopPropagation(); decidePart(row.id, crop, "deleted"); }}>
                    Delete
                  </button>
                </span>
              )}
            </div>
          ))}
        </div>
      </div>
    );
  };

  const renderHoldingEntry = (decision: Decision) => {
    const strips = (sprites[decision.trackId] ?? []).filter((sprite) => sprite.f >= decision.fromFrame && sprite.f <= decision.toFrame);
    const preview = strips[Math.floor(strips.length / 2)] ?? strips[0];
    return (
      <article
        key={decisionKey(decision)}
        className="idb-holding-entry"
        draggable
        onDragStart={() => setDrag({ kind: "parked", decisionKey: decisionKey(decision) })}
        onDragEnd={() => setDrag(null)}
        title="Drag this fragment onto a person row"
      >
        <div className="idb-holding-crop">
          {preview?.j ? <img src={`data:image/jpeg;base64,${preview.j}`} alt="" /> : <span className="idb-nocrop" />}
        </div>
        <div className="idb-holding-info">
          <strong>{fmt(frameSeconds(decision.trackId, decision.fromFrame, manifest))}–{fmt(frameSeconds(decision.trackId, decision.toFrame + 1, manifest))}</strong>
          <small>{decision.trackId} · {decision.toFrame - decision.fromFrame + 1} frames</small>
          <select
            defaultValue=""
            onChange={(event) => {
              if (event.target.value) moveParkedToRow(decision, event.target.value);
              event.currentTarget.value = "";
            }}
            aria-label={`Move ${decision.trackId} to a person`}
          >
            <option value="">Move to person…</option>
            {sortedRows.map((row) => <option key={row.id} value={row.id}>{row.name || row.id}</option>)}
          </select>
          <button type="button" onClick={() => deleteParked(decision)}>Delete — not a player</button>
        </div>
      </article>
    );
  };

  const countWarning = rows.length >= 180
    ? `${rows.length} people: the identity map limit is close${rows.length > 200 ? " — reduce rows before saving" : ""}.`
    : "";

  return (
    <main className="idb" dir="ltr" data-testid="page-identity-board">
      <header className="idb-header">
        <button type="button" className="idb-back" onClick={leave}>← Admin</button>
        <div>
          <h1>Who is who</h1>
          <p>{manifest?.label} · {rows.length} people · drag a crop to split, or a row handle to merge</p>
        </div>
        <div className="idb-actions">
          <button type="button" onClick={undo} disabled={!history.length}>Undo</button>
          <button type="button" onClick={() => recompute()} disabled={!rows.length}>Recompute</button>
          <button type="button" className="is-primary" onClick={save} disabled={saving || !rows.length}>{saving ? "Saving…" : "Save"}</button>
        </div>
      </header>
      {status && <p className={`idb-status ${status.includes("does not match") ? "is-warn" : ""}`}>{status}</p>}
      {flash && <p className={`idb-status ${flash.startsWith("Warning") ? "is-warn" : ""}`}>{flash}</p>}
      {bindings.some((binding) => binding.vouchedFragments.length > 0) && (
        <section className="idb-status is-warn">
          <strong>Human-vouched fragments are locked</strong>
          <p>Automatic grouping may move other pieces, but it cannot move these exact frame ranges. Release one only when an administrator has reviewed the claim.</p>
          <div className="idb-locks">
            {bindings.filter((binding) => binding.vouchedFragments.length > 0).map((binding) => (
              <div key={binding.id} className="idb-lock">
                <span>
                  <strong>{binding.claimantName ?? "Unknown claimant"}</strong>
                  {" · claimed "}
                  {binding.claimedAt ? new Date(binding.claimedAt).toLocaleString() : "date unavailable"}
                  {" · Binding #"}
                  {binding.id} · {binding.vouchedFragments.map((fragment) =>
                    `${fragment.trackId} ${fmt(frameSeconds(fragment.trackId, fragment.fromFrame, manifest))}–${fmt(frameSeconds(fragment.trackId, fragment.toFrame, manifest))}`).join(", ")}
                </span>
                <button type="button" onClick={() => void releaseBinding(binding)} disabled={saving}>
                  Release lock
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
      <div className="idb-metrics">
        <span>Assigned tracked time <b>{fmt(boardMetrics.assignedSeconds)}</b></span>
        <span>Unassigned pieces <b>{boardMetrics.unassignedPieces}</b></span>
        <span>Single-piece rows <b>{boardMetrics.singlePieceRows}</b></span>
        <span>Consistency <b>{issues.length ? `${issues.length} flagged` : "OK"}</b></span>
        {isDirty && <strong>Unsaved changes</strong>}
      </div>
      {countWarning && <p className="idb-status is-warn">{countWarning}</p>}
      {spriteCoverage.length > 0 && (
        <p className="idb-coverage">
          Crops: {spriteCoverage.map((coverage) => `${coverage.name} ${coverage.ok ? "✓" : `✗ (${coverage.reason})`}`).join(" · ")}
          {" · bundle: "}{manifest?.provenance?.linker ? String(manifest.provenance.linker).split(" (")[0] : "no provenance (original linker)"}
        </p>
      )}
      <div className="idb-layout">
        <div className="idb-board">
          <section className="idb-rows">{mainRows.map((row) => renderRow(row, false))}</section>
          <div className={`idb-newrow ${drag ? "is-target" : ""}`} onDragOver={(event) => { if (drag) event.preventDefault(); }} onDrop={(event) => { event.preventDefault(); onDropRow("new"); }}>
            Drop a crop here to make a new person
          </div>
          {fragments.length > 0 && (
            <section className="idb-frags">
              <h2>Short-span rows ({fragments.length}) — suggestions can join fragments too</h2>
              {fragments.map((row) => renderRow(row, true))}
            </section>
          )}
        </div>
        <aside className="idb-holding" data-testid="idb-holding-panel">
          <div className="idb-holding-header">
            <div>
              <h2>Holding panel</h2>
              <p>Parked fragments · earliest first</p>
            </div>
            <strong>{parked.length}</strong>
          </div>
          {parked.length === 0
            ? <p className="idb-holding-empty">Fragments removed from a person stay here until you know where they belong.</p>
            : parked.map(renderHoldingEntry)}
        </aside>
      </div>
    </main>
  );
}

function rowIdForPart(rows: Row[], part: Part) {
  return rows.find((row) => row.parts.some((candidate) => partKey(candidate) === partKey(part)))?.id;
}