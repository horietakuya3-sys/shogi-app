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
  for (let i = 0; i + 1 < ms.length; i++, turn = 1 - turn) {
    if (turn !== attacker && ms[i].drop && !ms[i + 1].drop && ms[i + 1].to === ms[i].to) f++;
  }
  return f;
}
