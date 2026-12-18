// The Office's floor plan (Office.tsx): walls, door, furniture, desks and the places to rest or to
// wait, for a team of a given size. The room grows with the team: desks come in pods of four, and
// each pod adds floor. Pure geometry (no React, no three.js), so it can be tested on its own.
//
// Seen from the camera (front right), the room is: two lounges on the left (games at the back,
// sofa and books at the front) with the door between them, the helpers' pods in the middle, and
// core's desk in the back-right corner with room in front of it for whoever waits for the human.

export type Vec2 = { x: number; z: number };
export type Rect = { minX: number; maxX: number; minZ: number; maxZ: number };
export interface Opening {
  from: number;
  to: number;
  bottom: number;
  top: number;
}

export type Activity = "type" | "slump" | "tap" | "relax" | "look" | "read" | "mug" | "idle" | "wave" | "oversee" | "play" | "game";

/** A place an agent goes to: where it walks to, where it then sits (if it does), which way it faces. */
export interface SpotDef {
  approach: Vec2;
  seat?: Vec2;
  yaw: number;
  activity: Activity;
  /** A low seat (a bean bag). */
  low?: boolean;
  /** Out through the door (a stopped agent). */
  leave?: boolean;
}

export interface DeskPlace {
  at: Vec2;
  yaw: number;
  seat: Vec2;
  /** Which way whoever sits there faces (towards the desk). */
  seatYaw: number;
}

export type Furniture =
  | { kind: "sofa"; at: Vec2; length: number }
  | { kind: "armchair"; at: Vec2; yaw: number }
  | { kind: "coffee-table"; at: Vec2 }
  | { kind: "bookshelf"; at: Vec2; yaw: number }
  | { kind: "lamp"; at: Vec2 }
  | { kind: "plant"; at: Vec2; scale?: number }
  | { kind: "pinball"; at: Vec2 }
  | { kind: "tv"; at: Vec2 }
  | { kind: "beanbag"; at: Vec2; yaw: number; color: number }
  | { kind: "cooler"; at: Vec2 }
  | { kind: "whiteboard"; x: number; width: number }
  | { kind: "rug"; at: Vec2; w: number; d: number; tone: "accent" | "green" | "amber"; opacity: number };

export interface Layout {
  floor: Rect;
  door: { from: number; to: number; height: number };
  /** Beyond the door, out of the room: where a stopped agent goes, and where a new one comes from. */
  outside: Vec2;
  doorstep: Vec2;
  backWindows: Opening[];
  leftWindows: Opening[];
  /** The helpers' desks, in the order they're handed out. */
  desks: DeskPlace[];
  /** core's desk, in the corner, and where core stands between turns. */
  lead: DeskPlace & { stand: Vec2 };
  /** In front of core's desk, nearest first: where helpers wait for the human. */
  waiting: Vec2[];
  /** Places to rest, the nicest first. */
  rest: SpotDef[];
  furniture: Furniture[];
  obstacles: Rect[];
  /** For the camera: the middle of the room and how much of it has to fit. */
  center: Vec2;
  size: number;
}

export const WALL_H = 2.7;
export const WALL_T = 0.18;
export const DESK = { w: 1.5, d: 0.72, h: 0.74, seatGap: 0.52, seatY: 0.45 };
export const CHAR_R = 0.26;
/** Where the camera looks from, relative to what it looks at. */
export const VIEW = { x: 12, y: 9.9, z: 13.4 };
/** A character with this yaw faces the viewer. */
export const VIEW_YAW = Math.atan2(VIEW.x, VIEW.z);

/** Pods of four desks: two facing the viewer, two facing them back to back. */
const POD = 4;
const POD_W = 4.6;
const POD_D = 5.2;
const LOUNGE_W = 8.4;
const SIDE_W = 5.2;
const MIN_DEPTH = 11;

export function yawTowards(from: Vec2, to: Vec2): number {
  return Math.atan2(to.x - from.x, to.z - from.z);
}

export function rotate(v: Vec2, yaw: number): Vec2 {
  return { x: v.x * Math.cos(yaw) + v.z * Math.sin(yaw), z: -v.x * Math.sin(yaw) + v.z * Math.cos(yaw) };
}

export function deskPlace(at: Vec2, yaw: number): DeskPlace {
  const o = rotate({ x: 0, z: DESK.d / 2 + DESK.seatGap }, yaw);
  return { at, yaw, seat: { x: at.x + o.x, z: at.z + o.z }, seatYaw: yaw + Math.PI };
}

/** A (possibly turned) footprint, as the box around it. */
export function footprint(at: Vec2, w: number, d: number, yaw = 0): Rect {
  const hx = Math.abs((w / 2) * Math.cos(yaw)) + Math.abs((d / 2) * Math.sin(yaw));
  const hz = Math.abs((w / 2) * Math.sin(yaw)) + Math.abs((d / 2) * Math.cos(yaw));
  return { minX: at.x - hx, maxX: at.x + hx, minZ: at.z - hz, maxZ: at.z + hz };
}

/** How many pods a number of helpers needs (always one, so a new team has desks to go to). */
export function podsFor(helpers: number): number {
  return Math.max(1, Math.ceil(helpers / POD));
}

export function computeLayout(pods: number): Layout {
  pods = Math.max(1, Math.floor(pods));
  const rows = Math.ceil(Math.sqrt(pods / 2.2));
  const cols = Math.ceil(pods / rows);
  const W = LOUNGE_W + cols * POD_W + SIDE_W;
  const D = Math.max(MIN_DEPTH, 4.6 + (rows - 1) * POD_D + 0.6);
  const floor: Rect = { minX: 0, maxX: W, minZ: 0, maxZ: D };
  const doorZ = D / 2;
  const door = { from: doorZ - 0.6, to: doorZ + 0.6, height: 2.2 };
  const furniture: Furniture[] = [];
  const obstacles: Rect[] = [];
  const rest: SpotDef[] = [];
  const block = (r: Rect) => obstacles.push(r);

  // The helpers' pods, back row first; in each, the two desks facing the viewer first.
  const desks: DeskPlace[] = [];
  const podZ0 = Math.max(2.3, (D - (rows - 1) * POD_D) / 2 - 0.5);
  for (let i = 0; i < pods; i++) {
    const r = Math.floor(i / cols);
    const c = i % cols;
    const px = LOUNGE_W + POD_W * (c + 0.5);
    const pz = podZ0 + POD_D * r;
    for (const [dz, yaw] of [[-0.38, Math.PI], [0.38, 0]] as const) {
      for (const s of [-1, 1]) desks.push(deskPlace({ x: px + s * 0.78, z: pz + dz }, yaw));
    }
  }
  for (const d of desks) block(footprint(d.at, DESK.w, DESK.d, d.yaw));
  const deskMinZ = Math.min(...desks.map((d) => d.at.z)) - 2.1;
  const deskMaxZ = Math.max(...desks.map((d) => d.at.z)) + 2.1;
  furniture.push({ kind: "rug", at: { x: LOUNGE_W + (cols * POD_W) / 2, z: (deskMinZ + deskMaxZ) / 2 }, w: cols * POD_W - 0.4, d: deskMaxZ - deskMinZ, tone: "accent", opacity: 0.06 });
  const backWindows: Opening[] = Array.from({ length: cols }, (_, c) => {
    const x = LOUNGE_W + POD_W * (c + 0.5);
    return { from: x - 1.3, to: x + 1.3, bottom: 0.95, top: 2.25 };
  });

  // core's corner: back right, turned to look over the room (and at the viewer).
  const leadSeatYaw = -0.35;
  const lead = { ...deskPlace({ x: W - 2.3, z: 1.9 }, leadSeatYaw - Math.PI), stand: { x: W - 0.95, z: 2.8 } };
  block(footprint(lead.at, DESK.w, DESK.d, lead.yaw));
  furniture.push({ kind: "rug", at: { x: W - 2.4, z: 2.2 }, w: 4.2, d: 3.6, tone: "amber", opacity: 0.1 });
  furniture.push({ kind: "whiteboard", x: W - 2.4, width: 2.0 });
  furniture.push({ kind: "plant", at: { x: W - 0.45, z: 0.45 }, scale: 1.2 });
  block({ minX: W - 0.75, maxX: W - 0.15, minZ: 0.15, maxZ: 0.75 });

  // In front of core's desk, for whoever waits for the human: nearest to it first.
  const waiting: Vec2[] = [];
  for (let z = 4.3; z <= D - 0.7; z += 0.8) for (let x = W - 4.6; x <= W - 0.55; x += 0.8) waiting.push({ x, z });
  const waitFrom = { x: W - 2.3, z: 3.6 };
  waiting.sort((a, b) => Math.hypot(a.x - waitFrom.x, a.z - waitFrom.z) - Math.hypot(b.x - waitFrom.x, b.z - waitFrom.z));

  // The games corner, at the back of the left side: a pinball machine, and a video game with bean bags.
  const tv = { x: 4.6, z: 0.35 };
  furniture.push({ kind: "rug", at: { x: 4.4, z: 2.0 }, w: 5.2, d: 3.4, tone: "green", opacity: 0.1 });
  furniture.push({ kind: "pinball", at: { x: 1.2, z: 0.75 } });
  block({ minX: 0.85, maxX: 1.55, minZ: 0.1, maxZ: 1.4 });
  furniture.push({ kind: "tv", at: tv });
  block({ minX: tv.x - 0.9, maxX: tv.x + 0.9, minZ: 0.1, maxZ: 0.6 });
  const bags = [{ x: 3.7, z: 2.3 }, { x: 4.6, z: 2.5 }, { x: 5.5, z: 2.3 }];
  bags.forEach((b, i) => {
    const yaw = yawTowards(b, tv);
    furniture.push({ kind: "beanbag", at: b, yaw, color: i });
    rest.push({ approach: { x: b.x, z: b.z + 0.7 }, seat: b, yaw, activity: "game", low: true });
  });
  rest.push({ approach: { x: 1.2, z: 1.85 }, yaw: Math.PI, activity: "play" });

  // The quiet corner, at the front of the left side: a sofa, armchairs, a lamp and books.
  const zr = (door.to + D) / 2;
  furniture.push({ kind: "rug", at: { x: 2.7, z: zr }, w: 5.0, d: 3.8, tone: "accent", opacity: 0.12 });
  furniture.push({ kind: "sofa", at: { x: 0.55, z: zr }, length: 2.6 });
  block({ minX: 0.1, maxX: 1.0, minZ: zr - 1.3, maxZ: zr + 1.3 });
  const sofa = [-0.8, 0, 0.8].map((dz) => ({ approach: { x: 1.9, z: zr + dz }, seat: { x: 1.25, z: zr + dz }, yaw: Math.PI / 2, activity: "relax" as Activity }));
  furniture.push({ kind: "coffee-table", at: { x: 2.6, z: zr } });
  block({ minX: 2.25, maxX: 2.95, minZ: zr - 0.55, maxZ: zr + 0.55 });
  const chairs = [-0.95, 0.95].map((dz) => {
    const at = { x: 4.1, z: zr + dz };
    furniture.push({ kind: "armchair", at, yaw: -Math.PI / 2 });
    return { approach: { x: 4.85, z: at.z }, seat: at, yaw: -Math.PI / 2, activity: "relax" as Activity };
  });
  furniture.push({ kind: "lamp", at: { x: 0.4, z: zr - 1.75 } });
  block({ minX: 0.2, maxX: 0.6, minZ: zr - 1.95, maxZ: zr - 1.55 });
  // A bookshelf between the lounge and the desks, its books towards the room (and the viewer).
  const shelf = { x: LOUNGE_W - 0.9, z: zr };
  furniture.push({ kind: "bookshelf", at: shelf, yaw: Math.PI / 2 });
  block({ minX: shelf.x - 0.25, maxX: shelf.x + 0.25, minZ: zr - 1.05, maxZ: zr + 1.05 });
  furniture.push({ kind: "plant", at: { x: 0.45, z: D - 0.45 } });
  block({ minX: 0.2, maxX: 0.7, minZ: D - 0.7, maxZ: D - 0.2 });
  furniture.push({ kind: "cooler", at: { x: LOUNGE_W - 0.5, z: 0.45 } });
  block({ minX: LOUNGE_W - 0.75, maxX: LOUNGE_W - 0.25, minZ: 0.2, maxZ: 0.7 });
  furniture.push({ kind: "plant", at: { x: 2.6, z: 0.4 }, scale: 0.9 });
  block({ minX: 2.4, maxX: 2.8, minZ: 0.2, maxZ: 0.6 });
  const leftWindows: Opening[] = [{ from: 1.6, to: Math.min(3.8, door.from - 0.6), bottom: 0.95, top: 2.25 }];

  rest.unshift(...sofa, ...chairs);
  rest.push(
    { approach: { x: shelf.x + 0.85, z: zr }, yaw: -Math.PI / 2, activity: "read" },
    { approach: { x: 0.75, z: 2.7 }, yaw: -Math.PI / 2, activity: "look" },
    { approach: { x: LOUNGE_W - 0.5, z: 1.35 }, yaw: Math.PI, activity: "mug" },
    { approach: { x: 2.6, z: 3.1 }, yaw: yawTowards({ x: 2.6, z: 3.1 }, tv), activity: "idle" },
    { approach: { x: 6.6, z: 2.8 }, yaw: yawTowards({ x: 6.6, z: 2.8 }, tv), activity: "idle" },
  );

  // More places to stand in the lounges for a large team: free floor, away from the door's way.
  const taken = () => rest.flatMap((s) => [s.approach, ...(s.seat ? [s.seat] : [])]);
  const hubs = [tv, { x: 2.7, z: zr }];
  const extra: SpotDef[] = [];
  for (let z = 0.9; z <= D - 0.9; z += 0.9) {
    for (let x = 0.9; x <= LOUNGE_W - 1.3; x += 0.9) {
      const p = { x, z };
      if (x < 3.4 && Math.abs(z - doorZ) < 1.5) continue;
      if (obstacles.some((o) => x > o.minX - 0.6 && x < o.maxX + 0.6 && z > o.minZ - 0.6 && z < o.maxZ + 0.6)) continue;
      if ([...taken(), ...extra.map((s) => s.approach)].some((t) => Math.hypot(t.x - x, t.z - z) < 0.8)) continue;
      const hub = hubs.reduce((a, b) => (Math.hypot(a.x - x, a.z - z) <= Math.hypot(b.x - x, b.z - z) ? a : b));
      extra.push({ approach: p, yaw: yawTowards(p, hub), activity: extra.length % 3 === 1 ? "mug" : "idle" });
    }
  }
  const nearHub = (s: SpotDef) => Math.min(...hubs.map((h) => Math.hypot(h.x - s.approach.x, h.z - s.approach.z)));
  extra.sort((a, b) => nearHub(a) - nearHub(b));
  rest.push(...extra);

  return {
    floor,
    door,
    outside: { x: -0.9, z: doorZ },
    doorstep: { x: 0.9, z: doorZ },
    backWindows,
    leftWindows,
    desks,
    lead,
    waiting,
    rest,
    furniture,
    obstacles,
    center: { x: W / 2, z: D / 2 },
    size: Math.max(W, D * 1.35),
  };
}

/* ------------------------------------------------------------------ */
/* Navigation: occupancy grid + A* (concept from agent-office-3d)     */
/* ------------------------------------------------------------------ */

export class NavGrid {
  readonly cell = 0.35;
  readonly floor: Rect;
  readonly cols: number;
  readonly rows: number;
  readonly blocked: Uint8Array;

  constructor(floor: Rect, obstacles: Rect[]) {
    this.floor = floor;
    this.cols = Math.round((floor.maxX - floor.minX) / this.cell);
    this.rows = Math.round((floor.maxZ - floor.minZ) / this.cell);
    this.blocked = new Uint8Array(this.cols * this.rows);
    const r = CHAR_R + 0.02;
    for (let row = 0; row < this.rows; row++) {
      const z = floor.minZ + (row + 0.5) * this.cell;
      for (let col = 0; col < this.cols; col++) {
        const x = floor.minX + (col + 0.5) * this.cell;
        // The back and left walls; the front and right edges are open, but nobody walks off the floor.
        let b = x < floor.minX + 0.35 + r || x > floor.maxX - 0.35 || z < floor.minZ + 0.35 + r || z > floor.maxZ - 0.35;
        if (!b) {
          for (const o of obstacles) {
            if (x > o.minX - r && x < o.maxX + r && z > o.minZ - r && z < o.maxZ + r) {
              b = true;
              break;
            }
          }
        }
        this.blocked[row * this.cols + col] = b ? 1 : 0;
      }
    }
  }

  colOf(x: number) {
    return Math.floor((x - this.floor.minX) / this.cell);
  }
  rowOf(z: number) {
    return Math.floor((z - this.floor.minZ) / this.cell);
  }
  centerX(c: number) {
    return this.floor.minX + (c + 0.5) * this.cell;
  }
  centerZ(r: number) {
    return this.floor.minZ + (r + 0.5) * this.cell;
  }
  free(c: number, r: number) {
    return c >= 0 && r >= 0 && c < this.cols && r < this.rows && this.blocked[r * this.cols + c] === 0;
  }
  walkable(x: number, z: number) {
    return this.free(this.colOf(x), this.rowOf(z));
  }

  /** Samples along the segment; enough for the coarse grid. */
  lineOfSight(ax: number, az: number, bx: number, bz: number): boolean {
    const dist = Math.hypot(bx - ax, bz - az);
    const steps = Math.max(1, Math.ceil(dist / (this.cell * 0.5)));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      if (!this.walkable(ax + (bx - ax) * t, az + (bz - az) * t)) return false;
    }
    return true;
  }

  nearestFree(x: number, z: number, maxRing = 10): Vec2 | null {
    const c0 = this.colOf(x);
    const r0 = this.rowOf(z);
    if (this.free(c0, r0)) return { x: this.centerX(c0), z: this.centerZ(r0) };
    for (let ring = 1; ring <= maxRing; ring++) {
      let best: Vec2 | null = null;
      let bestD = Infinity;
      for (let dr = -ring; dr <= ring; dr++) {
        for (let dc = -ring; dc <= ring; dc++) {
          if (Math.max(Math.abs(dr), Math.abs(dc)) !== ring) continue;
          const c = c0 + dc;
          const r = r0 + dr;
          if (!this.free(c, r)) continue;
          const d = (this.centerX(c) - x) ** 2 + (this.centerZ(r) - z) ** 2;
          if (d < bestD) {
            bestD = d;
            best = { x: this.centerX(c), z: this.centerZ(r) };
          }
        }
      }
      if (best) return best;
    }
    return null;
  }
}

const DIRS = [
  [1, 0, 1],
  [-1, 0, 1],
  [0, 1, 1],
  [0, -1, 1],
  [1, 1, Math.SQRT2],
  [1, -1, Math.SQRT2],
  [-1, 1, Math.SQRT2],
  [-1, -1, Math.SQRT2],
] as const;

function octile(dc: number, dr: number) {
  const ax = Math.abs(dc);
  const az = Math.abs(dr);
  return Math.max(ax, az) + (Math.SQRT2 - 1) * Math.min(ax, az);
}

/** A* over free cells (8-way, no corner cutting). Runs only when a goal changes. */
function astar(nav: NavGrid, sc: number, sr: number, gc: number, gr: number): number[] | null {
  const cols = nav.cols;
  const n = cols * nav.rows;
  const start = sr * cols + sc;
  const goal = gr * cols + gc;
  if (start === goal) return [start];
  const g = new Float32Array(n).fill(Infinity);
  const came = new Int32Array(n).fill(-1);
  const closed = new Uint8Array(n);
  const open: number[] = [start];
  g[start] = 0;
  while (open.length > 0) {
    let bestAt = 0;
    let bestF = Infinity;
    for (let i = 0; i < open.length; i++) {
      const idx = open[i];
      const f = g[idx] + octile(gc - (idx % cols), gr - Math.floor(idx / cols));
      if (f < bestF) {
        bestF = f;
        bestAt = i;
      }
    }
    const cur = open.splice(bestAt, 1)[0];
    if (cur === goal) break;
    if (closed[cur]) continue;
    closed[cur] = 1;
    const cc = cur % cols;
    const cr = (cur - cc) / cols;
    for (const [dc, dr, cost] of DIRS) {
      const nc = cc + dc;
      const nr = cr + dr;
      if (!nav.free(nc, nr)) continue;
      if (dc !== 0 && dr !== 0 && (!nav.free(cc + dc, cr) || !nav.free(cc, cr + dr))) continue;
      const ni = nr * cols + nc;
      if (closed[ni]) continue;
      const ng = g[cur] + cost;
      if (ng < g[ni]) {
        g[ni] = ng;
        came[ni] = cur;
        open.push(ni);
      }
    }
  }
  if (came[goal] === -1) return null;
  const out: number[] = [];
  for (let i = goal; i !== -1; i = came[i]) out.push(i);
  return out.reverse();
}

/** Walkable path between two points, smoothed to a few waypoints (excluding the start). */
export function findPath(nav: NavGrid, from: Vec2, to: Vec2): Vec2[] | null {
  const s = nav.walkable(from.x, from.z) ? from : nav.nearestFree(from.x, from.z);
  const t = nav.walkable(to.x, to.z) ? to : nav.nearestFree(to.x, to.z);
  if (!s || !t) return null;
  const cells = astar(nav, nav.colOf(s.x), nav.rowOf(s.z), nav.colOf(t.x), nav.rowOf(t.z));
  if (!cells) return null;
  const pts: Vec2[] = cells.map((i) => ({ x: nav.centerX(i % nav.cols), z: nav.centerZ(Math.floor(i / nav.cols)) }));
  pts[0] = { x: s.x, z: s.z };
  pts.push({ x: t.x, z: t.z });
  const out: Vec2[] = [pts[0]];
  let anchor = 0;
  while (anchor < pts.length - 1) {
    let next = anchor + 1;
    for (let j = pts.length - 1; j > anchor + 1; j--) {
      if (nav.lineOfSight(pts[anchor].x, pts[anchor].z, pts[j].x, pts[j].z)) {
        next = j;
        break;
      }
    }
    out.push(pts[next]);
    anchor = next;
  }
  return out.slice(1);
}
