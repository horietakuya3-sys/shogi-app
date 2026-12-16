// 詰将棋の無駄合い（合いごま利かず）の扱い
// 詰将棋では、取られるだけで詰み手数が変わらない合駒（無駄合い）は手数に数えず、受けの手とも見なさない。
// エンジンの詰み手数は無駄合いも受けの手として数えるので、そのままだと正しい手順が「手数が長い」と判定されてしまう。
// ここでは、受け方が駒を打って合駒をし、攻め方がすぐその駒を取る（エンジンの読み筋がそうなる）ものを無駄合いと見なす。
// 合駒を取らずに別の手で攻める読み筋なら、その合駒には意味があった（中合いなど）ので数える。
import { usiToMove } from './shogi.js';

// 受け方の手 d のあと、攻め方の読み筋 pv の最初の手が d の駒を取るか
export function capturesDrop(d, pv) {
  if (!d || !d.drop || !pv || !pv[0]) return false;
  try { return usiToMove(pv[0]).to === d.to && !usiToMove(pv[0]).drop; } catch { return false; }
}

// 読み筋（USI）のなかで、受け方が無駄合いをした回数（合駒を打ち、次の手で攻め方が取る）
export function pvFutile(pos, pv, attacker) {
  const p = pos.clone();
  let f = 0;
  const ms = [];
  for (const u of pv || []) {
    let m;
    try { m = usiToMove(u); } catch { break; }
    if (!p.isLegal(m)) break;
    ms.push(m);
    p.applyMove(m);
  }
  let turn = pos.turn;
  const q = pos.clone();
  for (let i = 0; i + 1 < ms.length; i++, turn = 1 - turn) {
    q.applyMove(ms[i]);
    if (turn !== attacker && ms[i].drop) {
      if (!ms[i + 1].drop && ms[i + 1].to === ms[i].to) f++;
      // 読み筋の最後の詰める手が合駒を取らなくても、取って詰むなら無駄合い（v76）
      else if (i + 2 === ms.length && captureMates(q, ms[i].to)) f++;
    }
  }
  return f;
}

// 受け方が to に合駒をした局面 p2 で、攻め方がその合駒を取って即詰みにできる手（なければ null）
// エンジンの読み筋が合駒を取らない別の詰み（例：▲５一龍 △４一飛 に ▲４二金打）を選んでも、取って詰むなら無駄合い（v76）
export function captureMates(p2, to) {
  for (const m of p2.legalMoves()) {
    if (m.drop || m.to !== to) continue;
    const q = p2.clone();
    q.applyMove(m);
    if (q.inCheck() && !q.legalMoves().length) return m;
  }
  return null;
}

// 王手された受け方の手番の局面 pos で、受けが「取れば即詰みの合駒」しかないか（詰将棋ではこれで詰み）
export function onlyFutileDrops(pos) {
  if (!pos.inCheck()) return false;
  const ms = pos.legalMoves();
  if (!ms.length) return false;
  return ms.every((d) => {
    if (!d.drop) return false;
    const p2 = pos.clone();
    p2.applyMove(d);
    return !!captureMates(p2, d.to);
  });
}

// 正解手順（USI）の終わりの無駄合いを切る：受け方の受けが無駄合いだけになった手で手順を終える
export function trimFutileTail(pos, pv) {
  const p = pos.clone();
  const out = [];
  for (const u of pv || []) {
    if (out.length && onlyFutileDrops(p)) break;
    let m;
    try { m = usiToMove(u); } catch { break; }
    if (!p.isLegal(m)) break;
    out.push(u);
    p.applyMove(m);
  }
  return out;
}
