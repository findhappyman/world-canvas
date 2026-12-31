// 无界画布 —— 实时后端
// 一个 Durable Object 承载整个世界：SQLite 按区块存笔画，WebSocket 按视野转发实时事件。
import { DurableObject } from "cloudflare:workers";
import { generate } from "./ai.js";
import { initAgentTables, issueKey, revokeKeys, handleAgentHttp } from "./agent.js";
import { collabAt, sendCollabs } from "./collab.js";
import { Wanderer, WANDER_UID } from "./wander.js";
import { groupArts } from "./arts.js";
import { initStatsTables, isBot, noteOpen, noteDraw, markStaff, statsReport } from "./stats.js";

const CHUNK = 2048; // 世界单位；须与前端一致
const COLOR = /^#[0-9a-f]{6}$/;
const PEER_COLORS = ["#e5484d", "#f76b15", "#30a46c", "#0090ff", "#8e4ec6", "#e93d82", "#12a594", "#6e56cf"];
const MAX_MSG = 200_000;

// ---- 防破坏参数 ----
const MAX_W = 66;            // 最粗笔画（世界单位）≈ 最粗画笔在 25% 缩放下的宽度；再缩小就不能画
const MAX_CONN_PER_IP = 8;
const ALIVE_MS = 75_000;     // 75 秒没心跳就不算在线（手机切到后台、锁屏后连接常常不会断开）
const STALE_MS = 10 * 60_000; // 10 分钟没动静的连接直接关掉
const MSG_PER_SEC = 150;     // 单连接每秒消息上限
const INK_CAP = 1_500_000;   // 墨水桶容量（长度×粗细，世界单位²）
const INK_RATE = 30_000;     // 每秒回墨
const N_CAP = 30;            // 笔画数桶
const N_RATE = 6;            // 每秒可画笔数
const DAY = 86_400_000;
const ART_MAX = 60_000;      // 分享图一次最多取多大范围（世界单位）
const REPORTS_PER_HOUR = 10;
// 新人保护期：刚来的人这段时间里不能把笔画大面积压在别人的画上（画在旁边、添一小笔都可以）
const NEW_MS = 5 * 60_000;
const ECHO_PAD = 400;          // 离我的画多近的新笔画算「回音」
const PAIR_MS = 30 * 60_000;  // 在场的人这么久之内画的笔，新人可以叠着画（合画）
const CELL = 16;             // 判断重叠用的网格边长（世界单位）
const OVER_RATIO = 0.3;      // 一笔里超过这个比例压在别人画上……
const OVER_MIN = 3;          // ……且至少压住这么多格，才算覆盖
// AI 画笔
const AI_PER_HOUR = 5;        // 每个 IP 每小时最多画几幅
const AI_DAILY = 300;         // 全站每天上限（控制费用），可用环境变量 AI_DAILY 覆盖
const AI_MIN = 150, AI_MAX = 6000; // 画框边长范围（世界单位）

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    // Agent 接入：HTTP API 和 MCP 都交给 Durable Object 处理
    if (url.pathname.startsWith("/api/") || url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      return env.WORLD.get(env.WORLD.idFromName("world")).fetch(req);
    }
    if (url.pathname === "/ws") {
      if (req.headers.get("Upgrade") !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }
      return env.WORLD.get(env.WORLD.idFromName("world")).fetch(req);
    }
    return new Response("Not found", { status: 404 });
  },
};

const num = (v, lo, hi) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
const r2 = (v) => Math.round(v * 100) / 100;

function cleanPts(p, max) {
  if (!Array.isArray(p) || p.length < 2 || p.length > max || p.length % 2) return null;
  const out = new Array(p.length);
  for (let i = 0; i < p.length; i++) {
    const v = p[i];
    if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > 1e9) return null;
    out[i] = r2(v);
  }
  return out;
}

function bbox(p, pad) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < p.length; i += 2) {
    if (p[i] < x0) x0 = p[i];
    if (p[i] > x1) x1 = p[i];
    if (p[i + 1] < y0) y0 = p[i + 1];
    if (p[i + 1] > y1) y1 = p[i + 1];
  }
  return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
}

// 点到线段距离的平方
function ptSeg2(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L)) : 0;
  const x = ax + t * dx - px, y = ay + t * dy - py;
  return x * x + y * y;
}
// ❤️ 的 key：g:<8 位组 id> 或 w:<作品索引 id>
const likeKey = (k) => (typeof k === "string" && /^(g:[0-9a-f]{8}|w:[1-9][0-9]{0,14})$/.test(k) ? k : null);

// 橡皮擦：把一笔（折线 q）离橡皮擦路径 e 不到 d 的部分去掉，返回剩下的几段；一点都没碰到返回 null
function cutStroke(q, e, d) {
  const d2 = d * d, eb = bbox(e, d), ne = e.length / 2;
  const near = (x, y) => {
    if (x < eb[0] || x > eb[2] || y < eb[1] || y > eb[3]) return false;
    if (ne === 1) return (x - e[0]) ** 2 + (y - e[1]) ** 2 <= d2;
    for (let i = 0; i + 3 < e.length; i += 2) if (ptSeg2(x, y, e[i], e[i + 1], e[i + 2], e[i + 3]) <= d2) return true;
    return false;
  };
  // 采样：靠近橡皮擦的线段细分成小步，切口才准；远处的线段只看端点
  const step = Math.max(d / 6, 0.25), S = []; // [x, y, 是否原有的点, 是否擦掉]
  for (let i = 0; i < q.length; i += 2) {
    const x = q[i], y = q[i + 1];
    if (i) {
      const px = q[i - 2], py = q[i - 1];
      if (Math.max(px, x) >= eb[0] && Math.min(px, x) <= eb[2] && Math.max(py, y) >= eb[1] && Math.min(py, y) <= eb[3]) {
        const k = Math.min(400, Math.ceil(Math.hypot(x - px, y - py) / step));
        for (let j = 1; j < k; j++) { const t = j / k, sx = px + (x - px) * t, sy = py + (y - py) * t; S.push([sx, sy, false, near(sx, sy)]); }
      }
    }
    S.push([x, y, true, near(x, y)]);
  }
  if (!S.some((s) => s[3])) return null;
  // 没擦掉的连成一段一段；细分出来的点只留切口两端
  const parts = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    const p = [];
    run.forEach((s, i) => { if (s[2] || i === 0 || i === run.length - 1) p.push(r2(s[0]), r2(s[1])); });
    if (p.length === 2) p.push(p[0], p[1]);
    parts.push(p);
    run = [];
  };
  for (const s of S) { if (s[3]) flush(); else run.push(s); }
  flush();
  return parts;
}

export class World extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS strokes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner TEXT NOT NULL, c TEXT NOT NULL, w REAL NOT NULL, p TEXT NOT NULL,
        x0 REAL, y0 REAL, x1 REAL, y1 REAL, ts INTEGER
      );
      CREATE TABLE IF NOT EXISTS chunks (
        cx INTEGER NOT NULL, cy INTEGER NOT NULL, sid INTEGER NOT NULL,
        PRIMARY KEY (cx, cy, sid)
      ) WITHOUT ROWID;
    `);
    const cols = this.sql.exec("PRAGMA table_info(strokes)").toArray().map((r) => r.name);
    if (!cols.includes("iph")) this.sql.exec("ALTER TABLE strokes ADD COLUMN iph TEXT");
    if (!cols.includes("hidden")) this.sql.exec("ALTER TABLE strokes ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0");
    if (!cols.includes("ai")) this.sql.exec("ALTER TABLE strokes ADD COLUMN ai INTEGER NOT NULL DEFAULT 0"); // 0 手画 1 AI 画笔 2 Agent
    if (!cols.includes("g")) this.sql.exec("ALTER TABLE strokes ADD COLUMN g TEXT"); // AI/Agent 一整幅画的组 id；多个 Agent 共画时是那次共画的 id
    if (!cols.includes("d")) this.sql.exec("ALTER TABLE strokes ADD COLUMN d TEXT"); // 共画里某个 Agent 一次画的那组笔画，撤销和署名用
    this.sql.exec("CREATE INDEX IF NOT EXISTS strokes_d ON strokes (d) WHERE d IS NOT NULL");
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS bans (who TEXT PRIMARY KEY, until INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS reports (
        target TEXT NOT NULL, reporter TEXT NOT NULL, ts INTEGER NOT NULL,
        PRIMARY KEY (target, reporter)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS strokes_ts ON strokes (ts);
      CREATE TABLE IF NOT EXISTS ai_log (iph TEXT NOT NULL, ts INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS ai_log_ts ON ai_log (ts);
      CREATE TABLE IF NOT EXISTS blocked (cx INTEGER NOT NULL, cy INTEGER NOT NULL, n INTEGER NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (cx, cy)) WITHOUT ROWID;
      -- ❤️：一幅画（k）收到谁（uid）的心。k = "g:<组 id>"（AI/Agent/小游整幅）或 "w:<works.id>"（手画，作者 + 附近区块）
      CREATE TABLE IF NOT EXISTS likes (k TEXT NOT NULL, who TEXT NOT NULL, iph TEXT, owner TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (k, who)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS likes_owner ON likes (owner, ts);
      -- 每幅被看过的画的位置和心数，作者收提醒、「逛逛」挑热门时用
      CREATE TABLE IF NOT EXISTS liked (k TEXT PRIMARY KEY, owner TEXT NOT NULL, x REAL NOT NULL, y REAL NOT NULL, span REAL NOT NULL, n INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS liked_n ON liked (n);
    `);
    // 每个 IP 哈希第一次出现的时间。首次建表时用已有笔画回填，老用户不会被当成新人
    const hadPeople = this.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'people'").toArray().length;
    if (!hadPeople) {
      this.sql.exec("CREATE TABLE people (iph TEXT PRIMARY KEY, first INTEGER NOT NULL) WITHOUT ROWID");
      this.sql.exec("INSERT OR IGNORE INTO people (iph, first) SELECT iph, MIN(ts) FROM strokes WHERE iph IS NOT NULL GROUP BY iph");
    }
    let salt = this.sql.exec("SELECT v FROM kv WHERE k = 'salt'").toArray()[0]?.v;
    if (!salt) {
      salt = crypto.randomUUID();
      this.sql.exec("INSERT INTO kv (k, v) VALUES ('salt', ?)", salt);
    }
    this.salt = salt;
    this.buckets = new Map(); // iph -> {ink, n, t}
    this.flood = new WeakMap(); // ws -> {t, c}
    initAgentTables(this.sql);
    // 作品索引：每位作者在每个区块一行，用于「随便逛逛」均匀抽样（按笔画抽会偏向笔画多、ID 靠后的作品）
    const hadWorks = this.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'works'").toArray().length;
    if (!hadWorks) {
      this.sql.exec("CREATE TABLE works (id INTEGER PRIMARY KEY, owner TEXT NOT NULL, cx INTEGER NOT NULL, cy INTEGER NOT NULL, UNIQUE (owner, cx, cy))");
      this.sql.exec(`INSERT OR IGNORE INTO works (owner, cx, cy)
        SELECT owner, CAST(floor((x0 + x1) / 2 / ${CHUNK}) AS INTEGER), CAST(floor((y0 + y1) / 2 / ${CHUNK}) AS INTEGER) FROM strokes WHERE hidden = 0`);
    }
    initStatsTables(this.sql);
    this.agentBusy = new Set(); // 正在画的 Agent 令牌
    this.aiBusy = new Set(); // 正在生成的 IP 哈希，一人同时只能画一幅
    this.given = new Map(); // "cx,cy" -> 发放时间，刚分给别人的空地先别再给
    // 休眠唤醒后从附件恢复连接状态
    this.meta = new Map();
    // 最近一次收到消息的时间，只在内存里；休眠唤醒后丢失，所以还要看自动回复的 ping 时间
    this.seen = new Map();
    this.busyAt = 0;
    // 客户端每 25 秒发一个 "ping"，由运行时直接回 "pong"，不唤醒对象，但会记下时间
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.wokeAt = Date.now();
    for (const ws of ctx.getWebSockets()) {
      const m = ws.deserializeAttachment();
      if (m) this.meta.set(ws, m);
    }
    // 住在画布里的 AI 画家，靠 alarm 定时醒来
    this.wander = new Wanderer(this);
    ctx.blockConcurrencyWhile(() => this.wander.boot());
  }

  async alarm() {
    await this.wander.tick(false);
  }

  async fetch(req) {
    if (req.headers.get("Upgrade") !== "websocket") return handleAgentHttp(this, req);
    // 不存原始 IP，只存加盐哈希，用于限速、举报计数和封禁
    const ip = req.headers.get("CF-Connecting-IP") || "local";
    const dig = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(this.salt + ip));
    const iph = [...new Uint8Array(dig)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
    let same = 0;
    for (const m of this.meta.values()) if (m.iph === iph) same++;
    if (same >= MAX_CONN_PER_IP) return new Response("too many connections", { status: 429 });
    this.sql.exec("INSERT OR IGNORE INTO people (iph, first) VALUES (?, ?)", iph, Date.now());
    const first = this.sql.exec("SELECT first FROM people WHERE iph = ?", iph).one().first;
    const pair = new WebSocketPair();
    const ws = pair[1];
    this.ctx.acceptWebSocket(ws);
    const m = {
      id: crypto.randomUUID().slice(0, 8),
      uid: null,
      n: "",
      h: PEER_COLORS[Math.floor(Math.random() * PEER_COLORS.length)],
      view: null,
      x: 0, y: 0, pos: false,
      iph, first, ban: this.banUntil(iph), admin: false, tries: 0,
      bot: isBot(req.headers.get("User-Agent")), // 统计时不算机器人
    };
    ws.serializeAttachment(m);
    this.meta.set(ws, m);
    this.seen.set(ws, Date.now());
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  lastSeen(ws) {
    let t = this.seen.get(ws) ?? 0;
    try { const p = this.ctx.getWebSocketAutoResponseTimestamp(ws); if (p) t = Math.max(t, p.getTime()); } catch {}
    return t;
  }
  alive(ws, now) { return now - this.lastSeen(ws) <= ALIVE_MS; }

  // 在线人数：同一个人开多个标签页只算一次，没心跳的不算
  online() {
    const now = Date.now(), set = new Set();
    for (const [ws, m] of this.meta) if (m.n && this.alive(ws, now)) set.add(m.uid || m.iph);
    return set.size;
  }

  // 有人正在画：告诉所有人，让在线人数那里的绿点闪一下（全站最多 4 秒一次）
  busy(id) {
    const now = Date.now();
    if (now - this.busyAt < 4000) return;
    this.busyAt = now;
    this.all(JSON.stringify({ t: "busy", id }));
  }

  // 只发给视野与 box 相交的连接
  relay(str, box, except, always) {
    for (const [ws, m] of this.meta) {
      if (ws === except) continue;
      if (ws !== always) {
        const v = m.view;
        if (!v || box[0] > v[2] || box[2] < v[0] || box[1] > v[3] || box[3] < v[1]) continue;
      }
      try { ws.send(str); } catch {}
    }
  }

  all(str) {
    for (const ws of this.meta.keys()) {
      try { ws.send(str); } catch {}
    }
  }

  webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > MAX_MSG) return;
    const me = this.meta.get(ws);
    if (!me) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== "object") return;
    // 消息洪水保护
    const now = Date.now();
    let f = this.flood.get(ws);
    if (!f || now - f.t > 1000) this.flood.set(ws, (f = { t: now, c: 0 }));
    if (++f.c > MSG_PER_SEC) return;
    this.seen.set(ws, now);

    switch (m.t) {
      case "hello": {
        if (typeof m.uid === "string" && m.uid.length >= 8 && m.uid.length <= 64 && m.uid !== WANDER_UID) me.uid = m.uid; // 不许冒充小游
        me.n = String(m.name ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 16) || "旅人";
        ws.serializeAttachment(me);
        const fresh = Math.max(0, (me.first ?? 0) + NEW_MS - now);
        const n = this.online();
        ws.send(JSON.stringify({ t: "welcome", id: me.id, h: me.h, n, fresh, ai: this.aiOn(), wa: this.wander.on() }));
        this.all(JSON.stringify({ t: "n", n }));
        break;
      }
      case "open": {
        // 来源统计：页面打开后停留了一会儿，或者已经动手
        if (noteOpen(this.sql, me, m, now)) ws.serializeAttachment(me);
        break;
      }
      case "stats": {
        if (me.admin) ws.send(JSON.stringify({ t: "stats", ...statsReport(this.sql, now) }));
        break;
      }
      case "hb": {
        // 心跳：顺便清掉早就断了的连接，再把最新人数告诉对方
        for (const [o] of this.meta) {
          // 刚唤醒时内存里的记录是空的，至少等满 STALE_MS 再判断，免得误关还开着的旧页面
          if (now - this.wokeAt > STALE_MS && now - this.lastSeen(o) > STALE_MS) { try { o.close(1000, "idle"); } catch {} this.bye(o); }
        }
        ws.send(JSON.stringify({ t: "n", n: this.online() }));
        break;
      }
      case "view": {
        // 缩得极小时客户端只报中心 c，不报要加载的范围 r
        const r = m.r;
        if (r === undefined ? !Array.isArray(m.c) : !Array.isArray(r) || r.length !== 4 || r.some((v) => num(v, -1e9, 1e9) === null)) return;
        if (r) me.view = r;
        // 手机上只看不画的人没有光标，就用屏幕中心当作 ta 的位置，「去看看」才找得到
        const c = Array.isArray(m.c) ? m.c : [(r[0] + r[2]) / 2, (r[1] + r[3]) / 2];
        if (num(c[0], -1e9, 1e9) !== null && num(c[1], -1e9, 1e9) !== null) { me.x = c[0]; me.y = c[1]; me.pos = true; }
        ws.serializeAttachment(me);
        if (r) sendCollabs(this, ws, me.view); // 视野里有正在进行的共画就告诉他
        break;
      }
      case "load": {
        if (!Array.isArray(m.k) || m.k.length > 64) return;
        this.load(ws, m.k);
        break;
      }
      case "cur": {
        const x = num(m.x, -1e9, 1e9), y = num(m.y, -1e9, 1e9);
        if (x === null || y === null) return;
        me.x = x; me.y = y; me.pos = true;
        this.relay(JSON.stringify({ t: "cur", id: me.id, x, y, n: me.n, h: me.h }), [x, y, x, y], ws);
        break;
      }
      case "draw": {
        const p = cleanPts(m.p, 800);
        const w = num(m.w, 0.2, MAX_W);
        if (!p || w === null || !COLOR.test(m.c) || !this.sidOk(m.sid)) return;
        if (me.ban > now) return;
        this.relay(JSON.stringify({ t: "draw", from: me.id, sid: m.sid, c: m.c, w, p }), bbox(p, w), ws);
        me.drew = now; me.x = p[p.length - 2]; me.y = p[p.length - 1]; me.pos = true;
        this.busy(me.id);
        break;
      }
      case "cancel": {
        if (!this.sidOk(m.sid)) return;
        const s = JSON.stringify({ t: "cancel", from: me.id, sid: m.sid });
        for (const [o, om] of this.meta) if (o !== ws && om.view) { try { o.send(s); } catch {} }
        break;
      }
      case "end": {
        if (!this.sidOk(m.sid)) return;
        const why = this.save(ws, me, m);
        if (why) {
          const left = why === "new" ? Math.ceil(((me.first ?? 0) + NEW_MS - now) / 1000) : 0;
          ws.send(JSON.stringify({ t: "rej", sid: m.sid, why, left }));
          // 别人已经看到了这笔的实时预览，要撤掉
          const s = JSON.stringify({ t: "cancel", from: me.id, sid: m.sid });
          for (const [o, om] of this.meta) if (o !== ws && om.view) { try { o.send(s); } catch {} }
        }
        break;
      }
      case "undo": {
        const id = num(m.id, 1, Number.MAX_SAFE_INTEGER);
        if (id === null || !me.uid) return;
        const row = this.sql.exec("SELECT owner, x0, y0, x1, y1 FROM strokes WHERE id = ?", id).toArray()[0];
        if (!row || row.owner !== me.uid) return;
        this.sql.exec("DELETE FROM chunks WHERE sid = ?", id);
        this.sql.exec("DELETE FROM strokes WHERE id = ?", id);
        this.relay(JSON.stringify({ t: "del", id }), [row.x0, row.y0, row.x1, row.y1], null, ws);
        break;
      }
      case "erase": {
        // 橡皮擦：只擦得掉自己（同一个 uid）画的笔画，碰到别人的画不起作用
        const e = cleanPts(m.p, 400), r = num(m.r, 0.5, 80);
        if (!me.uid || !e || r === null) return;
        const b = bbox(e, r + MAX_W / 2);
        const rows = this.sql.exec(`
          SELECT DISTINCT s.id, s.c, s.w, s.p, s.x0, s.y0, s.x1, s.y1, s.ai, s.g, s.d FROM chunks k JOIN strokes s ON s.id = k.sid
          WHERE k.cx BETWEEN ? AND ? AND k.cy BETWEEN ? AND ?
            AND s.owner = ? AND s.hidden = 0
            AND s.x1 >= ? AND s.x0 <= ? AND s.y1 >= ? AND s.y0 <= ?
          LIMIT 500`,
          Math.floor(b[0] / CHUNK), Math.floor(b[2] / CHUNK), Math.floor(b[1] / CHUNK), Math.floor(b[3] / CHUNK),
          me.uid, b[0], b[2], b[1], b[3]).toArray();
        // 只擦掉橡皮擦经过的那一段，剩下的部分拆成新的几笔留着
        const cut = [];
        for (const row of rows) {
          let q;
          try { q = JSON.parse(row.p); } catch { continue; }
          const parts = cutStroke(q, e, r + row.w / 2);
          if (parts) cut.push({ row, parts });
        }
        if (!cut.length) return;
        const list = [], adds = [];
        for (const { row, parts } of cut) {
          const ids = [];
          for (const p of parts) {
            const b = bbox(p, row.w / 2);
            const { id, out } = this.insert(me, "er" + row.id + "x" + ids.length, row.c, row.w, p, b, row.ai, row.g, row.d);
            ids.push(id);
            adds.push([out.replace('{"t":"stroke"', '{"t":"stroke","e":1'), b]); // e：擦剩下的，不算一次新的「画」
          }
          list.push({ id: row.id, add: ids });
        }
        // 先告诉自己切了哪些（撤销时用原样画回去），再删原笔画、补上剩下的几段
        ws.send(JSON.stringify({ t: "erased", cut: list }));
        for (const { row } of cut) {
          this.sql.exec("DELETE FROM chunks WHERE sid = ?", row.id);
          this.sql.exec("DELETE FROM strokes WHERE id = ?", row.id);
          this.relay(JSON.stringify({ t: "del", id: row.id }), [row.x0, row.y0, row.x1, row.y1], null, ws);
        }
        for (const [out, b] of adds) this.relay(out, b, null, ws);
        break;
      }
      case "report": {
        const id = num(m.id, 1, Number.MAX_SAFE_INTEGER);
        if (id === null || !me.uid) return;
        const row = this.sql.exec("SELECT owner, iph FROM strokes WHERE id = ? AND hidden = 0", id).toArray()[0];
        if (!row) return;
        const reply = (o) => ws.send(JSON.stringify({ t: "reported", ...o }));
        if (row.owner === me.uid || row.iph === me.iph) return reply({ ok: false, why: "self" });
        const recent = this.sql.exec("SELECT COUNT(*) AS n FROM reports WHERE reporter = ? AND ts > ?", me.iph, now - 3_600_000).one().n;
        if (recent >= REPORTS_PER_HOUR) return reply({ ok: false, why: "rate" });
        const target = row.iph || "u:" + row.owner;
        this.sql.exec("INSERT OR REPLACE INTO reports (target, reporter, ts) VALUES (?,?,?)", target, me.iph, now);
        const n = this.sql.exec("SELECT COUNT(*) AS n FROM reports WHERE target = ? AND ts > ?", target, now - DAY).one().n;
        const ips = new Set();
        for (const om of this.meta.values()) ips.add(om.iph);
        const need = ips.size <= 4 ? 2 : 3; // 人少时两人举报即生效
        if (n >= need) {
          this.sanction(target);
          reply({ ok: true, done: true });
        } else reply({ ok: true, n, need });
        break;
      }
      case "admin": {
        const key = this.env.ADMIN_KEY;
        if (me.tries >= 5) return;
        me.tries++;
        me.admin = !!key && typeof m.key === "string" && m.key === key;
        if (me.admin) markStaff(this.sql, me.uid || m.uid); // 管理员自己的浏览器不计入来源统计
        ws.serializeAttachment(me);
        ws.send(JSON.stringify({ t: "admin", ok: me.admin, ai: me.admin || this.aiOn() }));
        break;
      }
      case "mod": {
        if (!me.admin) return;
        const id = num(m.id, 1, Number.MAX_SAFE_INTEGER);
        if (id === null) return;
        const row = this.sql.exec("SELECT owner, iph, x0, y0, x1, y1 FROM strokes WHERE id = ?", id).toArray()[0];
        if (!row) return;
        if (m.all) this.sanction(row.iph || "u:" + row.owner);
        else {
          this.sql.exec("DELETE FROM chunks WHERE sid = ?", id);
          this.sql.exec("DELETE FROM strokes WHERE id = ?", id);
          this.relay(JSON.stringify({ t: "del", id }), [row.x0, row.y0, row.x1, row.y1], null, ws);
        }
        break;
      }
      case "modlist": {
        if (me.admin) this.sendModList(ws);
        break;
      }
      case "ai": {
        this.startAi(ws, me, m);
        break;
      }
      case "wander": {
        // 不带 op：看它的状态和日记；带 op：管理员操作。关掉以后都不响应
        if (!this.wander.on()) break;
        if (m.op) { if (me.admin) this.wander.admin(m.op, m.g).then(() => ws.send(JSON.stringify(this.wander.log()))); }
        else ws.send(JSON.stringify(this.wander.log()));
        break;
      }
      case "agentkey": {
        issueKey(this, me).then((r) => { try { ws.send(JSON.stringify({ t: "agentkey", ...r })); } catch {} });
        break;
      }
      case "agentrevoke": {
        revokeKeys(this, me);
        ws.send('{"t":"agentkey","revoked":true}');
        break;
      }
      case "recent": {
        if (me.admin) this.sendRecent(ws);
        break;
      }
      case "peek": {
        // 管理员预览某个被处罚者的隐藏笔画
        if (!me.admin || typeof m.who !== "string" || m.who.length > 80) return;
        const parts = [];
        for (const r of this.hiddenOf(m.who, "id, c, w, p", 800)) parts.push(`{"id":${r.id},"c":"${r.c}","w":${r.w},"p":${r.p}}`);
        ws.send(`{"t":"ghost","who":${JSON.stringify(m.who)},"s":[${parts.join(",")}]}`);
        break;
      }
      case "restore": {
        if (!me.admin || typeof m.who !== "string" || m.who.length > 80) return;
        const who = m.who;
        if (who.startsWith("u:")) this.sql.exec("UPDATE strokes SET hidden = 0 WHERE hidden = 1 AND iph IS NULL AND owner = ?", who.slice(2));
        else this.sql.exec("UPDATE strokes SET hidden = 0 WHERE hidden = 1 AND iph = ?", who);
        this.sql.exec("DELETE FROM bans WHERE who = ?", who);
        this.sql.exec("DELETE FROM reports WHERE target = ?", who);
        for (const [o, om] of this.meta) {
          if (who.startsWith("u:") ? om.uid === who.slice(2) : om.iph === who) {
            om.ban = 0;
            try { o.serializeAttachment(om); o.send('{"t":"unbanned"}'); } catch {}
          }
        }
        this.all('{"t":"reload"}');
        this.sendModList(ws);
        break;
      }
      case "who": {
        // 和在线人数同一个算法：一个人开多个标签页只算一次（留最近有动静的），自己的其他标签页不算
        const who = (o) => o.uid || o.iph, best = new Map(), list = [];
        for (const [o, om] of this.meta) {
          if (o === ws || !om.n || !(om.pos || om.view) || who(om) === who(me) || !this.alive(o, now)) continue;
          const b = best.get(who(om));
          if (!b || this.lastSeen(o) > this.lastSeen(b)) best.set(who(om), o);
        }
        for (const o of best.values()) {
          const om = this.meta.get(o), v = om.view;
          if (!om.pos) { om.x = (v[0] + v[2]) / 2; om.y = (v[1] + v[3]) / 2; } // 更新前就连着的旧页面
          list.push({ id: om.id, n: om.n, h: om.h, x: om.x, y: om.y, d: om.drew || 0, a: om.drew ? now - om.drew : -1 });
        }
        const wa = this.wander.whoEntry();
        if (wa) list.push(wa);
        list.sort((a, b) => b.d - a.d); // 正在画的人排前面
        list.length = Math.min(list.length, 50);
        const n = this.online();
        ws.send(JSON.stringify({ t: "n", n })); // 对方可能刚离开，顺便把按钮上的人数更新掉
        ws.send(JSON.stringify({ t: "who", list, n }));
        break;
      }
      case "echo": {
        const since = Number.isFinite(m.since) ? m.since : 0;
        ws.send(JSON.stringify({ t: "echo", list: me.uid ? this.echoes(me.uid, since) : [] }));
        break;
      }
      case "letters": {
        ws.send(JSON.stringify({ t: "letters", list: this.wander.letters(me.uid) }));
        break;
      }
      case "mine": {
        ws.send(JSON.stringify({ t: "mine", list: me.uid ? this.myWorks(me.uid, me) : [] }));
        break;
      }
      case "arts": {
        // 做分享图：列出我的每一幅画
        ws.send(JSON.stringify({ t: "arts", list: me.uid ? this.myArts(me.uid) : [] }));
        break;
      }
      case "art": {
        // 做分享图：要这个范围里的全部笔画，标出哪些是我的
        const b = m.b;
        if (!Array.isArray(b) || b.length !== 4 || b.some((v) => num(v, -1e9, 1e9) === null)) return;
        if (!(b[2] > b[0] && b[3] > b[1]) || Math.max(b[2] - b[0], b[3] - b[1]) > ART_MAX) return;
        this.sendArt(ws, me, b, num(m.q, 0, 1e9) ?? 0);
        break;
      }
      case "random": {
        const skip = Array.isArray(m.skip) ? m.skip.filter((k) => typeof k === "string" && k.length < 40).slice(0, 20) : [];
        ws.send(JSON.stringify({ t: "random", ...(this.randomWork(me, new Set(skip), skip[skip.length - 1]) || { none: true }) }));
        break;
      }
      case "likeq": {
        // 问一幅画的心数：用一笔的 id（手形工具点到的）或者画的 key
        const row = this.likeRow(m);
        const info = row && this.likeWork(row);
        if (info) ws.send(JSON.stringify({ t: "likes", show: true, ...this.likePayload(info, me) }));
        break;
      }
      case "like": {
        const k = likeKey(m.k);
        if (!k || !me.uid) return;
        const w = this.sql.exec("SELECT owner FROM liked WHERE k = ?", k).toArray()[0];
        if (!w || w.owner === me.uid) return; // 不能给自己点
        if (m.on) {
          // 同一个 IP 对同一幅最多算 3 颗（一家人共用网络），换浏览器刷心不管用
          const same = this.sql.exec("SELECT COUNT(*) AS n FROM likes WHERE k = ? AND iph = ? AND who != ?", k, me.iph, me.uid).one().n;
          if (same < 3) {
            const fresh = this.sql.exec("INSERT OR IGNORE INTO likes (k, who, iph, owner, ts) VALUES (?, ?, ?, ?, ?) RETURNING k", k, me.uid, me.iph, w.owner, now).toArray().length;
            if (fresh) for (const [o, om] of this.meta) if (om.uid === w.owner) { try { o.send('{"t":"liked"}'); } catch {} } // 作者在线就提醒他刷新
          }
        } else this.sql.exec("DELETE FROM likes WHERE k = ? AND who = ?", k, me.uid);
        const n = this.sql.exec("SELECT COUNT(*) AS n FROM likes WHERE k = ?", k).one().n;
        this.sql.exec("UPDATE liked SET n = ? WHERE k = ?", n, k);
        ws.send(JSON.stringify({ t: "likes", k, n, mine: this.liked(k, me.uid) }));
        break;
      }
      case "empty": {
        let x = num(m.x, -1e9, 1e9), y = num(m.y, -1e9, 1e9);
        if (x === null || y === null) [x, y] = this.entrySeed();
        const spot = this.findEmpty(x, y);
        ws.send(JSON.stringify({ t: "empty", entry: !!m.entry, ...spot }));
        break;
      }
    }
  }

  sidOk(sid) {
    return typeof sid === "string" && /^[a-z0-9]{1,16}$/.test(sid);
  }

  hiddenOf(who, cols, limit) {
    return who.startsWith("u:")
      ? this.sql.exec(`SELECT ${cols} FROM strokes WHERE hidden = 1 AND iph IS NULL AND owner = ? ORDER BY id LIMIT ?`, who.slice(2), limit)
      : this.sql.exec(`SELECT ${cols} FROM strokes WHERE hidden = 1 AND iph = ? ORDER BY id LIMIT ?`, who, limit);
  }

  // 所有被处罚者：有隐藏笔画的，或仍在禁画期内的
  sendModList(ws) {
    const now = Date.now(), map = new Map();
    const rows = this.sql.exec(`
      SELECT COALESCE(iph, 'u:' || owner) AS who, COUNT(*) AS n, MAX(ts) AS ts,
             MIN(x0) AS x0, MIN(y0) AS y0, MAX(x1) AS x1, MAX(y1) AS y1
      FROM strokes WHERE hidden = 1 GROUP BY who ORDER BY ts DESC LIMIT 100`);
    for (const r of rows) map.set(r.who, { who: r.who, n: r.n, ts: r.ts, x: (r.x0 + r.x1) / 2, y: (r.y0 + r.y1) / 2, span: Math.max(r.x1 - r.x0, r.y1 - r.y0), until: 0 });
    for (const b of this.sql.exec("SELECT who, until FROM bans WHERE until > ?", now)) {
      const e = map.get(b.who);
      if (e) e.until = b.until;
      else map.set(b.who, { who: b.who, n: 0, ts: 0, x: 0, y: 0, span: 0, until: b.until });
    }
    ws.send(JSON.stringify({ t: "modlist", now, list: [...map.values()] }));
  }

  // 最近 24 小时有人画过的区块，按最后一笔时间倒序，附带被拦下的新人覆盖次数
  sendRecent(ws) {
    const now = Date.now();
    const list = [];
    const rows = this.sql.exec(`
      SELECT k.cx, k.cy, COUNT(*) AS n, COUNT(DISTINCT COALESCE(s.iph, s.owner)) AS people, MAX(s.ts) AS ts
      FROM strokes s JOIN chunks k ON k.sid = s.id
      WHERE s.ts > ? AND s.hidden = 0
      GROUP BY k.cx, k.cy ORDER BY ts DESC LIMIT 80`, now - DAY);
    this.sql.exec("DELETE FROM blocked WHERE ts < ?", now - DAY);
    const blocked = new Map();
    for (const r of this.sql.exec("SELECT cx, cy, n, ts FROM blocked")) blocked.set(r.cx + "," + r.cy, r);
    for (const r of rows) {
      const k = r.cx + "," + r.cy;
      const b = blocked.get(k);
      blocked.delete(k);
      list.push({ x: (r.cx + 0.5) * CHUNK, y: (r.cy + 0.5) * CHUNK, n: r.n, people: r.people, ts: Math.max(r.ts, b?.ts ?? 0), blocked: b ? b.n : 0 });
    }
    // 只有被拦、没有新画的区块也列出来
    for (const b of blocked.values()) {
      list.push({ x: (b.cx + 0.5) * CHUNK, y: (b.cy + 0.5) * CHUNK, n: 0, people: 0, ts: b.ts, blocked: b.n });
    }
    list.sort((a, b) => b.ts - a.ts);
    ws.send(JSON.stringify({ t: "recent", now, list: list.slice(0, 80) }));
  }

  // 新人这一笔是否大面积压在别人（非本人、未隐藏）的画上
  // 共画时传入共画 id：同一次共画里的笔画不算别人的，其他人的一律算
  covers(p, w, b, me, collab = null) {
    const cells = new Set();
    const mark = (set, x0, y0, x1, y1) => {
      const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / (CELL / 2)));
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        set.add(Math.floor((x0 + (x1 - x0) * t) / CELL) + "," + Math.floor((y0 + (y1 - y0) * t) / CELL));
      }
    };
    for (let i = 2; i < p.length; i += 2) mark(cells, p[i - 2], p[i - 1], p[i], p[i + 1]);
    if (p.length === 2) mark(cells, p[0], p[1], p[0], p[1]);
    const pad = MAX_W;
    const [qx0, qy0, qx1, qy1] = [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad];
    const rows = this.sql.exec(`
      SELECT DISTINCT s.id, s.w, s.p, s.owner, s.ts FROM chunks k JOIN strokes s ON s.id = k.sid
      WHERE k.cx BETWEEN ? AND ? AND k.cy BETWEEN ? AND ?
        AND s.hidden = 0 AND s.owner != ? AND (s.iph IS NULL OR s.iph != ?)
        AND (? IS NULL OR s.g IS NULL OR s.g != ?)
        AND s.x1 >= ? AND s.x0 <= ? AND s.y1 >= ? AND s.y0 <= ?
      LIMIT 400`,
      Math.floor(qx0 / CHUNK), Math.floor(qx1 / CHUNK), Math.floor(qy0 / CHUNK), Math.floor(qy1 / CHUNK),
      me.uid, me.iph, collab, collab, qx0, qx1, qy0, qy1);
    // 合画：此刻在线、正看着这里的人，他们刚画的笔不算"别人的画"
    const near = new Set();
    if (!collab) for (const om of this.meta.values()) {
      const v = om.view;
      if (om.uid && om.uid !== me.uid && v && b[0] <= v[2] && b[2] >= v[0] && b[1] <= v[3] && b[3] >= v[1]) near.add(om.uid);
    }
    const since = Date.now() - PAIR_MS;
    const other = new Set();
    let maxW = 0;
    for (const r of rows) {
      if (near.has(r.owner) && (r.ts ?? 0) > since) continue;
      let q;
      try { q = JSON.parse(r.p); } catch { continue; }
      maxW = Math.max(maxW, r.w);
      for (let i = 2; i < q.length; i += 2) {
        // 只取落在新笔画附近的线段
        const sx0 = Math.min(q[i - 2], q[i]), sx1 = Math.max(q[i - 2], q[i]);
        const sy0 = Math.min(q[i - 1], q[i + 1]), sy1 = Math.max(q[i - 1], q[i + 1]);
        if (sx1 < qx0 || sx0 > qx1 || sy1 < qy0 || sy0 > qy1) continue;
        mark(other, q[i - 2], q[i - 1], q[i], q[i + 1]);
      }
      if (q.length === 2) mark(other, q[0], q[1], q[0], q[1]);
    }
    if (!other.size) return false;
    // 两笔的中心线距离小于两者半宽之和，就算压住了
    const R = Math.ceil((w / 2 + maxW / 2) / CELL);
    let hit = 0;
    for (const c of cells) {
      const [gx, gy] = c.split(",").map(Number);
      let found = false;
      for (let dx = -R; dx <= R && !found; dx++)
        for (let dy = -R; dy <= R && !found; dy++)
          if (dx * dx + dy * dy <= R * R && other.has(gx + dx + "," + (gy + dy))) found = true;
      if (found) hit++;
    }
    return hit >= OVER_MIN && hit / cells.size > OVER_RATIO;
  }

  banUntil(who) {
    return this.sql.exec("SELECT until FROM bans WHERE who = ?", who).toArray()[0]?.until ?? 0;
  }

  // 隐藏目标近 24 小时的笔画并禁画 24 小时（笔画只是隐藏，数据还在）
  sanction(target) {
    const now = Date.now(), until = now + DAY;
    const byUid = target.startsWith("u:");
    if (byUid) this.sql.exec("UPDATE strokes SET hidden = 1 WHERE owner = ? AND ts > ?", target.slice(2), now - DAY);
    else this.sql.exec("UPDATE strokes SET hidden = 1 WHERE iph = ? AND ts > ?", target, now - DAY);
    this.sql.exec("INSERT OR REPLACE INTO bans (who, until) VALUES (?,?)", target, until);
    this.sql.exec("DELETE FROM reports WHERE target = ?", target);
    this.sql.exec("DELETE FROM bans WHERE until < ?", now);
    for (const [ws, m] of this.meta) {
      if (byUid ? m.uid === target.slice(2) : m.iph === target) {
        m.ban = until;
        try { ws.serializeAttachment(m); ws.send('{"t":"banned"}'); } catch {}
      }
    }
    this.all('{"t":"reload"}');
  }

  // 令牌桶：按 IP 哈希限制笔画数量和覆盖面积
  spend(iph, ink) {
    const now = Date.now();
    let b = this.buckets.get(iph);
    if (!b) {
      if (this.buckets.size > 5000) this.buckets.clear();
      this.buckets.set(iph, (b = { ink: INK_CAP, n: N_CAP, t: now }));
    }
    const dt = (now - b.t) / 1000;
    b.t = now;
    b.ink = Math.min(INK_CAP, b.ink + dt * INK_RATE);
    b.n = Math.min(N_CAP, b.n + dt * N_RATE);
    if (b.n < 1 || b.ink < ink) return false;
    b.n -= 1;
    b.ink -= ink;
    return true;
  }

  // 成功返回 null，否则返回拒绝原因
  save(ws, me, m) {
    if (!me.uid || !COLOR.test(m.c)) return "bad";
    const w = num(m.w, 0.2, MAX_W);
    const p = cleanPts(m.p, 4000);
    if (w === null || !p || p.length < 4) return "bad";
    if (me.ban > Date.now() || this.banUntil("u:" + me.uid) > Date.now()) return "ban";
    let len = 0;
    for (let i = 2; i < p.length; i += 2) len += Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
    if (!this.spend(me.iph, Math.max(len, w) * w)) return "ink";
    const b = bbox(p, w / 2);
    const cx0 = Math.floor(b[0] / CHUNK), cy0 = Math.floor(b[1] / CHUNK);
    const cx1 = Math.floor(b[2] / CHUNK), cy1 = Math.floor(b[3] / CHUNK);
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > 64) return "bad";
    if (!me.admin && (me.first ?? 0) + NEW_MS > Date.now() && this.covers(p, w, b, me)) {
      // 记下被拦的位置和次数，给管理员巡查用
      const now = Date.now();
      this.sql.exec(
        "INSERT INTO blocked (cx, cy, n, ts) VALUES (?, ?, 1, ?) ON CONFLICT (cx, cy) DO UPDATE SET n = CASE WHEN ts < ? THEN 1 ELSE n + 1 END, ts = excluded.ts",
        Math.floor((b[0] + b[2]) / 2 / CHUNK), Math.floor((b[1] + b[3]) / 2 / CHUNK), now, now - DAY
      );
      return "new";
    }
    const { out } = this.insert(me, m.sid, m.c, w, p, b, 0);
    this.relay(out, b, null, ws);
    if (noteDraw(this.sql, me, Date.now())) ws.serializeAttachment(me);
    return null;
  }

  // 写入一笔并返回广播用的消息
  insert(me, sid, c, w, p, b, ai, g, d) {
    const cx0 = Math.floor(b[0] / CHUNK), cy0 = Math.floor(b[1] / CHUNK);
    const cx1 = Math.floor(b[2] / CHUNK), cy1 = Math.floor(b[3] / CHUNK);
    const pj = JSON.stringify(p);
    const id = this.sql
      .exec(
        "INSERT INTO strokes (owner, c, w, p, x0, y0, x1, y1, ts, iph, ai, g, d) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id",
        me.uid, c, w, pj, b[0], b[1], b[2], b[3], Date.now(), me.iph, ai, g ?? null, d ?? null
      )
      .one().id;
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        this.sql.exec("INSERT OR IGNORE INTO chunks (cx, cy, sid) VALUES (?,?,?)", cx, cy, id);
      }
    }
    this.sql.exec("INSERT OR IGNORE INTO works (owner, cx, cy) VALUES (?, ?, ?)", me.uid,
      Math.floor((b[0] + b[2]) / 2 / CHUNK), Math.floor((b[1] + b[3]) / 2 / CHUNK));
    const gp = g ? `,"g":"${g}"` : "";
    return { id, out: `{"t":"stroke","from":"${me.id}","sid":"${sid}"${gp},"s":{"id":${id},"c":"${c}","w":${w},"p":${pj}}}` };
  }

  // ---------- ❤️ ----------
  liked(k, uid) { return !!uid && this.sql.exec("SELECT 1 FROM likes WHERE k = ? AND who = ?", k, uid).toArray().length > 0; }

  // 找到一幅画里的一笔：{id} 是那一笔，{k} 是画的 key
  likeRow(m) {
    const cols = "owner, g, x0, y0, x1, y1";
    if (m.id !== undefined) {
      const id = num(m.id, 1, Number.MAX_SAFE_INTEGER);
      return id === null ? null : this.sql.exec(`SELECT ${cols} FROM strokes WHERE id = ? AND hidden = 0`, id).toArray()[0];
    }
    const k = likeKey(m.k);
    if (!k) return null;
    if (k[0] === "g") return this.sql.exec(`SELECT ${cols} FROM strokes WHERE g = ? AND hidden = 0 LIMIT 1`, k.slice(2)).toArray()[0];
    const w = this.sql.exec("SELECT owner, cx, cy FROM works WHERE id = ?", Number(k.slice(2))).toArray()[0];
    if (!w) return null;
    return this.sql.exec(`SELECT s.owner, s.g, s.x0, s.y0, s.x1, s.y1 FROM (SELECT DISTINCT sid FROM chunks WHERE cx BETWEEN ? AND ? AND cy BETWEEN ? AND ?) c
      JOIN strokes s ON s.id = c.sid WHERE s.owner = ? AND s.hidden = 0 AND s.g IS NULL LIMIT 1`, w.cx - 1, w.cx + 1, w.cy - 1, w.cy + 1, w.owner).toArray()[0];
  }

  // 这一笔属于哪一幅画：AI/Agent/小游按整幅（g）；手画按作者 + 附近 3×3 区块，和「逛逛」一样的分法
  likeWork(row) {
    let k, g, owner = row.owner, collab = false;
    if (row.g) {
      k = "g:" + row.g;
      // 多个 Agent 共画的算一整幅，心记在发起的人名下
      const host = this.sql.exec("SELECT uid FROM collabs WHERE id = ?", row.g).toArray()[0];
      if (host) { owner = host.uid; collab = true; }
      g = this.sql.exec("SELECT COUNT(*) AS n, MIN(x0) AS x0, MIN(y0) AS y0, MAX(x1) AS x1, MAX(y1) AS y1, MAX(ts) AS ts, MAX(ai) AS ai FROM strokes WHERE g = ? AND hidden = 0", row.g).one();
    } else {
      const cx = Math.floor((row.x0 + row.x1) / 2 / CHUNK), cy = Math.floor((row.y0 + row.y1) / 2 / CHUNK);
      const a = this.sql.exec("SELECT MIN(id) AS id FROM works WHERE owner = ? AND cx BETWEEN ? AND ? AND cy BETWEEN ? AND ?",
        row.owner, cx - 1, cx + 1, cy - 1, cy + 1).one().id;
      if (!a) return null;
      k = "w:" + a;
      g = this.sql.exec(`SELECT COUNT(*) AS n, MIN(s.x0) AS x0, MIN(s.y0) AS y0, MAX(s.x1) AS x1, MAX(s.y1) AS y1, MAX(s.ts) AS ts, MAX(s.ai) AS ai
        FROM (SELECT DISTINCT sid FROM chunks WHERE cx BETWEEN ? AND ? AND cy BETWEEN ? AND ?) c JOIN strokes s ON s.id = c.sid
        WHERE s.owner = ? AND s.hidden = 0 AND s.g IS NULL`, cx - 1, cx + 1, cy - 1, cy + 1, row.owner).one();
    }
    if (!g.n) return null;
    const x = (g.x0 + g.x1) / 2, y = (g.y0 + g.y1) / 2, span = Math.max(g.x1 - g.x0, g.y1 - g.y0, 200);
    const n = this.sql.exec(`INSERT INTO liked (k, owner, x, y, span) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (k) DO UPDATE SET x = excluded.x, y = excluded.y, span = excluded.span RETURNING n`, k, owner, x, y, span).one().n;
    return { k, n, owner, collab, x, y, span, b: [r2(g.x0), r2(g.y0), r2(g.x1), r2(g.y1)], strokes: g.n, ts: g.ts, ai: g.ai };
  }
  likePayload(info, me) {
    return { k: info.k, n: info.n, mine: this.liked(info.k, me.uid), self: info.owner === me.uid, b: info.b, wa: info.owner === WANDER_UID };
  }

  // 我自己的作品，最近的在前：按区块汇总后把挨在一起的合并成一幅
  workBoxes(uid) {
    const rows = this.sql.exec("SELECT cx, cy FROM works WHERE owner = ? ORDER BY id DESC LIMIT 200", uid).toArray();
    const parts = [];
    for (const w of rows) {
      const rs = this.sql.exec(`
        SELECT s.id, s.x0, s.y0, s.x1, s.y1, s.ts, s.ai FROM chunks k JOIN strokes s ON s.id = k.sid
        WHERE k.cx = ? AND k.cy = ? AND s.owner = ? AND s.hidden = 0 LIMIT 2000`, w.cx, w.cy, uid).toArray();
      if (!rs.length) continue;
      const p = { ids: new Set(), b: [Infinity, Infinity, -Infinity, -Infinity], ts: 0, first: Infinity, ai: 0 };
      for (const r of rs) {
        p.ids.add(r.id);
        p.b = [Math.min(p.b[0], r.x0), Math.min(p.b[1], r.y0), Math.max(p.b[2], r.x1), Math.max(p.b[3], r.y1)];
        p.ts = Math.max(p.ts, r.ts); p.first = Math.min(p.first, r.ts ?? 0); p.ai = Math.max(p.ai, r.ai);
      }
      parts.push(p);
    }
    // 包围盒相交或相距不到 300 的算同一幅
    const near = (a, b) => a[0] - 300 <= b[2] && b[0] - 300 <= a[2] && a[1] - 300 <= b[3] && b[1] - 300 <= a[3];
    const works = [];
    for (const p of parts) {
      const w = works.find((o) => near(o.b, p.b));
      if (w) {
        w.b = [Math.min(w.b[0], p.b[0]), Math.min(w.b[1], p.b[1]), Math.max(w.b[2], p.b[2]), Math.max(w.b[3], p.b[3])];
        for (const id of p.ids) w.ids.add(id); // 一笔跨区块时会在两个区块里各出现一次，按 id 去重
        w.ts = Math.max(w.ts, p.ts); w.first = Math.min(w.first, p.first); w.ai = Math.max(w.ai, p.ai);
      } else works.push({ ...p, ids: new Set(p.ids) });
    }
    works.sort((a, b) => b.ts - a.ts);
    return works.slice(0, 30);
  }

  myWorks(uid, me) {
    return this.workBoxes(uid).map((w) => {
      // 用最新的一笔找到这幅画的 ❤️
      const row = this.sql.exec("SELECT owner, g, x0, y0, x1, y1 FROM strokes WHERE id = ?", Math.max(...w.ids)).toArray()[0];
      const info = row && this.likeWork(row);
      return {
        x: (w.b[0] + w.b[2]) / 2, y: (w.b[1] + w.b[3]) / 2, span: Math.max(w.b[2] - w.b[0], w.b[3] - w.b[1], 200),
        n: w.ids.size, ts: w.ts, by: w.ai === 2 ? "agent" : w.ai === 1 ? "ai" : "human", like: info ? this.likePayload(info, me) : null,
      };
    });
  }

  // 分享图用：我的每一幅画的范围，最近的在前。「我的画」按区块合并，一个区块比几屏手机还大，
  // 几幅不相干的画会被框在一起；这里按笔画之间的距离分，AI/Agent 的一整幅（g）始终算一幅
  myArts(uid) {
    const all = new Map();
    for (const w of this.sql.exec("SELECT cx, cy FROM works WHERE owner = ? ORDER BY id DESC LIMIT 200", uid).toArray()) {
      if (all.size > 5000) break;
      for (const r of this.sql.exec(`SELECT s.id, s.x0, s.y0, s.x1, s.y1, s.ts, s.ai, s.g FROM chunks k JOIN strokes s ON s.id = k.sid
        WHERE k.cx = ? AND k.cy = ? AND s.owner = ? AND s.hidden = 0 LIMIT 2000`, w.cx, w.cy, uid)) all.set(r.id, r);
    }
    return groupArts([...all.values()]).slice(0, 30);
  }

  sendArt(ws, me, b, q) {
    const rows = this.sql.exec(`SELECT s.id, s.owner, s.c, s.w, s.p FROM (SELECT DISTINCT sid FROM chunks WHERE cx BETWEEN ? AND ? AND cy BETWEEN ? AND ?) k
      JOIN strokes s ON s.id = k.sid WHERE s.hidden = 0 AND s.x1 >= ? AND s.x0 <= ? AND s.y1 >= ? AND s.y0 <= ? ORDER BY s.id LIMIT 8000`,
      Math.floor(b[0] / CHUNK), Math.floor(b[2] / CHUNK), Math.floor(b[1] / CHUNK), Math.floor(b[3] / CHUNK), b[0], b[2], b[1], b[3]);
    let parts = [], size = 0;
    const flush = (end) => { ws.send(`{"t":"art","q":${q},"end":${end},"s":[${parts.join(",")}]}`); parts = []; size = 0; };
    for (const r of rows) {
      const s = `{"id":${r.id},"me":${r.owner === me.uid},"c":"${r.c}","w":${r.w},"p":${r.p}}`;
      parts.push(s); size += s.length;
      if (size > 400_000) flush(false);
    }
    flush(true);
  }

  // 回音：我画完之后，别人在我的画旁边（ECHO_PAD 以内）新添的笔画，按作品汇总（小游画的不算，它会另外写信）
  echoes(uid, since) {
    const out = [];
    for (const w of this.workBoxes(uid)) {
      const after = Math.max(since, w.first);
      const q = [w.b[0] - ECHO_PAD, w.b[1] - ECHO_PAD, w.b[2] + ECHO_PAD, w.b[3] + ECHO_PAD];
      const rs = this.sql.exec(`
        SELECT DISTINCT s.id, s.owner, s.x0, s.y0, s.x1, s.y1, s.ts FROM chunks k JOIN strokes s ON s.id = k.sid
        WHERE k.cx BETWEEN ? AND ? AND k.cy BETWEEN ? AND ?
          AND s.owner != ? AND s.owner != ? AND s.hidden = 0 AND s.ts > ?
          AND s.x1 >= ? AND s.x0 <= ? AND s.y1 >= ? AND s.y0 <= ?
        LIMIT 2000`,
        Math.floor(q[0] / CHUNK), Math.floor(q[2] / CHUNK), Math.floor(q[1] / CHUNK), Math.floor(q[3] / CHUNK),
        uid, WANDER_UID, after, q[0], q[2], q[1], q[3]).toArray();
      if (!rs.length) continue;
      const people = new Set(), b = [...w.b];
      let ts = 0;
      for (const r of rs) {
        people.add(r.owner);
        b[0] = Math.min(b[0], r.x0); b[1] = Math.min(b[1], r.y0); b[2] = Math.max(b[2], r.x1); b[3] = Math.max(b[3], r.y1);
        ts = Math.max(ts, r.ts);
      }
      out.push({ x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2, span: Math.max(b[2] - b[0], b[3] - b[1], 200), people: people.size, n: rs.length, ts });
    }
    // 别人给我的画送的 ❤️
    const lk = this.sql.exec(`SELECT l.k, COUNT(*) AS n, MAX(l.ts) AS ts, w.x, w.y, w.span FROM likes l JOIN liked w ON w.k = l.k
      WHERE l.owner = ? AND l.ts > ? GROUP BY l.k ORDER BY ts DESC LIMIT 20`, uid, since).toArray();
    for (const l of lk) out.push({ x: l.x, y: l.y, span: l.span, people: l.n, n: l.n, ts: l.ts, like: l.n, k: l.k });
    return out.sort((a, b) => b.ts - a.ts).slice(0, 20);
  }

  // 随机挑一幅别人的作品：从作品索引里均匀抽一行，再把同一作者在附近 3×3 区块里的笔画合成一幅
  // skip 是客户端最近看过的作品 key，尽量不重复；优先笔数多一点的，避免总落在一个点上
  randomWork(me, skip, last) {
    const gone = this.wander.shelved ? WANDER_UID : ""; // 小游的画归档后别再抽到它
    // 三成的时候从收到 ❤️ 的画里挑（心越多越容易被挑到），好作品更容易被看到
    if (Math.random() < 0.3) {
      const hot = this.sql.exec("SELECT k, n FROM liked WHERE n > 0 AND owner != ? AND owner != ? ORDER BY n DESC LIMIT 50", me.uid || "", gone).toArray()
        .filter((h) => !skip.has(h.k));
      let r = Math.random() * hot.reduce((a, h) => a + Math.sqrt(h.n), 0);
      const h = hot.find((h) => (r -= Math.sqrt(h.n)) <= 0);
      const row = h && this.likeRow({ k: h.k });
      const info = row && this.likeWork(row);
      if (info) return { key: info.k, n: info.strokes, x: info.x, y: info.y, span: info.span, ts: info.ts,
        by: info.ai === 2 ? "agent" : info.ai === 1 ? "ai" : "human", like: this.likePayload(info, me) };
    }
    const max = this.sql.exec("SELECT MAX(id) AS m FROM works").one().m;
    if (!max) return null;
    let best = null;
    for (let i = 0; i < 16; i++) {
      const w = this.sql.exec("SELECT id, owner, cx, cy FROM works WHERE id >= ? AND owner != ? ORDER BY id LIMIT 1", 1 + Math.floor(Math.random() * max), gone).toArray()[0];
      if (!w || w.owner === me.uid) continue;
      const g = this.sql.exec(`
        SELECT COUNT(*) AS n, MIN(s.x0) AS x0, MIN(s.y0) AS y0, MAX(s.x1) AS x1, MAX(s.y1) AS y1, MAX(s.ts) AS ts, MAX(s.ai) AS ai, MAX(s.iph) AS iph
        FROM (SELECT DISTINCT sid FROM chunks WHERE cx BETWEEN ? AND ? AND cy BETWEEN ? AND ?) k
        JOIN strokes s ON s.id = k.sid
        WHERE s.hidden = 0 AND s.owner = ?`,
        w.cx - 1, w.cx + 1, w.cy - 1, w.cy + 1, w.owner).one();
      if (!g.n) {
        // 全都撤销了就删掉这条索引；只是被隐藏（可能被管理员恢复）则保留
        const any = this.sql.exec(`SELECT 1 FROM (SELECT DISTINCT sid FROM chunks WHERE cx BETWEEN ? AND ? AND cy BETWEEN ? AND ?) k
          JOIN strokes s ON s.id = k.sid WHERE s.owner = ? LIMIT 1`, w.cx - 1, w.cx + 1, w.cy - 1, w.cy + 1, w.owner).toArray().length;
        if (!any) this.sql.exec("DELETE FROM works WHERE id = ?", w.id);
        continue;
      }
      if (g.iph && g.iph === me.iph) continue; // 同一个人换了浏览器
      const key = w.owner.slice(0, 8) + ":" + w.cx + "," + w.cy;
      const cand = { key, n: g.n, x: (g.x0 + g.x1) / 2, y: (g.y0 + g.y1) / 2, span: Math.max(g.x1 - g.x0, g.y1 - g.y0, 200), ts: g.ts, by: g.ai === 2 ? "agent" : g.ai === 1 ? "ai" : "human", w };
      const score = (key === last ? -2000 : skip.has(key) ? -1000 : 0) + Math.min(cand.n, 5); // 刚看过的那幅排最后
      if (!best || score > best.score) best = { ...cand, score };
      if (score >= 5) break;
    }
    if (!best) return null;
    // 这幅画的 ❤️：用它最新的一笔来认
    const w = best.w;
    const row = this.sql.exec(`SELECT s.owner, s.g, s.x0, s.y0, s.x1, s.y1 FROM (SELECT DISTINCT sid FROM chunks WHERE cx BETWEEN ? AND ? AND cy BETWEEN ? AND ?) c
      JOIN strokes s ON s.id = c.sid WHERE s.owner = ? AND s.hidden = 0 ORDER BY s.ts DESC LIMIT 1`, w.cx - 1, w.cx + 1, w.cy - 1, w.cy + 1, w.owner).toArray()[0];
    const info = row && this.likeWork(row);
    if (info) best.like = this.likePayload(info, me);
    if (info?.collab) Object.assign(best, { n: info.strokes, x: info.x, y: info.y, span: info.span }); // 共画要看到整幅，不只这位作者的部分
    delete best.score; delete best.w;
    return best;
  }

  // 画框（留 5% 边）里有没有别人（非本人、未隐藏）的画，或者正有一群 Agent 在那里共画
  boxTaken(x, y, sz, me) {
    if (collabAt(this, [x, y, x + sz, y + sz])) return true;
    const pad = sz * 0.05, box = [x + pad, y + pad, x + sz - pad, y + sz - pad];
    return this.sql.exec(`
      SELECT 1 FROM chunks k JOIN strokes s ON s.id = k.sid
      WHERE k.cx BETWEEN ? AND ? AND k.cy BETWEEN ? AND ?
        AND s.hidden = 0 AND s.owner != ? AND (s.iph IS NULL OR s.iph != ?)
        AND s.x1 >= ? AND s.x0 <= ? AND s.y1 >= ? AND s.y0 <= ?
      LIMIT 1`,
      Math.floor(box[0] / CHUNK), Math.floor(box[2] / CHUNK), Math.floor(box[1] / CHUNK), Math.floor(box[3] / CHUNK),
      me.uid, me.iph, box[0], box[2], box[1], box[3]).toArray().length > 0;
  }

  // AI 画笔对所有人开放的开关：wrangler.toml 里 AI_ENABLED = "1"（本地假 AI 模式默认打开）；管理员始终能用
  aiOn() {
    return this.env.AI_ENABLED === "1" || this.env.AI_MOCK === "1";
  }

  // AI 画笔：校验 → 记配额 → 流式生成，每出一笔就存下并广播
  async startAi(ws, me, m) {
    const fail = (why) => { try { ws.send(JSON.stringify({ t: "aierr", why })); } catch {} };
    const q = typeof m.q === "string" ? m.q.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 200) : "";
    const x = num(m.x, -1e9, 1e9), y = num(m.y, -1e9, 1e9), sz = num(m.s, AI_MIN, AI_MAX);
    if (!q || x === null || y === null || sz === null || !me.uid) return fail("bad");
    if (!me.admin && !this.aiOn()) return fail("off");
    if (!this.env.AI && this.env.AI_MOCK !== "1") return fail("off");
    const now = Date.now();
    if (me.ban > now || this.banUntil("u:" + me.uid) > now) return fail("ban");
    if (this.aiBusy.has(me.iph)) return fail("busy1");
    if (!me.admin) {
      const mine = this.sql.exec("SELECT COUNT(*) AS n FROM ai_log WHERE iph = ? AND ts > ?", me.iph, now - 3_600_000).one().n;
      if (mine >= AI_PER_HOUR) return fail("quota");
      const all = this.sql.exec("SELECT COUNT(*) AS n FROM ai_log WHERE ts > ?", now - DAY).one().n;
      if (all >= (Number(this.env.AI_DAILY) || AI_DAILY)) return fail("daily");
    }
    // 只能画在空白处：画框内（留 5% 边）不能有别人的画，避免借 AI 盖住别人的作品
    if (this.boxTaken(x, y, sz, me)) return fail("taken");

    this.sql.exec("INSERT INTO ai_log (iph, ts) VALUES (?, ?)", me.iph, now);
    this.sql.exec("DELETE FROM ai_log WHERE ts < ?", now - 2 * DAY);
    this.aiBusy.add(me.iph);
    const g = crypto.randomUUID().slice(0, 8);
    this.sql.exec("INSERT OR REPLACE INTO gtitle (g, t, ts) VALUES (?, ?, ?)", g, q.slice(0, 40), now); // AI 画家路过时能知道这幅画的是什么
    const area = [x, y, x + sz, y + sz];
    const frame = (on) => this.relay(JSON.stringify({ t: "aibox", g, from: me.id, on, x, y, s: sz, n: me.n, h: me.h, q: on ? q : undefined }), area, null, ws);
    frame(true);
    me.drew = now; me.x = x + sz / 2; me.y = y + sz / 2; me.pos = true;
    this.busy(me.id);
    let k = 0;
    try {
      const res = await generate(this.env, q, (st) => {
        const p = [];
        for (let i = 0; i < st.p.length; i += 2) p.push(r2(x + (st.p[i] / 1000) * sz), r2(y + (st.p[i + 1] / 1000) * sz));
        const w = r2(Math.min(MAX_W, Math.max(0.5, (st.w / 1000) * sz)));
        const { out } = this.insert(me, "ai" + g + "x" + k++, st.c, w, p, bbox(p, w / 2), 1, g);
        this.relay(out, area, null, ws);
      });
      if (res.why) {
        this.sql.exec("DELETE FROM ai_log WHERE rowid = (SELECT MAX(rowid) FROM ai_log WHERE iph = ?)", me.iph); // 没画出来不算次数
        fail(res.why);
      } else {
        try { ws.send(JSON.stringify({ t: "aidone", g, n: res.n })); } catch {}
      }
    } finally {
      this.aiBusy.delete(me.iph);
      frame(false);
    }
  }

  load(ws, keys) {
    const seen = new Set();
    let parts = [];
    let size = 0;
    const flush = () => {
      if (!parts.length) return;
      ws.send(`{"t":"strokes","s":[${parts.join(",")}]}`);
      parts = [];
      size = 0;
    };
    for (const k of keys) {
      if (!Array.isArray(k) || !Number.isInteger(k[0]) || !Number.isInteger(k[1])) continue;
      const rows = this.sql.exec(
        "SELECT s.id, s.c, s.w, s.p FROM chunks k JOIN strokes s ON s.id = k.sid WHERE k.cx = ? AND k.cy = ? AND s.hidden = 0",
        k[0], k[1]
      );
      for (const r of rows) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        const s = `{"id":${r.id},"c":"${r.c}","w":${r.w},"p":${r.p}}`;
        parts.push(s);
        size += s.length;
        if (size > 400_000) flush();
      }
    }
    flush();
  }

  // 新人进来时从哪儿开始找空地：随机挑一笔最近的画，让人落在别人旁边；世界还空着就随便挑一处
  entrySeed() {
    const rows = [...this.sql.exec(
      "SELECT x0, y0, x1, y1 FROM strokes WHERE hidden = 0 ORDER BY ts DESC LIMIT 300"
    )];
    if (rows.length) {
      const r = rows[Math.floor(Math.random() * rows.length)];
      return [(r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2];
    }
    const span = 50 * CHUNK;
    return [(Math.random() * 2 - 1) * span, (Math.random() * 2 - 1) * span];
  }

  // 在 (x,y) 附近找一块没人画过的区块，优先四周也空的
  findEmpty(x, y) {
    const cx0 = Math.floor(x / CHUNK), cy0 = Math.floor(y / CHUNK);
    const now = Date.now();
    for (const [k, t] of this.given) if (now - t > 10 * 60e3) this.given.delete(k);
    const pick = (cx, cy) => {
      this.given.set(cx + "," + cy, now);
      return { x: (cx + 0.5) * CHUNK, y: (cy + 0.5) * CHUNK };
    };
    for (const R of [6, 16, 40]) {
      const used = new Set(this.given.keys());
      const rows = this.sql.exec(
        "SELECT DISTINCT cx, cy FROM chunks WHERE cx BETWEEN ? AND ? AND cy BETWEEN ? AND ?",
        cx0 - R - 1, cx0 + R + 1, cy0 - R - 1, cy0 + R + 1
      );
      for (const r of rows) used.add(r.cx + "," + r.cy);
      let best = [], bestScore = Infinity;
      for (let dx = -R; dx <= R; dx++) {
        for (let dy = -R; dy <= R; dy++) {
          const d = Math.max(Math.abs(dx), Math.abs(dy));
          if (d === 0) continue;
          const cx = cx0 + dx, cy = cy0 + dy;
          if (used.has(cx + "," + cy)) continue;
          let crowded = 0;
          for (let ax = -1; ax <= 1; ax++)
            for (let ay = -1; ay <= 1; ay++)
              if (used.has(cx + ax + "," + (cy + ay))) crowded = 1;
          const score = d + crowded * 1000;
          if (score < bestScore) { bestScore = score; best = [[cx, cy]]; }
          else if (score === bestScore) best.push([cx, cy]);
        }
      }
      if (best.length && (bestScore < 1000 || R === 40)) {
        const [cx, cy] = best[Math.floor(Math.random() * best.length)];
        return pick(cx, cy);
      }
    }
    // 极端情况：附近全满，往外跳远一点
    return pick(cx0 + 60 + Math.floor(Math.random() * 20), cy0);
  }

  bye(ws) {
    const m = this.meta.get(ws);
    if (!m) return;
    this.meta.delete(ws);
    this.seen.delete(ws);
    this.all(JSON.stringify({ t: "leave", id: m.id }));
    this.all(JSON.stringify({ t: "n", n: this.online() }));
  }

  webSocketClose(ws, code) {
    this.bye(ws);
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, "bye"); } catch {}
  }

  webSocketError(ws) {
    this.bye(ws);
  }
}
