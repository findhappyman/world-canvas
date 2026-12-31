// 把一个人的笔画分成一幅一幅的画：外框相距不到 GAP 的算同一幅，同一组（g）的一定算同一幅
const GAP = 300; // 和「我的画」合并作品用的距离一致

// rows: [{x0, y0, x1, y1, ts, ai, g}]，返回 [{b, n, ts, by}]，最近的在前
export function groupArts(rows) {
  const up = rows.map((_, i) => i);
  const root = (i) => { while (up[i] !== i) i = up[i] = up[up[i]]; return i; };
  const join = (a, b) => { up[root(a)] = root(b); };
  const byG = new Map();
  rows.forEach((r, i) => { if (r.g) byG.has(r.g) ? join(i, byG.get(r.g)) : byG.set(r.g, i); });
  // 按左边界从左往右扫，只和还够得着的比
  const order = rows.map((_, i) => i).sort((a, b) => rows[a].x0 - rows[b].x0);
  let near = [];
  for (const i of order) {
    const r = rows[i];
    near = near.filter((j) => rows[j].x1 + GAP >= r.x0);
    for (const j of near) if (rows[j].y0 - GAP <= r.y1 && r.y0 - GAP <= rows[j].y1) join(i, j);
    near.push(i);
  }
  const arts = new Map();
  rows.forEach((r, i) => {
    const k = root(i), a = arts.get(k);
    if (!a) { arts.set(k, { b: [r.x0, r.y0, r.x1, r.y1], n: 1, ts: r.ts ?? 0, ai: r.ai }); return; }
    a.b = [Math.min(a.b[0], r.x0), Math.min(a.b[1], r.y0), Math.max(a.b[2], r.x1), Math.max(a.b[3], r.y1)];
    a.n++; a.ts = Math.max(a.ts, r.ts ?? 0); a.ai = Math.min(a.ai, r.ai); // 只要有一笔是手画的就算人画的
  });
  return [...arts.values()].sort((a, b) => b.ts - a.ts)
    .map(({ b, n, ts, ai }) => ({ b, n, ts, by: ai === 2 ? "agent" : ai === 1 ? "ai" : "human" }));
}
