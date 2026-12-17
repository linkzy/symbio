// Office.tsx — a small, live 3D office of the team. Everything is procedural geometry: no
// models, textures or fonts to download. The room, furniture and characters are adapted from
// agent-office-3d (MIT, © 2026 Vitor Menoli, https://github.com/vitormenoli/agent-office-3d)
// and reimplemented with Symbio's palette: a cut-away office with a desk per agent, a lounge,
// and characters that walk between the door, their desks and the lounge as their live status
// changes. The roster and detail panel work on their own if WebGL is absent.

import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Html, OrbitControls } from "@react-three/drei";
import { DoubleSide, type Group, type Mesh, type MeshStandardMaterial } from "three";
import { Armchair } from "lucide-react";
import type { Agent, Plan, Project, Task } from "./api";
import { useI18n } from "./i18n";
import { agentColor, Avatar, EmptyState, statusText } from "./ui";

type Tone = "busy" | "waiting" | "error" | "idle" | "stopped";
type Vec2 = { x: number; z: number };
type Rect = { minX: number; maxX: number; minZ: number; maxZ: number };

type Palette = {
  green: string;
  amber: string;
  red: string;
  accent: string;
  muted: string;
  surface: string;
  surface2: string;
  panel: string;
  sunken: string;
  border: string;
  text: string;
  text2: string;
};

/** Three.js needs real colors; read the same tokens styles.css uses so themes carry over. */
function palette(): Palette {
  const read = (name: string, fallback: string) => {
    if (typeof document === "undefined") return fallback;
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value && !value.startsWith("color-") ? value : fallback;
  };
  return {
    green: read("--green", "#3fb27f"),
    amber: read("--amber", "#d4a03a"),
    red: read("--red", "#e5534b"),
    accent: read("--accent", "#6d6af5"),
    muted: read("--text-3", "#6c6d78"),
    surface: read("--surface", "#15161a"),
    surface2: read("--surface-2", "#1b1c21"),
    panel: read("--panel", "#101114"),
    sunken: read("--bg-sunken", "#08090a"),
    border: read("--border-strong", "#30323a"),
    text: read("--text", "#ededef"),
    text2: read("--text-2", "#a0a1ab"),
  };
}

/** A stalled agent ("recovering") reads as waiting; a reported problem reads as an error. */
function toneOf(a: Agent): Tone {
  if (a.status === "stopped") return "stopped";
  if (a.status === "error" || a.problem) return "error";
  if (a.status === "busy") return "busy";
  if (a.status === "waiting" || a.status === "stuck") return "waiting";
  return "idle";
}

function dotOf(a: Agent): string {
  return a.problem && a.status !== "stopped" ? "error" : a.status;
}

function toneColor(tone: Tone, p: Palette) {
  if (tone === "busy") return p.green;
  if (tone === "waiting") return p.amber;
  if (tone === "error") return p.red;
  if (tone === "stopped") return p.muted;
  return p.accent;
}

/* ------------------------------------------------------------------ */
/* Deterministic helpers (same input, same character and same spot)   */
/* ------------------------------------------------------------------ */

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const approach = (v: number, to: number, step: number) => (v < to ? Math.min(to, v + step) : Math.max(to, v - step));
const smooth = (t: number) => t * t * (3 - 2 * t);

/** Shortest signed angle from `a` to `b`. */
function angleDelta(a: number, b: number): number {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function turnTowards(from: number, to: number, step: number): number {
  return from + clamp(angleDelta(from, to), -step, step);
}

function yawTowards(from: Vec2, to: Vec2): number {
  return Math.atan2(to.x - from.x, to.z - from.z);
}

/* ------------------------------------------------------------------ */
/* Room and layout                                                    */
/* ------------------------------------------------------------------ */

const FLOOR = { minX: -8, maxX: 8, minZ: -6, maxZ: 6 };
const WALL_H = 2.7;
const WALL_T = 0.18;
const DESK = { w: 1.5, d: 0.72, h: 0.74, seatGap: 0.52, seatY: 0.45 };
const CHAR_R = 0.26;

const BACK_WINDOW = { from: -4.5, to: -0.5, bottom: 0.95, top: 2.25 };
const LEFT_WINDOW = { from: 0.2, to: 3.2, bottom: 0.95, top: 2.25 };
const DOOR = { from: -2.4, to: -1.2, height: 2.2 };

/** Desks in short rows on the right of the room; the lounge keeps the left. */
function deskSlots(count: number): Vec2[] {
  const cols = Math.min(3, Math.max(1, Math.ceil(Math.sqrt(count * 1.3))));
  const rows = Math.ceil(count / cols);
  const cx = 2.8;
  const cz = 0.2;
  return Array.from({ length: count }, (_, i) => {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const inRow = Math.min(cols, count - row * cols);
    return { x: cx + (col - (inRow - 1) / 2) * 2.3, z: cz + (row - (rows - 1) / 2) * 2.7 };
  });
}

function seatOf(desk: Vec2): Vec2 {
  return { x: desk.x, z: desk.z + DESK.d / 2 + DESK.seatGap };
}

/** Everything a walking character must go around (walls are handled by the grid bounds). */
function roomObstacles(desks: Vec2[]): Rect[] {
  const rects: Rect[] = desks.map((d) => ({ minX: d.x - DESK.w / 2, maxX: d.x + DESK.w / 2, minZ: d.z - DESK.d / 2, maxZ: d.z + DESK.d / 2 }));
  rects.push(
    { minX: -7.35, maxX: -6.45, minZ: 0.7, maxZ: 3.3 }, // sofa
    { minX: -5.45, maxX: -4.35, minZ: 1.65, maxZ: 2.35 }, // coffee table
    { minX: -5.8, maxX: -4.8, minZ: 4.2, maxZ: 5.0 }, // armchair
    { minX: -2.5, maxX: -0.5, minZ: -5.85, maxZ: -5.3 }, // bookshelf
    { minX: 5.55, maxX: 6.05, minZ: -5.75, maxZ: -5.25 }, // water cooler
    { minX: -7.5, maxX: -7.1, minZ: 0.0, maxZ: 0.4 }, // floor lamp
    { minX: -7.55, maxX: -7.05, minZ: 4.85, maxZ: 5.35 }, // plant
    { minX: -3.6, maxX: -3.2, minZ: -5.6, maxZ: -5.2 }, // plant by the bookshelf
  );
  return rects;
}

/* ------------------------------------------------------------------ */
/* Navigation: occupancy grid + A* (concept from agent-office-3d)     */
/* ------------------------------------------------------------------ */

class NavGrid {
  readonly cell = 0.35;
  readonly cols = Math.round((FLOOR.maxX - FLOOR.minX) / this.cell);
  readonly rows = Math.round((FLOOR.maxZ - FLOOR.minZ) / this.cell);
  readonly blocked: Uint8Array;

  constructor(obstacles: Rect[]) {
    this.blocked = new Uint8Array(this.cols * this.rows);
    const r = CHAR_R + 0.02;
    for (let row = 0; row < this.rows; row++) {
      const z = FLOOR.minZ + (row + 0.5) * this.cell;
      for (let col = 0; col < this.cols; col++) {
        const x = FLOOR.minX + (col + 0.5) * this.cell;
        let b = x < FLOOR.minX + 0.35 + r || x > FLOOR.maxX - 0.35 || z < FLOOR.minZ + 0.35 + r || z > FLOOR.maxZ - 0.35;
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
    return Math.floor((x - FLOOR.minX) / this.cell);
  }
  rowOf(z: number) {
    return Math.floor((z - FLOOR.minZ) / this.cell);
  }
  centerX(c: number) {
    return FLOOR.minX + (c + 0.5) * this.cell;
  }
  centerZ(r: number) {
    return FLOOR.minZ + (r + 0.5) * this.cell;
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
function findPath(nav: NavGrid, from: Vec2, to: Vec2): Vec2[] | null {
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

/* ------------------------------------------------------------------ */
/* Character look (deterministic per agent name)                      */
/* ------------------------------------------------------------------ */

type HairStyle = "short" | "bun" | "beanie" | "cap" | "curly" | "long" | "bald";
type Accessory = "none" | "headset" | "glasses";
type Look = { skin: string; hair: HairStyle; hairColor: string; hatColor: string; pants: string; shoes: string; accessory: Accessory; height: number };

// Same idea as agent-office-3d's look.ts (MIT): stable randomness from the agent's key.
const SKINS = ["#f6d3b3", "#eab894", "#d39a6f", "#b07650", "#8a5a3b", "#f3c9a5", "#c58a63"];
const HAIR_COLORS = ["#2b2220", "#4a2f20", "#7a4a2a", "#b06a3b", "#d9b26a", "#1f1f2e", "#9ea3a8", "#c2563f"];
const HAIRS: HairStyle[] = ["short", "bun", "beanie", "cap", "curly", "long", "short", "bald"];
const HATS = ["#3b403c", "#c7714d", "#4e7f78", "#dba744", "#5f7d64"];
const PANTS = ["#2f3a4a", "#3a3f3b", "#4a3f35", "#283238", "#5a4b3c", "#3d4a5c"];
const SHOES = ["#1d201e", "#f2f1ec", "#5f3f2b", "#2b2f2c"];
const ACCESSORIES: Accessory[] = ["headset", "none", "glasses", "headset", "none", "glasses", "none"];

function lookFor(key: string): Look {
  const rng = mulberry32(hashString(key) ^ 0x9e3779b9);
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)];
  const hair = pick(HAIRS);
  let accessory = pick(ACCESSORIES);
  // Hats and headsets clash around the ears.
  if ((hair === "beanie" || hair === "cap") && accessory === "headset") accessory = "glasses";
  return { skin: pick(SKINS), hair, hairColor: pick(HAIR_COLORS), hatColor: pick(HATS), pants: pick(PANTS), shoes: pick(SHOES), accessory, height: 0.94 + rng() * 0.1 };
}

/* ------------------------------------------------------------------ */
/* The room                                                           */
/* ------------------------------------------------------------------ */

interface Opening {
  from: number;
  to: number;
  bottom: number;
  top: number;
}

/** Split a wall run into solid rectangles around its openings (windows, door). */
function wallPieces(from: number, to: number, openings: Opening[], height: number) {
  const out: { u0: number; u1: number; y0: number; y1: number }[] = [];
  let cursor = from;
  for (const o of [...openings].sort((a, b) => a.from - b.from)) {
    if (o.from > cursor) out.push({ u0: cursor, u1: o.from, y0: 0, y1: height });
    if (o.bottom > 0) out.push({ u0: o.from, u1: o.to, y0: 0, y1: o.bottom });
    if (o.top < height) out.push({ u0: o.from, u1: o.to, y0: o.top, y1: height });
    cursor = o.to;
  }
  if (cursor < to) out.push({ u0: cursor, u1: to, y0: 0, y1: height });
  return out;
}

function Window({ o, side, p }: { o: Opening; side: "back" | "left"; p: Palette }) {
  const w = o.to - o.from;
  const h = o.top - o.bottom;
  const mid = (o.from + o.to) / 2;
  const ym = (o.bottom + o.top) / 2;
  const f = 0.06;
  const frame = (u: number, y: number, du: number, dy: number) =>
    side === "back" ? (
      <mesh key={`${u}:${y}`} position={[u, y, FLOOR.minZ - WALL_T / 2]}>
        <boxGeometry args={[du, dy, WALL_T + 0.04]} />
        <meshStandardMaterial color={p.border} roughness={0.6} />
      </mesh>
    ) : (
      <mesh key={`${u}:${y}`} position={[FLOOR.minX - WALL_T / 2, y, u]}>
        <boxGeometry args={[WALL_T + 0.04, dy, du]} />
        <meshStandardMaterial color={p.border} roughness={0.6} />
      </mesh>
    );
  return (
    <group>
      {/* glass */}
      {side === "back" ? (
        <mesh position={[mid, ym, FLOOR.minZ - 0.03]}>
          <planeGeometry args={[w, h]} />
          <meshStandardMaterial color={p.accent} transparent opacity={0.14} roughness={0.1} side={DoubleSide} />
        </mesh>
      ) : (
        <mesh position={[FLOOR.minX - 0.03, ym, mid]} rotation={[0, Math.PI / 2, 0]}>
          <planeGeometry args={[w, h]} />
          <meshStandardMaterial color={p.accent} transparent opacity={0.14} roughness={0.1} side={DoubleSide} />
        </mesh>
      )}
      {frame(mid, o.top - f / 2, w, f)}
      {frame(mid, o.bottom + f / 2, w, f)}
      {frame(o.from + f / 2, ym, f, h)}
      {frame(o.to - f / 2, ym, f, h)}
      {frame(mid, ym, 0.035, h)}
      {frame(mid, o.bottom + h * 0.68, w, 0.03)}
    </group>
  );
}

function Plant({ x, z, scale = 1, p }: { x: number; z: number; scale?: number; p: Palette }) {
  return (
    <group position={[x, 0, z]} scale={scale}>
      <mesh position={[0, 0.16, 0]}>
        <cylinderGeometry args={[0.14, 0.11, 0.3, 10]} />
        <meshStandardMaterial color="#8a5a3b" roughness={0.9} />
      </mesh>
      <mesh position={[0, 0.45, 0]}>
        <icosahedronGeometry args={[0.2, 0]} />
        <meshStandardMaterial color={p.green} roughness={0.85} flatShading />
      </mesh>
      <mesh position={[0.12, 0.56, 0.05]}>
        <icosahedronGeometry args={[0.14, 0]} />
        <meshStandardMaterial color={p.green} roughness={0.85} flatShading />
      </mesh>
      <mesh position={[-0.1, 0.58, -0.06]}>
        <icosahedronGeometry args={[0.12, 0]} />
        <meshStandardMaterial color={p.green} roughness={0.85} flatShading />
      </mesh>
    </group>
  );
}

function Bookshelf({ p }: { p: Palette }) {
  const books = ["#c7714d", "#dba744", "#4e7f78", "#8fa98c", "#e8a99a", "#7fb8ff", "#b39dff", "#77dd77"];
  return (
    <group position={[-1.5, 0, -5.6]}>
      <mesh position={[0, 0.95, 0]}>
        <boxGeometry args={[2.0, 1.9, 0.42]} />
        <meshStandardMaterial color={p.surface2} roughness={0.85} />
      </mesh>
      {[0.36, 0.9, 1.44].map((y) => (
        <mesh key={y} position={[0, y, 0.03]}>
          <boxGeometry args={[1.86, 0.04, 0.4]} />
          <meshStandardMaterial color={p.border} />
        </mesh>
      ))}
      {Array.from({ length: 22 }, (_, i) => {
        const shelf = i % 3;
        const col = i % 8;
        const h = 0.24 + ((i * 7) % 5) * 0.03;
        return (
          <mesh key={i} position={[-0.8 + col * 0.2, 0.36 + shelf * 0.54 + h / 2 + 0.02, 0.05]}>
            <boxGeometry args={[0.11, h, 0.2]} />
            <meshStandardMaterial color={books[(i * 3) % books.length]} roughness={0.9} />
          </mesh>
        );
      })}
    </group>
  );
}

function Sofa({ p }: { p: Palette }) {
  return (
    <group position={[-6.9, 0, 2.0]}>
      <mesh position={[0, 0.26, 0]}>
        <boxGeometry args={[0.95, 0.36, 2.4]} />
        <meshStandardMaterial color={p.border} roughness={0.95} />
      </mesh>
      <mesh position={[-0.37, 0.6, 0]}>
        <boxGeometry args={[0.22, 0.66, 2.4]} />
        <meshStandardMaterial color={p.border} roughness={0.95} />
      </mesh>
      {[-1.1, 1.1].map((z) => (
        <mesh key={z} position={[0, 0.5, z]}>
          <boxGeometry args={[0.95, 0.5, 0.2]} />
          <meshStandardMaterial color={p.surface2} roughness={0.95} />
        </mesh>
      ))}
      {[-0.55, 0.55].map((z) => (
        <mesh key={z} position={[0.02, 0.47, z]}>
          <boxGeometry args={[0.82, 0.1, 1.02]} />
          <meshStandardMaterial color={p.accent} roughness={0.95} />
        </mesh>
      ))}
    </group>
  );
}

function Room({ desks, p }: { desks: Vec2[]; p: Palette }) {
  const backOpenings: Opening[] = [{ ...BACK_WINDOW }];
  const leftOpenings: Opening[] = [{ ...LEFT_WINDOW }, { from: DOOR.from, to: DOOR.to, bottom: 0, top: DOOR.height }];
  const blockW = Math.max(...desks.map((d) => Math.abs(d.x - 2.8)), 0) * 2 + DESK.w + 1.8;
  const blockD = Math.max(...desks.map((d) => Math.abs(d.z - 0.2)), 0) * 2 + DESK.d + 1.8;
  return (
    <group>
      {/* slab base */}
      <mesh position={[0, -0.16, 0]}>
        <boxGeometry args={[16.6, 0.32, 12.6]} />
        <meshStandardMaterial color={p.sunken} roughness={1} />
      </mesh>
      <mesh position={[0, -0.36, 0]}>
        <boxGeometry args={[16.1, 0.12, 12.1]} />
        <meshStandardMaterial color={p.border} roughness={1} />
      </mesh>
      {/* floor */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.002, 0]}>
        <planeGeometry args={[FLOOR.maxX - FLOOR.minX, FLOOR.maxZ - FLOOR.minZ]} />
        <meshStandardMaterial color={p.surface} roughness={0.92} />
      </mesh>
      {Array.from({ length: 11 }, (_, i) => (
        <mesh key={i} position={[0, 0.004, -5 + i]}>
          <boxGeometry args={[16, 0.002, 0.012]} />
          <meshStandardMaterial color={p.border} transparent opacity={0.5} />
        </mesh>
      ))}
      {/* rug under the desks */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[2.8, 0.006, 0.2]}>
        <planeGeometry args={[blockW, blockD]} />
        <meshStandardMaterial color={p.accent} transparent opacity={0.08} roughness={1} />
      </mesh>
      {/* lounge rug */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[-5.6, 0.007, 2.6]}>
        <planeGeometry args={[4.8, 3.8]} />
        <meshStandardMaterial color={p.accent} transparent opacity={0.14} roughness={1} />
      </mesh>
      {/* walls with openings */}
      {wallPieces(FLOOR.minX, FLOOR.maxX, backOpenings, WALL_H).map((r, i) => (
        <mesh key={`b${i}`} position={[(r.u0 + r.u1) / 2, (r.y0 + r.y1) / 2, FLOOR.minZ - WALL_T / 2]}>
          <boxGeometry args={[r.u1 - r.u0, r.y1 - r.y0, WALL_T]} />
          <meshStandardMaterial color={p.surface2} roughness={0.95} />
        </mesh>
      ))}
      {wallPieces(FLOOR.minZ, FLOOR.maxZ, leftOpenings, WALL_H).map((r, i) => (
        <mesh key={`l${i}`} position={[FLOOR.minX - WALL_T / 2, (r.y0 + r.y1) / 2, (r.u0 + r.u1) / 2]}>
          <boxGeometry args={[WALL_T, r.y1 - r.y0, r.u1 - r.u0]} />
          <meshStandardMaterial color={p.surface2} roughness={0.95} />
        </mesh>
      ))}
      {/* wall caps and exposed ends */}
      <mesh position={[0, WALL_H + 0.025, FLOOR.minZ - WALL_T / 2]}>
        <boxGeometry args={[16.04, 0.05, WALL_T + 0.04]} />
        <meshStandardMaterial color={p.border} />
      </mesh>
      <mesh position={[FLOOR.minX - WALL_T / 2, WALL_H + 0.025, 0]}>
        <boxGeometry args={[WALL_T + 0.04, 0.05, 12.04]} />
        <meshStandardMaterial color={p.border} />
      </mesh>
      {/* baseboards */}
      <mesh position={[0, 0.045, FLOOR.minZ + 0.012]}>
        <boxGeometry args={[16, 0.09, 0.025]} />
        <meshStandardMaterial color={p.border} />
      </mesh>
      <mesh position={[FLOOR.minX + 0.012, 0.045, (DOOR.from + FLOOR.minZ) / 2]}>
        <boxGeometry args={[0.025, 0.09, DOOR.from - FLOOR.minZ]} />
        <meshStandardMaterial color={p.border} />
      </mesh>
      <mesh position={[FLOOR.minX + 0.012, 0.045, (DOOR.to + FLOOR.maxZ) / 2]}>
        <boxGeometry args={[0.025, 0.09, FLOOR.maxZ - DOOR.to]} />
        <meshStandardMaterial color={p.border} />
      </mesh>
      <Window o={BACK_WINDOW} side="back" p={p} />
      <Window o={LEFT_WINDOW} side="left" p={p} />
      {/* door: casing, dark vestibule and mat */}
      <mesh position={[FLOOR.minX - 0.35, DOOR.height / 2, (DOOR.from + DOOR.to) / 2]}>
        <boxGeometry args={[0.7, DOOR.height, DOOR.to - DOOR.from]} />
        <meshStandardMaterial color="#0a0b0c" />
      </mesh>
      {[DOOR.from - 0.04, DOOR.to + 0.04].map((z) => (
        <mesh key={z} position={[FLOOR.minX + 0.02, DOOR.height / 2, z]}>
          <boxGeometry args={[0.06, DOOR.height, 0.08]} />
          <meshStandardMaterial color={p.border} />
        </mesh>
      ))}
      <mesh position={[FLOOR.minX + 0.02, DOOR.height + 0.04, (DOOR.from + DOOR.to) / 2]}>
        <boxGeometry args={[0.06, 0.08, DOOR.to - DOOR.from + 0.16]} />
        <meshStandardMaterial color={p.border} />
      </mesh>
      <mesh position={[FLOOR.minX + 0.03, DOOR.height + 0.28, (DOOR.from + DOOR.to) / 2]}>
        <boxGeometry args={[0.02, 0.16, 0.4]} />
        <meshStandardMaterial color={p.green} emissive={p.green} emissiveIntensity={0.6} />
      </mesh>
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[FLOOR.minX + 0.7, 0.01, (DOOR.from + DOOR.to) / 2]}>
        <planeGeometry args={[1.1, 1.6]} />
        <meshStandardMaterial color={p.border} roughness={1} />
      </mesh>

      {/* back-wall furniture */}
      <Bookshelf p={p} />
      <mesh position={[2.3, 1.5, FLOOR.minZ + 0.06]}>
        <boxGeometry args={[1.9, 1.0, 0.04]} />
        <meshStandardMaterial color={p.text} roughness={0.6} />
      </mesh>
      {[0.3, -0.05, -0.3].map((dy, i) => (
        <mesh key={dy} position={[2.3, 1.5 + dy, FLOOR.minZ + 0.09]}>
          <boxGeometry args={[1.2 - i * 0.2, 0.02, 0.01]} />
          <meshStandardMaterial color={i === 0 ? p.accent : p.green} />
        </mesh>
      ))}
      <group position={[5.8, 0, -5.5]}>
        <mesh position={[0, 0.45, 0]}>
          <boxGeometry args={[0.42, 0.9, 0.42]} />
          <meshStandardMaterial color={p.surface2} roughness={0.7} />
        </mesh>
        <mesh position={[0, 1.15, 0]}>
          <cylinderGeometry args={[0.16, 0.18, 0.5, 10]} />
          <meshStandardMaterial color="#8fc7e8" transparent opacity={0.75} roughness={0.2} />
        </mesh>
        <mesh position={[0, 0.82, 0]}>
          <boxGeometry args={[0.3, 0.05, 0.05]} />
          <meshStandardMaterial color={p.border} />
        </mesh>
      </group>
      <Plant x={-3.4} z={-5.4} scale={0.9} p={p} />

      {/* lounge */}
      <Sofa p={p} />
      <group position={[-4.9, 0, 2.0]}>
        <mesh position={[0, 0.4, 0]}>
          <boxGeometry args={[1.1, 0.06, 0.7]} />
          <meshStandardMaterial color="#4a4036" roughness={0.7} />
        </mesh>
        {[-0.45, 0.45].flatMap((x) =>
          [-0.25, 0.25].map((z) => (
            <mesh key={`${x}:${z}`} position={[x, 0.2, z]}>
              <boxGeometry args={[0.05, 0.4, 0.05]} />
              <meshStandardMaterial color={p.border} />
            </mesh>
          )),
        )}
        <mesh position={[0.1, 0.44, 0.1]}>
          <cylinderGeometry args={[0.05, 0.04, 0.08, 10]} />
          <meshStandardMaterial color={p.text} roughness={0.4} />
        </mesh>
      </group>
      <group position={[-5.3, 0, 4.5]}>
        <mesh position={[0, 0.28, 0]}>
          <boxGeometry args={[0.9, 0.4, 0.9]} />
          <meshStandardMaterial color={p.border} roughness={0.95} />
        </mesh>
        <mesh position={[0, 0.52, -0.32]}>
          <boxGeometry args={[0.9, 0.55, 0.2]} />
          <meshStandardMaterial color={p.surface2} roughness={0.95} />
        </mesh>
      </group>
      <group position={[-7.3, 0, 0.2]}>
        <mesh position={[0, 0.02, 0]}>
          <cylinderGeometry args={[0.16, 0.18, 0.04, 12]} />
          <meshStandardMaterial color={p.border} />
        </mesh>
        <mesh position={[0, 0.8, 0]}>
          <cylinderGeometry args={[0.015, 0.015, 1.6, 6]} />
          <meshStandardMaterial color={p.border} />
        </mesh>
        <mesh position={[0, 1.66, 0]}>
          <coneGeometry args={[0.18, 0.24, 12, 1, true]} />
          <meshStandardMaterial color={p.amber} emissive={p.amber} emissiveIntensity={0.45} side={DoubleSide} />
        </mesh>
      </group>
      <Plant x={-7.3} z={5.1} p={p} />
    </group>
  );
}

/* ------------------------------------------------------------------ */
/* Desks                                                              */
/* ------------------------------------------------------------------ */

function Desk({ position, tone, p }: { position: Vec2; tone: Tone; p: Palette }) {
  const lit = toneColor(tone, p);
  const screenOpacity = tone === "busy" ? 0.95 : tone === "error" ? 0.75 : tone === "stopped" ? 0.15 : 0.5;
  const seatZ = DESK.d / 2 + DESK.seatGap;
  return (
    <group position={[position.x, 0, position.z]}>
      {/* top and legs */}
      <mesh position={[0, DESK.h - 0.025, 0]}>
        <boxGeometry args={[DESK.w, 0.05, DESK.d]} />
        <meshStandardMaterial color="#4a4036" roughness={0.6} />
      </mesh>
      {[-1, 1].flatMap((sx) =>
        [-1, 1].map((sz) => (
          <mesh key={`${sx}:${sz}`} position={[sx * (DESK.w / 2 - 0.08), (DESK.h - 0.05) / 2, sz * (DESK.d / 2 - 0.08)]}>
            <boxGeometry args={[0.05, DESK.h - 0.05, 0.05]} />
            <meshStandardMaterial color={p.border} />
          </mesh>
        )),
      )}
      {/* monitor */}
      <group position={[0, 0, -0.17]}>
        <mesh position={[0, DESK.h + 0.02, 0]}>
          <boxGeometry args={[0.26, 0.015, 0.18]} />
          <meshStandardMaterial color={p.border} />
        </mesh>
        <mesh position={[0, DESK.h + 0.16, 0.02]}>
          <boxGeometry args={[0.05, 0.3, 0.04]} />
          <meshStandardMaterial color={p.border} />
        </mesh>
        <mesh position={[0, DESK.h + 0.34, 0.01]}>
          <boxGeometry args={[0.74, 0.44, 0.04]} />
          <meshStandardMaterial color={p.surface2} roughness={0.4} />
        </mesh>
        <mesh position={[0, DESK.h + 0.34, 0.032]}>
          <planeGeometry args={[0.66, 0.37]} />
          <meshBasicMaterial color={lit} transparent opacity={screenOpacity} side={DoubleSide} />
        </mesh>
      </group>
      {/* keyboard and mug */}
      <mesh position={[-0.12, DESK.h + 0.008, 0.2]}>
        <boxGeometry args={[0.44, 0.015, 0.14]} />
        <meshStandardMaterial color={p.text2} roughness={0.5} />
      </mesh>
      <mesh position={[0.5, DESK.h + 0.045, 0.12]}>
        <cylinderGeometry args={[0.04, 0.037, 0.09, 10]} />
        <meshStandardMaterial color={p.accent} roughness={0.4} />
      </mesh>
      {/* chair */}
      <group position={[0, 0, seatZ]}>
        <mesh position={[0, 0.2, 0]}>
          <cylinderGeometry args={[0.03, 0.03, 0.4, 8]} />
          <meshStandardMaterial color={p.border} />
        </mesh>
        <mesh position={[0, 0.42, 0]}>
          <boxGeometry args={[0.5, 0.07, 0.46]} />
          <meshStandardMaterial color={p.surface2} />
        </mesh>
        <mesh position={[0, 0.66, 0.21]}>
          <boxGeometry args={[0.48, 0.46, 0.06]} />
          <meshStandardMaterial color={p.surface2} />
        </mesh>
        <mesh position={[0, 0.02, 0]}>
          <cylinderGeometry args={[0.26, 0.3, 0.04, 10]} />
          <meshStandardMaterial color={p.border} />
        </mesh>
      </group>
    </group>
  );
}

/* ------------------------------------------------------------------ */
/* Characters                                                         */
/* ------------------------------------------------------------------ */

const HIP_Y = 0.42;
const SHOULDER_Y = 0.86;
const SHOULDER_X = 0.23;
const NECK_Y = 0.95;
const HEAD_R = 0.24;
const HEAD_LOCAL = 0.21;

type Activity = "type" | "slump" | "tap" | "relax" | "look" | "read" | "mug" | "idle";

function Hair({ look }: { look: Look }) {
  const cap = (color: string, scale = 1) => (
    <mesh position={[0, HEAD_LOCAL + 0.015, 0]} scale={scale}>
      <sphereGeometry args={[HEAD_R + 0.016, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.55]} />
      <meshStandardMaterial color={color} roughness={0.9} />
    </mesh>
  );
  switch (look.hair) {
    case "bald":
      return null;
    case "beanie":
      return (
        <group>
          {cap(look.hatColor, 1.04)}
          <mesh position={[0, HEAD_LOCAL + 0.24, -0.02]}>
            <sphereGeometry args={[0.06, 8, 6]} />
            <meshStandardMaterial color={look.hatColor} />
          </mesh>
        </group>
      );
    case "cap":
      return (
        <group>
          {cap(look.hatColor, 1.03)}
          <mesh position={[0, HEAD_LOCAL + 0.1, 0.18]}>
            <boxGeometry args={[0.3, 0.02, 0.16]} />
            <meshStandardMaterial color={look.hatColor} />
          </mesh>
        </group>
      );
    case "curly":
      return (
        <group>
          {cap(look.hairColor)}
          {[0, 1, 2, 3, 4, 5].map((i) => {
            const a = (i / 6) * Math.PI * 2;
            return (
              <mesh key={i} position={[Math.cos(a) * 0.16, HEAD_LOCAL + 0.18, Math.sin(a) * 0.16 - 0.03]}>
                <sphereGeometry args={[0.08, 8, 6]} />
                <meshStandardMaterial color={look.hairColor} />
              </mesh>
            );
          })}
        </group>
      );
    case "bun":
      return (
        <group>
          {cap(look.hairColor)}
          <mesh position={[0, HEAD_LOCAL + 0.24, -0.1]}>
            <sphereGeometry args={[0.09, 8, 6]} />
            <meshStandardMaterial color={look.hairColor} />
          </mesh>
        </group>
      );
    case "long":
      return (
        <group>
          {cap(look.hairColor)}
          <mesh position={[0, HEAD_LOCAL - 0.1, -0.11]} scale={[0.21, 0.24, 0.13]}>
            <sphereGeometry args={[1, 10, 8]} />
            <meshStandardMaterial color={look.hairColor} />
          </mesh>
        </group>
      );
    default:
      return cap(look.hairColor);
  }
}

function Accessory({ look }: { look: Look }) {
  if (look.accessory === "glasses") {
    return (
      <group position={[0, HEAD_LOCAL + 0.03, HEAD_R * 0.93]}>
        {[-0.09, 0.09].map((x) => (
          <mesh key={x} position={[x, 0, 0]}>
            <torusGeometry args={[0.055, 0.008, 4, 12]} />
            <meshStandardMaterial color="#1b1d1c" />
          </mesh>
        ))}
        <mesh position={[0, 0, 0]}>
          <boxGeometry args={[0.08, 0.01, 0.01]} />
          <meshStandardMaterial color="#1b1d1c" />
        </mesh>
      </group>
    );
  }
  if (look.accessory === "headset") {
    return (
      <group position={[0, HEAD_LOCAL, 0]}>
        <mesh>
          <torusGeometry args={[HEAD_R + 0.03, 0.014, 4, 16, Math.PI]} />
          <meshStandardMaterial color="#1b1d1c" />
        </mesh>
        {[-1, 1].map((s) => (
          <mesh key={s} position={[s * (HEAD_R + 0.01), 0, 0]} rotation={[0, 0, Math.PI / 2]}>
            <cylinderGeometry args={[0.045, 0.045, 0.04, 8]} />
            <meshStandardMaterial color="#1b1d1c" />
          </mesh>
        ))}
        <mesh position={[HEAD_R - 0.06, -0.12, 0.15]} rotation={[0.5, -0.5, 0]}>
          <boxGeometry args={[0.012, 0.012, 0.16]} />
          <meshStandardMaterial color="#1b1d1c" />
        </mesh>
      </group>
    );
  }
  return null;
}

interface CharacterProps {
  agent: Agent;
  sim: Sim;
  tone: Tone;
  palette: Palette;
  focused: boolean;
  selected: boolean;
  leadLabel: string;
  onHover: (id: string | null) => void;
  onSelect: (id: string) => void;
}

function Character({ agent, sim, tone, palette: p, focused, selected, leadLabel, onHover, onSelect }: CharacterProps) {
  const look = useMemo(() => lookFor(agent.name), [agent.name]);
  const shirt = agentColor(agent.name);
  const lit = toneColor(tone, p);
  const root = useRef<Group>(null);
  const figure = useRef<Group>(null);
  const body = useRef<Group>(null);
  const head = useRef<Group>(null);
  const legL = useRef<Group>(null);
  const legR = useRef<Group>(null);
  const armL = useRef<Group>(null);
  const armR = useRef<Group>(null);
  const lastFade = useRef(1);

  useEffect(() => () => { document.body.style.cursor = ""; }, []);

  useFrame(() => {
    const s = sim;
    const r = root.current;
    if (!r) return;
    r.position.set(s.x, 0, s.z);
    r.rotation.y = s.yaw;
    const swing = Math.sin(s.walkPhase);
    const a = s.walk;
    const sit = s.sit;
    const k = smooth(clamp(1 - a, 0, 1)); // 1 when settled at the spot
    const t = s.t;

    // Activity pose (arms, head, posture), blended in as the walk settles.
    let actLegL = 0;
    let actLegR = 0;
    let actArmLX = 0;
    let actArmRX = 0;
    let actArmLZ = 0.08;
    let actArmRZ = -0.08;
    let actBodyRX = 0;
    let actHeadRX = 0;
    let actHeadRY = 0;
    const activity: Activity = s.activity;
    if (activity === "type") {
      actArmLX = actArmRX = -1.1 + Math.sin(t * 14) * 0.05;
      actArmLZ = -0.2;
      actArmRZ = 0.2;
      actHeadRX = 0.12;
      actBodyRX = 0.06;
    } else if (activity === "slump") {
      actArmLX = actArmRX = -0.7;
      actHeadRX = 0.42;
      actBodyRX = 0.32;
    } else if (activity === "tap") {
      actArmLZ = 0.35;
      actArmRZ = -0.35;
      actLegR = -Math.abs(Math.sin(t * 6)) * 0.2;
      actHeadRY = Math.sin(t * 0.8) * 0.25;
    } else if (activity === "relax") {
      actArmLX = actArmRX = 0.35;
      actArmLZ = 0.4;
      actArmRZ = -0.4;
      actBodyRX = -0.1;
      actHeadRX = -0.08;
    } else if (activity === "look") {
      actHeadRY = Math.sin(t * 0.5) * 0.35;
      actArmLZ = 0.12;
      actArmRZ = -0.12;
    } else if (activity === "read") {
      actArmLX = actArmRX = -0.9;
      actArmLZ = -0.28;
      actArmRZ = 0.28;
      actHeadRX = 0.3;
    } else if (activity === "mug") {
      actArmRX = -1.15;
      actArmRZ = 0.25;
    } else {
      actArmLX = Math.sin(t * 0.9) * 0.05;
      actArmRX = -actArmLX;
      actHeadRY = Math.sin(t * 0.37) * 0.2;
    }

    // Walk cycle on top of it; sitting bends the legs and lowers the body.
    const legLX = swing * 0.62 * a + actLegL * k - 1.35 * sit;
    const legRX = -swing * 0.62 * a + actLegR * k - 1.35 * sit;
    const armLX = -swing * 0.5 * a + actArmLX * k;
    const armRX = swing * 0.5 * a + actArmRX * k;
    const bodyY = Math.abs(Math.cos(s.walkPhase)) * 0.04 * a + sit * 0.05;
    const bodyRX = 0.05 * a + actBodyRX * k + sit * 0.1;
    const headRX = actHeadRX * k;
    const headRY = actHeadRY * k;

    if (legL.current) legL.current.rotation.x = legLX;
    if (legR.current) legR.current.rotation.x = legRX;
    if (armL.current) armL.current.rotation.set(armLX, 0, actArmLZ);
    if (armR.current) armR.current.rotation.set(armRX, 0, actArmRZ);
    if (body.current) {
      body.current.position.y = bodyY;
      body.current.rotation.x = bodyRX;
    }
    if (head.current) head.current.rotation.set(headRX, headRY, 0);
    if (figure.current) figure.current.scale.setScalar(look.height);

    // Fade stopped agents out (materials are ours, so opacity is safe to touch).
    const fade = s.fade;
    if (Math.abs(fade - lastFade.current) > 0.01) {
      lastFade.current = fade;
      r.traverse((o) => {
        const mat = (o as Mesh).material as MeshStandardMaterial | undefined;
        if (mat && "opacity" in mat && !Array.isArray(mat)) {
          mat.opacity = fade;
          const transparent = fade < 0.995;
          if (mat.transparent !== transparent) {
            mat.transparent = transparent;
            mat.needsUpdate = true;
          }
          mat.depthWrite = !transparent;
        }
      });
    }
  });

  return (
    <group ref={root}>
      {/* selection / hover ring on the floor */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.02, 0]}>
        <ringGeometry args={[0.4, 0.47, 32]} />
        <meshBasicMaterial color={selected ? p.accent : lit} transparent opacity={selected ? 0.95 : focused ? 0.7 : 0.3} side={DoubleSide} />
      </mesh>

      {/* invisible hit volume for the pointer */}
      <mesh
        position={[0, 0.85, 0]}
        visible={false}
        onPointerOver={(e) => { e.stopPropagation(); onHover(agent.id); document.body.style.cursor = "pointer"; }}
        onPointerOut={(e) => { e.stopPropagation(); onHover(null); document.body.style.cursor = ""; }}
        onClick={(e) => { e.stopPropagation(); onSelect(agent.id); }}
      >
        <cylinderGeometry args={[0.38, 0.38, 1.7, 8]} />
      </mesh>

      <group ref={figure}>
        <group ref={body}>
          {/* legs */}
          <group ref={legL} position={[-0.09, HIP_Y, 0]}>
            <mesh position={[0, -0.17, 0]}>
              <capsuleGeometry args={[0.065, 0.22, 3, 8]} />
              <meshStandardMaterial color={look.pants} roughness={0.85} />
            </mesh>
            <mesh position={[0, -0.35, 0.045]}>
              <boxGeometry args={[0.11, 0.06, 0.2]} />
              <meshStandardMaterial color={look.shoes} roughness={0.6} />
            </mesh>
          </group>
          <group ref={legR} position={[0.09, HIP_Y, 0]}>
            <mesh position={[0, -0.17, 0]}>
              <capsuleGeometry args={[0.065, 0.22, 3, 8]} />
              <meshStandardMaterial color={look.pants} roughness={0.85} />
            </mesh>
            <mesh position={[0, -0.35, 0.045]}>
              <boxGeometry args={[0.11, 0.06, 0.2]} />
              <meshStandardMaterial color={look.shoes} roughness={0.6} />
            </mesh>
          </group>
          {/* torso */}
          <mesh position={[0, HIP_Y + 0.22, 0]}>
            <capsuleGeometry args={[0.19, 0.24, 4, 12]} />
            <meshStandardMaterial color={shirt} roughness={0.8} />
          </mesh>
          <mesh position={[0.1, HIP_Y + 0.28, 0.17]}>
            <boxGeometry args={[0.05, 0.06, 0.012]} />
            <meshStandardMaterial color="#f2f1ec" />
          </mesh>
          {/* arms */}
          <group ref={armL} position={[-SHOULDER_X, SHOULDER_Y, 0]}>
            <mesh position={[0, -0.15, 0]}>
              <capsuleGeometry args={[0.05, 0.2, 3, 8]} />
              <meshStandardMaterial color={shirt} roughness={0.8} />
            </mesh>
            <mesh position={[0, -0.3, 0]}>
              <sphereGeometry args={[0.055, 8, 6]} />
              <meshStandardMaterial color={look.skin} roughness={0.7} />
            </mesh>
          </group>
          <group ref={armR} position={[SHOULDER_X, SHOULDER_Y, 0]}>
            <mesh position={[0, -0.15, 0]}>
              <capsuleGeometry args={[0.05, 0.2, 3, 8]} />
              <meshStandardMaterial color={shirt} roughness={0.8} />
            </mesh>
            <mesh position={[0, -0.3, 0]}>
              <sphereGeometry args={[0.055, 8, 6]} />
              <meshStandardMaterial color={look.skin} roughness={0.7} />
            </mesh>
          </group>
          {/* head */}
          <group ref={head} position={[0, NECK_Y, 0]}>
            <mesh position={[0, HEAD_LOCAL, 0]} scale={[1, 0.96, 0.97]}>
              <sphereGeometry args={[HEAD_R, 18, 12]} />
              <meshStandardMaterial color={look.skin} roughness={0.7} />
            </mesh>
            {[-0.08, 0.08].map((x) => (
              <mesh key={x} position={[x, HEAD_LOCAL + 0.03, HEAD_R * 0.92]} scale={[0.032, 0.045, 0.02]}>
                <sphereGeometry args={[1, 8, 6]} />
                <meshStandardMaterial color="#1b1d1c" />
              </mesh>
            ))}
            <mesh position={[0, HEAD_LOCAL - 0.07, HEAD_R * 0.94]} rotation={[0, 0, Math.PI]}>
              <torusGeometry args={[0.045, 0.01, 4, 10, Math.PI]} />
              <meshStandardMaterial color="#1b1d1c" />
            </mesh>
            <Hair look={look} />
            <Accessory look={look} />
          </group>
        </group>
      </group>

      <Html center distanceFactor={11} position={[0, 1.72, 0]} style={{ pointerEvents: "none" }}>
        <div className={`office-label ${selected || focused ? "on" : ""} ${tone === "stopped" ? "faded" : ""}`} data-testid="office-character" data-agent-id={agent.id}>
          <span>{agent.name}</span>
          {agent.role === "coordinator" && <span className="office-label-lead">{leadLabel}</span>}
        </div>
      </Html>
    </group>
  );
}

/* ------------------------------------------------------------------ */
/* Simulation: where each agent goes and how it walks there           */
/* ------------------------------------------------------------------ */

interface Spot {
  id: string;
  approach: Vec2;
  seat?: Vec2;
  yaw: number;
  activity: Activity;
}

interface Sim {
  id: string;
  x: number;
  z: number;
  yaw: number;
  walk: number;
  walkPhase: number;
  sit: number;
  t: number;
  fade: number;
  goal: Spot | null;
  activity: Activity;
  phase: "walk" | "settle" | "idle";
  path: Vec2[];
  pathIdx: number;
  settleT: number;
  settleFrom: Vec2;
}

const WALK_SPEED = 1.35;
const TURN_RATE = 9;

function createSim(agent: Agent, index: number): Sim {
  return {
    id: agent.id,
    x: -7.1 + (index % 4) * 0.35,
    z: -1.75 + Math.floor(index / 4) * 0.35,
    yaw: Math.PI / 2,
    walk: 0,
    walkPhase: 0,
    sit: 0,
    t: 0,
    fade: 1,
    goal: null,
    activity: "idle",
    phase: "idle",
    path: [],
    pathIdx: 0,
    settleT: 0,
    settleFrom: { x: 0, z: 0 },
  };
}

const LOUNGE_SPOTS: Spot[] = [
  { id: "sofa-1", approach: { x: -5.9, z: 1.3 }, seat: { x: -6.75, z: 1.3 }, yaw: Math.PI / 2, activity: "relax" },
  { id: "sofa-2", approach: { x: -5.9, z: 2.6 }, seat: { x: -6.75, z: 2.6 }, yaw: Math.PI / 2, activity: "relax" },
  { id: "window", approach: { x: -4.4, z: -4.9 }, yaw: Math.PI, activity: "look" },
  { id: "books", approach: { x: -1.5, z: -4.6 }, yaw: Math.PI, activity: "read" },
  { id: "coffee", approach: { x: 4.9, z: -4.8 }, yaw: Math.PI, activity: "mug" },
  { id: "lounge", approach: { x: -4.7, z: 0.9 }, yaw: Math.PI * 0.8, activity: "idle" },
  { id: "table", approach: { x: -4.9, z: 3.0 }, yaw: Math.PI, activity: "mug" },
];

/** One destination per agent, from its live status: work, wait on core, relax or stand aside. */
function assignSpots(agents: Agent[], desks: Vec2[]): Map<string, Spot> {
  const out = new Map<string, Spot>();
  const coreIndex = Math.max(0, agents.findIndex((a) => a.role === "coordinator"));
  const coreDesk = desks[coreIndex] ?? { x: 2.8, z: 0.2 };
  const coreSeat = seatOf(coreDesk);
  let idleN = 0;
  let waitN = 0;
  let stoppedN = 0;
  agents.forEach((agent, i) => {
    const desk = desks[i] ?? { x: 2.8, z: 0.2 };
    const seat = seatOf(desk);
    const tone = toneOf(agent);
    if (tone === "busy" || tone === "error") {
      out.set(agent.id, { id: `desk:${i}`, approach: seat, seat, yaw: Math.PI, activity: tone === "error" ? "slump" : "type" });
    } else if (tone === "waiting") {
      const spot = { x: coreSeat.x + 1.2, z: coreSeat.z + 0.4 + (waitN % 2) * 0.55 };
      out.set(agent.id, { id: `wait:${i}`, approach: spot, yaw: yawTowards(spot, coreSeat), activity: "tap" });
      waitN++;
    } else if (tone === "stopped") {
      out.set(agent.id, { id: `aside:${i}`, approach: { x: 6.4 - (stoppedN % 4) * 1.05, z: 5.1 }, yaw: Math.PI, activity: "idle" });
      stoppedN++;
    } else {
      const spot = LOUNGE_SPOTS[(hashString(agent.id) + idleN * 3) % LOUNGE_SPOTS.length];
      out.set(agent.id, { ...spot, id: `lounge:${spot.id}:${agent.id}` });
      idleN++;
    }
  });
  // Desks are laid out again when the team grows or shrinks: a spot that moved is a new destination.
  for (const [id, spot] of out) out.set(id, { ...spot, id: `${spot.id}@${spot.approach.x.toFixed(2)},${spot.approach.z.toFixed(2)}` });
  return out;
}

function beginMove(sim: Sim, spot: Spot, nav: NavGrid) {
  sim.goal = spot;
  sim.activity = spot.activity;
  sim.t = 0;
  sim.path = findPath(nav, { x: sim.x, z: sim.z }, spot.approach) ?? [{ x: spot.approach.x, z: spot.approach.z }];
  sim.pathIdx = 0;
  sim.phase = "walk";
  sim.settleT = 0;
}

function arrive(sim: Sim) {
  sim.phase = "settle";
  sim.settleT = 0;
  sim.settleFrom = { x: sim.x, z: sim.z };
  sim.path = [];
  sim.pathIdx = 0;
}

/** Steps one agent; returns true while anything is still moving. */
function stepSim(sim: Sim, dt: number): boolean {
  let active = false;
  sim.t += dt;
  if (sim.phase === "walk") {
    active = true;
    const wp = sim.path[sim.pathIdx];
    if (!wp) {
      arrive(sim);
    } else {
      const dx = wp.x - sim.x;
      const dz = wp.z - sim.z;
      const dist = Math.hypot(dx, dz);
      if (dist < 0.05) {
        sim.x = wp.x;
        sim.z = wp.z;
        sim.pathIdx++;
        if (sim.pathIdx >= sim.path.length) arrive(sim);
      } else {
        const want = Math.atan2(dx, dz);
        sim.yaw = turnTowards(sim.yaw, want, TURN_RATE * dt);
        const align = Math.max(0.35, Math.cos(clamp(angleDelta(want, sim.yaw), -1, 1)));
        const step = Math.min(dist, WALK_SPEED * align * dt);
        sim.x += (dx / dist) * step;
        sim.z += (dz / dist) * step;
        sim.walk = approach(sim.walk, 1, dt * 6);
        sim.walkPhase += dt * 8.5 * sim.walk;
      }
    }
  } else if (sim.phase === "settle") {
    active = true;
    const goal = sim.goal;
    if (!goal) {
      sim.phase = "idle";
    } else {
      sim.settleT = Math.min(1, sim.settleT + dt / 0.45);
      const t = smooth(sim.settleT);
      const dest = goal.seat ?? goal.approach;
      sim.x = sim.settleFrom.x + (dest.x - sim.settleFrom.x) * t;
      sim.z = sim.settleFrom.z + (dest.z - sim.settleFrom.z) * t;
      sim.yaw = turnTowards(sim.yaw, goal.yaw, TURN_RATE * dt);
      sim.walk = approach(sim.walk, 0, dt * 8);
      if (sim.settleT >= 1) {
        sim.phase = "idle";
        sim.x = dest.x;
        sim.z = dest.z;
        sim.yaw = goal.yaw;
      }
    }
  }

  if (sim.phase !== "walk" && sim.walk > 0.01) {
    sim.walk = approach(sim.walk, 0, dt * 8);
    active = true;
  }
  const wantSit = sim.phase === "idle" && sim.goal?.seat ? 1 : 0;
  if (Math.abs(sim.sit - wantSit) > 0.001) {
    sim.sit = approach(sim.sit, wantSit, dt * 4);
    active = true;
  }
  const wantFade = sim.goal?.id.startsWith("aside:") ? 0.38 : 1;
  if (Math.abs(sim.fade - wantFade) > 0.005) {
    sim.fade = approach(sim.fade, wantFade, dt * 2.5);
    active = true;
  }
  return active;
}

/** A light push so walkers don't stand inside each other (seated agents are anchors). */
function separate(list: Sim[]) {
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      if (a.phase !== "walk" && b.phase !== "walk") continue;
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > 0.36 || d2 < 1e-6) continue;
      const d = Math.sqrt(d2);
      const push = ((0.6 - d) / d) * 0.5;
      if (a.phase === "walk") {
        a.x -= dx * push;
        a.z -= dz * push;
      }
      if (b.phase === "walk") {
        b.x += dx * push;
        b.z += dz * push;
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Scene                                                              */
/* ------------------------------------------------------------------ */

function OfficeScene({
  agents,
  palette: p,
  focusId,
  selectedId,
  leadLabel,
  onHover,
  onSelect,
}: {
  agents: Agent[];
  palette: Palette;
  focusId: string | null;
  selectedId: string | null;
  leadLabel: string;
  onHover: (id: string | null) => void;
  onSelect: (id: string) => void;
}) {
  const desks = useMemo(() => deskSlots(agents.length), [agents.length]);
  const nav = useMemo(() => new NavGrid(roomObstacles(desks)), [desks]);
  const simsRef = useRef(new Map<string, Sim>());
  const activeRef = useRef(false);
  const setFrameloop = useThree((s) => s.setFrameloop);
  const invalidate = useThree((s) => s.invalidate);

  // Sims are created lazily and keyed by agent id, so they keep their position across polls.
  const sims = useMemo(
    () =>
      agents.map((agent, i) => {
        let sim = simsRef.current.get(agent.id);
        if (!sim) {
          sim = createSim(agent, i);
          simsRef.current.set(agent.id, sim);
        }
        return sim;
      }),
    [agents],
  );

  useEffect(() => {
    const spots = assignSpots(agents, desks);
    const live = new Set(agents.map((a) => a.id));
    for (const id of [...simsRef.current.keys()]) if (!live.has(id)) simsRef.current.delete(id);
    let started = false;
    for (const agent of agents) {
      const sim = simsRef.current.get(agent.id);
      const spot = spots.get(agent.id);
      if (!sim || !spot) continue;
      if (sim.goal?.id !== spot.id) {
        beginMove(sim, spot, nav);
        started = true;
      } else if (sim.activity !== spot.activity) {
        sim.activity = spot.activity;
        sim.t = 0;
      }
    }
    if (started) {
      setFrameloop("always");
      invalidate();
    }
  }, [agents, desks, nav, setFrameloop, invalidate]);

  // A hidden tab doesn't render; come back to the loop it left.
  useEffect(() => {
    const onVisibility = () => setFrameloop(document.hidden ? "never" : activeRef.current ? "always" : "demand");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [setFrameloop]);

  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.05);
    let active = false;
    for (const sim of simsRef.current.values()) if (stepSim(sim, dt)) active = true;
    separate([...simsRef.current.values()]);
    if (active !== activeRef.current) {
      activeRef.current = active;
      setFrameloop(active ? "always" : "demand");
    }
  }, -1);

  return (
    <>
      <Room desks={desks} p={p} />
      {desks.map((desk, i) => (
        <Desk key={agents[i]?.id ?? i} position={desk} tone={toneOf(agents[i])} p={p} />
      ))}
      {agents.map((agent, i) => (
        <Character
          key={agent.id}
          agent={agent}
          sim={sims[i]}
          tone={toneOf(agent)}
          palette={p}
          focused={focusId === agent.id}
          selected={selectedId === agent.id}
          leadLabel={leadLabel}
          onHover={onHover}
          onSelect={onSelect}
        />
      ))}
    </>
  );
}

function Scene(props: {
  agents: Agent[];
  palette: Palette;
  focusId: string | null;
  selectedId: string | null;
  leadLabel: string;
  onHover: (id: string | null) => void;
  onSelect: (id: string) => void;
}) {
  return (
    <Canvas
      frameloop="demand"
      dpr={[1, 1.5]}
      camera={{ position: [12, 10.5, 14], fov: 35, near: 0.1, far: 200 }}
      gl={{ antialias: true, alpha: true }}
      onPointerMissed={() => props.onHover(null)}
    >
      {/* Drei's first Html root stays empty on this R3F version; a hidden one keeps every real label visible. */}
      <Html center style={{ display: "none" }}><span /></Html>
      <ambientLight intensity={1.1} />
      <hemisphereLight args={[props.palette.surface2, props.palette.sunken, 0.7]} />
      <directionalLight position={[6, 10, 8]} intensity={1.5} />
      <pointLight position={[-5, 2.4, 2]} intensity={8} distance={9} color={props.palette.amber} />
      <OfficeScene {...props} />
      <OrbitControls
        enablePan={false}
        enableDamping={false}
        minDistance={8}
        maxDistance={34}
        minPolarAngle={0.4}
        maxPolarAngle={1.32}
        target={[0, 0.6, 0.6]}
      />
    </Canvas>
  );
}

/* ------------------------------------------------------------------ */
/* WebGL guard and the page around the scene                          */
/* ------------------------------------------------------------------ */

function webglAvailable() {
  try {
    const probe = document.createElement("canvas");
    const gl = probe.getContext("webgl2") ?? probe.getContext("webgl");
    if (!gl) return false;
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return true;
  } catch {
    return false;
  }
}

/** A failed WebGL context shouldn't take the whole project view down with it. */
class SceneBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/** The in-progress task assigned to an agent, or its latest one. */
function currentTask(plan: Plan | null, agent: Agent): Task | null {
  if (!plan) return null;
  const mine = plan.tasks.filter((task) => task.assignee === agent.id);
  return mine.find((task) => task.status === "in-progress") ?? [...mine].sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
}

function Detail({ agent, plan }: { agent: Agent; plan: Plan | null }) {
  const { t } = useI18n();
  const lead = agent.role === "coordinator";
  const purpose = agent.purpose ?? (lead ? t("project.agent.defaultPurpose") : t("project.agent.defaultIdle"));
  const task = currentTask(plan, agent);
  return (
    <>
      <div className="office-detail-head">
        <Avatar name={agent.name} status={dotOf(agent)} size="lg" />
        <div className="grow">
          <div className="office-detail-name">{agent.name}</div>
          <div className={`office-detail-status ${dotOf(agent)}`}>{statusText(agent.status)}</div>
        </div>
      </div>
      {agent.problem && agent.status !== "stopped" && <div className="office-problem">{agent.problem}</div>}
      <div className="office-fact">
        <div className="office-fact-label">{t("office.role")}</div>
        <div>{lead ? <span className="tag accent">{t("project.agent.lead")}</span> : t("office.role.helper")}</div>
      </div>
      <div className="office-fact">
        <div className="office-fact-label">{t("office.purpose")}</div>
        <div>{purpose}</div>
      </div>
      <div className="office-fact">
        <div className="office-fact-label">{t("office.task")}</div>
        {task ? (
          <div className="office-task">
            <span className="office-task-id">{task.id}</span>
            {task.title}
          </div>
        ) : (
          <div className="subtle">{t("office.noTask")}</div>
        )}
      </div>
    </>
  );
}

export function Office({ project, plan }: { project: Project; plan: Plan | null }) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(() => project.agents[0]?.id ?? null);
  const agents = project.agents;
  const p = palette();
  const canRender3d = useMemo(webglAvailable, []);
  const focusId = hovered ?? selected;
  const focus = agents.find((a) => a.id === focusId) ?? null;

  if (agents.length === 0) {
    return (
      <div className="office" data-testid="office-view">
        <EmptyState icon={<Armchair size={20} />} title={t("office.empty.title")}>
          {t("office.empty.body")}
        </EmptyState>
      </div>
    );
  }

  const unavailable = <div className="office-fallback">{t("office.unavailable")}</div>;
  return (
    <div className="office" data-testid="office-view">
      <section className="office-stage">
        <div className="office-stage-head">
          <div>
            <h2>{t("project.tab.office")}</h2>
            <p className="subtle small">{t("office.subtitle")}</p>
          </div>
          <span className="office-count">{t("office.count", { n: agents.length })}</span>
        </div>
        <div className="office-canvas" data-testid="office-canvas">
          {canRender3d ? (
            <SceneBoundary fallback={unavailable}>
              <Scene
                agents={agents}
                palette={p}
                focusId={focusId}
                selectedId={selected}
                leadLabel={t("project.agent.lead")}
                onHover={setHovered}
                onSelect={setSelected}
              />
            </SceneBoundary>
          ) : (
            unavailable
          )}
        </div>
        <div className="office-roster" aria-label={t("project.team")}>
          {agents.map((agent) => (
            <button
              key={agent.id}
              type="button"
              className={`office-chip ${focus?.id === agent.id ? "on" : ""}`}
              onMouseEnter={() => setHovered(agent.id)}
              onMouseLeave={() => setHovered(null)}
              onFocus={() => setHovered(agent.id)}
              onBlur={() => setHovered(null)}
              onClick={() => setSelected(agent.id)}
              aria-pressed={selected === agent.id}
              data-testid="office-agent"
              data-agent-id={agent.id}
            >
              <span className={`dot ${dotOf(agent)}`} />
              {agent.name}
            </button>
          ))}
        </div>
        <div className="office-credit" data-testid="office-credit">
          <a href="https://github.com/vitormenoli/agent-office-3d" target="_blank" rel="noreferrer">
            {t("office.credit")}
          </a>
        </div>
      </section>
      <aside className="office-detail" data-testid="office-detail">
        {focus ? <Detail agent={focus} plan={plan} /> : <p className="subtle small">{t("office.hint")}</p>}
      </aside>
    </div>
  );
}
