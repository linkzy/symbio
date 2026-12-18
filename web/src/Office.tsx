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
import type { Agent, LoggedMessage, Plan, Project, Task } from "./api";
import { useI18n } from "./i18n";
import {
  CHAR_R,
  computeLayout,
  DESK,
  findPath,
  NavGrid,
  podsFor,
  VIEW,
  VIEW_YAW,
  WALL_H,
  WALL_T,
  yawTowards,
  type Activity,
  type Furniture,
  type Layout,
  type Opening,
  type SpotDef,
  type Vec2,
} from "./office/layout";
import { Messages } from "./Messages";
import { agentColor, Avatar, EmptyState, statusText } from "./ui";

type Tone = "busy" | "waiting" | "error" | "idle" | "stopped";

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

/** A window in the back wall (along x, at the floor's back edge) or the left wall (along z). */
function Window({ o, side, layout, p }: { o: Opening; side: "back" | "left"; layout: Layout; p: Palette }) {
  const { minX, minZ } = layout.floor;
  const w = o.to - o.from;
  const h = o.top - o.bottom;
  const mid = (o.from + o.to) / 2;
  const ym = (o.bottom + o.top) / 2;
  const f = 0.06;
  const frame = (u: number, y: number, du: number, dy: number) =>
    side === "back" ? (
      <mesh key={`${u}:${y}`} position={[u, y, minZ - WALL_T / 2]}>
        <boxGeometry args={[du, dy, WALL_T + 0.04]} />
        <meshStandardMaterial color={p.border} roughness={0.6} />
      </mesh>
    ) : (
      <mesh key={`${u}:${y}`} position={[minX - WALL_T / 2, y, u]}>
        <boxGeometry args={[WALL_T + 0.04, dy, du]} />
        <meshStandardMaterial color={p.border} roughness={0.6} />
      </mesh>
    );
  return (
    <group>
      {side === "back" ? (
        <mesh position={[mid, ym, minZ - 0.03]}>
          <planeGeometry args={[w, h]} />
          <meshStandardMaterial color={p.accent} transparent opacity={0.14} roughness={0.1} side={DoubleSide} />
        </mesh>
      ) : (
        <mesh position={[minX - 0.03, ym, mid]} rotation={[0, Math.PI / 2, 0]}>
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

function Plant({ at, scale = 1, p }: { at: Vec2; scale?: number; p: Palette }) {
  return (
    <group position={[at.x, 0, at.z]} scale={scale}>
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

const BOOKS = ["#c7714d", "#dba744", "#4e7f78", "#8fa98c", "#e8a99a", "#7fb8ff", "#b39dff", "#77dd77"];

/** Against the left wall, seats towards the room. */
function Sofa({ at, length, p }: { at: Vec2; length: number; p: Palette }) {
  const seats = 3;
  const cushion = (length - 0.4) / seats;
  return (
    <group position={[at.x, 0, at.z]}>
      <mesh position={[0, 0.26, 0]}>
        <boxGeometry args={[0.95, 0.36, length]} />
        <meshStandardMaterial color={p.border} roughness={0.95} />
      </mesh>
      <mesh position={[-0.37, 0.6, 0]}>
        <boxGeometry args={[0.22, 0.66, length]} />
        <meshStandardMaterial color={p.border} roughness={0.95} />
      </mesh>
      {[-1, 1].map((s) => (
        <mesh key={s} position={[0, 0.5, s * (length / 2 - 0.1)]}>
          <boxGeometry args={[0.95, 0.5, 0.2]} />
          <meshStandardMaterial color={p.surface2} roughness={0.95} />
        </mesh>
      ))}
      {Array.from({ length: seats }, (_, i) => (
        <mesh key={i} position={[0.02, 0.47, -length / 2 + 0.2 + cushion * (i + 0.5)]}>
          <boxGeometry args={[0.82, 0.1, cushion - 0.04]} />
          <meshStandardMaterial color={p.accent} roughness={0.95} />
        </mesh>
      ))}
    </group>
  );
}

function LoungeChair({ at, yaw, p }: { at: Vec2; yaw: number; p: Palette }) {
  return (
    <group position={[at.x, 0, at.z]} rotation={[0, yaw, 0]}>
      <mesh position={[0, 0.24, 0]}>
        <boxGeometry args={[0.85, 0.4, 0.8]} />
        <meshStandardMaterial color={p.border} roughness={0.95} />
      </mesh>
      <mesh position={[0, 0.6, -0.33]}>
        <boxGeometry args={[0.85, 0.6, 0.16]} />
        <meshStandardMaterial color={p.surface2} roughness={0.95} />
      </mesh>
      {[-1, 1].map((s) => (
        <mesh key={s} position={[s * 0.38, 0.52, 0]}>
          <boxGeometry args={[0.1, 0.2, 0.8]} />
          <meshStandardMaterial color={p.surface2} roughness={0.95} />
        </mesh>
      ))}
      <mesh position={[0, 0.47, 0.04]}>
        <boxGeometry args={[0.64, 0.08, 0.66]} />
        <meshStandardMaterial color={p.amber} roughness={0.95} />
      </mesh>
    </group>
  );
}

function CoffeeTable({ at, p }: { at: Vec2; p: Palette }) {
  return (
    <group position={[at.x, 0, at.z]}>
      <mesh position={[0, 0.4, 0]}>
        <boxGeometry args={[0.7, 0.06, 1.1]} />
        <meshStandardMaterial color="#4a4036" roughness={0.7} />
      </mesh>
      {[-0.25, 0.25].flatMap((x) =>
        [-0.45, 0.45].map((z) => (
          <mesh key={`${x}:${z}`} position={[x, 0.2, z]}>
            <boxGeometry args={[0.05, 0.4, 0.05]} />
            <meshStandardMaterial color={p.border} />
          </mesh>
        )),
      )}
      <mesh position={[0.1, 0.48, 0.2]}>
        <cylinderGeometry args={[0.05, 0.04, 0.1, 10]} />
        <meshStandardMaterial color={p.text} roughness={0.4} />
      </mesh>
      <mesh position={[-0.12, 0.445, -0.25]} rotation={[0, 0.3, 0]}>
        <boxGeometry args={[0.24, 0.03, 0.32]} />
        <meshStandardMaterial color={BOOKS[2]} roughness={0.9} />
      </mesh>
    </group>
  );
}

function Lamp({ at, p }: { at: Vec2; p: Palette }) {
  return (
    <group position={[at.x, 0, at.z]}>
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
  );
}

/** A pinball machine against the back wall, its player side towards the room. */
function Pinball({ at, p }: { at: Vec2; p: Palette }) {
  return (
    <group position={[at.x, 0, at.z]}>
      {[-0.28, 0.28].flatMap((x) =>
        [-0.5, 0.5].map((z) => (
          <mesh key={`${x}:${z}`} position={[x, 0.35, z]}>
            <boxGeometry args={[0.05, 0.7, 0.05]} />
            <meshStandardMaterial color={p.border} />
          </mesh>
        )),
      )}
      <mesh position={[0, 0.82, 0]} rotation={[-0.12, 0, 0]}>
        <boxGeometry args={[0.66, 0.24, 1.2]} />
        <meshStandardMaterial color={p.red} roughness={0.5} />
      </mesh>
      <mesh position={[0, 0.95, 0.02]} rotation={[-Math.PI / 2 - 0.12, 0, 0]}>
        <planeGeometry args={[0.56, 1.08]} />
        <meshStandardMaterial color={p.accent} emissive={p.accent} emissiveIntensity={0.5} />
      </mesh>
      {[[-0.12, -0.2], [0.12, -0.05], [0, 0.18]].map(([x, z]) => (
        <mesh key={`${x}:${z}`} position={[x, 0.99 - z * 0.12, z]}>
          <cylinderGeometry args={[0.05, 0.05, 0.05, 10]} />
          <meshStandardMaterial color={p.amber} emissive={p.amber} emissiveIntensity={0.6} />
        </mesh>
      ))}
      <mesh position={[0, 1.3, -0.58]}>
        <boxGeometry args={[0.66, 0.7, 0.1]} />
        <meshStandardMaterial color={p.surface2} roughness={0.5} />
      </mesh>
      <mesh position={[0, 1.32, -0.52]}>
        <planeGeometry args={[0.56, 0.5]} />
        <meshBasicMaterial color={p.amber} />
      </mesh>
    </group>
  );
}

/** A television on a low cabinet against the back wall, with a game console. */
function Tv({ at, p }: { at: Vec2; p: Palette }) {
  return (
    <group position={[at.x, 0, at.z]}>
      <mesh position={[0, 0.25, 0]}>
        <boxGeometry args={[1.8, 0.5, 0.45]} />
        <meshStandardMaterial color="#4a4036" roughness={0.7} />
      </mesh>
      <mesh position={[0.45, 0.54, 0.05]}>
        <boxGeometry args={[0.36, 0.08, 0.26]} />
        <meshStandardMaterial color={p.text} roughness={0.4} />
      </mesh>
      <mesh position={[0, 1.15, -0.12]}>
        <boxGeometry args={[1.5, 0.86, 0.06]} />
        <meshStandardMaterial color="#111214" roughness={0.3} />
      </mesh>
      <mesh position={[0, 1.15, -0.085]}>
        <planeGeometry args={[1.4, 0.76]} />
        <meshBasicMaterial color={p.green} transparent opacity={0.85} />
      </mesh>
      <mesh position={[-0.2, 1.2, -0.08]}>
        <planeGeometry args={[0.3, 0.3]} />
        <meshBasicMaterial color={p.amber} />
      </mesh>
    </group>
  );
}

const BEANBAG_COLORS = ["#c7714d", "#4e7f78", "#dba744"];

function BeanBag({ at, yaw, color }: { at: Vec2; yaw: number; color: number }) {
  return (
    <group position={[at.x, 0, at.z]} rotation={[0, yaw, 0]}>
      <mesh position={[0, 0.17, 0]} scale={[1, 0.42, 1]}>
        <sphereGeometry args={[0.42, 16, 10]} />
        <meshStandardMaterial color={BEANBAG_COLORS[color % BEANBAG_COLORS.length]} roughness={0.95} />
      </mesh>
      <mesh position={[0, 0.34, -0.24]} scale={[1, 0.9, 0.55]}>
        <sphereGeometry args={[0.32, 14, 10]} />
        <meshStandardMaterial color={BEANBAG_COLORS[color % BEANBAG_COLORS.length]} roughness={0.95} />
      </mesh>
    </group>
  );
}

function Cooler({ at, p }: { at: Vec2; p: Palette }) {
  return (
    <group position={[at.x, 0, at.z]}>
      <mesh position={[0, 0.45, 0]}>
        <boxGeometry args={[0.42, 0.9, 0.42]} />
        <meshStandardMaterial color={p.surface2} roughness={0.7} />
      </mesh>
      <mesh position={[0, 1.15, 0]}>
        <cylinderGeometry args={[0.16, 0.18, 0.5, 10]} />
        <meshStandardMaterial color="#8fc7e8" transparent opacity={0.75} roughness={0.2} />
      </mesh>
      <mesh position={[0, 0.82, 0.2]}>
        <boxGeometry args={[0.3, 0.05, 0.05]} />
        <meshStandardMaterial color={p.border} />
      </mesh>
    </group>
  );
}

function Whiteboard({ x, width, layout, p }: { x: number; width: number; layout: Layout; p: Palette }) {
  const z = layout.floor.minZ;
  return (
    <group>
      <mesh position={[x, 1.5, z + 0.06]}>
        <boxGeometry args={[width, 1.0, 0.04]} />
        <meshStandardMaterial color={p.text} roughness={0.6} />
      </mesh>
      {[0.3, -0.05, -0.3].map((dy, i) => (
        <mesh key={dy} position={[x, 1.5 + dy, z + 0.09]}>
          <boxGeometry args={[width * 0.62 - i * 0.2, 0.02, 0.01]} />
          <meshStandardMaterial color={i === 0 ? p.accent : p.green} />
        </mesh>
      ))}
    </group>
  );
}

function Piece({ f, layout, p }: { f: Furniture; layout: Layout; p: Palette }) {
  switch (f.kind) {
    case "sofa":
      return <Sofa at={f.at} length={f.length} p={p} />;
    case "armchair":
      return <LoungeChair at={f.at} yaw={f.yaw} p={p} />;
    case "coffee-table":
      return <CoffeeTable at={f.at} p={p} />;
    case "lamp":
      return <Lamp at={f.at} p={p} />;
    case "plant":
      return <Plant at={f.at} scale={f.scale} p={p} />;
    case "pinball":
      return <Pinball at={f.at} p={p} />;
    case "tv":
      return <Tv at={f.at} p={p} />;
    case "beanbag":
      return <BeanBag at={f.at} yaw={f.yaw} color={f.color} />;
    case "cooler":
      return <Cooler at={f.at} p={p} />;
    case "whiteboard":
      return <Whiteboard x={f.x} width={f.width} layout={layout} p={p} />;
    case "rug":
      return (
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[f.at.x, 0.006, f.at.z]}>
          <planeGeometry args={[f.w, f.d]} />
          <meshStandardMaterial color={p[f.tone]} transparent opacity={f.opacity} roughness={1} />
        </mesh>
      );
  }
}

function Room({ layout, p }: { layout: Layout; p: Palette }) {
  const { minX, maxX, minZ, maxZ } = layout.floor;
  const W = maxX - minX;
  const D = maxZ - minZ;
  const cx = (minX + maxX) / 2;
  const cz = (minZ + maxZ) / 2;
  const door = layout.door;
  const leftOpenings: Opening[] = [...layout.leftWindows, { from: door.from, to: door.to, bottom: 0, top: door.height }];
  const doorZ = (door.from + door.to) / 2;
  return (
    <group>
      {/* slab base */}
      <mesh position={[cx, -0.16, cz]}>
        <boxGeometry args={[W + 0.6, 0.32, D + 0.6]} />
        <meshStandardMaterial color={p.sunken} roughness={1} />
      </mesh>
      <mesh position={[cx, -0.36, cz]}>
        <boxGeometry args={[W + 0.1, 0.12, D + 0.1]} />
        <meshStandardMaterial color={p.border} roughness={1} />
      </mesh>
      {/* floor */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[cx, 0.002, cz]}>
        <planeGeometry args={[W, D]} />
        <meshStandardMaterial color={p.surface} roughness={0.92} />
      </mesh>
      {Array.from({ length: Math.floor(D) }, (_, i) => (
        <mesh key={i} position={[cx, 0.004, minZ + 1 + i]}>
          <boxGeometry args={[W, 0.002, 0.012]} />
          <meshStandardMaterial color={p.border} transparent opacity={0.5} />
        </mesh>
      ))}
      {/* walls with openings: the back and the left; the front and right are cut away for the view */}
      {wallPieces(minX, maxX, layout.backWindows, WALL_H).map((r, i) => (
        <mesh key={`b${i}`} position={[(r.u0 + r.u1) / 2, (r.y0 + r.y1) / 2, minZ - WALL_T / 2]}>
          <boxGeometry args={[r.u1 - r.u0, r.y1 - r.y0, WALL_T]} />
          <meshStandardMaterial color={p.surface2} roughness={0.95} />
        </mesh>
      ))}
      {wallPieces(minZ, maxZ, leftOpenings, WALL_H).map((r, i) => (
        <mesh key={`l${i}`} position={[minX - WALL_T / 2, (r.y0 + r.y1) / 2, (r.u0 + r.u1) / 2]}>
          <boxGeometry args={[WALL_T, r.y1 - r.y0, r.u1 - r.u0]} />
          <meshStandardMaterial color={p.surface2} roughness={0.95} />
        </mesh>
      ))}
      <mesh position={[cx, WALL_H + 0.025, minZ - WALL_T / 2]}>
        <boxGeometry args={[W + 0.04, 0.05, WALL_T + 0.04]} />
        <meshStandardMaterial color={p.border} />
      </mesh>
      <mesh position={[minX - WALL_T / 2, WALL_H + 0.025, cz]}>
        <boxGeometry args={[WALL_T + 0.04, 0.05, D + 0.04]} />
        <meshStandardMaterial color={p.border} />
      </mesh>
      <mesh position={[cx, 0.045, minZ + 0.012]}>
        <boxGeometry args={[W, 0.09, 0.025]} />
        <meshStandardMaterial color={p.border} />
      </mesh>
      {layout.backWindows.map((o, i) => (
        <Window key={`bw${i}`} o={o} side="back" layout={layout} p={p} />
      ))}
      {layout.leftWindows.map((o, i) => (
        <Window key={`lw${i}`} o={o} side="left" layout={layout} p={p} />
      ))}
      {/* door: casing, dark vestibule, exit sign and mat */}
      <mesh position={[minX - 0.35, door.height / 2, doorZ]}>
        <boxGeometry args={[0.7, door.height, door.to - door.from]} />
        <meshStandardMaterial color="#0a0b0c" />
      </mesh>
      {[door.from - 0.04, door.to + 0.04].map((z) => (
        <mesh key={z} position={[minX + 0.02, door.height / 2, z]}>
          <boxGeometry args={[0.06, door.height, 0.08]} />
          <meshStandardMaterial color={p.border} />
        </mesh>
      ))}
      <mesh position={[minX + 0.02, door.height + 0.04, doorZ]}>
        <boxGeometry args={[0.06, 0.08, door.to - door.from + 0.16]} />
        <meshStandardMaterial color={p.border} />
      </mesh>
      <mesh position={[minX + 0.03, door.height + 0.28, doorZ]}>
        <boxGeometry args={[0.02, 0.16, 0.4]} />
        <meshStandardMaterial color={p.green} emissive={p.green} emissiveIntensity={0.6} />
      </mesh>
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[minX + 0.7, 0.01, doorZ]}>
        <planeGeometry args={[1.1, 1.6]} />
        <meshStandardMaterial color={p.border} roughness={1} />
      </mesh>
      {layout.furniture.map((f, i) => (
        <Piece key={i} f={f} layout={layout} p={p} />
      ))}
    </group>
  );
}

/* ------------------------------------------------------------------ */
/* Desks                                                              */
/* ------------------------------------------------------------------ */

function Desk({ position, yaw = 0, tone, p }: { position: Vec2; yaw?: number; tone: Tone; p: Palette }) {
  const lit = toneColor(tone, p);
  const screenOpacity = tone === "busy" ? 0.95 : tone === "error" ? 0.75 : tone === "stopped" ? 0.15 : 0.5;
  const seatZ = DESK.d / 2 + DESK.seatGap;
  return (
    <group position={[position.x, 0, position.z]} rotation={[0, yaw, 0]}>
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

/** A message an agent just sent, shown over its head for a few seconds. */
interface Bubble {
  id: string;
  text: string;
  kind: string;
}

interface CharacterProps {
  agent: Agent;
  sim: Sim;
  bubble?: Bubble;
  onOpenMessage: (id: string) => void;
  onNeedsYou?: () => void;
  tone: Tone;
  palette: Palette;
  focused: boolean;
  selected: boolean;
  leadLabel: string;
  onHover: (id: string | null) => void;
  onSelect: (id: string) => void;
}

function Character({ agent, sim, bubble, onOpenMessage, onNeedsYou, tone, palette: p, focused, selected, leadLabel, onHover, onSelect }: CharacterProps) {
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
  const lastFade = useRef(-1);
  const label = useRef<HTMLDivElement>(null);
  // Out of the room (stopped, or not in yet): nothing to point at.
  const away = () => sim.fade < 0.1;
  const pick = () => {
    onSelect(agent.id);
    // One waving at you wants an answer: open Needs you.
    if (agent.status === "waiting") onNeedsYou?.();
  };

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
    let lift = 0;
    const activity: Activity = s.activity;
    if (activity === "wave") {
      // Waiting for the human: both arms up, waving, with a little hop now and then.
      const wave = Math.sin(t * 9) * 0.35;
      actArmLZ = -2.55 + wave;
      actArmRZ = 2.55 + wave;
      actHeadRX = -0.15;
      const hop = t % 1.8;
      lift = hop < 0.36 ? Math.sin((hop / 0.36) * Math.PI) * 0.16 : 0;
    } else if (activity === "oversee") {
      // core between turns: hands on hips, looking over the team, a nod now and then.
      actArmLZ = -0.6;
      actArmRZ = 0.6;
      actArmLX = actArmRX = -0.35;
      actHeadRY = Math.sin(t * 0.45) * 0.65;
      actHeadRX = Math.max(0, Math.sin(t * 1.3)) ** 8 * 0.3;
      actBodyRX = Math.sin(t * 0.45 + 1) * 0.03;
    } else if (activity === "play") {
      // At the pinball machine: both hands on the flippers, tapping, eyes on the ball.
      actArmLX = -1.05 + Math.max(0, Math.sin(t * 11)) * 0.12;
      actArmRX = -1.05 + Math.max(0, Math.sin(t * 9 + 1)) * 0.12;
      actArmLZ = -0.15;
      actArmRZ = 0.15;
      actHeadRX = 0.35;
      actBodyRX = 0.12;
    } else if (activity === "game") {
      // On a bean bag with a controller, leaning into the game.
      actArmLX = actArmRX = -0.95 + Math.sin(t * 7) * 0.04;
      actArmLZ = -0.3;
      actArmRZ = 0.3;
      actHeadRX = -0.1 + Math.sin(t * 0.7) * 0.05;
      actBodyRX = Math.sin(t * 1.3) * 0.06;
    } else if (activity === "type") {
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
    const bodyY = Math.abs(Math.cos(s.walkPhase)) * 0.04 * a + sit * (s.goal?.low ? -0.2 : 0.05);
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
    if (figure.current) {
      figure.current.scale.setScalar(look.height);
      figure.current.position.y = lift * k;
    }

    // Fade stopped agents out (materials are ours, so opacity is safe to touch).
    // What the character is doing, readable from the page (the tests check it).
    const el = label.current;
    if (el) {
      const doing = s.phase === "walk" ? "walk" : s.activity;
      if (el.dataset.activity !== doing) el.dataset.activity = doing;
      const away = s.fade < 0.1 ? "true" : "false";
      if (el.dataset.away !== away) el.dataset.away = away;
    }
    const fade = s.fade;
    if (Math.abs(fade - lastFade.current) > 0.01) {
      lastFade.current = fade;
      r.visible = fade > 0.02;
      if (label.current) label.current.style.display = fade > 0.3 ? "" : "none";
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
        onPointerOver={(e) => { if (away()) return; e.stopPropagation(); onHover(agent.id); document.body.style.cursor = "pointer"; }}
        onPointerOut={(e) => { e.stopPropagation(); onHover(null); document.body.style.cursor = ""; }}
        onClick={(e) => {
          if (away()) return;
          e.stopPropagation();
          pick();
        }}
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
        <div ref={label} className="office-label-stack">
          {bubble && (
            <button
              type="button"
              className={`office-bubble ${bubble.kind}`}
              style={{ pointerEvents: "auto" }}
              onClick={() => onOpenMessage(bubble.id)}
              data-testid="office-bubble"
              data-message-id={bubble.id}
            >
              {bubble.text}
            </button>
          )}
          <div
            className={`office-label ${selected || focused ? "on" : ""} ${tone === "stopped" ? "faded" : ""}`}
            style={{ pointerEvents: "auto", cursor: "pointer" }}
            onClick={pick}
            data-testid="office-character"
            data-agent-id={agent.id}
          >
            <span>{agent.name}</span>
            {agent.role === "coordinator" && <span className="office-label-lead">{leadLabel}</span>}
          </div>
        </div>
      </Html>
    </group>
  );
}

/* ------------------------------------------------------------------ */
/* Simulation: where each agent goes and how it walks there           */
/* ------------------------------------------------------------------ */

interface Spot extends SpotDef {
  id: string;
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
const REST_AFTER_MS = 40_000;
const TURN_RATE = 9;

/** A new agent starts outside the door and walks in (agents already there when the tab opens are placed at once). */
function createSim(agent: Agent, layout: Layout): Sim {
  return {
    id: agent.id,
    x: layout.outside.x,
    z: layout.outside.z,
    yaw: Math.PI / 2,
    walk: 0,
    walkPhase: 0,
    sit: 0,
    t: Math.random() * 10,
    fade: 0,
    goal: null,
    activity: "idle",
    phase: "idle",
    path: [],
    pathIdx: 0,
    settleT: 0,
    settleFrom: { x: 0, z: 0 },
  };
}

/** Which slot each agent holds; kept while it holds one, so nobody swaps places when others come and go. */
interface Held {
  desks: Map<string, number>;
  rest: Map<string, number>;
  wait: Map<string, number>;
}

function allocate(held: Map<string, number>, ids: string[], size: number) {
  const want = new Set(ids);
  for (const [id, i] of [...held]) if (!want.has(id) || i >= size) held.delete(id);
  const used = new Set(held.values());
  let next = 0;
  for (const id of ids) {
    if (held.has(id)) continue;
    while (used.has(next)) next++;
    if (next >= size) return;
    held.set(id, next);
    used.add(next);
  }
}

const at = (spot: SpotDef): Spot => {
  const p = spot.seat ?? spot.approach;
  return { ...spot, id: `${spot.leave ? "out" : "in"}@${p.x.toFixed(2)},${p.z.toFixed(2)}` };
};

/** A spot that holds more than one: the n-th gets a place next to it. */
function beside(spot: SpotDef, n: number): SpotDef {
  if (n === 0) return spot;
  const a = n * 2.4;
  const approach = { x: spot.approach.x + Math.cos(a) * 0.65, z: spot.approach.z + Math.sin(a) * 0.65 };
  return { approach, yaw: spot.yaw, activity: spot.activity === "relax" || spot.activity === "game" ? "idle" : spot.activity };
}

/**
 * One destination per agent, from its live status: helpers work at their desk, wait for the human in
 * front of core's corner (waving), rest in the lounges, and leave through the door when stopped. core
 * works at its desk in the corner and otherwise stands beside it, looking over the team.
 */
function assignSpots(agents: Agent[], layout: Layout, held: Held, resting: (a: Agent) => boolean): { spots: Map<string, Spot>; owners: (Agent | undefined)[] } {
  const spots = new Map<string, Spot>();
  const helpers = agents.filter((a) => a.role !== "coordinator");
  const present = helpers.filter((a) => a.status !== "stopped");
  allocate(held.desks, present.map((a) => a.id), layout.desks.length);
  const waiting = present.filter((a) => a.status === "waiting");
  allocate(held.wait, waiting.map((a) => a.id), layout.waiting.length);
  const working = (a: Agent) => a.status === "busy" || a.status === "stuck" || a.status === "error" || !!a.problem;
  // At the desk: working, or between two turns (an agent is often idle for a moment only).
  const atDesk = (a: Agent) => (working(a) || !resting(a)) && held.desks.has(a.id);
  // The lounges: those resting, and anyone working without a desk.
  const lounging = present.filter((a) => a.status !== "waiting" && !atDesk(a));
  allocate(held.rest, lounging.map((a) => a.id), layout.rest.length);

  const owners: (Agent | undefined)[] = layout.desks.map(() => undefined);
  for (const a of present) {
    const i = held.desks.get(a.id);
    if (i !== undefined) owners[i] = a;
  }
  const lead = layout.lead;
  let overflow = 0;
  for (const a of agents) {
    const slump = a.status === "error" || a.status === "stuck" || !!a.problem;
    if (a.status === "stopped") {
      spots.set(a.id, at({ approach: layout.outside, yaw: -Math.PI / 2, activity: "idle", leave: true }));
    } else if (a.role === "coordinator") {
      if (a.status === "waiting") spots.set(a.id, at({ approach: lead.stand, yaw: VIEW_YAW, activity: "wave" }));
      else if (working(a) || !resting(a)) spots.set(a.id, at({ approach: lead.seat, seat: lead.seat, yaw: lead.seatYaw, activity: slump ? "slump" : working(a) ? "type" : "relax" }));
      else spots.set(a.id, at({ approach: lead.stand, yaw: VIEW_YAW, activity: "oversee" }));
    } else if (a.status === "waiting") {
      const i = held.wait.get(a.id);
      const spot: SpotDef = { approach: layout.waiting[i ?? layout.waiting.length - 1], yaw: VIEW_YAW, activity: "wave" };
      spots.set(a.id, at(i === undefined ? beside(spot, ++overflow) : spot));
    } else if (atDesk(a)) {
      const desk = layout.desks[held.desks.get(a.id)!];
      spots.set(a.id, at({ approach: desk.seat, seat: desk.seat, yaw: desk.seatYaw, activity: slump ? "slump" : working(a) ? "type" : "relax" }));
    } else {
      const i = held.rest.get(a.id);
      const base = layout.rest[i ?? hashString(a.id) % layout.rest.length];
      const spot = working(a) ? { ...base, seat: undefined, low: false, activity: (slump ? "slump" : "read") as Activity } : base;
      spots.set(a.id, at(i === undefined ? beside(spot, ++overflow) : spot));
    }
  }
  return { spots, owners };
}

function place(sim: Sim, spot: Spot, layout: Layout) {
  const dest = spot.seat ?? spot.approach;
  sim.goal = spot;
  sim.activity = spot.activity;
  sim.x = dest.x;
  sim.z = dest.z;
  sim.yaw = spot.yaw;
  sim.phase = "idle";
  sim.sit = spot.seat ? 1 : 0;
  sim.walk = 0;
  sim.fade = fadeAt(sim.x, layout);
  sim.path = [];
}

function beginMove(sim: Sim, spot: Spot, nav: NavGrid, layout: Layout) {
  const outside = sim.x < layout.floor.minX + 0.2;
  sim.goal = spot;
  sim.activity = spot.activity;
  sim.t = 0;
  if (outside && spot.leave) {
    sim.path = [layout.outside];
  } else {
    const from = outside ? layout.doorstep : { x: sim.x, z: sim.z };
    const to = spot.leave ? layout.doorstep : spot.approach;
    const path = findPath(nav, from, to) ?? [to];
    // Through the door: in from outside, and out to it when leaving.
    sim.path = [...(outside ? [layout.doorstep] : []), ...path, ...(spot.leave ? [layout.outside] : [])];
  }
  sim.pathIdx = 0;
  sim.phase = "walk";
  sim.settleT = 0;
}

/** Visible in the room, fading out through the door. */
function fadeAt(x: number, layout: Layout) {
  const edge = layout.floor.minX + 0.3;
  return x >= edge ? 1 : clamp((x - layout.outside.x) / (edge - layout.outside.x), 0, 1);
}

function arrive(sim: Sim) {
  sim.phase = "settle";
  sim.settleT = 0;
  sim.settleFrom = { x: sim.x, z: sim.z };
  sim.path = [];
  sim.pathIdx = 0;
}

/** Steps one agent; returns true while anything is still moving. */
function stepSim(sim: Sim, dt: number, layout: Layout): boolean {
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
      }
    }
  } else if (sim.goal && Math.abs(angleDelta(sim.yaw, sim.goal.yaw)) > 0.01) {
    // Same spot, new activity (waiting now, say): turn to face the right way.
    sim.yaw = turnTowards(sim.yaw, sim.goal.yaw, TURN_RATE * dt);
    active = true;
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
  sim.fade = fadeAt(sim.x, layout);
  return active;
}

/**
 * A light push so two walkers don't walk inside each other. Only walkers: someone standing still
 * (waiting, chatting) is walked past rather than pushed against, so nobody gets stuck behind them.
 */
function separate(list: Sim[]) {
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      if (a.phase !== "walk" || b.phase !== "walk") continue;
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > 0.36 || d2 < 1e-6) continue;
      const d = Math.sqrt(d2);
      const push = ((0.6 - d) / d) * 0.25;
      a.x -= dx * push;
      a.z -= dz * push;
      b.x += dx * push;
      b.z += dz * push;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Messages in the scene                                              */
/* ------------------------------------------------------------------ */

/** Kinds that don't fly across the room: Symbio's notes, and the human's own chats with an agent. */
const QUIET_KINDS = new Set(["system", "chat"]);

interface Flight {
  id: string;
  from: string;
  to: string;
  kind: string;
  start: number;
}

function messageTone(kind: string): "urgent" | "question" | "request" | "info" {
  if (kind === "urgent" || kind === "blocking" || kind === "alert") return "urgent";
  if (kind === "needs-human" || kind === "question" || kind === "form" || kind === "approval" || kind === "permission") return "question";
  if (kind === "request" || kind === "asset-request") return "request";
  return "info";
}

/** The first words of a message, as plain text, for a bubble. */
export function preview(text: string, max = 72): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`~|-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}

/** A message flying from its sender to its recipient, in an arc over the room. */
function Envelope({ flight, where, color, onDone }: { flight: Flight; where: (id: string) => { x: number; y: number; z: number } | null; color: string; onDone: (id: string) => void }) {
  const ref = useRef<Group>(null);
  const done = useRef(false);
  useFrame(() => {
    const g = ref.current;
    const a = where(flight.from);
    const b = where(flight.to);
    if (!g || done.current) return;
    if (!a || !b) {
      done.current = true;
      onDone(flight.id);
      return;
    }
    const duration = clamp(Math.hypot(b.x - a.x, b.z - a.z) / 5, 0.9, 2.2);
    const t = (performance.now() - flight.start) / 1000 / duration;
    if (t >= 1) {
      g.visible = false;
      done.current = true;
      onDone(flight.id);
      return;
    }
    const k = smooth(clamp(t, 0, 1));
    g.position.set(a.x + (b.x - a.x) * k, a.y + (b.y - a.y) * k + Math.sin(Math.PI * k) * 1.1, a.z + (b.z - a.z) * k);
    g.rotation.set(0, yawTowards(a, b), Math.sin(t * 14) * 0.18);
    g.visible = true;
  });
  return (
    <group ref={ref} visible={false}>
      <mesh>
        <boxGeometry args={[0.3, 0.2, 0.03]} />
        <meshStandardMaterial color="#f2f1ec" emissive={color} emissiveIntensity={0.25} roughness={0.5} />
      </mesh>
      {[-1, 1].map((side) => (
        <mesh key={side} position={[side * 0.075, 0.04, 0.017]} rotation={[0, 0, side * 0.6]}>
          <boxGeometry args={[0.18, 0.02, 0.005]} />
          <meshBasicMaterial color={color} />
        </mesh>
      ))}
    </group>
  );
}

/* ------------------------------------------------------------------ */
/* Scene                                                              */
/* ------------------------------------------------------------------ */

interface SceneProps {
  agents: Agent[];
  log: LoggedMessage[] | null;
  palette: Palette;
  focusId: string | null;
  selectedId: string | null;
  leadLabel: string;
  onHover: (id: string | null) => void;
  onSelect: (id: string) => void;
  onOpenMessage: (id: string) => void;
  onNeedsYou?: () => void;
}

function OfficeScene({ agents, log, palette: p, focusId, selectedId, leadLabel, onHover, onSelect, onOpenMessage, onNeedsYou }: SceneProps) {
  // The room grows with the team (a pod of desks per four helpers in the room); it doesn't shrink
  // while the tab is open, so desks don't move back and forth as helpers stop and start.
  const pods = useRef(0);
  pods.current = Math.max(pods.current, podsFor(agents.filter((a) => a.role !== "coordinator" && a.status !== "stopped").length));
  const layout = useMemo(() => computeLayout(pods.current), [pods.current]);
  const nav = useMemo(() => new NavGrid(layout.floor, layout.obstacles), [layout]);
  const held = useRef<Held>({ desks: new Map(), rest: new Map(), wait: new Map() });
  // An agent that has just finished a turn stays at its desk a while: often the next one comes soon,
  // and walking to the lounge and back every time would make the room restless.
  const idleSince = useRef(new Map<string, number>());
  const placed = useRef(false);
  const [now, setNow] = useState(() => Date.now());
  for (const a of agents) {
    if (a.status !== "idle" || a.problem) idleSince.current.delete(a.id);
    else if (!idleSince.current.has(a.id)) idleSince.current.set(a.id, placed.current ? Date.now() : 0);
  }
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);
  const resting = (a: Agent) => now - (idleSince.current.get(a.id) ?? now) >= REST_AFTER_MS;
  const restKey = agents.map((a) => (resting(a) ? "r" : "-")).join("");
  const { spots, owners } = useMemo(() => assignSpots(agents, layout, held.current, resting), [agents, layout, restKey]);
  const simsRef = useRef(new Map<string, Sim>());
  const activeRef = useRef(false);
  const invalidate = useThree((s) => s.invalidate);

  // Sims are created lazily and keyed by agent id, so they keep their position across polls.
  const sims = useMemo(
    () =>
      agents.map((agent) => {
        let sim = simsRef.current.get(agent.id);
        if (!sim) {
          sim = createSim(agent, layout);
          simsRef.current.set(agent.id, sim);
        }
        return sim;
      }),
    [agents],
  );

  useEffect(() => {
    const live = new Set(agents.map((a) => a.id));
    for (const id of [...simsRef.current.keys()]) if (!live.has(id)) simsRef.current.delete(id);
    let started = false;
    for (const agent of agents) {
      const sim = simsRef.current.get(agent.id);
      const spot = spots.get(agent.id);
      if (!sim || !spot) continue;
      // The team as it is when the tab opens is placed at once; only later changes walk.
      if (!placed.current) place(sim, spot, layout);
      else if (sim.goal?.id !== spot.id) {
        beginMove(sim, spot, nav, layout);
        started = true;
      } else if (sim.activity !== spot.activity || sim.goal.yaw !== spot.yaw) {
        sim.goal = spot;
        sim.activity = spot.activity;
        sim.t = 0;
        started = true;
      }
    }
    placed.current = true;
    if (started) activeRef.current = true;
    invalidate();
  }, [agents, spots, nav, layout, invalidate]);

  // Messages as they happen: an envelope flies from sender to recipient, and the sender says it in a bubble.
  const seen = useRef<Set<string> | null>(null);
  const [flights, setFlights] = useState<Flight[]>([]);
  const [bubbles, setBubbles] = useState<Record<string, Bubble & { until: number }>>({});
  const flightsRef = useRef(flights);
  flightsRef.current = flights;
  useEffect(() => {
    if (!log) return;
    // What was said before the scene opened is history; the last few seconds' still fly.
    seen.current ??= new Set(log.filter((m) => m.time < Date.now() - 3000).map((m) => m.id));
    const known = (id: string) => id === "human" || agents.some((a) => a.id === id);
    const fresh = log.filter((m) => !seen.current!.has(m.id));
    for (const m of fresh) seen.current.add(m.id);
    const shown = fresh.filter((m) => !QUIET_KINDS.has(m.kind) && known(m.from) && known(m.to) && m.from !== m.to).slice(-8);
    if (!shown.length) return;
    const now = performance.now();
    setFlights((f) => [...f, ...shown.map((m, i) => ({ id: m.id, from: m.from, to: m.to, kind: m.kind, start: now + i * 250 }))]);
    setBubbles((b) => {
      const next = { ...b };
      for (const m of shown) if (m.from !== "human") next[m.from] = { id: m.id, text: preview(m.text), kind: messageTone(m.kind), until: Date.now() + 6000 };
      return next;
    });
    activeRef.current = true;
    invalidate();
  }, [log, agents, invalidate]);
  useEffect(() => {
    const ids = Object.keys(bubbles);
    if (!ids.length) return;
    const soonest = Math.min(...ids.map((id) => bubbles[id].until));
    const timer = setTimeout(() => setBubbles((b) => Object.fromEntries(Object.entries(b).filter(([, v]) => v.until > Date.now()))), Math.max(50, soonest - Date.now()));
    return () => clearTimeout(timer);
  }, [bubbles]);
  const where = (id: string) => {
    if (id === "human") return { x: layout.center.x + layout.size * 0.3, y: 3.2, z: layout.floor.maxZ + 1.5 };
    const sim = simsRef.current.get(id);
    return sim ? { x: sim.x, y: sim.sit > 0.5 ? 1.15 : 1.35, z: sim.z } : null;
  };
  const landed = (id: string) => setFlights((f) => f.filter((x) => x.id !== id));
  const envelopeColor = (kind: string) => {
    const tone = messageTone(kind);
    return tone === "urgent" ? p.red : tone === "question" ? p.amber : tone === "request" ? p.accent : p.green;
  };

  // Frames on a timer rather than every display refresh: smooth enough while someone walks or a
  // message flies, gentle between (the agents still type, wave and look around), nothing on a hidden
  // page; and fewer on a computer drawing 3D without a graphics card, so the rest of Symbio stays quick.
  const gl = useThree((s) => s.gl);
  const software = useMemo(() => {
    try {
      const ctx = gl.getContext();
      const info = ctx.getExtension("WEBGL_debug_renderer_info");
      const renderer = String(info ? ctx.getParameter(info.UNMASKED_RENDERER_WEBGL) : ctx.getParameter(ctx.RENDERER));
      return /swiftshader|llvmpipe|software|basic render/i.test(renderer);
    } catch {
      return false;
    }
  }, [gl]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      if (!document.hidden) invalidate();
      const busy = activeRef.current;
      timer = setTimeout(tick, software ? (busy ? 1000 / 12 : 1000 / 3) : busy ? 1000 / 30 : 1000 / 15);
    };
    tick();
    return () => clearTimeout(timer);
  }, [invalidate, software]);

  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.12);
    let active = flightsRef.current.length > 0;
    for (const sim of simsRef.current.values()) if (stepSim(sim, dt, layout)) active = true;
    separate([...simsRef.current.values()]);
    activeRef.current = active;
  }, -1);

  const leadTone = agents.find((a) => a.role === "coordinator");
  return (
    <>
      <CameraRig layout={layout} />
      <directionalLight position={[layout.center.x + 6, 10, layout.center.z + 8]} intensity={1.5} />
      <pointLight position={[2.7, 2.4, layout.floor.maxZ - 2.5]} intensity={8} distance={9} color={p.amber} />
      <pointLight position={[layout.lead.at.x, 2.4, layout.lead.at.z + 1]} intensity={5} distance={6} color={p.amber} />
      <Room layout={layout} p={p} />
      <Desk position={layout.lead.at} yaw={layout.lead.yaw} tone={leadTone ? toneOf(leadTone) : "stopped"} p={p} />
      {layout.desks.map((desk, i) => (
        <Desk key={`${desk.at.x}:${desk.at.z}`} position={desk.at} yaw={desk.yaw} tone={owners[i] ? toneOf(owners[i]!) : "stopped"} p={p} />
      ))}
      {agents.map((agent, i) => (
        <Character
          key={agent.id}
          agent={agent}
          sim={sims[i]}
          bubble={bubbles[agent.id]}
          onOpenMessage={onOpenMessage}
          onNeedsYou={onNeedsYou}
          tone={toneOf(agent)}
          palette={p}
          focused={focusId === agent.id}
          selected={selectedId === agent.id}
          leadLabel={leadLabel}
          onHover={onHover}
          onSelect={onSelect}
        />
      ))}
      {flights.map((f) => (
        <Envelope key={f.id} flight={f} where={where} color={envelopeColor(f.kind)} onDone={landed} />
      ))}
    </>
  );
}

/**
 * Frames the room: the camera looks from the front right, from far enough to fit it. Moved only when
 * the room grows, so a zoom or turn by the human stays otherwise.
 */
function CameraRig({ layout }: { layout: Layout }) {
  const camera = useThree((s) => s.camera) as import("three").PerspectiveCamera;
  const controls = useThree((s) => s.controls) as unknown as {
    target: { set: (x: number, y: number, z: number) => void };
    update: () => void;
    maxDistance: number;
    addEventListener: (type: "start", fn: () => void) => void;
    removeEventListener: (type: "start", fn: () => void) => void;
  } | null;
  const aspect = useThree((s) => s.size.width / Math.max(1, s.size.height));
  const invalidate = useThree((s) => s.invalidate);
  // Once the human zooms or turns, a change in the view's shape (a banner coming and going) leaves the camera alone.
  const moved = useRef(false);
  const fittedLayout = useRef<Layout | null>(null);
  useEffect(() => {
    if (!controls) return;
    const onStart = () => (moved.current = true);
    controls.addEventListener("start", onStart);
    return () => controls.removeEventListener("start", onStart);
  }, [controls]);
  useEffect(() => {
    if (fittedLayout.current === layout && moved.current) return;
    if (fittedLayout.current !== layout) moved.current = false;
    fittedLayout.current = layout;
    const { minX, maxX, minZ, maxZ } = layout.floor;
    const target = { x: (minX + maxX) / 2, y: 0.8, z: (minZ + maxZ) / 2 };
    // How far the room reaches across and up the view, seen from the camera's side.
    const len = Math.hypot(VIEW.x, VIEW.y, VIEW.z);
    const f = { x: -VIEW.x / len, y: -VIEW.y / len, z: -VIEW.z / len };
    const r = { x: -f.z, y: 0, z: f.x };
    const rl = Math.hypot(r.x, r.z);
    r.x /= rl;
    r.z /= rl;
    const u = { x: r.y * f.z - r.z * f.y, y: r.z * f.x - r.x * f.z, z: r.x * f.y - r.y * f.x };
    let across = 0;
    let up = 0;
    for (const x of [minX, maxX]) {
      for (const z of [minZ, maxZ]) {
        for (const y of [0, 2.7]) {
          const d = { x: x - target.x, y: y - target.y, z: z - target.z };
          across = Math.max(across, Math.abs(d.x * r.x + d.z * r.z));
          up = Math.max(up, Math.abs(d.x * u.x + d.y * u.y + d.z * u.z));
        }
      }
    }
    const vHalf = ((camera.fov ?? 35) * Math.PI) / 360;
    const hHalf = Math.atan(Math.tan(vHalf) * aspect);
    const dist = Math.max(across / Math.tan(hHalf), up / Math.tan(vHalf)) * 1.08;
    camera.position.set(target.x - f.x * dist, target.y - f.y * dist, target.z - f.z * dist);
    camera.far = dist * 4;
    camera.updateProjectionMatrix();
    if (controls) {
      controls.target.set(target.x, target.y, target.z);
      controls.maxDistance = dist * 1.8;
      controls.update();
    }
    invalidate();
    // When the room grows, or the view's shape changes before the human has moved the camera.
  }, [layout, aspect, camera, controls, invalidate]);
  return null;
}

function Scene(props: SceneProps) {
  return (
    <Canvas
      frameloop="demand"
      dpr={[1, 1.5]}
      camera={{ position: [VIEW.x, VIEW.y, VIEW.z], fov: 35, near: 0.1, far: 200 }}
      gl={{ antialias: true, alpha: true }}
      onPointerMissed={() => props.onHover(null)}
    >
      {/* Drei's first Html root stays empty on this R3F version; a hidden one keeps every real label visible. */}
      <Html center style={{ display: "none" }}><span /></Html>
      <ambientLight intensity={1.1} />
      <hemisphereLight args={[props.palette.surface2, props.palette.sunken, 0.7]} />
      <OfficeScene {...props} />
      {/* Scroll to zoom, drag to turn, right-drag to move around a large office. */}
      <OrbitControls makeDefault enablePan zoomToCursor screenSpacePanning={false} enableDamping={false} minDistance={5} maxDistance={60} minPolarAngle={0.4} maxPolarAngle={1.32} />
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

export function Office({
  project,
  plan,
  log,
  onOpenAgent,
  onNeedsYou,
}: {
  project: Project;
  plan: Plan | null;
  log: LoggedMessage[] | null;
  onOpenAgent?: (agentId: string) => void;
  /** Opens Needs you (a character waving for an answer was picked). */
  onNeedsYou?: () => void;
}) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(() => project.agents[0]?.id ?? null);
  const [onlySelected, setOnlySelected] = useState(false);
  const [showStopped, setShowStopped] = useState(false);
  const [highlight, setHighlight] = useState<{ id: string; at: number } | null>(null);
  const agents = project.agents;
  const p = palette();
  const canRender3d = useMemo(webglAvailable, []);
  const focusId = hovered ?? selected;
  const focus = agents.find((a) => a.id === focusId) ?? null;
  const chosen = agents.find((a) => a.id === selected) ?? null;
  const present = agents.filter((a) => a.status !== "stopped");
  const stopped = agents.filter((a) => a.status === "stopped");

  if (agents.length === 0) {
    return (
      <div className="office" data-testid="office-view">
        <EmptyState icon={<Armchair size={20} />} title={t("office.empty.title")}>
          {t("office.empty.body")}
        </EmptyState>
      </div>
    );
  }

  const shownLog = onlySelected && chosen && log ? log.filter((m) => m.from === chosen.id || m.to === chosen.id) : log;
  const openMessage = (id: string) => {
    const m = log?.find((x) => x.id === id);
    if (m && onlySelected && chosen && m.from !== chosen.id && m.to !== chosen.id) setOnlySelected(false);
    setHighlight({ id, at: Date.now() });
  };
  const chip = (agent: Agent) => (
    <button
      key={agent.id}
      type="button"
      className={`office-chip ${focus?.id === agent.id ? "on" : ""} ${agent.status === "stopped" ? "away" : ""}`}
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
  );
  const unavailable = <div className="office-fallback">{t("office.unavailable")}</div>;
  return (
    <div className="office" data-testid="office-view">
      <section className="office-stage">
        <div className="office-stage-head">
          <div>
            <h2>{t("project.tab.office")}</h2>
            <p className="subtle small">{t("office.subtitle")}</p>
          </div>
          <span className="office-count">{t("office.count", { n: present.length })}</span>
        </div>
        <div className="office-canvas" data-testid="office-canvas">
          {canRender3d ? (
            <SceneBoundary fallback={unavailable}>
              <Scene
                agents={agents}
                log={log}
                palette={p}
                focusId={focusId}
                selectedId={selected}
                leadLabel={t("project.agent.lead")}
                onHover={setHovered}
                onSelect={setSelected}
                onOpenMessage={openMessage}
                onNeedsYou={onNeedsYou}
              />
            </SceneBoundary>
          ) : (
            unavailable
          )}
        </div>
        <div className="office-roster" aria-label={t("project.team")}>
          {present.map(chip)}
          {stopped.length > 0 && (
            <button type="button" className="office-chip away" onClick={() => setShowStopped(!showStopped)} aria-expanded={showStopped} data-testid="office-stopped">
              {t(showStopped ? "office.stopped.hide" : "office.stopped.show", { n: stopped.length })}
            </button>
          )}
          {showStopped && stopped.map(chip)}
        </div>
        <div className="office-credit" data-testid="office-credit">
          <a href="https://github.com/vitormenoli/agent-office-3d" target="_blank" rel="noreferrer">
            {t("office.credit")}
          </a>
        </div>
      </section>
      <aside className="office-side">
        <div className="office-detail" data-testid="office-detail">
          {focus ? <Detail agent={focus} plan={plan} /> : <p className="subtle small">{t("office.hint")}</p>}
        </div>
        <div className="office-messages" data-testid="office-messages">
          <div className="office-messages-head">
            <h3>{t("office.messages")}</h3>
            <span className="spacer" />
            {chosen && (
              <label className="check small">
                <input type="checkbox" checked={onlySelected} onChange={(e) => setOnlySelected(e.target.checked)} /> {t("office.onlyAgent", { name: chosen.name })}
              </label>
            )}
          </div>
          <Messages project={project} log={shownLog} onOpenAgent={onOpenAgent} highlight={highlight} compact />
        </div>
      </aside>
    </div>
  );
}
