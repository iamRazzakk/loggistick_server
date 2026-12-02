import { StatusCodes } from "http-status-codes";
import { mongo } from "mongoose";
import ApiError from "../../../../errors/ApiErrors";
import { IGeofence, IGeoJSONPolygon } from "./counties.interface";

/**
 * Large boundary files (hundreds of thousands of points) do not fit in one
 * MongoDB document (16 MB limit): a county stores every geofence plus a
 * union copy. Boundaries are simplified before saving.
 *
 * 0.00001° ≈ 1.1 m: the shape is visually identical and points stay within
 * about a metre of the original line, which is far below GPS accuracy.
 * Measured on real county files: 557k points → 138k points (37 MB → 9 MB).
 */
export const GEOFENCE_SIMPLIFY_TOLERANCE_DEG = 0.00001;

/** Keep a safety margin under MongoDB's 16 MB document limit. */
const MAX_GEOMETRY_BYTES = 14 * 1024 * 1024;

type Ring = number[][];

const samePoint = (a: number[], b: number[]) => a[0] === b[0] && a[1] === b[1];

/**
 * RDP runs on windows of at most this many points (window ends are kept).
 * Plain RDP is O(n²) when every split is lopsided — a crafted zigzag of 40k
 * points took 4.6 s of blocking CPU. Windowing bounds it to O(n·W) worst case
 * (O(n log W) typical) and only keeps ~n/W extra points.
 */
const RDP_WINDOW = 512;

/** Ramer–Douglas–Peucker on one ring (iterative, so huge rings can't overflow the stack). */
const simplifyRing = (ring: Ring, tolerance: number): Ring => {
  // Drop consecutive duplicate points first.
  const pts: Ring = [];
  for (const p of ring) {
    if (!pts.length || !samePoint(pts[pts.length - 1], p)) pts.push(p);
  }
  if (pts.length > 1 && !samePoint(pts[0], pts[pts.length - 1]))
    pts.push(pts[0]);
  if (pts.length <= 4) return pts.length >= 4 ? pts : ring;

  const keep = new Uint8Array(pts.length);
  const last = pts.length - 1;
  const tol2 = tolerance * tolerance;
  const stack: Array<[number, number]> = [];
  for (let s = 0; s < last; s += RDP_WINDOW) {
    const e = Math.min(s + RDP_WINDOW, last);
    keep[s] = 1;
    keep[e] = 1;
    stack.push([s, e]);
  }

  while (stack.length) {
    const [start, end] = stack.pop() as [number, number];
    const [ax, ay] = pts[start];
    const [bx, by] = pts[end];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let maxDist = 0;
    let index = -1;
    for (let i = start + 1; i < end; i++) {
      const [px, py] = pts[i];
      let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const qx = ax + t * dx - px;
      const qy = ay + t * dy - py;
      const d2 = qx * qx + qy * qy;
      if (d2 > maxDist) {
        maxDist = d2;
        index = i;
      }
    }
    if (index > 0 && maxDist > tol2) {
      keep[index] = 1;
      stack.push([start, index], [index, end]);
    }
  }

  const out = pts.filter((_, i) => keep[i] === 1);
  // A valid ring needs 4 positions (3 corners + closing point).
  return out.length >= 4 ? out : pts;
};

// ---- Validity check -------------------------------------------------------
// Removing points can make a ring cross itself or another ring of the same
// polygon, and MongoDB refuses to index such polygons. Segments are bucketed
// in a grid so the check stays fast on polygons with 100k+ points.

type Segment = { ring: number; i: number; ax: number; ay: number; bx: number; by: number };

const orient = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) => {
  const v = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  return v > 0 ? 1 : v < 0 ? -1 : 0;
};

const onSegment = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) =>
  Math.min(ax, bx) <= cx &&
  cx <= Math.max(ax, bx) &&
  Math.min(ay, by) <= cy &&
  cy <= Math.max(ay, by);

const segmentsIntersect = (s: Segment, t: Segment) => {
  const o1 = orient(s.ax, s.ay, s.bx, s.by, t.ax, t.ay);
  const o2 = orient(s.ax, s.ay, s.bx, s.by, t.bx, t.by);
  const o3 = orient(t.ax, t.ay, t.bx, t.by, s.ax, s.ay);
  const o4 = orient(t.ax, t.ay, t.bx, t.by, s.bx, s.by);
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(s.ax, s.ay, s.bx, s.by, t.ax, t.ay)) return true;
  if (o2 === 0 && onSegment(s.ax, s.ay, s.bx, s.by, t.bx, t.by)) return true;
  if (o3 === 0 && onSegment(t.ax, t.ay, t.bx, t.by, s.ax, s.ay)) return true;
  if (o4 === 0 && onSegment(t.ax, t.ay, t.bx, t.by, s.bx, s.by)) return true;
  return false;
};

/**
 * Segment-pair tests allowed per check: ~64 per segment plus a floor. Real
 * boundaries need a handful per segment; a crafted dense/thin shape can push
 * the grid towards O(n²), so the check gives up ("unknown") instead.
 */
const crossingBudget = (segments: number) => 64 * segments + 1_000_000;

/**
 * True when any two non-adjacent edges of the polygon touch or cross;
 * "unknown" when the work budget ran out.
 */
const polygonHasCrossing = (rings: Ring[]): boolean | "unknown" => {
  const segs: Segment[] = [];
  const ringSizes: number[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  rings.forEach((ring, r) => {
    ringSizes[r] = ring.length - 1;
    for (let i = 0; i < ring.length - 1; i++) {
      const [ax, ay] = ring[i];
      const [bx, by] = ring[i + 1];
      segs.push({ ring: r, i, ax, ay, bx, by });
      minX = Math.min(minX, ax, bx);
      minY = Math.min(minY, ay, by);
      maxX = Math.max(maxX, ax, bx);
      maxY = Math.max(maxY, ay, by);
    }
  });
  if (segs.length < 4) return false;

  const cells = Math.max(1, Math.ceil(Math.sqrt(segs.length)));
  const cw = (maxX - minX) / cells || 1;
  const ch = (maxY - minY) / cells || 1;
  const grid = new Map<number, number[]>();
  const cellOf = (x: number, size: number, min: number) =>
    Math.min(cells - 1, Math.max(0, Math.floor((x - min) / size)));

  const adjacent = (s: Segment, t: Segment) => {
    if (s.ring !== t.ring) return false;
    const n = ringSizes[s.ring];
    const d = Math.abs(s.i - t.i);
    return d === 1 || d === n - 1;
  };

  let budget = crossingBudget(segs.length);
  for (let k = 0; k < segs.length; k++) {
    const s = segs[k];
    const x0 = cellOf(Math.min(s.ax, s.bx), cw, minX);
    const x1 = cellOf(Math.max(s.ax, s.bx), cw, minX);
    const y0 = cellOf(Math.min(s.ay, s.by), ch, minY);
    const y1 = cellOf(Math.max(s.ay, s.by), ch, minY);
    for (let gx = x0; gx <= x1; gx++) {
      for (let gy = y0; gy <= y1; gy++) {
        const key = gx * cells + gy;
        const bucket = grid.get(key);
        if (bucket) {
          budget -= bucket.length + 1;
          if (budget < 0) return "unknown";
          for (const other of bucket) {
            const t = segs[other];
            if (!adjacent(s, t) && segmentsIntersect(s, t)) return true;
          }
          bucket.push(k);
        } else {
          if (--budget < 0) return "unknown";
          grid.set(key, [k]);
        }
      }
    }
  }
  return false;
};

/**
 * Simplify one polygon, keeping it valid: if the result crosses itself, try
 * a finer tolerance, and fall back to the original rings as a last resort.
 */
const simplifyPolygon = (rings: Ring[], tolerance: number): Ring[] => {
  for (const tol of [tolerance, tolerance / 4, tolerance / 16]) {
    const simplified = rings.map((ring) => simplifyRing(ring, tol));
    const crossing = polygonHasCrossing(simplified);
    if (crossing === false) return simplified;
    // Too costly to verify: keep the original rings and let MongoDB's own
    // polygon validation decide (bad shapes → 400 via withGeofenceErrors).
    if (crossing === "unknown") return rings;
  }
  return rings;
};

export const simplifyGeometry = (
  geometry: IGeoJSONPolygon,
  tolerance = GEOFENCE_SIMPLIFY_TOLERANCE_DEG,
): IGeoJSONPolygon => {
  if (geometry.type === "Polygon") {
    return {
      type: "Polygon",
      coordinates: simplifyPolygon(geometry.coordinates as Ring[], tolerance),
    } as IGeoJSONPolygon;
  }
  return {
    type: "MultiPolygon",
    coordinates: (geometry.coordinates as unknown as Ring[][]).map((poly) =>
      simplifyPolygon(poly, tolerance),
    ),
  } as unknown as IGeoJSONPolygon;
};

export const simplifyGeofences = (geofences: IGeofence[]): IGeofence[] =>
  geofences.map((fence) =>
    fence.geometry
      ? { ...fence, geometry: simplifyGeometry(fence.geometry) }
      : fence,
  );

/** Reject boundaries that still would not fit in one county document. */
export const assertGeometryFitsDocument = (payload: {
  geofences?: IGeofence[];
  coversAreasGeoJSON?: IGeoJSONPolygon;
}) => {
  if (!payload.geofences?.length && !payload.coversAreasGeoJSON) return;
  const bytes = mongo.BSON.calculateObjectSize({
    geofences: payload.geofences ?? [],
    coversAreasGeoJSON: payload.coversAreasGeoJSON ?? null,
  });
  if (bytes > MAX_GEOMETRY_BYTES) {
    const mb = (bytes / (1024 * 1024)).toFixed(1);
    throw new ApiError(
      StatusCodes.REQUEST_TOO_LONG,
      `The geofence boundaries are too large to save (${mb} MB after simplification, limit 14 MB). ` +
        "Upload fewer files at once or use lower-detail boundary files.",
    );
  }
};
