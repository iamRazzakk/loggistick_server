import type { ICounty } from "../../serviceAndTariff";
import type { LngLat } from "./tripDistance";

/**
 * Inside / outside of a driving route against a funding source's geofences.
 *
 * The route counts as inside only when no part of it is more than
 * `toleranceMeters` outside the fences. The check is exact up to `SAMPLE_STEP_M / 2`:
 *  1. every crossing of a route segment with a fence edge is found, so each
 *     piece between crossings lies wholly inside or wholly outside;
 *  2. each piece's side is decided by a point-in-polygon test of its midpoint;
 *  3. outside pieces are walked every `SAMPLE_STEP_M` metres and the distance
 *     to the nearest fence edge is measured. The distance changes by at most
 *     one metre per metre walked, so a farther-out point cannot fall between
 *     two samples.
 * The tolerance keeps roads that run along the border (the map data of road
 * and fence each carry a few metres of error) from flipping a trip outside.
 */

type Ring = number[][];
type Polygon = Ring[];

/** Grid cell size used to find fence edges near a point or segment. */
const CELL_M = 250;
const SAMPLE_STEP_M = 1;

/** Polygons of the active fences: Polygon / MultiPolygon, rings of [lng, lat]. */
export const fencePolygonsOf = (
  county: Pick<ICounty, "geofences" | "coversAreasGeoJSON">,
): Polygon[] => {
  const fences = county.geofences ?? [];
  // When geofences exist they are the truth; the union copy can be stale.
  const geometries = fences.length
    ? fences.filter((fence) => fence && fence.isActive !== false).map((fence) => fence.geometry)
    : county.coversAreasGeoJSON
      ? [county.coversAreasGeoJSON]
      : [];
  const polygons: Polygon[] = [];
  for (const geometry of geometries) {
    if (!geometry || !Array.isArray(geometry.coordinates)) continue;
    if (geometry.type === "Polygon") {
      polygons.push(geometry.coordinates as unknown as Polygon);
    } else if (geometry.type === "MultiPolygon") {
      polygons.push(...(geometry.coordinates as unknown as Polygon[]));
    }
  }
  return polygons.filter(
    (polygon) => Array.isArray(polygon) && Array.isArray(polygon[0]) && polygon[0].length >= 4,
  );
};

/** Local flat projection in metres (equirectangular around the fence). */
type Projection = {
  lng0: number;
  lat0: number;
  kx: number;
  ky: number;
};

const makeProjection = (lng0: number, lat0: number): Projection => {
  const phi = (lat0 * Math.PI) / 180;
  return {
    lng0,
    lat0,
    kx: 111_412.84 * Math.cos(phi) - 93.5 * Math.cos(3 * phi),
    ky: 111_132.954 - 559.822 * Math.cos(2 * phi) + 1.175 * Math.cos(4 * phi),
  };
};

const project = (p: Projection, lng: number, lat: number): [number, number] => [
  (lng - p.lng0) * p.kx,
  (lat - p.lat0) * p.ky,
];

const unproject = (p: Projection, x: number, y: number): LngLat => [
  p.lng0 + x / p.kx,
  p.lat0 + y / p.ky,
];

export type FenceIndex = {
  projection: Projection;
  ax: Float64Array;
  ay: Float64Array;
  bx: Float64Array;
  by: Float64Array;
  polygonOf: Int32Array;
  polygonCount: number;
  cells: Map<number, number[]>;
  maxCx: number;
  seen: Int32Array;
  stamp: number;
};

const cellOf = (v: number) => Math.floor(v / CELL_M);
const cellKey = (cx: number, cy: number) => cx * 4_194_304 + cy;

export const buildFenceIndex = (polygons: Polygon[]): FenceIndex | null => {
  if (!polygons.length) return null;
  let latSum = 0;
  let lngSum = 0;
  let count = 0;
  for (const point of polygons[0][0]) {
    lngSum += point[0];
    latSum += point[1];
    count += 1;
  }
  const projection = makeProjection(lngSum / count, latSum / count);

  const ax: number[] = [];
  const ay: number[] = [];
  const bx: number[] = [];
  const by: number[] = [];
  const polygonOf: number[] = [];
  polygons.forEach((polygon, polygonIndex) => {
    for (const ring of polygon) {
      if (!Array.isArray(ring) || ring.length < 2) continue;
      for (let i = 1; i < ring.length; i += 1) {
        const [x1, y1] = project(projection, ring[i - 1][0], ring[i - 1][1]);
        const [x2, y2] = project(projection, ring[i][0], ring[i][1]);
        if (x1 === x2 && y1 === y2) continue;
        ax.push(x1);
        ay.push(y1);
        bx.push(x2);
        by.push(y2);
        polygonOf.push(polygonIndex);
      }
      // Close rings that were stored open.
      const first = ring[0];
      const last = ring[ring.length - 1];
      if (first[0] !== last[0] || first[1] !== last[1]) {
        const [x1, y1] = project(projection, last[0], last[1]);
        const [x2, y2] = project(projection, first[0], first[1]);
        ax.push(x1);
        ay.push(y1);
        bx.push(x2);
        by.push(y2);
        polygonOf.push(polygonIndex);
      }
    }
  });

  const cells = new Map<number, number[]>();
  let maxCx = -Infinity;
  for (let e = 0; e < ax.length; e += 1) {
    const cx0 = cellOf(Math.min(ax[e], bx[e]));
    const cx1 = cellOf(Math.max(ax[e], bx[e]));
    const cy0 = cellOf(Math.min(ay[e], by[e]));
    const cy1 = cellOf(Math.max(ay[e], by[e]));
    if (cx1 > maxCx) maxCx = cx1;
    for (let cx = cx0; cx <= cx1; cx += 1) {
      for (let cy = cy0; cy <= cy1; cy += 1) {
        const key = cellKey(cx, cy);
        const list = cells.get(key);
        if (list) list.push(e);
        else cells.set(key, [e]);
      }
    }
  }

  return {
    projection,
    ax: Float64Array.from(ax),
    ay: Float64Array.from(ay),
    bx: Float64Array.from(bx),
    by: Float64Array.from(by),
    polygonOf: Int32Array.from(polygonOf),
    polygonCount: polygons.length,
    cells,
    maxCx,
    seen: new Int32Array(ax.length),
    stamp: 0,
  };
};

const nextStamp = (index: FenceIndex) => {
  index.stamp += 1;
  if (index.stamp > 2_000_000_000) {
    index.seen.fill(0);
    index.stamp = 1;
  }
  return index.stamp;
};

/** Even-odd test per polygon (holes included); inside when inside any polygon. */
const isInside = (index: FenceIndex, x: number, y: number) => {
  const parity = new Uint8Array(index.polygonCount);
  const stamp = nextStamp(index);
  const cy = cellOf(y);
  for (let cx = cellOf(x); cx <= index.maxCx; cx += 1) {
    const list = index.cells.get(cellKey(cx, cy));
    if (!list) continue;
    for (const e of list) {
      if (index.seen[e] === stamp) continue;
      index.seen[e] = stamp;
      const y1 = index.ay[e];
      const y2 = index.by[e];
      if (y1 > y === y2 > y) continue;
      const xi = index.ax[e] + ((y - y1) * (index.bx[e] - index.ax[e])) / (y2 - y1);
      if (xi > x) parity[index.polygonOf[e]] ^= 1;
    }
  }
  return parity.some((bit) => bit === 1);
};

/** Distance to the nearest fence edge, or Infinity when none is within `radius`. */
const distanceToFence = (index: FenceIndex, x: number, y: number, radius: number) => {
  const stamp = nextStamp(index);
  let best = Infinity;
  for (let cx = cellOf(x - radius); cx <= cellOf(x + radius); cx += 1) {
    for (let cy = cellOf(y - radius); cy <= cellOf(y + radius); cy += 1) {
      const list = index.cells.get(cellKey(cx, cy));
      if (!list) continue;
      for (const e of list) {
        if (index.seen[e] === stamp) continue;
        index.seen[e] = stamp;
        const x1 = index.ax[e];
        const y1 = index.ay[e];
        const dx = index.bx[e] - x1;
        const dy = index.by[e] - y1;
        const len2 = dx * dx + dy * dy;
        let t = len2 > 0 ? ((x - x1) * dx + (y - y1) * dy) / len2 : 0;
        t = Math.max(0, Math.min(1, t));
        const d = Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
        if (d < best) best = d;
      }
    }
  }
  return best <= radius ? best : Infinity;
};

/** Route-segment parameters (0..1) where the segment meets a fence edge. */
const crossings = (index: FenceIndex, px: number, py: number, qx: number, qy: number) => {
  const stamp = nextStamp(index);
  const result: number[] = [];
  const rx = qx - px;
  const ry = qy - py;
  for (let cx = cellOf(Math.min(px, qx)); cx <= cellOf(Math.max(px, qx)); cx += 1) {
    for (let cy = cellOf(Math.min(py, qy)); cy <= cellOf(Math.max(py, qy)); cy += 1) {
      const list = index.cells.get(cellKey(cx, cy));
      if (!list) continue;
      for (const e of list) {
        if (index.seen[e] === stamp) continue;
        index.seen[e] = stamp;
        const sx = index.bx[e] - index.ax[e];
        const sy = index.by[e] - index.ay[e];
        const denom = rx * sy - ry * sx;
        if (denom === 0) continue; // parallel: the pieces either side settle it
        const wx = index.ax[e] - px;
        const wy = index.ay[e] - py;
        const t = (wx * sy - wy * sx) / denom;
        const u = (wx * ry - wy * rx) / denom;
        if (t > 0 && t < 1 && u >= 0 && u <= 1) result.push(t);
      }
    }
  }
  return result.sort((a, b) => a - b);
};

export type RouteZoneCheck = {
  inside: boolean;
  /** Route length lying outside the fences (border hugging included). */
  outsideMeters: number;
  /** First route point more than the tolerance outside, when there is one. */
  firstOutsidePoint: LngLat | null;
};

/** Checks a route line ([lng, lat] points in driving order) against the fences. */
export const checkRouteAgainstFences = (
  index: FenceIndex,
  line: LngLat[],
  toleranceMeters: number,
): RouteZoneCheck => {
  const proj = index.projection;
  const points = line.map(([lng, lat]) => project(proj, lng, lat));
  let outsideMeters = 0;
  let firstOutsidePoint: LngLat | null = null;

  const farOutside = (x: number, y: number) =>
    !isInside(index, x, y) &&
    distanceToFence(index, x, y, toleranceMeters) === Infinity;

  if (points.length === 1) {
    const [x, y] = points[0];
    if (farOutside(x, y)) firstOutsidePoint = unproject(proj, x, y);
    return { inside: firstOutsidePoint == null, outsideMeters: 0, firstOutsidePoint };
  }

  for (let i = 1; i < points.length; i += 1) {
    const [px, py] = points[i - 1];
    const [qx, qy] = points[i];
    const length = Math.hypot(qx - px, qy - py);
    if (length === 0) {
      if (firstOutsidePoint == null && farOutside(px, py)) {
        firstOutsidePoint = unproject(proj, px, py);
      }
      continue;
    }
    const breaks = [0, ...crossings(index, px, py, qx, qy), 1];
    for (let k = 1; k < breaks.length; k += 1) {
      const t0 = breaks[k - 1];
      const t1 = breaks[k];
      const pieceLength = (t1 - t0) * length;
      if (pieceLength <= 0) continue;
      const tm = (t0 + t1) / 2;
      if (isInside(index, px + tm * (qx - px), py + tm * (qy - py))) continue;
      outsideMeters += pieceLength;
      if (firstOutsidePoint != null) continue;
      const steps = Math.max(1, Math.ceil(pieceLength / SAMPLE_STEP_M));
      for (let s = 0; s <= steps; s += 1) {
        const t = t0 + ((t1 - t0) * s) / steps;
        const x = px + t * (qx - px);
        const y = py + t * (qy - py);
        if (distanceToFence(index, x, y, toleranceMeters) === Infinity) {
          firstOutsidePoint = unproject(proj, x, y);
          break;
        }
      }
    }
  }

  return {
    inside: firstOutsidePoint == null,
    outsideMeters: Math.round(outsideMeters),
    firstOutsidePoint,
  };
};

/**
 * Built indexes, keyed by county id + last update. Large counties have
 * ~140k fence points; building takes tens of milliseconds, so it is reused.
 */
const indexCache = new Map<string, FenceIndex | null>();
const INDEX_CACHE_MAX = 30;

export const fenceIndexFor = (
  county: Pick<ICounty, "geofences" | "coversAreasGeoJSON"> & {
    _id?: unknown;
    updatedAt?: Date | string;
  },
): FenceIndex | null => {
  const key =
    county._id != null && county.updatedAt != null
      ? `${String(county._id)}:${new Date(county.updatedAt).getTime()}`
      : null;
  if (key && indexCache.has(key)) return indexCache.get(key) ?? null;
  const index = buildFenceIndex(fencePolygonsOf(county));
  if (key) {
    if (indexCache.size >= INDEX_CACHE_MAX) {
      indexCache.delete(indexCache.keys().next().value as string);
    }
    indexCache.set(key, index);
  }
  return index;
};
