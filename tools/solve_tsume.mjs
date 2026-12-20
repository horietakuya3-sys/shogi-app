// tsume/tsume.txt の各問題を詰将棋ソルバー（js/tsume.js）で解き、正解手順をつけた問題集を作る
// 王手の連続で詰み、ソルバーが上限の読みの量以内で解けた問題だけを残す（アプリでも同じソルバーで判定するため）
// 手数は正解手順の手数（無駄合いを指したときはその2手も含む）。無駄合いを除いた手数も書く
// 使い方: node tools/solve_tsume.mjs <入力> <途中結果ファイル> [並列数] [読みの上限] [秒数]
//   途中結果ファイルに1問ずつ追記するので、止めても続きから再開できる
//   node tools/solve_tsume.mjs --write <入力> <途中結果ファイル> <出力>
// 出力の各行: 手数 \t SFEN \t 正解手順（USI、空白区切り） \t 無駄合いを除いた手数
import fs from 'fs';
import os from 'os';
import { Worker, isMainThread, parentPort } from 'worker_threads';
import { Position, usiToMove } from '../js/shogi.js';
import { TsumeSolver } from '../js/tsume.js';

const readInput = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t'));

// 正解手順を並べ直して確かめる：攻め方は毎回王手、最後は詰み（無駄合いしか受けがないのも詰み）
function verify(sfen, pv) {
  const p = new Position(sfen + ' 1');
  for (let i = 0; i < pv.length; i++) {
    const m = usiToMove(pv[i].replace('!', ''));
    if (!p.isLegal(m)) return false;
    p.applyMove(m);
    if (i % 2 === 0 && !p.inCheck()) return false;
  }
  if (!p.legalMoves().length) return true;
  return new TsumeSolver({ maxNodes: 1e5 }).defend(p, 2, null, null).value === 0;
}

if (isMainThread && process.argv[2] === '--write') {
  const [,,, inp, partial, out] = process.argv;
  const lines = readInput(inp);
  const res = new Map();
  for (const l of fs.readFileSync(partial, 'utf8').split('\n').filter(Boolean)) {
    const r = JSON.parse(l);
    res.set(r.i, r);
  }
  const kept = [];
  const stat = {};
  for (let i = 0; i < lines.length; i++) {
    const r = res.get(i);
    const n0 = lines[i][0];
    const key = !r ? 'notyet' : r.error ? 'limit' : !r.pv ? 'nomate' : r.pv.length === Number(n0) ? 'same' : 'changed';
    stat[n0] = stat[n0] || {};
    stat[n0][key] = (stat[n0][key] || 0) + 1;
    if (r && r.pv && [3, 5, 7, 9, 11].includes(r.pv.length) && verify(lines[i][1], r.pv)) kept.push([r.pv.length, `${r.pv.length}\t${lines[i][1]}\t${r.pv.join(' ')}\t${r.length}`]);
    else if (r && r.pv) stat[n0].dropped = (stat[n0].dropped || 0) + 1;
  }
  kept.sort((a, b) => a[0] - b[0]);
  fs.writeFileSync(out, kept.map((x) => x[1]).join('\n') + '\n');
  console.error(JSON.stringify(stat));
  const by = {};
  for (const [n] of kept) by[n] = (by[n] || 0) + 1;
  console.error('written', kept.length, JSON.stringify(by));
} else if (isMainThread) {
  const [,, inp, partial, parArg, capArg, secArg] = process.argv;
  const lines = readInput(inp);
  const done = new Set();
  if (fs.existsSync(partial)) for (const l of fs.readFileSync(partial, 'utf8').split('\n').filter(Boolean)) done.add(JSON.parse(l).i);
  const todo = [];
  for (let i = 0; i < lines.length; i++) if (!done.has(i)) todo.push(i);
  const par = Number(parArg || os.cpus().length);
  const cap = Number(capArg || 50000);
  const until = Date.now() + Number(secArg || 1e9) * 1000;
  let next = 0, n = 0;
  console.error('todo', todo.length);
  await new Promise((resolve) => {
    let alive = par;
    for (let w = 0; w < par; w++) {
      const wk = new Worker(new URL(import.meta.url));
      const feed = () => {
        if (next >= todo.length || Date.now() > until) { wk.terminate(); if (--alive === 0) resolve(); return; }
        const i = todo[next++];
        wk.postMessage({ i, n: Number(lines[i][0]), sfen: lines[i][1], cap });
      };
      wk.on('message', (r) => {
        fs.appendFileSync(partial, JSON.stringify(r) + '\n');
        if (++n % 200 === 0) console.error(n, 'done');
        feed();
      });
      feed();
    }
  });
  console.error('finished', n);
} else {
  parentPort.on('message', ({ i, n, sfen, cap }) => {
    const s = new TsumeSolver({ maxNodes: cap });
    try {
      // 問題の手数より短い詰み（無駄合いを除くと短くなるもの）もあるので、問題の手数まで読む
      const r = s.solve(new Position(sfen + ' 1'), n);
      parentPort.postMessage({ i, pv: r ? r.pv : null, length: r ? r.length : null, nodes: s.nodes });
    } catch (e) {
      parentPort.postMessage({ i, error: String(e.message || e), nodes: s.nodes });
    }
  });
}
