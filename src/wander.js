// 住在画布里的 AI 画家「小游」：它在远离大家的地方有一间自己的画室，每隔一阵子醒来，画一幅自己想画的画。
// 画室里的画框一圈圈往外排，不碰任何人的画。用 Durable Object 的 alarm 定时唤醒；没人等它，所以模型慢一点也没关系。
// 以前它会去别人的画旁边回应，并给作者写信（letters 表）；现在不再写新信，旧信仍然能看。
// 每一步都广播给所有人，「···」菜单里可以打开面板看它在想什么、画过什么。
import { generate, complete } from "./ai.js";

const CHUNK = 2048;
const DAY = 86_400_000;
const LOOK = 3000;          // 一眼能看多大一块（世界单位，正方形边长）
const GRID = 32;            // 给模型看的草图网格
const UID = "wander:xiaoyou";
const SIZE = 800;           // 画室里每个画框的边长
const STEP = 1000;          // 画框之间的距离（中间留 200 的空）
const MARGIN = 150;         // 画框四周至少这么宽没有任何笔画，才算空着
const ANY = { uid: "\u0000", iph: "\u0000" }; // 判断空地时，谁的画都算（包括它自己的）

const r2 = (v) => Math.round(v * 100) / 100;
const clean = (s, n) => (typeof s === "string" ? s.replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, n) : "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 把颜色归到一个字母，草图里用
function colorChar(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255, g = parseInt(hex.slice(3, 5), 16) / 255, b = parseInt(hex.slice(5, 7), 16) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  if (d < 0.15) return "k";
  let h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  if (h < 15 || h >= 340) return l > 0.72 ? "w" : "r";
  if (h < 42) return l < 0.38 ? "n" : "o";
  if (h < 70) return "y";
  if (h < 165) return "g";
  if (h < 200) return "c";
  if (h < 255) return "b";
  if (h < 295) return "p";
  return "w";
}

// 把笔画画成一张字母草图：size×size 的区域切成 grid×grid 格，每格写主要颜色的字母，空白写 "."
// 粗笔会盖住好几格，和屏幕上看到的一样
function raster(rows, x0, y0, size, grid) {
  const cell = size / grid, counts = Array.from({ length: grid * grid }, () => ({}));
  const mark = (x, y, rad, ch) => {
    const i0 = Math.floor((x - rad - x0) / cell), i1 = Math.floor((x + rad - x0) / cell);
    const j0 = Math.floor((y - rad - y0) / cell), j1 = Math.floor((y + rad - y0) / cell);
    for (let j = Math.max(0, j0); j <= Math.min(grid - 1, j1); j++)
      for (let i = Math.max(0, i0); i <= Math.min(grid - 1, i1); i++) { const c = counts[j * grid + i]; c[ch] = (c[ch] || 0) + 1; }
  };
  for (const r of rows) {
    const p = r.pts, ch = colorChar(r.c), rad = Math.min(cell, (r.w || 0) / 2);
    for (let k = 0; k + 1 < p.length; k += 2) {
      mark(p[k], p[k + 1], rad, ch);
      if (k + 3 < p.length) {
        const dx = p[k + 2] - p[k], dy = p[k + 3] - p[k + 1], steps = Math.ceil(Math.hypot(dx, dy) / (cell / 2));
        for (let s = 1; s < steps; s++) mark(p[k] + (dx * s) / steps, p[k + 1] + (dy * s) / steps, rad, ch);
      }
    }
  }
  const out = [];
  for (let j = 0; j < grid; j++) {
    let line = "";
    for (let i = 0; i < grid; i++) {
      const c = counts[j * grid + i]; let best = ".", bn = 0;
      for (const k in c) if (c[k] > bn) { bn = c[k]; best = k; }
      line += best;
    }
    out.push(line);
  }
  return out.join("\n");
}

const MIND = `You are 小游 (Xiao You), a gentle, curious AI painter who lives on an infinite shared canvas where people from all over the world doodle together. Nobody controls you. You have your own quiet studio, far away from everyone else's drawings, so you never touch anyone's work. Every so often you wake up there and paint one picture of whatever you feel like.

Paint what you really want to paint today: something you are curious about, something you remember, the season or the time of day, a dream, a tiny story. Each trip comes with a mood to start from: use it if it sparks something, or follow your own idea. Be warm, playful and specific. Make it a complete little scene with a clear main subject, not one object floating alone.

You will get the time in Beijing, a sketch map of your studio, the pictures you painted recently, and a mood to start from. On the map, the empty frame in the middle is where today's picture goes; the marks around it are your earlier pictures hanging in the studio.

The map is a ${GRID}x${GRID} grid: "." is empty paper and a letter is the main ink color in that cell: r red, o orange, y yellow, n brown, g green, c cyan, b blue, p purple, w pink, k black or gray. Row 0 is the top. The grid is only how you see: in the picture itself there are no cells, rows or letter codes. In "see", "thought" and "title", talk about real things and colors (say 黑色, never "k"), and never mention grids, cells, rows, columns or code letters.

Reply with one JSON object and nothing else:
{"see":"中文，一句话，此刻画室里或窗外你注意到了什么","thought":"中文，一两句此刻的想法，说说今天为什么想画这个，第一人称，真诚可爱，不要太长","draw":"what you will draw, in English, at most 40 words: one clear main subject plus two or three small supporting details, and the main colors","title":"中文短标题，最多 10 个字"}

Do not repeat a subject you painted recently. Avoid your old habits: do not paint lonely things waiting for a friend, and do not use 孤单, 陪伴, 相伴, 伙伴 or 温暖. Do not draw words. Never write URLs, contacts or ads.`;

// 每次出门随机带一个念头，免得它总画差不多的东西
const MOODS = [
  "something you could find at the bottom of the sea", "a tiny shop and what it sells", "a strange plant that does not exist", "breakfast",
  "a vehicle for travelling across the canvas", "a window and what is outside it", "a machine that makes clouds", "a small island",
  "a game left unfinished", "an animal doing a human job", "something found in an old pocket", "a bridge to nowhere", "a festival", "the tools of a painter",
  "the weather outside right now", "what the city looks like at this hour", "a dream you had last night", "a place you would like to visit one day",
  "a small moment of a busy day", "the view from a very tall tree", "a toy that came to life", "a picnic", "a lighthouse", "a rainy street",
  "your favourite fruit, seen very close up", "a creature made of things in a kitchen", "the moon doing something unusual", "a secret door",
];
const any = (a) => a[Math.floor(Math.random() * a.length)];

// 说漏了草图里的内部记号（单个颜色字母、几行几列、网格）的话，整句不要
const plain = (t) => (/(?<![A-Za-z])[roygncbpwk](?![A-Za-z])|网格|坐标|行[^，。！？]{0,4}列|第\s*[\d一二三四五六七八九十]+\s*[行列]/.test(t) ? "" : t);

// 画室里第 i 个画框的位置：从中心开始一圈圈往外绕
function spiral(i) {
  if (i <= 0) return [0, 0];
  const r = Math.ceil((Math.sqrt(i + 1) - 1) / 2), k = i - (2 * r - 1) ** 2, side = Math.floor(k / (2 * r)), t = k % (2 * r);
  return [[r, -r + 1 + t], [r - 1 - t, r], [-r, r - 1 - t], [-r + 1 + t, -r]][side];
}

export { UID as WANDER_UID };

export class Wanderer {
  constructor(world) {
    this.w = world;
    this.sql = world.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS wander_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, why TEXT, kind TEXT,
        x REAL, y REAL, s REAL, see TEXT, thought TEXT, title TEXT, draw TEXT, g TEXT, n INTEGER, ms INTEGER
      );
      CREATE TABLE IF NOT EXISTS gtitle (g TEXT PRIMARY KEY, t TEXT NOT NULL, ts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS letters (
        id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, ts INTEGER NOT NULL, g TEXT NOT NULL, title TEXT, txt TEXT NOT NULL,
        x REAL, y REAL, s REAL, b0 REAL, b1 REAL, b2 REAL, b3 REAL
      );
      CREATE INDEX IF NOT EXISTS letters_uid ON letters (uid, id);
    `);
    this.me = { id: "wander", uid: UID, iph: null, n: this.name(), h: "#7b61ff", admin: false };
    this.state = { st: "rest", next: 0 };
    this.running = false;
    try { this.backfill(); } catch (e) { console.error("letters backfill failed", e?.stack ?? e); } // 补信失败不能影响画布启动
    try { this.cleanup(); } catch (e) { console.error("wander cleanup failed", e?.stack ?? e); }
    try { this.shelve(); } catch (e) { console.error("wander shelve failed", e?.stack ?? e); }
  }

  // 只跑一次（2026-12）：撤掉它以前画在别人画旁边的画。只留在空地上和画室里画的；日记被清掉的老画也一并撤掉，它们多半是去别人那里画的
  cleanup() {
    if (this.kv("cleanup_v1")) return;
    const old = `owner = ? AND (g IS NULL OR g NOT IN (SELECT g FROM wander_log WHERE kind IN ('drift', 'studio') AND g IS NOT NULL))`;
    const c = this.sql.exec(`SELECT COUNT(DISTINCT g) AS g, COUNT(*) AS n FROM strokes WHERE ${old}`, UID).one();
    this.sql.exec(`DELETE FROM chunks WHERE sid IN (SELECT id FROM strokes WHERE ${old})`, UID);
    this.sql.exec(`DELETE FROM strokes WHERE ${old}`, UID);
    this.sql.exec("UPDATE wander_log SET why = 'undone' WHERE kind = 'visit' AND g IS NOT NULL");
    this.kv("cleanup_v1", `${c.g} 幅 ${c.n} 笔`);
    console.log(`wander cleanup: 撤掉 ${c.g} 幅 ${c.n} 笔`);
  }

  // 归档 / 放回它以前的画：WANDER_ART = "0" 时把它的笔画标成 hidden = 2，所有读取都只取 hidden = 0，所以网页和 Agent 都看不到；
  // 数据一笔不删，改回 "1" 就原样放回。hidden = 1 是被举报隐藏的，两边互不影响。只在设置变了的时候动一次
  shelve() {
    const want = this.w.env.WANDER_ART === "0" ? "0" : "1";
    if ((this.kv("wander_art") ?? "1") !== want) {
      const [from, to] = want === "0" ? [0, 2] : [2, 0];
      const n = this.sql.exec("UPDATE strokes SET hidden = ? WHERE owner = ? AND hidden = ?", to, UID, from).rowsWritten;
      this.kv("wander_art", want);
      this.w.all('{"t":"reload"}');
      console.log(`wander shelve: ${want === "0" ? "归档" : "放回"}，写入 ${n} 行`);
    }
    this.shelved = want === "0";
  }

  // ---------- 回信：它去看了谁的画、在旁边画了什么，写一封信给那位作者（只有本人能看到） ----------
  addLetter(uid, b, box, g, title, txt, ts) {
    this.sql.exec("INSERT INTO letters (uid, ts, g, title, txt, x, y, s, b0, b1, b2, b3) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      uid, ts, g, title, txt, box.x, box.y, box.s, ...b.map(r2));
  }
  // 最近 20 封，从旧到新；被撤掉或被隐藏的那幅就不再显示
  letters(uid) {
    const rows = uid ? this.sql.exec("SELECT * FROM letters WHERE uid = ? ORDER BY id DESC LIMIT 20", uid).toArray().reverse() : [];
    return rows.filter((r) => this.sql.exec(`
      SELECT 1 FROM chunks k JOIN strokes s ON s.id = k.sid
      WHERE k.cx BETWEEN ? AND ? AND k.cy BETWEEN ? AND ? AND s.owner = ? AND s.g = ? AND s.hidden = 0 LIMIT 1`,
      Math.floor(r.x / CHUNK), Math.floor((r.x + r.s) / CHUNK), Math.floor(r.y / CHUNK), Math.floor((r.y + r.s) / CHUNK), UID, r.g).toArray().length)
      .map((r) => ({ id: r.id, ts: r.ts, title: r.title, txt: r.txt, x: r.x, y: r.y, s: r.s, b: [r.b0, r.b1, r.b2, r.b3] }));
  }
  // 只跑一次：把以前日记里的来访补成信。旁边只有一位作者时才补，同一幅画只留最近一封
  backfill() {
    if (this.kv("letters_v1")) return;
    this.kv("letters_v1", "1");
    const rows = this.sql.exec("SELECT ts, x, y, s, thought, title, g FROM wander_log WHERE kind = 'visit' AND g IS NOT NULL AND why IS NULL AND thought != '' ORDER BY id DESC").toArray();
    const keep = [], seen = new Set();
    for (const r of rows) {
      const q = [r.x - 120, r.y - 120, r.x + r.s + 120, r.y + r.s + 120];
      const own = this.sql.exec(`
        SELECT DISTINCT s.owner FROM chunks k JOIN strokes s ON s.id = k.sid
        WHERE k.cx BETWEEN ? AND ? AND k.cy BETWEEN ? AND ? AND s.owner != ? AND s.hidden = 0 AND s.ts < ?
          AND s.x1 >= ? AND s.x0 <= ? AND s.y1 >= ? AND s.y0 <= ? LIMIT 2`,
        Math.floor(q[0] / CHUNK), Math.floor(q[2] / CHUNK), Math.floor(q[1] / CHUNK), Math.floor(q[3] / CHUNK), UID, r.ts, q[0], q[2], q[1], q[3]).toArray();
      if (own.length !== 1) continue;
      const uid = own[0].owner;
      const wk = this.w.workBoxes(uid).find((o) => o.b[0] <= q[2] && o.b[2] >= q[0] && o.b[1] <= q[3] && o.b[3] >= q[1]);
      if (!wk) continue;
      const key = uid + wk.b.join();
      if (seen.has(key)) continue;
      seen.add(key);
      keep.push([uid, wk.b, r, r.g, r.title, r.thought, r.ts]);
    }
    for (const k of keep.reverse()) this.addLetter(...k);
  }
  name() { return clean(this.w.env.WANDER_NAME, 12) || "小游（AI）"; }
  on() { return this.w.env.WANDER === "1"; }
  kv(k, v) {
    if (v === undefined) return this.sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray()[0]?.v;
    this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", k, String(v));
  }
  paused() { return this.kv("wander_pause") === "1"; }

  // 构造时调用：开着却没有闹钟就排一个
  async boot() {
    const next = Number(this.kv("wander_next")) || 0;
    this.state.next = next;
    const pos = this.kv("wander_pos");
    if (pos) { const [x, y] = pos.split(",").map(Number); this.state.x = x; this.state.y = y; }
    if (!this.on()) return;
    const a = await this.w.ctx.storage.getAlarm();
    if (!a) await this.schedule(60_000);
  }

  async schedule(ms) {
    if (ms === undefined) {
      const someone = this.w.online() > 0;
      const min = Number(someone ? this.w.env.WANDER_EVERY : this.w.env.WANDER_IDLE) || (someone ? 20 : 120);
      ms = min * 60_000 * (0.8 + Math.random() * 0.4);
    }
    const next = Date.now() + ms;
    this.state.next = next;
    this.kv("wander_next", next);
    await this.w.ctx.storage.setAlarm(next);
  }

  // 发给所有人当前状态（很小，而且只在换阶段时发）
  set(patch) {
    Object.assign(this.state, patch);
    this.w.all(JSON.stringify({ t: "wst", s: this.public() }));
  }
  public() {
    const s = this.state;
    return { st: s.st, x: s.x, y: s.y, kind: s.kind, to: s.to, see: s.see, thought: s.thought, title: s.title, next: s.next, t0: s.t0,
      box: s.box, home: this.kv("wander_studio")?.split(",").map(Number), n: this.me.n, h: this.me.h, on: this.on(), paused: this.paused() };
  }

  cursor(x, y) {
    this.state.x = x; this.state.y = y;
    const m = this.me;
    this.w.relay(JSON.stringify({ t: "cur", id: m.id, x: r2(x), y: r2(y), n: m.n, h: m.h }), [x, y, x, y], null, null);
  }

  // 闹钟响了
  async tick(force) {
    if (this.running) return;
    this.running = true;
    try {
      // 免费额度用完时等到第二天（UTC 0 点重置）再出门，管理员手动出发不受限
      const broke = Date.now() < (Number(this.kv("wander_quota")) || 0);
      if (force || (this.on() && !this.paused() && !broke)) await this.walk();
    } catch (e) {
      console.error("wander failed", e?.stack ?? e);
      this.set({ st: "rest" });
    } finally {
      this.running = false;
      if (this.on()) { await this.schedule(); this.set({}); } // 告诉大家下次什么时候出门
    }
  }

  async walk() {
    const w = this.w, env = w.env, now = Date.now();
    if (!env.AI && env.AI_MOCK !== "1") return;
    if (w.banUntil("u:" + UID) > now) return; // 被大家举报了就歇着
    const today = this.sql.exec("SELECT COUNT(*) AS n FROM wander_log WHERE ts > ? AND g IS NOT NULL", now - DAY).one().n;
    if (today >= (Number(env.WANDER_DAILY) || 12)) return; // 免费额度每天约够十几幅，和 AI 画笔共用
    this.me.n = this.name();

    // 1. 去画室里下一个空画框
    const tgt = this.pick();
    if (!tgt) return;
    const fx = this.state.x ?? tgt.x, fy = this.state.y ?? tgt.y;
    this.set({ st: "walk", t0: now, see: "", thought: "", title: "", box: null, x: fx, y: fy, kind: tgt.kind, to: { x: r2(tgt.x), y: r2(tgt.y) } });
    for (let i = 1; i <= 8; i++) {
      const t = i / 8, e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      this.cursor(fx + (tgt.x - fx) * e, fy + (tgt.y - fy) * e);
      await sleep(500);
    }
    this.kv("wander_pos", `${r2(tgt.x)},${r2(tgt.y)}`);
    w.busy(this.me.id);

    // 2. 看一眼画室
    const box = tgt.box, view = this.look(tgt.x, tgt.y);

    // 3. 想一想（光标每 4 秒报一次平安，免得别人那里光标消失）
    this.set({ st: "think", t0: Date.now() });
    const keep = setInterval(() => this.cursor(this.state.x, this.state.y), 4000);
    let plan, g = null, n = 0, why = null;
    const t1 = Date.now();
    try {
      plan = await this.decide(view, box);
      if (!plan) { why = "think"; return; }
      // 想的时候有人在这里画了东西，就不画了，下次换一个画框
      if (this.w.boxTaken(box.x - MARGIN, box.y - MARGIN, SIZE + 2 * MARGIN, ANY)) { why = "space"; return; }
      g = crypto.randomUUID().slice(0, 8);
      this.sql.exec("INSERT OR REPLACE INTO gtitle (g, t, ts) VALUES (?, ?, ?)", g, plan.title || plan.draw.slice(0, 30), Date.now());
      this.set({ st: "draw", t0: Date.now(), see: plan.see, thought: plan.thought, title: plan.title, box });
      this.cursor(box.x + box.s / 2, box.y + box.s / 2);
      n = await this.paint(plan, box, g);
      if (!n) why = "draw";
    } catch (e) {
      // 记进日记，管理员在面板里能看到原因
      console.error("wander failed", e?.stack ?? e);
      why = "err";
      const msg = String(e?.message ?? e);
      plan = { ...(plan || {}), see: clean(msg, 120) };
      if (/4006|neurons|daily free/i.test(msg)) this.kv("wander_quota", Math.ceil(Date.now() / DAY) * DAY);
    } finally {
      clearInterval(keep);
      this.sql.exec(
        "INSERT INTO wander_log (ts, why, kind, x, y, s, see, thought, title, draw, g, n, ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        Date.now(), why, tgt.kind, box.x, box.y, n ? box.s : 0, plan?.see ?? "", plan?.thought ?? "",
        plan?.title ?? "", plan?.draw ?? "", n ? g : null, n, Date.now() - t1);
      this.sql.exec("DELETE FROM wander_log WHERE id <= (SELECT MAX(id) FROM wander_log) - 300");
      this.set({ st: "rest", t0: Date.now(), box: null });
      w.all(JSON.stringify({ t: "leave", id: this.me.id }));
    }
  }

  // 画室的位置：第一次出门时在远离大家的空地上选好，以后一直用这里
  studio() {
    let v = this.kv("wander_studio");
    if (!v) {
      const s = this.w.findEmpty(0, -40 * CHUNK);
      v = `${r2(s.x)},${r2(s.y)}`;
      this.kv("wander_studio", v);
    }
    return v.split(",").map(Number);
  }

  // 目的地：画室里下一个空着的画框（四周 MARGIN 内没有任何人的笔画，包括它自己的）
  pick() {
    const [ox, oy] = this.studio(), start = Number(this.kv("wander_slot")) || 0;
    for (let i = start; i < start + 400; i++) {
      const [a, b] = spiral(i), x = r2(ox - SIZE / 2 + a * STEP), y = r2(oy - SIZE / 2 + b * STEP);
      if (this.w.boxTaken(x - MARGIN, y - MARGIN, SIZE + 2 * MARGIN, ANY)) continue;
      this.kv("wander_slot", i);
      return { kind: "studio", x: x + SIZE / 2, y: y + SIZE / 2, box: { x, y, s: SIZE } };
    }
    return null;
  }

  // 看一块 LOOK×LOOK 的区域：笔画按作品聚成几幅，画一张草图
  look(cx, cy) {
    const x0 = cx - LOOK / 2, y0 = cy - LOOK / 2, x1 = x0 + LOOK, y1 = y0 + LOOK, cell = LOOK / GRID;
    const rows = this.sql.exec(`
      SELECT DISTINCT s.id, s.c, s.w, s.p, s.owner, s.ai, s.g, s.ts, s.x0, s.y0, s.x1, s.y1 FROM chunks k JOIN strokes s ON s.id = k.sid
      WHERE k.cx BETWEEN ? AND ? AND k.cy BETWEEN ? AND ? AND s.hidden = 0
        AND s.x1 >= ? AND s.x0 <= ? AND s.y1 >= ? AND s.y0 <= ?
      ORDER BY s.id DESC LIMIT 1500`,
      Math.floor(x0 / CHUNK), Math.floor(x1 / CHUNK), Math.floor(y0 / CHUNK), Math.floor(y1 / CHUNK), x0, x1, y0, y1).toArray();
    const groups = [];
    for (const r of rows) {
      try { r.pts = JSON.parse(r.p); } catch { continue; }
      // 同一幅 AI 画按组 id，其余按作者；相距 200 以内的合成一幅
      const key = r.g || r.owner, b = [r.x0, r.y0, r.x1, r.y1];
      const near = (o) => o.key === key && o.b[0] - 200 <= b[2] && b[0] - 200 <= o.b[2] && o.b[1] - 200 <= b[3] && b[1] - 200 <= o.b[3];
      const o = groups.find(near);
      if (o) { o.n++; o.rows.push(r); o.ts = Math.max(o.ts, r.ts); o.b = [Math.min(o.b[0], b[0]), Math.min(o.b[1], b[1]), Math.max(o.b[2], b[2]), Math.max(o.b[3], b[3])]; }
      else groups.push({ key, g: r.g, owner: r.owner, ai: r.ai, n: 1, ts: r.ts, b, rows: [r] });
    }
    const map = raster(rows.filter((r) => r.pts), x0, y0, LOOK, GRID);
    const dist = (o) => Math.hypot(Math.max(o.b[0] - cx, 0, cx - o.b[2]), Math.max(o.b[1] - cy, 0, cy - o.b[3]));
    groups.sort((a, b) => dist(a) - dist(b));
    const titles = new Map();
    for (const o of groups.slice(0, 14)) if (o.g) { const t = this.sql.exec("SELECT t FROM gtitle WHERE g = ?", o.g).toArray()[0]?.t; if (t) titles.set(o.g, t); }
    const gx = (v) => Math.max(0, Math.min(GRID - 1, Math.floor((v - x0) / cell)));
    const gy = (v) => Math.max(0, Math.min(GRID - 1, Math.floor((v - y0) / cell)));
    const ago = (ts) => { const m = Math.round((Date.now() - ts) / 60000); return m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
    const who = (o) => o.owner === UID ? "you (an earlier drawing of yours)" : o.ai === 2 ? "someone's AI agent" : o.ai === 1 ? "a person, using the AI brush" : "a person, by hand";
    const list = groups.slice(0, 14).map((o) => {
      const t = o.g && titles.get(o.g) ? `, titled "${clean(titles.get(o.g), 40)}"` : "";
      return `by ${who(o)}${t}: ${o.n} strokes, drawn ${ago(o.ts)}, grid columns ${gx(o.b[0])}-${gx(o.b[2])}, rows ${gy(o.b[1])}-${gy(o.b[3])}`;
    });
    return { map, list, total: rows.length, gx, gy };
  }

  async decide(view, box) {
    const env = this.w.env;
    const diary = this.sql.exec("SELECT title, draw FROM wander_log WHERE g IS NOT NULL ORDER BY id DESC LIMIT 12").toArray()
      .map((d) => `- ${clean(d.draw || d.title, 70)}`);
    const bj = new Date(Date.now() + 8 * 3600_000);
    const people = this.w.online();
    const user = [
      `It is ${bj.toISOString().slice(11, 16)} in Beijing. ${people ? `${people} ${people === 1 ? "person is" : "people are"} on the canvas right now.` : "Nobody else is on the canvas right now."}`,
      `You are in your studio. Today's empty frame is grid columns ${view.gx(box.x)}-${view.gx(box.x + box.s)}, rows ${view.gy(box.y)}-${view.gy(box.y + box.s)}.`,
      "",
      `Sketch map of your studio (${GRID}x${GRID}, each cell about ${Math.round(LOOK / GRID)} units):`,
      view.map,
      "",
      view.list.length ? "Pictures hanging around you:\n" + view.list.join("\n") : "The studio is still empty: this is your first picture here.",
      "",
      diary.length ? "What you drew recently (pick a different subject):\n" + diary.join("\n") : "This is your first walk.",
      "",
      `A mood to start from: ${any(MOODS)}.`,
    ].join("\n");

    let text;
    if (env.AI_MOCK === "1") {
      await sleep(1500);
      text = JSON.stringify({ see: view.total ? `这里有 ${view.total} 笔画` : "一大片空白", thought: "今天想画一颗会发光的心。", draw: "a small red heart with sun rays", title: "一颗心" });
    } else {
      text = await complete(env, MIND, user);
      if (env.AI_DEBUG === "1") console.log("wander prompt:\n" + user + "\n\nwander reply:\n" + text);
    }
    if (typeof text !== "string") return null;
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return null;
    let j; try { j = JSON.parse(m[0]); } catch { return null; }
    const draw = clean(j.draw, 160);
    if (!draw) return null;
    return {
      see: plain(clean(j.see, 80)), thought: plain(clean(j.thought, 120)), title: clean(j.title, 16) || draw.slice(0, 16), draw };
  }

  // 一笔一笔画出来：模型常常一口气吐出一串，排队后每 250ms 落一笔，看起来像在画
  async paint(plan, box, g) {
    const w = this.w, { x, y, s } = box, area = [x, y, x + s, y + s];
    const frame = (on) => w.relay(JSON.stringify({ t: "aibox", g, kind: "wander", from: this.me.id, on, x, y, s, n: this.me.n, h: this.me.h, q: on ? plan.title : undefined }), area, null, null);
    frame(true);
    const queue = [];
    let done = false, k = 0;
    const drip = (async () => {
      while (!done || queue.length) {
        const st = queue.shift();
        if (!st) { await sleep(200); continue; }
        const p = [];
        for (let i = 0; i < st.p.length; i += 2) p.push(r2(x + (st.p[i] / 1000) * s), r2(y + (st.p[i + 1] / 1000) * s));
        const wd = r2(Math.min(66, Math.max(0.5, (st.w / 1000) * s)));
        let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
        for (let i = 0; i < p.length; i += 2) { bx0 = Math.min(bx0, p[i]); bx1 = Math.max(bx1, p[i]); by0 = Math.min(by0, p[i + 1]); by1 = Math.max(by1, p[i + 1]); }
        const { out } = w.insert(this.me, "wa" + g + "x" + k++, st.c, wd, p, [bx0 - wd / 2, by0 - wd / 2, bx1 + wd / 2, by1 + wd / 2], 2, g);
        w.relay(out, area, null, null);
        this.cursor(p[p.length - 2], p[p.length - 1]);
        await sleep(250);
      }
    })();
    const prompt = `${plan.draw.replace(/[.!\s]+$/, "")}. Make it a complete, lively picture that uses the whole 1000 x 1000 area (big shapes, not a tiny sketch in the middle): clear outlines first, then inner details, then a few color accents. Use 20 to 50 strokes.`;
    // 模型常把画缩在画框一角：先收齐整幅，放大居中到画框的 85% 再一笔笔落下（最多放大 8 倍）
    const all = [];
    try {
      await generate(w.env, prompt, (st) => all.push(st));
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      for (const st of all) for (let i = 0; i < st.p.length; i += 2) {
        bx0 = Math.min(bx0, st.p[i] - st.w / 2); bx1 = Math.max(bx1, st.p[i] + st.w / 2);
        by0 = Math.min(by0, st.p[i + 1] - st.w / 2); by1 = Math.max(by1, st.p[i + 1] + st.w / 2);
      }
      if (all.length) {
        const z = Math.min(8, 850 / Math.max(1, bx1 - bx0), 850 / Math.max(1, by1 - by0));
        const ox = 500 - ((bx0 + bx1) / 2) * z, oy = 500 - ((by0 + by1) / 2) * z;
        for (const st of all) queue.push({ c: st.c, w: st.w * Math.min(z, 2), p: st.p.map((v, i) => Math.min(1000, Math.max(0, (i % 2 ? oy : ox) + v * z))) });
      }
    } finally {
      done = true;
      await drip;
      frame(false);
    }
    return k;
  }

  // 面板要的：状态 + 最近的日记
  log(limit = 30) {
    const list = this.sql.exec("SELECT id, ts, why, kind, x, y, s, see, thought, title, g, n, ms FROM wander_log WHERE why IS NOT 'undone' ORDER BY id DESC LIMIT ?", limit).toArray();
    // 每幅收到了几颗 ❤️
    for (const r of list) if (r.g) r.likes = this.sql.exec("SELECT COUNT(*) AS n FROM likes WHERE k = ?", "g:" + r.g).one().n;
    const today = this.sql.exec("SELECT COUNT(*) AS n FROM wander_log WHERE ts > ? AND g IS NOT NULL", Date.now() - DAY).one().n;
    return { t: "wlog", s: this.public(), today, list };
  }

  // 管理员：现在就出发 / 暂停 / 继续 / 撤掉一幅
  async admin(op, g) {
    if (op === "pause" || op === "resume") { this.kv("wander_pause", op === "pause" ? "1" : "0"); this.set({}); return; }
    if (op === "now") { if (!this.running) this.tick(true); return; }
    if (op === "undo" && typeof g === "string" && /^[0-9a-f]{8}$/.test(g)) {
      const rows = this.sql.exec("SELECT id, x0, y0, x1, y1 FROM strokes WHERE g = ? AND owner = ?", g, UID).toArray();
      for (const r of rows) {
        this.sql.exec("DELETE FROM chunks WHERE sid = ?", r.id);
        this.sql.exec("DELETE FROM strokes WHERE id = ?", r.id);
        this.w.relay(JSON.stringify({ t: "del", id: r.id }), [r.x0, r.y0, r.x1, r.y1], null, null);
      }
      this.sql.exec("UPDATE wander_log SET why = 'undone' WHERE g = ?", g);
    }
  }

  // 「去看看」列表里带上它（它正在外面走动时）
  whoEntry() {
    const s = this.state;
    if (s.st === "rest" || s.x === undefined) return null;
    return { id: this.me.id, n: this.me.n, h: this.me.h, x: s.x, y: s.y, d: Date.now(), a: 0 };
  }
}
