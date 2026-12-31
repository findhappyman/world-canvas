// 来源统计：谁从哪个链接来、有没有动笔、隔天有没有再来。
// 只记浏览器的匿名身份（uid）、来源代号和时间，不记原始 IP、不记浏览器型号。只有管理员能看汇总。

const DAY = 86_400_000;
const TZ = 8 * 3_600_000; // 按北京时间分天
const DAYS_SHOWN = 14;

// 链接里的 ?s=代号。不用 ?from=，微信转发时会自己往网址里加 from=timeline 之类的参数
export const SOURCES = { pyq: "朋友圈", wxq: "微信群", xhs: "小红书", v2ex: "V2EX", img: "分享图" };
const BOT = /bot|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|python|curl|wget/i;

export const isBot = (ua) => !ua || BOT.test(ua);
const dayOf = (ts) => Math.floor((ts + TZ) / DAY);
const validUid = (u) => typeof u === "string" && u.length >= 8 && u.length <= 64;

export function initStatsTables(sql) {
  sql.exec(`
    -- 每个浏览器第一次从某个来源打开的时间；old = 1 表示那时它以前就来过
    CREATE TABLE IF NOT EXISTS visit_src (uid TEXT NOT NULL, src TEXT NOT NULL, first INTEGER NOT NULL, old INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (uid, src)) WITHOUT ROWID;
    -- 每个浏览器每天一行；drew = 当天手画的时间，0 表示没画
    CREATE TABLE IF NOT EXISTS visit_day (uid TEXT NOT NULL, day INTEGER NOT NULL, drew INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (uid, day)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS visit_day_day ON visit_day (day);
    -- 用管理员口令登录过的浏览器，不计入统计
    CREATE TABLE IF NOT EXISTS visit_staff (uid TEXT PRIMARY KEY) WITHOUT ROWID;
  `);
  sql.exec("INSERT OR IGNORE INTO kv (k, v) VALUES ('stats_since', ?)", String(Date.now()));
}

// 打开了页面。每个连接每天最多记一次；返回 true 表示连接状态变了，需要存附件
export function noteOpen(sql, me, m, now) {
  const day = dayOf(now);
  if (!me.uid || me.bot || me.openDay === day) return false;
  me.openDay = day;
  const known = sql.exec("SELECT 1 FROM visit_src WHERE uid = ? LIMIT 1", me.uid).toArray().length > 0;
  const src = typeof m.s === "string" && m.s ? (Object.hasOwn(SOURCES, m.s) ? m.s : "other") : "direct";
  // 不带标记的打开只在第一次来时算「直接打开」，否则从朋友圈来的人第二天自己回来又会被算进去
  if (src !== "direct" || !known) {
    const old = m.old || known || sql.exec("SELECT 1 FROM works WHERE owner = ? LIMIT 1", me.uid).toArray().length ? 1 : 0;
    sql.exec("INSERT OR IGNORE INTO visit_src (uid, src, first, old) VALUES (?, ?, ?, ?)", me.uid, src, now, old);
  }
  sql.exec("INSERT OR IGNORE INTO visit_day (uid, day) VALUES (?, ?)", me.uid, day);
  return true;
}

// 手画了一笔（画完就算，之后撤销或擦掉也算动过笔）。每个连接每天只写一次
export function noteDraw(sql, me, now) {
  const day = me.openDay || dayOf(now); // 跨过半夜还在画，仍算打开那天，免得被当成「隔天又来」
  if (!me.uid || me.bot || me.drawDay === day) return false;
  me.drawDay = day;
  sql.exec("INSERT INTO visit_day (uid, day, drew) VALUES (?, ?, ?) ON CONFLICT (uid, day) DO UPDATE SET drew = excluded.drew", me.uid, day, now);
  return true;
}

export function markStaff(sql, uid) {
  if (validUid(uid)) sql.exec("INSERT OR IGNORE INTO visit_staff (uid) VALUES (?)", uid);
}

export function statsReport(sql, now) {
  const today = dayOf(now);
  // f：要统计的人和起点；画过 = 起点之后画过；能算回访 = 起点不是今天；回访 = 之后的某一天又打开过
  const sum = (from, group) => sql.exec(`
    SELECT ${group ? "f.src" : "'all' AS src"}, COUNT(*) AS people, SUM(f.old) AS old,
      SUM(EXISTS (SELECT 1 FROM visit_day v WHERE v.uid = f.uid AND v.drew >= f.first)) AS drew,
      SUM((f.first + ${TZ}) / ${DAY} < ${today}) AS due,
      SUM(EXISTS (SELECT 1 FROM visit_day v WHERE v.uid = f.uid AND v.day > (f.first + ${TZ}) / ${DAY})) AS back
    FROM (${from}) f ${group ? "GROUP BY f.src" : ""}`).toArray();
  const real = "uid NOT IN (SELECT uid FROM visit_staff)";
  const rows = new Map(sum(`SELECT uid, src, first, old FROM visit_src WHERE ${real}`, true).map((r) => [r.src, r]));
  const names = { ...SOURCES, direct: "没带标记", other: "其他标记" };
  const zero = { people: 0, old: 0, drew: 0, due: 0, back: 0 };
  const sources = Object.keys(names).filter((s) => s !== "other" || rows.has(s)).map((s) => ({ ...zero, ...rows.get(s), src: s, name: names[s] }));
  // 合计按人去重：同一个人点过两个链接只算一次，起点取最早的那次
  const t = sum(`SELECT uid, MIN(first) AS first, MIN(old) AS old FROM visit_src WHERE ${real} GROUP BY uid`, false)[0];
  const total = { ...zero, ...Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v ?? 0])) };

  const from = today - DAYS_SHOWN + 1, days = new Map();
  for (const r of sql.exec(`SELECT day, COUNT(*) AS people, SUM(drew > 0) AS drew FROM visit_day WHERE day >= ? AND ${real} GROUP BY day`, from))
    days.set(r.day, { ts: r.day * DAY - TZ, people: r.people, drew: r.drew, by: {} });
  for (const r of sql.exec(`SELECT (first + ${TZ}) / ${DAY} AS day, src, COUNT(*) AS n FROM visit_src WHERE first >= ? AND ${real} GROUP BY 1, src`, from * DAY - TZ))
    if (days.has(r.day)) days.get(r.day).by[r.src] = r.n;
  return {
    now, since: Number(sql.exec("SELECT v FROM kv WHERE k = 'stats_since'").one().v),
    sources, total, staff: sql.exec("SELECT COUNT(*) AS n FROM visit_staff").one().n,
    days: [...days.values()].sort((a, b) => b.ts - a.ts),
  };
}
