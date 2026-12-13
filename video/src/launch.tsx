import React from "react";
import {
  AbsoluteFill,
  Audio,
  Easing,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
} from "remotion";
import { loadFont as loadJetBrains } from "@remotion/google-fonts/JetBrainsMono";
import { loadFont as loadInter } from "@remotion/google-fonts/Inter";

const jb = loadJetBrains("normal", { weights: ["400", "500", "700"], subsets: ["latin"] });
const inter = loadInter("normal", { weights: ["400", "600", "700", "800"], subsets: ["latin"] });

const MONO = `${jb.fontFamily}, "DejaVu Sans Mono", monospace`;
const UI = `${inter.fontFamily}, "Noto Sans", sans-serif`;

export type Aspect = "16:9" | "9:16" | "1:1";

const C = {
  bg: "#0A0A0F",
  violet: "#8B5CF6",
  violetSoft: "#A78BFA",
  cyan: "#22D3EE",
  teal: "#2DD4BF",
  green: "#34D399",
  text: "#E5E7EB",
  dim: "#8B93A7",
  faint: "rgba(255,255,255,0.35)",
};

const FPS = 30;
// scene cut frames (30fps): 0-180 terminal | 180-330 opencode | 330-540 chat (DROP@330) | 540-720 models | 720-900 end card
const CUT2 = 180;
const DROP_F = 330;
const CUT4 = 540;
const CUT5 = 720;

const L1_TEXT = 'export ANTHROPIC_BASE_URL="https://your-gateway-url"';
const L2_TEXT = 'export ANTHROPIC_AUTH_TOKEN="prime-sk-\u2022\u2022\u2022\u2022"';

const CODE_LINES: { seg: [string, string][]; hl?: boolean }[] = [
  { seg: [["{", C.dim]] },
  {
    seg: [
      ["  ", C.dim],
      ['"$schema"', C.cyan],
      [": ", C.dim],
      ['"https://opencode.ai/config.json"', C.violetSoft],
      [",", C.dim],
    ],
  },
  {
    seg: [
      ["  ", C.dim],
      ['"provider"', C.cyan],
      [": {", C.dim],
    ],
  },
  {
    seg: [
      ["    ", C.dim],
      ['"prime"', C.cyan],
      [": { ", C.dim],
      ['"baseURL"', C.cyan],
      [": ", C.dim],
      ['"https://your-gateway-url"', C.violetSoft],
      [" }", C.dim],
    ],
  },
  { seg: [["  },", C.dim]] },
  {
    seg: [
      ["  ", C.dim],
      ['"model"', C.cyan],
      [": ", C.dim],
      ['"prime/prime-v1"', C.violetSoft],
    ],
    hl: true,
  },
  { seg: [["}", C.dim]] },
];
// cascade start times (s) — matches music ticks
const CODE_START = CODE_LINES.map((_, i) => 6.3 + i * 0.47);

const MODELS = [
  { name: "prime-v1", desc: "Flagship coding", color: C.violet, icon: "code" },
  { name: "prime-v1-pro", desc: "Strong previous-gen", color: C.violetSoft, icon: "layers" },
  { name: "prime-v1-fast", desc: "Speed tier", color: C.cyan, icon: "bolt" },
  { name: "prime-v1-vision", desc: "Image & video", color: C.teal, icon: "eye" },
  { name: "prime-v1-vision-pro", desc: "Advanced multimodal", color: "#C084FC", icon: "spark" },
];
const CHIP_FRAMES = [552, 576, 600, 624, 648];

interface Layout {
  term: { w: number; h: number; fs: number };
  code: { w: number; h: number; fs: number };
  chat: { w: number; h: number; fs: number };
  trace: { dir: "h" | "v"; w: number; h: number; fs: number; gap: number };
  models: { mode: "grid3" | "stack" | "grid2"; chipW: number; chipH: number; fs: number; descFs: number };
  logo: { mark: number; word: number; tag: number; ctaFs: number };
}

const LAYOUTS: Record<Aspect, Layout> = {
  "16:9": {
    term: { w: 980, h: 430, fs: 30 },
    code: { w: 920, h: 470, fs: 27 },
    chat: { w: 1180, h: 480, fs: 30 },
    trace: { dir: "h", w: 1160, h: 108, fs: 15, gap: 30 },
    models: { mode: "grid3", chipW: 470, chipH: 112, fs: 24, descFs: 15 },
    logo: { mark: 92, word: 118, tag: 30, ctaFs: 26 },
  },
  "9:16": {
    term: { w: 930, h: 430, fs: 30 },
    code: { w: 880, h: 460, fs: 25 },
    chat: { w: 930, h: 560, fs: 32 },
    trace: { dir: "v", w: 640, h: 220, fs: 17, gap: 28 },
    models: { mode: "stack", chipW: 860, chipH: 106, fs: 25, descFs: 16 },
    logo: { mark: 88, word: 104, tag: 29, ctaFs: 25 },
  },
  "1:1": {
    term: { w: 860, h: 376, fs: 25 },
    code: { w: 790, h: 420, fs: 23 },
    chat: { w: 900, h: 430, fs: 25 },
    trace: { dir: "h", w: 880, h: 96, fs: 13, gap: 22 },
    models: { mode: "grid2", chipW: 430, chipH: 102, fs: 20, descFs: 13 },
    logo: { mark: 76, word: 90, tag: 26, ctaFs: 22 },
  },
};

// ---------------------------------------------------------------- helpers
const popSpring = (frame: number, at: number, dur = 20) =>
  spring({ frame: frame - at, fps: FPS, durationInFrames: dur, config: { damping: 12, stiffness: 170, mass: 0.9 } });

const glass: React.CSSProperties = {
  background: "rgba(255,255,255,0.045)",
  border: "1px solid rgba(255,255,255,0.10)",
  borderRadius: 18,
  boxShadow: "0 30px 90px rgba(0,0,0,0.55), inset 0 1px 0 rgba(255,255,255,0.07)",
};

const Dots: React.FC = () => (
  <div style={{ display: "flex", gap: 8 }}>
    {["#FF5F57", "#FEBC2E", "#28C840"].map((c) => (
      <div key={c} style={{ width: 12, height: 12, borderRadius: 99, background: c, opacity: 0.9 }} />
    ))}
  </div>
);

const PanelHeader: React.FC<{ title: string; right?: React.ReactNode; fs?: number }> = ({ title, right, fs = 14 }) => (
  <div style={{ display: "flex", alignItems: "center", gap: 14, padding: "14px 20px", borderBottom: "1px solid rgba(255,255,255,0.08)" }}>
    <Dots />
    <div style={{ fontFamily: MONO, fontSize: fs, color: C.dim, flex: 1, textAlign: "center" }}>{title}</div>
    <div style={{ width: 64, display: "flex", justifyContent: "flex-end" }}>{right ?? null}</div>
  </div>
);

function Icon({ name, size = 22, color }: { name: string; size?: number; color: string }) {
  const s: React.CSSProperties = { width: size, height: size, stroke: color, fill: "none", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" };
  switch (name) {
    case "code":
      return (
        <svg viewBox="0 0 24 24" style={s}>
          <polyline points="16 18 22 12 16 6" />
          <polyline points="8 6 2 12 8 18" />
        </svg>
      );
    case "layers":
      return (
        <svg viewBox="0 0 24 24" style={s}>
          <polygon points="12 2 22 8.5 12 15 2 8.5" />
          <polyline points="2 13.5 12 20 22 13.5" />
        </svg>
      );
    case "bolt":
      return (
        <svg viewBox="0 0 24 24" style={{ ...s, fill: color, stroke: "none" }}>
          <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
        </svg>
      );
    case "eye":
      return (
        <svg viewBox="0 0 24 24" style={s}>
          <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 24 24" style={{ ...s, fill: color, stroke: "none" }}>
          <path d="M12 3l1.9 5.4L19.5 10l-5.6 1.6L12 17l-1.9-5.4L4.5 10l5.6-1.6z" />
          <circle cx="19" cy="18" r="1.6" />
        </svg>
      );
  }
}

// ---------------------------------------------------------------- background
const Background: React.FC<{ frame: number }> = ({ frame }) => {
  const dx = Math.sin(frame / 95) * 3;
  const dy = Math.cos(frame / 120) * 3;
  return (
    <AbsoluteFill>
      <div
        style={{
          position: "absolute",
          inset: -40,
          backgroundImage:
            "linear-gradient(rgba(139,92,246,0.055) 1px, transparent 1px), linear-gradient(90deg, rgba(139,92,246,0.055) 1px, transparent 1px)",
          backgroundSize: "64px 64px",
          transform: `translate(${dx}px, ${dy}px)`,
        }}
      />
      <div
        style={{
          position: "absolute",
          width: 900,
          height: 900,
          left: -220,
          top: -260,
          borderRadius: 999,
          background: "radial-gradient(circle, rgba(139,92,246,0.16), transparent 65%)",
        }}
      />
      <div
        style={{
          position: "absolute",
          width: 1000,
          height: 1000,
          right: -260,
          bottom: -300,
          borderRadius: 999,
          background: "radial-gradient(circle, rgba(34,211,238,0.13), transparent 65%)",
        }}
      />
      <div
        style={{
          position: "absolute",
          inset: 0,
          background: "radial-gradient(ellipse at center, transparent 42%, rgba(0,0,0,0.62) 100%)",
        }}
      />
    </AbsoluteFill>
  );
};

const Grain: React.FC = () => (
  <div
    style={{
      position: "absolute",
      inset: 0,
      opacity: 0.16,
      pointerEvents: "none",
      backgroundImage: `url(${staticFile("noise.png")})`,
      backgroundRepeat: "repeat",
    }}
  />
);

// ---------------------------------------------------------------- scene 1: terminal
const TypedLine: React.FC<{ frame: number; startF: number; endF: number; segments: [string, string][] }> = ({
  frame,
  startF,
  endF,
  segments,
}) => {
  const total = segments.reduce((a, s) => a + s[0].length, 0);
  const count = Math.round(interpolate(frame, [startF, endF], [0, total], { extrapolateLeft: "clamp", extrapolateRight: "clamp" }));
  const typing = count > 0 && count < total;
  let left = count;
  return (
    <div style={{ display: "flex", alignItems: "baseline", whiteSpace: "pre" }}>
      <span style={{ color: C.dim }}>$&nbsp;</span>
      {segments.map(([txt, col], i) => {
        const take = Math.max(0, Math.min(txt.length, left));
        left -= txt.length;
        if (take <= 0) return null;
        return (
          <span key={i} style={{ color: col }}>
            {txt.slice(0, take)}
          </span>
        );
      })}
      <span
        style={{
          display: "inline-block",
          width: "0.58em",
          height: "1.15em",
          background: C.cyan,
          opacity: typing ? 0.85 : frame % 16 < 8 ? 0.85 : 0,
          transform: "translateY(0.15em)",
          boxShadow: "0 0 12px rgba(34,211,238,0.7)",
        }}
      />
    </div>
  );
};

const Scene1: React.FC<{ L: Layout; frame: number }> = ({ L, frame }) => {
  const enter = popSpring(frame, 2, 22);
  const chip = popSpring(frame, 126, 22);
  const drift = Math.sin(frame / 70) * 6;
  const seg1: [string, string][] = [
    ["export ", C.violetSoft],
    ["ANTHROPIC_BASE_URL", C.cyan],
    ["=", C.dim],
    ['"https://your-gateway-url"', C.text],
  ];
  const seg2: [string, string][] = [
    ["export ", C.violetSoft],
    ["ANTHROPIC_AUTH_TOKEN", C.cyan],
    ["=", C.dim],
    ['"prime-sk-\u2022\u2022\u2022\u2022"', C.text],
  ];
  return (
    <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>
      <div
        style={{
          width: L.term.w,
          height: L.term.h,
          ...glass,
          transform: `translateY(${drift}px) scale(${0.96 + enter * 0.04})`,
          opacity: enter,
          overflow: "hidden",
        }}
      >
        <PanelHeader title={"zsh \u2014 prime-gateway"} />
        <div style={{ padding: "34px 44px", display: "flex", flexDirection: "column", gap: 26, fontFamily: MONO, fontSize: L.term.fs }}>
          <TypedLine frame={frame} startF={15} endF={66} segments={seg1} />
          <TypedLine frame={frame} startF={69} endF={114} segments={seg2} />
          <div
            style={{
              marginTop: 14,
              alignSelf: "flex-start",
              display: "flex",
              alignItems: "center",
              gap: 10,
              padding: "10px 22px",
              borderRadius: 999,
              background: "rgba(52,211,153,0.13)",
              border: "1px solid rgba(52,211,153,0.45)",
              color: C.green,
              fontFamily: UI,
              fontWeight: 600,
              fontSize: L.term.fs * 0.68,
              boxShadow: "0 0 26px rgba(52,211,153,0.22)",
              transform: `scale(${0.5 + chip * 0.5})`,
              opacity: Math.min(1, chip * 1.6),
            }}
          >
            <span style={{ fontSize: "1.15em" }}>&#10003;</span> Claude Code connected
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};

// ---------------------------------------------------------------- scene 2: opencode.json
const Scene2: React.FC<{ L: Layout; frame: number }> = ({ L, frame }) => {
  const enter = popSpring(frame - CUT2, 2, 22);
  const badge = popSpring(frame, 300, 20);
  const drift = Math.sin(frame / 75) * 5;
  return (
    <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>
      <div
        style={{
          width: L.code.w,
          height: L.code.h,
          ...glass,
          transform: `translateY(${drift}px) scale(${0.96 + enter * 0.04})`,
          opacity: enter,
          overflow: "hidden",
        }}
      >
        <PanelHeader
          title="opencode.json"
          right={
            <div
              style={{
                padding: "5px 14px",
                borderRadius: 999,
                fontSize: 12,
                fontWeight: 700,
                fontFamily: UI,
                letterSpacing: "0.08em",
                color: C.text,
                background: "linear-gradient(90deg, rgba(139,92,246,0.30), rgba(34,211,238,0.30))",
                border: "1px solid rgba(139,92,246,0.55)",
                transform: `scale(${0.5 + badge * 0.5})`,
                opacity: Math.min(1, badge * 1.6),
                boxShadow: `0 0 ${badge * 18}px rgba(139,92,246,0.45)`,
              }}
            >
              Prime AI
            </div>
          }
        />
        <div style={{ padding: "28px 40px", fontFamily: MONO, fontSize: L.code.fs, display: "flex", flexDirection: "column", gap: 15 }}>
          {CODE_LINES.map((line, i) => {
            const at = CODE_START[i] * FPS;
            const p = popSpring(frame, at, 16);
            if (p <= 0.001) return <div key={i} style={{ height: L.code.fs * 1.5 }} />;
            return (
              <div
                key={i}
                style={{
                  display: "flex",
                  whiteSpace: "pre",
                  borderRadius: 8,
                  padding: "3px 10px",
                  margin: "-3px -10px",
                  background: line.hl ? "rgba(139,92,246,0.13)" : "transparent",
                  border: line.hl ? "1px solid rgba(139,92,246,0.4)" : "1px solid transparent",
                  boxShadow: line.hl ? "0 0 22px rgba(139,92,246,0.22)" : "none",
                  opacity: p,
                  transform: `translateX(${(1 - p) * 26}px)`,
                }}
              >
                {line.seg.map(([txt, col], j) => (
                  <span key={j} style={{ color: col }}>
                    {txt}
                  </span>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </AbsoluteFill>
  );
};

// ---------------------------------------------------------------- scene 3: chat + trace
function bezier(p0: number[], p1: number[], p2: number[], p3: number[], t: number): number[] {
  const u = 1 - t;
  return [
    u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
    u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
  ];
}

const Trace: React.FC<{ frame: number; L: Layout }> = ({ frame, L }) => {
  const { dir, w, h, fs } = L.trace;
  const nodes =
    dir === "h"
      ? [
          { x: 70, y: h / 2, label: "you \u00b7 hlo", at: 356 },
          { x: w / 2, y: h / 2, label: "Prime Gateway", at: 368 },
          { x: w - 70, y: h / 2, label: "prime-v1", at: 380 },
        ]
      : [
          { x: w / 2, y: 34, label: "you \u00b7 hlo", at: 356 },
          { x: w / 2, y: h / 2, label: "Prime Gateway", at: 368 },
          { x: w / 2, y: h - 34, label: "prime-v1", at: 380 },
        ];
  const p0 = [nodes[0].x, nodes[0].y];
  const p3 = [nodes[2].x, nodes[2].y];
  const c1 = dir === "h" ? [w * 0.32, h / 2 - 30] : [w / 2 + 34, h * 0.32];
  const c2 = dir === "h" ? [w * 0.68, h / 2 + 30] : [w / 2 - 34, h * 0.68];
  const path = `M ${p0[0]} ${p0[1]} C ${c1[0]} ${c1[1]}, ${c2[0]} ${c2[1]}, ${p3[0]} ${p3[1]}`;
  const outT = interpolate(frame, [360, 402], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: Easing.inOut(Easing.quad) });
  const retT = interpolate(frame, [420, 462], [1, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: Easing.inOut(Easing.quad) });
  const dot = (t: number, color: string) => {
    const [x, y] = bezier(p0, c1, c2, p3, t);
    return <circle cx={x} cy={y} r={7} fill={color} style={{ filter: `drop-shadow(0 0 10px ${color})` }} />;
  };
  return (
    <svg width={w} height={h} style={{ overflow: "visible" }}>
      <path d={path} fill="none" stroke="rgba(139,92,246,0.35)" strokeWidth={2.5} strokeDasharray="7 11" strokeDashoffset={-frame * 1.8} />
      {nodes.map((n, i) => {
        const p = popSpring(frame, n.at, 16);
        return (
          <g key={i} opacity={Math.min(1, p * 1.5)}>
            <circle cx={n.x} cy={n.y} r={7} fill={i === 1 ? C.violet : i === 2 ? C.cyan : C.dim} style={{ filter: `drop-shadow(0 0 ${p * 12}px currentColor)` }} />
            <text
              x={n.x}
              y={n.y + (dir === "h" ? 30 : i === 0 ? -16 : 30)}
              textAnchor="middle"
              fill={C.dim}
              fontSize={fs}
              fontFamily={UI}
              fontWeight={600}
              letterSpacing="0.06em"
            >
              {n.label}
            </text>
          </g>
        );
      })}
      {frame >= 360 && frame < 414 && dot(outT, C.violet)}
      {frame >= 420 && frame < 462 && dot(retT, C.cyan)}
    </svg>
  );
};

const Scene3: React.FC<{ L: Layout; frame: number }> = ({ L, frame }) => {
  const f = frame - DROP_F; // 0 at drop
  const snap = popSpring(frame, DROP_F, 14);
  const bubble = popSpring(frame, 360, 20);
  const typing = frame >= 378 && frame < 410;
  const replyIn = popSpring(frame, 410, 18);
  const snapGlow = interpolate(frame, [466, 474, 482], [0, 1, 0.45], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const words = [
    { w: "Hi,", at: 420 },
    { w: "I\u2019m", at: 432 },
    { w: "Prime", at: 444, grad: true },
    { w: "AI", at: 456, grad: true },
  ];
  const gradText: React.CSSProperties = {
    background: "linear-gradient(90deg, #A78BFA, #22D3EE)",
    WebkitBackgroundClip: "text",
    backgroundClip: "text",
    color: "transparent",
  };
  return (
    <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: L.trace.gap }}>
        <div
          style={{
            width: L.chat.w,
            height: L.chat.h,
            ...glass,
            overflow: "hidden",
            transform: `scale(${1.18 - snap * 0.18})`,
          }}
        >
          <PanelHeader title={"prime \u00b7 chat"} />
          <div style={{ padding: "26px 34px", display: "flex", flexDirection: "column", gap: 16, height: "100%" }}>
            {/* user bubble — left */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 12,
                alignSelf: "flex-start",
                opacity: bubble,
                transform: `translateX(${(1 - bubble) * -36}px)`,
              }}
            >
              <div
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: 999,
                  border: "1px solid rgba(255,255,255,0.22)",
                  background: "rgba(255,255,255,0.07)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontWeight: 700,
                  fontFamily: UI,
                  color: C.dim,
                  fontSize: 16,
                }}
              >
                Y
              </div>
              <div
                style={{
                  padding: "13px 22px",
                  borderRadius: 16,
                  borderBottomLeftRadius: 4,
                  background: "rgba(139,92,246,0.15)",
                  border: "1px solid rgba(139,92,246,0.4)",
                  fontFamily: UI,
                  fontWeight: 600,
                  fontSize: L.chat.fs,
                  color: C.text,
                }}
              >
                hlo
              </div>
            </div>
            {/* assistant side — typing then reply (right) */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 12,
                alignSelf: "flex-end",
                opacity: typing ? 1 : replyIn,
                transform: `translateX(${typing ? 0 : (1 - replyIn) * 36}px)`,
              }}
            >
              {typing ? (
                <div
                  style={{
                    padding: "16px 24px",
                    borderRadius: 16,
                    borderBottomRightRadius: 4,
                    background: "rgba(34,211,238,0.12)",
                    border: "1px solid rgba(34,211,238,0.38)",
                    display: "flex",
                    gap: 8,
                  }}
                >
                  {[0, 1, 2].map((i) => (
                    <div
                      key={i}
                      style={{
                        width: 10,
                        height: 10,
                        borderRadius: 999,
                        background: C.cyan,
                        opacity: 0.85,
                        transform: `translateY(${Math.sin(frame * 0.55 + i * 1.9) * 5}px)`,
                        boxShadow: "0 0 10px rgba(34,211,238,0.7)",
                      }}
                    />
                  ))}
                </div>
              ) : (
                <>
                  <div
                    style={{
                      padding: `${L.chat.fs * 0.55}px ${L.chat.fs * 0.9}px`,
                      borderRadius: 16,
                      borderBottomRightRadius: 4,
                      background: "rgba(34,211,238,0.11)",
                      border: `1px solid rgba(34,211,238,${0.32 + snapGlow * 0.4})`,
                      boxShadow: `0 0 ${snapGlow * 46}px rgba(34,211,238,${0.12 + snapGlow * 0.3})`,
                      fontFamily: UI,
                      fontWeight: 700,
                      fontSize: L.chat.fs,
                      display: "flex",
                      gap: "0.28em",
                      transform: `scale(${1 + snapGlow * 0.045})`,
                    }}
                  >
                    {words.map((word, i) => {
                      const wp = popSpring(frame, word.at, 12);
                      if (wp <= 0.001) return null;
                      return (
                        <span
                          key={i}
                          style={{
                            ...(word.grad
                              ? gradText
                              : ({ color: C.text } as React.CSSProperties)),
                            opacity: Math.min(1, wp * 1.5),
                            display: "inline-block",
                            transform: `translateY(${(1 - wp) * 10}px)`,
                            textShadow: word.grad ? `0 0 ${snapGlow * 24}px rgba(139,92,246,0.85)` : "none",
                          }}
                        >
                          {word.w}
                        </span>
                      );
                    })}
                    {frame >= 468 && (
                      <span style={{ opacity: popSpring(frame, 468, 10), display: "inline-flex", alignItems: "center" }}>
                        <Icon name="spark" size={L.chat.fs * 0.95} color="#FBBF24" />
                      </span>
                    )}
                  </div>
                  <div
                    style={{
                      width: 40,
                      height: 40,
                      borderRadius: 999,
                      background: "linear-gradient(135deg, #8B5CF6, #22D3EE)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontWeight: 800,
                      fontFamily: UI,
                      color: "#0A0A0F",
                      fontSize: 17,
                      boxShadow: `0 0 ${12 + snapGlow * 26}px rgba(139,92,246,0.65)`,
                    }}
                  >
                    P
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
        <Trace frame={frame} L={L} />
      </div>
    </AbsoluteFill>
  );
};

// ---------------------------------------------------------------- scene 4: models
const Scene4: React.FC<{ L: Layout; frame: number }> = ({ L, frame }) => {
  const title = popSpring(frame, 546, 18);
  const { mode, chipW, chipH, fs, descFs } = L.models;
  const maxW = mode === "grid3" ? chipW * 3 + 48 : mode === "grid2" ? chipW * 2 + 26 : chipW;
  return (
    <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 44 }}>
        <div
          style={{
            fontFamily: UI,
            fontWeight: 700,
            fontSize: 30,
            letterSpacing: "0.02em",
            opacity: Math.min(1, title * 1.4),
            transform: `translateY(${(1 - title) * 18}px)`,
          }}
        >
          Five models. <span style={gradStyle}>One gateway.</span>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 24, maxWidth: maxW }}>
          {MODELS.map((m, i) => {
            const p = popSpring(frame, CHIP_FRAMES[i], 20);
            const bob = frame > 660 ? Math.sin((frame - 660) / 9 + i * 1.3) * 3 : 0;
            if (p <= 0.001) return null;
            return (
              <div
                key={m.name}
                style={{
                  width: chipW,
                  height: chipH,
                  ...glass,
                  borderRadius: 20,
                  display: "flex",
                  alignItems: "center",
                  gap: 18,
                  padding: "0 26px",
                  opacity: p,
                  transform: `translateY(${(1 - p) * 30 + bob}px) scale(${0.9 + p * 0.1})`,
                  borderColor: `${m.color}55`,
                  boxShadow: `0 0 ${14 + p * 14}px ${m.color}22, 0 24px 70px rgba(0,0,0,0.5)`,
                }}
              >
                <div
                  style={{
                    width: 52,
                    height: 52,
                    borderRadius: 14,
                    background: `${m.color}1f`,
                    border: `1px solid ${m.color}55`,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  <Icon name={m.icon} size={24} color={m.color} />
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                  <div style={{ fontFamily: MONO, fontWeight: 700, fontSize: fs, color: C.text, whiteSpace: "nowrap" }}>{m.name}</div>
                  <div style={{ fontFamily: UI, fontSize: descFs, color: C.dim, whiteSpace: "nowrap", opacity: Math.min(1, p * 1.3) }}>{m.desc}</div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </AbsoluteFill>
  );
};

const gradStyle: React.CSSProperties = {
  background: "linear-gradient(90deg, #A78BFA, #22D3EE)",
  WebkitBackgroundClip: "text",
  backgroundClip: "text",
  color: "transparent",
};

// ---------------------------------------------------------------- scene 5: end card
const Scene5: React.FC<{ L: Layout; frame: number }> = ({ L, frame }) => {
  const f = frame - CUT5;
  const mark = popSpring(frame, CUT5 + 2, 22);
  const push = interpolate(f, [0, 30], [1.06, 1.0], { extrapolateRight: "clamp", easing: Easing.out(Easing.cubic) });
  const tag = popSpring(frame, CUT5 + 30, 22);
  const cta = popSpring(frame, CUT5 + 60, 22);
  const pulse = 0.55 + Math.sin(frame / 8) * 0.2;
  const tagline = "One gateway. Every IDE.";
  return (
    <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 34 }}>
        <div
          style={{
            width: L.logo.mark,
            height: L.logo.mark,
            borderRadius: L.logo.mark * 0.28,
            background: "linear-gradient(135deg, #8B5CF6, #22D3EE)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontFamily: UI,
            fontWeight: 800,
            fontSize: L.logo.mark * 0.52,
            color: "#0A0A0F",
            boxShadow: `0 0 ${40 + pulse * 30}px rgba(139,92,246,0.55)`,
            opacity: Math.min(1, mark * 1.5),
            transform: `scale(${0.6 + mark * 0.4})`,
          }}
        >
          P
        </div>
        <div
          style={{
            ...gradTextBig,
            fontFamily: UI,
            fontWeight: 800,
            fontSize: L.logo.word,
            letterSpacing: "0.10em",
            lineHeight: 1,
            transform: `scale(${push})`,
            filter: `drop-shadow(0 0 ${22 + pulse * 16}px rgba(139,92,246,0.55))`,
          }}
        >
          PRIME AI
        </div>
        <div
          style={{
            fontFamily: UI,
            fontWeight: 600,
            fontSize: L.logo.tag,
            color: C.dim,
            letterSpacing: "0.04em",
            opacity: Math.min(1, tag * 1.4),
            transform: `translateY(${(1 - tag) * 16}px)`,
          }}
        >
          {tagline}
        </div>
        <div
          style={{
            marginTop: 10,
            padding: `${L.logo.ctaFs * 0.72}px ${L.logo.ctaFs * 1.7}px`,
            borderRadius: 999,
            background: "linear-gradient(90deg, #8B5CF6, #22D3EE)",
            color: "#0A0A0F",
            fontFamily: UI,
            fontWeight: 800,
            fontSize: L.logo.ctaFs,
            boxShadow: `0 0 ${28 + pulse * 34}px rgba(34,211,238,0.42)`,
            opacity: Math.min(1, cta * 1.5),
            transform: `scale(${0.7 + cta * 0.3})`,
          }}
        >
          Get your API key
        </div>
      </div>
    </AbsoluteFill>
  );
};

const gradTextBig: React.CSSProperties = {
  background: "linear-gradient(90deg, #C4B5FD 0%, #A78BFA 35%, #22D3EE 100%)",
  WebkitBackgroundClip: "text",
  backgroundClip: "text",
  color: "transparent",
};

// ---------------------------------------------------------------- main
export const Launch: React.FC<{ aspect: Aspect }> = ({ aspect }) => {
  const frame = useCurrentFrame();
  const L = LAYOUTS[aspect];
  const scene = frame < CUT2 ? 1 : frame < DROP_F ? 2 : frame < CUT4 ? 3 : frame < CUT5 ? 4 : 5;
  const flashDrop = frame >= DROP_F ? interpolate(frame, [DROP_F, DROP_F + 9], [0.8, 0], { extrapolateRight: "clamp" }) : 0;
  const flashEnd = frame >= CUT5 ? interpolate(frame, [CUT5, CUT5 + 7], [0.3, 0], { extrapolateRight: "clamp" }) : 0;
  const fadeOut = interpolate(frame, [872, 899], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  return (
    <AbsoluteFill style={{ background: C.bg, fontFamily: UI, color: C.text }}>
      <Background frame={frame} />
      {scene === 1 && <Scene1 L={L} frame={frame} />}
      {scene === 2 && <Scene2 L={L} frame={frame} />}
      {scene === 3 && <Scene3 L={L} frame={frame} />}
      {scene === 4 && <Scene4 L={L} frame={frame} />}
      {scene === 5 && <Scene5 L={L} frame={frame} />}
      <Grain />
      {flashDrop > 0 && <AbsoluteFill style={{ background: "#EAF2FF", opacity: flashDrop }} />}
      {flashEnd > 0 && <AbsoluteFill style={{ background: "#EAF2FF", opacity: flashEnd }} />}
      {fadeOut > 0 && <AbsoluteFill style={{ background: "#000", opacity: fadeOut }} />}
      {/* @ts-expect-error remotion Audio props conflict with @types/react 19 */}
      <Audio src={staticFile("music.wav")} />
    </AbsoluteFill>
  );
};
