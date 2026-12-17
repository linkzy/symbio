// Office.tsx — a small, live 3D view of the team. Everything is procedural geometry: no models,
// textures or fonts to download. The list and detail panel work on their own if WebGL is absent.

import { Component, useEffect, useMemo, useState, type ReactNode } from "react";
import { Canvas } from "@react-three/fiber";
import { Html, OrbitControls } from "@react-three/drei";
import { DoubleSide } from "three";
import { Armchair } from "lucide-react";
import type { Agent, Plan, Project, Task } from "./api";
import { useI18n } from "./i18n";
import { agentColor, Avatar, EmptyState, statusText } from "./ui";

type Tone = "busy" | "waiting" | "error" | "idle" | "stopped";

type Palette = {
  green: string;
  amber: string;
  red: string;
  accent: string;
  muted: string;
  surface: string;
  border: string;
  text: string;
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
    border: read("--border-strong", "#30323a"),
    text: read("--text", "#ededef"),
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

/** Desks in short rows, centered in the room. */
function layout(count: number) {
  const cols = Math.min(4, Math.max(1, Math.ceil(Math.sqrt(count * 1.6))));
  const rows = Math.ceil(count / cols);
  const points = Array.from({ length: count }, (_, i) => {
    const row = Math.floor(i / cols);
    const inRow = Math.min(cols, count - row * cols);
    return [((i % cols) - (inRow - 1) / 2) * 2.5, 0, (row - (rows - 1) / 2) * 2.9] as [number, number, number];
  });
  return { points, cols, rows };
}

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

function Desk({
  agent,
  position,
  tone,
  palette: p,
  focused,
  selected,
  leadLabel,
  onHover,
  onSelect,
}: {
  agent: Agent;
  position: [number, number, number];
  tone: Tone;
  palette: Palette;
  focused: boolean;
  selected: boolean;
  leadLabel: string;
  onHover: (id: string | null) => void;
  onSelect: (id: string) => void;
}) {
  useEffect(() => () => { document.body.style.cursor = ""; }, []);
  const faded = tone === "stopped";
  const opacity = faded ? 0.32 : 1;
  const lit = toneColor(tone, p);
  const screenOpacity = faded ? 0.12 : tone === "busy" ? 0.9 : 0.6;
  // Posture, not animation: the scene stays still until the human or the team changes something.
  const lean = tone === "busy" ? 0.14 : tone === "error" ? 0.22 : tone === "stopped" ? 0.3 : -0.02;
  const slump = tone === "error" ? 0.16 : tone === "stopped" ? 0.28 : 0;
  const shirt = agentColor(agent.name);
  return (
    <group
      position={position}
      onPointerOver={(e) => { e.stopPropagation(); onHover(agent.id); document.body.style.cursor = "pointer"; }}
      onPointerOut={(e) => { e.stopPropagation(); onHover(null); document.body.style.cursor = ""; }}
      onClick={(e) => { e.stopPropagation(); onSelect(agent.id); }}
    >
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.02, 0]}>
        <ringGeometry args={[0.74, 0.8, 40]} />
        <meshBasicMaterial color={selected ? p.accent : lit} transparent opacity={selected ? 0.95 : focused ? 0.7 : 0.36} side={DoubleSide} />
      </mesh>

      {/* Desk, four legs, monitor and its glowing screen. */}
      <mesh position={[0, 0.66, 0.72]}>
        <boxGeometry args={[1.5, 0.07, 0.72]} />
        <meshStandardMaterial color={p.surface} transparent opacity={opacity} roughness={0.85} />
      </mesh>
      {[-0.66, 0.66].flatMap((x) =>
        [-0.58, 0.58].map((z) => (
          <mesh key={`${x}:${z}`} position={[x, 0.32, 0.72 + z]}>
            <boxGeometry args={[0.06, 0.63, 0.06]} />
            <meshStandardMaterial color={p.border} transparent opacity={opacity} />
          </mesh>
        )),
      )}
      <mesh position={[0, 0.7, 0.53]}>
        <boxGeometry args={[0.08, 0.2, 0.08]} />
        <meshStandardMaterial color={p.border} transparent opacity={opacity} />
      </mesh>
      <mesh position={[0, 0.95, 0.53]}>
        <boxGeometry args={[0.62, 0.44, 0.05]} />
        <meshStandardMaterial color={p.border} transparent opacity={opacity} />
      </mesh>
      <mesh position={[0, 0.95, 0.565]}>
        <planeGeometry args={[0.54, 0.36]} />
        <meshBasicMaterial color={lit} transparent opacity={screenOpacity} side={DoubleSide} />
      </mesh>

      {/* Chair. */}
      <mesh position={[0, 0.2, -0.42]}>
        <cylinderGeometry args={[0.04, 0.04, 0.4, 8]} />
        <meshStandardMaterial color={p.border} transparent opacity={opacity} />
      </mesh>
      <mesh position={[0, 0.42, -0.42]}>
        <boxGeometry args={[0.5, 0.07, 0.48]} />
        <meshStandardMaterial color={p.surface} transparent opacity={opacity} />
      </mesh>
      <mesh position={[0, 0.68, -0.64]}>
        <boxGeometry args={[0.5, 0.48, 0.06]} />
        <meshStandardMaterial color={p.surface} transparent opacity={opacity} />
      </mesh>

      {/* The character: one per agent, in its own color. */}
      <group position={[0, 0, -0.42]} rotation={[lean, 0, slump]}>
        <mesh position={[0, 0.78, 0]}>
          <capsuleGeometry args={[0.2, 0.32, 4, 10]} />
          <meshStandardMaterial color={shirt} transparent opacity={opacity} roughness={0.8} />
        </mesh>
        {[-0.27, 0.27].map((x) => (
          <mesh key={x} position={[x, 0.83, 0.06]} rotation={[0.7, 0, x < 0 ? -0.2 : 0.2]}>
            <capsuleGeometry args={[0.055, 0.24, 3, 8]} />
            <meshStandardMaterial color={shirt} transparent opacity={opacity} roughness={0.8} />
          </mesh>
        ))}
        <mesh position={[0, 1.26, 0.02]}>
          <sphereGeometry args={[0.2, 16, 12]} />
          <meshStandardMaterial color="#d6c1a9" transparent opacity={opacity} roughness={0.9} />
        </mesh>
        <mesh position={[0, 1.35, 0]}>
          <sphereGeometry args={[0.205, 16, 10, 0, Math.PI * 2, 0, Math.PI / 2]} />
          <meshStandardMaterial color={shirt} transparent opacity={opacity} roughness={0.9} />
        </mesh>
        {[-0.07, 0.07].map((x) => (
          <mesh key={x} position={[x, 1.27, 0.2]}>
            <sphereGeometry args={[0.017, 8, 6]} />
            <meshBasicMaterial color={p.text} transparent opacity={opacity} />
          </mesh>
        ))}
      </group>

      <Html center distanceFactor={12} position={[0, 1.8, -0.3]} style={{ pointerEvents: "none" }}>
        <div className={`office-label ${selected || focused ? "on" : ""} ${faded ? "faded" : ""}`}>
          <span>{agent.name}</span>
          {agent.role === "coordinator" && <span className="office-label-lead">{leadLabel}</span>}
        </div>
      </Html>
    </group>
  );
}

function Scene({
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
  const { points, cols, rows } = useMemo(() => layout(agents.length), [agents.length]);
  const spanX = Math.max(cols * 2.5 + 1.5, 5);
  const spanZ = Math.max(rows * 2.9 + 1.5, 5);
  const span = Math.max(spanX, spanZ);
  const distance = span * 1.45 + 3;
  return (
    <Canvas
      key={`${cols}:${rows}`}
      frameloop="demand"
      dpr={[1, 1.5]}
      camera={{ position: [distance * 0.6, distance * 0.6, distance * 0.85], fov: 38, near: 0.1, far: 200 }}
      gl={{ antialias: true, alpha: true }}
      onPointerMissed={() => onHover(null)}
    >
      {/* Drei's first Html root stays empty on this R3F version; a hidden one keeps every real label visible. */}
      <Html center style={{ display: "none" }}><span /></Html>
      <ambientLight intensity={1.2} />
      <directionalLight position={[4, 8, 6]} intensity={1.5} />
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.01, 0]}>
        <planeGeometry args={[spanX, spanZ]} />
        <meshStandardMaterial color={p.surface} roughness={1} />
      </mesh>
      <gridHelper args={[span, Math.round(span / 0.5), p.border, p.border]} position={[0, 0.005, 0]} />
      {agents.map((agent, i) => (
        <Desk
          key={agent.id}
          agent={agent}
          position={points[i]}
          tone={toneOf(agent)}
          palette={p}
          focused={focusId === agent.id}
          selected={selectedId === agent.id}
          leadLabel={leadLabel}
          onHover={onHover}
          onSelect={onSelect}
        />
      ))}
      <OrbitControls
        enablePan={false}
        enableDamping={false}
        minDistance={6}
        maxDistance={distance * 1.6}
        minPolarAngle={0.3}
        maxPolarAngle={1.3}
        target={[0, 0.5, 0]}
      />
    </Canvas>
  );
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
      </section>
      <aside className="office-detail" data-testid="office-detail">
        {focus ? <Detail agent={focus} plan={plan} /> : <p className="subtle small">{t("office.hint")}</p>}
      </aside>
    </div>
  );
}
