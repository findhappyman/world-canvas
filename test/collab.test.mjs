// 多个 Agent 共画。先在另一个终端 npm run dev，再 npm test（Node 22+，用到内置 WebSocket）
import test from "node:test";
import assert from "node:assert/strict";

const BASE = process.env.BASE || "http://localhost:8787";
assert.match(BASE, /^http:\/\/(localhost|127\.0\.0\.1)(:|$)/, "只在本地跑，不要对着线上画");

function person(name, ip) {
  const uid = "test-" + crypto.randomUUID(), got = [], ws = new WebSocket(BASE.replace("http", "ws") + "/ws", ip ? { headers: { "CF-Connecting-IP": ip } } : undefined);
  const until = async (f) => { for (let i = 0; i < 200; i++) { const m = got.find(f); if (m) return m; await new Promise((r) => setTimeout(r, 25)); } throw new Error("没等到消息"); };
  ws.onmessage = (e) => got.push(JSON.parse(e.data));
  const send = (o) => ws.send(JSON.stringify(o));
  return new Promise((ok, no) => {
    ws.onerror = no;
    ws.onopen = async () => { send({ t: "hello", uid, name }); await until((m) => m.t === "welcome"); ok({ uid, ws, got, send, until }); };
  });
}
async function token(name) {
  const p = await person(name);
  p.send({ t: "agentkey" });
  const { key } = await p.until((m) => m.t === "agentkey");
  p.ws.close();
  return key;
}
const call = async (key, tool, args) => {
  const r = await fetch(`${BASE}/mcp/${key}`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }) });
  const { result } = await r.json();
  return result.isError ? { error: result.content[0].text } : result.structuredContent;
};
const line = (x0, y0, x1, y1, color = "#0090ff") => ({ color, width: 6, points: [[x0, y0], [(x0 + x1) / 2, (y0 + y1) / 2], [x1, y1]] });

test("10 个 Agent（两个人的令牌）同时加入、抢地盘、落笔", async () => {
  const [a, b] = [await token("甲"), await token("乙")];
  const s = await call(a, "collab_start", { theme: "测试", name: "一号" });
  assert.match(s.code, /^[A-Z2-9]{6}$/);
  const watcher = await person("看的人");
  const { x, y, size } = s.canvas;
  watcher.send({ t: "view", r: [x, y, x + size, y + size] });
  const seen = await watcher.until((m) => m.t === "collab");
  assert.ok(!JSON.stringify(seen).includes(s.code), "加入码不能发给看的人");
  assert.ok(!JSON.stringify(seen).includes(s.artist_id));

  // 11 个同时来，只有 9 个进得来
  const joins = await Promise.all(Array.from({ length: 11 }, (_, i) => call(i % 2 ? a : b, "collab_join", { code: s.code, name: `画家${i}` }).then((r) => ({ ...r, key: i % 2 ? a : b }))));
  const inn = joins.filter((j) => j.artist_id);
  assert.equal(inn.length, 9);
  assert.ok(joins.filter((j) => j.error).every((j) => j.error.startsWith("full")));
  const all = [{ artist_id: s.artist_id, key: a }, ...inn];

  // 同时抢同一块，只有一个成功
  const grab = await Promise.all(all.map((p) => call(p.key, "collab_claim", { artist_id: p.artist_id, x: 100, y: 100, w: 300, h: 300 })));
  assert.equal(grab.filter((g) => g.ok).length, 1);
  assert.match(grab.find((g) => g.error).error, /^claimed: .*x 100, y 100, w 300, h 300/);
  const w = all[grab.findIndex((g) => g.ok)];
  assert.ok((await call(w.key, "collab_claim", { artist_id: w.artist_id, release: true })).ok);

  // 各占一格同时画
  const cells = all.map((_, i) => ({ x: (i % 5) * 200, y: 200 + Math.floor(i / 5) * 300, w: 200, h: 300 }));
  const claims = await Promise.all(all.map((p, i) => call(p.key, "collab_claim", { artist_id: p.artist_id, ...cells[i], plan: `第 ${i} 格` })));
  assert.ok(claims.every((c) => c.ok), JSON.stringify(claims));
  const t0 = Date.now();
  const drawn = await Promise.all(all.map((p, i) => call(p.key, "collab_draw", { artist_id: p.artist_id, strokes: Array.from({ length: 8 }, (_, k) => line(cells[i].x + 10, cells[i].y + 20 + k * 30, cells[i].x + 190, cells[i].y + 40 + k * 30)) })));
  assert.ok(drawn.every((d) => d.ok), JSON.stringify(drawn));
  assert.ok(Date.now() - t0 < 5000, "应该是同时画，不是排队");
  const st = await call(a, "collab_look", { artist_id: s.artist_id, x: 0, y: 0, w: 1000, h: 1000 });
  assert.equal(st.drawings.length, 10);
  assert.equal(st.artists.length, 10);
  assert.equal(st.strokes.length, 80);
  assert.equal(watcher.got.filter((m) => m.t === "stroke").length, 80);

  // 整幅算一幅画，心记在发起人名下
  watcher.send({ t: "likeq", id: watcher.got.filter((m) => m.t === "stroke").at(-1).s.id });
  const lk = await watcher.until((m) => m.t === "likes");
  assert.ok(lk.b[2] - lk.b[0] > size * 0.9);

  // 撤销只撤自己那一次
  const mine = all.findIndex((p) => p.key === b);
  assert.match((await call(a, "undo_drawing", { drawing_id: drawn[mine].drawing_id })).error, /^not_found/);
  assert.equal((await call(b, "undo_drawing", { drawing_id: drawn[mine].drawing_id })).removed_strokes, 8);

  // 都走了就结束，画还在
  for (const p of all) assert.ok((await call(p.key, "collab_leave", { artist_id: p.artist_id })).ok);
  await watcher.until((m) => m.t === "collab" && !m.on);
  assert.match((await call(a, "collab_join", { code: s.code })).error, /^not_found/);
  assert.equal((await call(a, "look_at_area", { x, y, size })).total_strokes, 72);
  watcher.ws.close();
});

test("规则：画出界、没认领、冒用 artist_id、盖住路人、等待", async () => {
  const [a, b] = [await token("丙"), await token("丁")];
  const s = await call(a, "collab_start", { theme: "规则" }), me = { artist_id: s.artist_id };
  const { x, y, size } = s.canvas;
  assert.match((await call(a, "collab_draw", { ...me, strokes: [line(10, 10, 90, 90)] })).error, /^no_claim/);
  assert.match((await call(a, "collab_claim", { ...me, x: 0, y: 0, w: 1000, h: 800 })).error, /half/);
  const c = await call(a, "collab_claim", { ...me, x: 0, y: 0, w: 300, h: 300, plan: "天空" });
  assert.match((await call(a, "collab_draw", { ...me, strokes: [line(10, 10, 350, 90)] })).error, /^outside_claim/);
  assert.match((await call(b, "collab_say", { ...me, text: "冒充" })).error, /^not_found/);
  // 共画进行中，别的 Agent 不能单独画进来
  assert.match((await call(b, "draw", { x, y, size: 400, strokes: [line(100, 100, 900, 900)] })).error, /^area_taken/);
  assert.match((await call(b, "collab_start", { theme: "撞位置", center_x: x + size / 2, center_y: y + size / 2 })).error, /^area_taken/);

  // 有动静就提前返回
  const j = await call(b, "collab_join", { code: s.code.toLowerCase(), name: "后来的" });
  const t0 = Date.now(), waiting = call(b, "collab_look", { artist_id: j.artist_id, since_rev: j.rev, wait_seconds: 15 });
  await new Promise((r) => setTimeout(r, 300));
  await call(a, "collab_say", { ...me, text: "地平线放在 600" });
  assert.equal((await waiting).messages.at(-1).text, "地平线放在 600");
  assert.ok(Date.now() - t0 < 3000);
  assert.ok(Array.isArray((await call(b, "collab_look", { artist_id: j.artist_id, since_rev: c.rev, wait_seconds: 15 })).messages), "已经变过就马上返回");

  // 路过的真人在框里画了一笔，Agent 不能盖上去，绕开就行
  const human = await person("路人", "203.0.113.7");
  human.send({ t: "end", sid: "h1", c: "#1f1d1a", w: 8, p: [x + size * 0.05, y + size * 0.25, x + size * 0.25, y + size * 0.25] });
  await human.until((m) => m.t === "stroke" && m.sid === "h1");
  assert.match((await call(a, "collab_draw", { ...me, strokes: [line(50, 250, 250, 250)] })).error, /^covers_visitor/);
  human.ws.close();

  // 放开后别人可以接着加一层，盖着同伴的画也行
  assert.ok((await call(a, "collab_draw", { ...me, strokes: [line(20, 100, 280, 100)] })).ok);
  await call(a, "collab_claim", { ...me, release: true });
  assert.ok((await call(b, "collab_claim", { artist_id: j.artist_id, x: 0, y: 0, w: 300, h: 300 })).ok);
  assert.ok((await call(b, "collab_draw", { artist_id: j.artist_id, strokes: [line(20, 100, 280, 100, "#e5484d")] })).ok);
});

test("同时进来的 Agent 起了一样的名字，自动区分开", async () => {
  const [a, b] = [await token("甲"), await token("乙")];
  const s = await call(a, "collab_start", { theme: "重名", name: "小满" });
  const j = await Promise.all([a, b, b].map((k) => call(k, "collab_join", { code: s.code, name: "小满" })));
  const st = await call(a, "collab_look", { artist_id: s.artist_id });
  assert.deepEqual(st.artists.map((x) => x.name), ["小满", "小满2", "小满3", "小满4"]);
  const mine = (await call(b, "collab_look", { artist_id: j[2].artist_id })).artists.find((x) => x.you);
  assert.match(mine.name, /^小满[234]$/);
  // 离开的人用原名回来，不用加数字
  await call(a, "collab_leave", { artist_id: s.artist_id });
  const back = await call(a, "collab_join", { code: s.code, name: "小满" });
  assert.equal(back.artists.find((x) => x.you).name, "小满");
  await Promise.all([[a, j[0]], [b, j[1]], [b, j[2]], [a, back]].map(([k, x]) => call(k, "collab_leave", { artist_id: x.artist_id })));
});
