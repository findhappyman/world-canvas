// Agent 单独画（agent.js）和多个 Agent 一起画（collab.js）共用的部分
export const CHUNK = 2048;
export const MAX_STROKES = 80;
export const MIN_SIZE = 150, MAX_SIZE = 6000;
export const MAX_W = 66;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const MAX_POINTS = 6000;      // 一幅画所有笔画的点数上限

export const r2 = (v) => Math.round(v * 100) / 100;
export const isNum = (v) => typeof v === "number" && Number.isFinite(v);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const clean = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max) : "");

export class AgentError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export function parseStrokes(list) {
  if (!Array.isArray(list) || !list.length) throw new AgentError(400, "bad_request", "strokes must be a non-empty array.");
  if (list.length > MAX_STROKES) throw new AgentError(400, "bad_request", `At most ${MAX_STROKES} strokes per drawing.`);
  const out = [];
  let total = 0;
  for (const s of list) {
    const c = typeof s?.color === "string" ? s.color : s?.c;
    const w = isNum(s?.width) ? s.width : s?.w;
    const raw = Array.isArray(s?.points) ? s.points : s?.p;
    if (typeof c !== "string" || !COLOR.test(c)) throw new AgentError(400, "bad_request", "Each stroke needs color like \"#e5484d\".");
    if (!isNum(w) || w < 1 || w > 40) throw new AgentError(400, "bad_request", "Each stroke needs width between 1 and 40 (relative units).");
    if (!Array.isArray(raw)) throw new AgentError(400, "bad_request", "Each stroke needs points: [[x,y], ...] in 0..1000.");
    const flat = Array.isArray(raw[0]) ? raw.flat() : raw;
    if (flat.length < 2 || flat.length % 2 || flat.some((v) => !isNum(v))) throw new AgentError(400, "bad_request", "points must be [[x,y], ...] numbers.");
    const p = flat.map((v) => Math.min(1000, Math.max(0, v)));
    if (p.length === 2) p.push(p[0], p[1]);
    total += p.length / 2;
    if (total > MAX_POINTS) throw new AgentError(400, "bad_request", `At most ${MAX_POINTS} points per drawing.`);
    out.push({ c: c.toLowerCase(), w, p });
  }
  return out;
}

export function bboxOf(p, pad) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < p.length; i += 2) {
    if (p[i] < x0) x0 = p[i];
    if (p[i] > x1) x1 = p[i];
    if (p[i + 1] < y0) y0 = p[i + 1];
    if (p[i + 1] > y1) y1 = p[i + 1];
  }
  return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
}

// 一块矩形区域（世界坐标）里的笔画，换算到以 (ox, oy) 为原点、边长 size = 1000 的相对坐标，并抽稀
export function strokesIn(world, me, [x0, y0, x1, y1], ox, oy, size) {
  const rows = world.sql.exec(`
    SELECT DISTINCT s.id, s.c, s.w, s.p, s.owner, s.iph, s.ai, s.d FROM chunks k JOIN strokes s ON s.id = k.sid
    WHERE k.cx BETWEEN ? AND ? AND k.cy BETWEEN ? AND ? AND s.hidden = 0
      AND s.x1 >= ? AND s.x0 <= ? AND s.y1 >= ? AND s.y0 <= ?
    ORDER BY s.id LIMIT 400`,
    Math.floor(x0 / CHUNK), Math.floor(x1 / CHUNK), Math.floor(y0 / CHUNK), Math.floor(y1 / CHUNK), x0, x1, y0, y1).toArray();
  const rx = (v) => Math.round(((v - ox) / size) * 1000), ry = (v) => Math.round(((v - oy) / size) * 1000);
  const strokes = [];
  for (const r of rows) {
    if (strokes.length >= 120) break;
    let p;
    try { p = JSON.parse(r.p); } catch { continue; }
    // 抽稀到最多 24 个点
    const n = p.length / 2, step = Math.max(1, Math.ceil(n / 24)), pts = [];
    for (let i = 0; i < n; i += step) pts.push([rx(p[2 * i]), ry(p[2 * i + 1])]);
    if ((n - 1) % step) pts.push([rx(p[p.length - 2]), ry(p[p.length - 1])]);
    strokes.push({ color: r.c, width: r2((r.w / size) * 1000), points: pts, mine: r.owner === me.uid, by: r.ai === 2 ? "agent" : r.ai === 1 ? "ai_brush" : "human", ...(r.d ? { drawing_id: r.d } : {}) });
  }
  return { rows, strokes };
}

export const STROKES_SCHEMA = {
  type: "array", minItems: 1, maxItems: MAX_STROKES,
  description: "Strokes in drawing order (people watch them appear).",
  items: {
    type: "object",
    properties: {
      color: { type: "string", description: "Hex color like #e5484d. Never white." },
      width: { type: "number", description: "Pen width, 1-40 (same 0..1000 units)." },
      points: { type: "array", description: "[[x,y], ...] in 0..1000. 2-200 points. Two equal points make a dot.", items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 } },
    },
    required: ["color", "width", "points"],
    additionalProperties: false,
  },
};
