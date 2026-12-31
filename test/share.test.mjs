// 分享图：二维码和「一幅画」的分法。不需要启动服务
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import "../public/qr.js";
import { groupArts } from "../src/arts.js";

// 这几个矩阵用独立的解码器（jsQR）扫过，内容一致；之后改动编码器时用来防止改坏
const sha = (m) => createHash("sha256").update(m.map((r) => r.join("")).join("\n")).digest("hex").slice(0, 16);
test("二维码和验证过的矩阵一致", () => {
  const url = "https://canvas.findhappyman.com/?s=img#";
  assert.equal(sha(qrMatrix(url + "5050,-6929,0.88")), "663435098e14bd68");
  assert.equal(sha(qrMatrix(url + "-100000000,-100000000,0.10")), "15fb3573b1f67040");
  assert.equal(qrMatrix("x".repeat(107)), null);
});

const box = (x, y, o = {}) => ({ x0: x, y0: y, x1: x + 50, y1: y + 50, ts: 1, ai: 0, g: null, ...o });
test("离得近的算一幅，离得远的分开，最近的在前", () => {
  const a = groupArts([box(0, 0), box(300, 0), box(600, 100), box(1200, 0, { ts: 9 })]);
  assert.deepEqual(a.map((w) => [w.n, w.b]), [[1, [1200, 0, 1250, 50]], [3, [0, 0, 650, 150]]]);
});
test("后来的一笔能把两幅连成一幅", () => {
  assert.equal(groupArts([box(0, 0), box(900, 0), { ...box(0, 60), x1: 950 }]).length, 1);
});
test("同一组的笔画离得再远也算一幅", () => {
  const a = groupArts([box(0, 0, { g: "k", ai: 2 }), box(5000, 0, { g: "k", ai: 2 })]);
  assert.equal(a.length, 1); assert.equal(a[0].by, "agent");
});
