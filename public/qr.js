// 二维码生成：只做分享图用得到的部分（字节模式、纠错等级 M、版本 1–6，最多 106 字节）。
// qrMatrix(text) 返回由 0/1 组成的方阵，1 是黑格；内容太长时返回 null。
(() => {
  'use strict';
  // 版本 -> [每块纠错码字数, 块数, 每块数据码字数, 校正图形中心]
  const V = [null, [10, 1, 16, 0], [16, 1, 28, 18], [26, 1, 44, 22], [18, 2, 32, 26], [24, 2, 43, 30], [16, 4, 27, 34]];

  // GF(256)，本原多项式 0x11d
  const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
  for (let i = 0, x = 1; i < 255; i++) { EXP[i] = EXP[i + 255] = x; LOG[x] = i; x = x & 128 ? (x << 1) ^ 0x11d : x << 1; }
  const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

  function ecc(data, n) {
    let g = [1];
    for (let i = 0; i < n; i++) {
      const h = new Array(g.length + 1).fill(0);
      g.forEach((c, j) => { h[j] ^= c; h[j + 1] ^= mul(c, EXP[i]); });
      g = h;
    }
    const r = new Array(n).fill(0);
    for (const d of data) {
      const f = d ^ r.shift();
      r.push(0);
      for (let i = 0; i < n; i++) r[i] ^= mul(g[i + 1], f);
    }
    return r;
  }

  const MASK = [
    (r, c) => (r + c) % 2, (r) => r % 2, (r, c) => c % 3, (r, c) => (r + c) % 3,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2, (r, c) => ((r * c) % 2) + ((r * c) % 3),
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2,
  ];

  // 四条扣分规则，分越低越好扫
  function penalty(m) {
    const n = m.length;
    let p = 0, dark = 0;
    const line = (get) => {
      let run = 0, last = -1, bits = '';
      for (let i = 0; i < n; i++) {
        const v = get(i);
        bits += v;
        if (v === last) { run++; if (run === 5) p += 3; else if (run > 5) p++; } else { last = v; run = 1; }
      }
      for (const pat of ['10111010000', '00001011101']) for (let i = bits.indexOf(pat); i >= 0; i = bits.indexOf(pat, i + 1)) p += 40;
    };
    for (let a = 0; a < n; a++) { line((i) => m[a][i]); line((i) => m[i][a]); }
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      dark += m[r][c];
      if (r && c && m[r][c] === m[r - 1][c] && m[r][c] === m[r][c - 1] && m[r][c] === m[r - 1][c - 1]) p += 3;
    }
    return p + Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10;
  }

  function qrMatrix(text) {
    const bytes = [...new TextEncoder().encode(text)];
    const ver = V.findIndex((v) => v && v[1] * v[2] >= bytes.length + 2);
    if (ver < 0) return null;
    const [en, blocks, dn, align] = V[ver], n = 17 + ver * 4;

    // 数据码字：模式 0100 + 8 位长度 + 内容 + 结束符，不够的用 EC 11 补齐
    const data = [0x40 | (bytes.length >> 4)];
    let carry = bytes.length & 15;
    for (const b of bytes) { data.push((carry << 4) | (b >> 4)); carry = b & 15; }
    data.push(carry << 4);
    for (let i = 0; data.length < blocks * dn; i++) data.push(i % 2 ? 0x11 : 0xec);

    // 分块、交错
    const ds = Array.from({ length: blocks }, (_, i) => data.slice(i * dn, (i + 1) * dn)), es = ds.map((d) => ecc(d, en));
    const words = [];
    for (let i = 0; i < dn; i++) for (const d of ds) words.push(d[i]);
    for (let i = 0; i < en; i++) for (const e of es) words.push(e[i]);

    // 固定图形；null 表示还没放东西的格子
    const m = Array.from({ length: n }, () => new Array(n).fill(null));
    const finder = (r0, c0) => {
      for (let r = -1; r < 8; r++) for (let c = -1; c < 8; c++) {
        const y = r0 + r, x = c0 + c;
        if (y < 0 || x < 0 || y >= n || x >= n) continue;
        const d = Math.max(Math.abs(r - 3), Math.abs(c - 3));
        m[y][x] = d === 2 || d > 3 ? 0 : 1;
      }
    };
    finder(0, 0); finder(0, n - 7); finder(n - 7, 0);
    for (let i = 8; i < n - 8; i++) m[6][i] = m[i][6] = (i + 1) % 2;
    if (align) for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) m[align + r][align + c] = Math.max(Math.abs(r), Math.abs(c)) === 1 ? 0 : 1;
    const format = (mask) => {
      let d = mask << 10; // 等级 M 的两位是 00
      for (let i = 14; i >= 10; i--) if ((d >> i) & 1) d ^= 0x537 << (i - 10);
      const f = ((mask << 10) | d) ^ 0x5412, bit = (i) => (f >> i) & 1;
      for (let i = 0; i < 6; i++) m[i][8] = bit(i);
      m[7][8] = bit(6); m[8][8] = bit(7); m[8][7] = bit(8);
      for (let i = 9; i < 15; i++) m[8][14 - i] = bit(i);
      for (let i = 0; i < 8; i++) m[8][n - 1 - i] = bit(i);
      for (let i = 8; i < 15; i++) m[n - 15 + i][8] = bit(i);
      m[n - 8][8] = 1;
    };
    format(0);

    // 从右下角起蛇形往上填
    const cells = [];
    for (let c = n - 1, up = true; c > 0; c -= 2, up = !up) {
      if (c === 6) c--;
      for (let i = 0; i < n; i++) for (const x of [c, c - 1]) { const y = up ? n - 1 - i : i; if (m[y][x] === null) cells.push([y, x]); }
    }
    let best = null, low = Infinity;
    for (let k = 0; k < 8; k++) {
      cells.forEach(([y, x], i) => { m[y][x] = (((words[i >> 3] ?? 0) >> (7 - (i & 7))) & 1) ^ (MASK[k](y, x) === 0 ? 1 : 0); });
      format(k);
      const p = penalty(m);
      if (p < low) { low = p; best = m.map((r) => r.slice()); }
    }
    return best;
  }
  globalThis.qrMatrix = qrMatrix;
})();
