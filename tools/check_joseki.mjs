// 人の定跡（js/joseki*.js）の全局面をエンジンで読み、大きく損する手が混じっていないか確かめる。定跡を足したら必ず通す
// 使い方: node tools/check_joseki.mjs [分担番号 分担数]   例: 4つの端末で 0 4 / 1 4 / 2 4 / 3 4
// 損が WARN を超えた手を書き出す。LIMIT を超えた手は DEEP で読み直し、それでも超えていれば NG にして終了コード1
// AIは人の定跡の手を読み直さずに指すので、ここで見落とすとどのレベルでもその悪手を指す（v79までの▲７六歩△３四歩▲６八銀）
import { createRequire } from 'module';
import { Position, usiToMove } from '../js/shogi.js';
import { LINES } from '../js/joseki.js';
import { SN_LINES } from '../js/joseki_sn.js';
import { SJ_LINES } from '../js/joseki_sj.js';
import { SN2_LINES } from '../js/joseki_sn2.js';
import { SN3_LINES } from '../js/joseki_sn3.js';
import { SN4_LINES } from '../js/joseki_sn4.js';
import { SL_LINES } from '../js/joseki_sl.js';
import { SL2_LINES } from '../js/joseki_sl2.js';

const WARN = 120, LIMIT = 400, NODES = 200000, DEEP = 3000000;
const [shard, shards] = process.argv.length > 3 ? process.argv.slice(2, 4).map(Number) : [0, 1];

// 局面（手数を除く）→ 指す手。手順前後で同じ局面になるものは1回だけ読む
const table = new Map();
for (const l of [...LINES, ...SN_LINES, ...SJ_LINES, ...SN2_LINES, ...SN3_LINES, ...SN4_LINES, ...SL_LINES, ...SL2_LINES]) {
  const pos = new Position();
  for (const u of l.moves.split(' ')) {
    const key = pos.toSfen(false);
    if (!table.has(key)) table.set(key, { pos: pos.clone(), moves: new Map() });
    table.get(key).moves.set(u, l.note || `${l.s} 対 ${l.g}`);
    pos.applyMove(usiToMove(u));
  }
}

const engine = await createRequire(import.meta.url)('../engine/yaneuraou.k-p.js')();
let onLine = () => {};
engine.addMessageListener((l) => onLine(l));
const ask = (cmds, until) => new Promise((resolve) => {
  let last = null;
  onLine = (l) => {
    if (/^info .*score (cp|mate) /.test(l)) last = l;
    if (l.startsWith(until)) resolve({ line: l, last });
  };
  for (const c of cmds) engine.postMessage(c);
});
await ask(['usi'], 'usiok');
await ask(['setoption name Threads value 1', 'setoption name USI_Hash value 64', 'setoption name USI_OwnBook value false', 'isready'], 'readyok');
async function read(pos, nodes = NODES) {
  const { line, last } = await ask([`position sfen ${pos.toSfen()}`, `go nodes ${nodes}`], 'bestmove');
  const m = last && last.match(/score (cp|mate) ([+-]?\d*)/);
  if (!m) throw new Error(`評価値を読めませんでした: ${pos.toSfen()}`);
  const v = m[1] === 'cp' ? Number(m[2]) : m[2].startsWith('-') ? -30000 : 30000;
  return { best: line.split(' ')[1], v };
}

let ng = 0, n = 0;
const all = [...table.values()];
for (let i = shard; i < all.length; i += shards) {
  const { pos, moves } = all[i];
  const a = await read(pos);
  for (const [u, note] of moves) {
    n++;
    if (u === a.best) continue;
    const p = pos.clone();
    p.applyMove(usiToMove(u));
    let loss = a.v + (await read(p)).v;
    if (loss > LIMIT) loss = (await read(pos, DEEP)).v + (await read(p, DEEP)).v;
    if (loss > LIMIT) ng++;
    if (loss > WARN) console.log(`${loss > LIMIT ? 'NG' : '注意'} 損${loss} ${pos.ply}手目 ${u}（最善 ${a.best}） ${note}  ${pos.toSfen()}`);
  }
}
console.log(`局面 ${Math.ceil((all.length - shard) / shards)}、手 ${n}、NG ${ng}`);
process.exit(ng ? 1 : 0);
