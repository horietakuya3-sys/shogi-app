// 詰将棋ソルバーを画面の処理と別に動かす Worker（長く読んでも画面が固まらないように）
// 受け取る: { id, sfen（攻め方が指したあと、受け方の手番）, prevSfen, prevMove（USI）, maxLeft, cap }
// 返す: { id, value, move（USI）, futile } / { id, limit: true }（読みの上限に達した）
import { Position, usiToMove, moveToUsi } from './shogi.js';
import { TsumeSolver, NO_MATE } from './tsume.js';

let solver = null;
let base = null;
self.onmessage = (ev) => {
  const { id, problem, sfen, prevSfen, prevMove, maxLeft, cap } = ev.data;
  // 問題が変わったら読んだ結果（置換表）を捨てる
  if (!solver || base !== problem) { solver = new TsumeSolver({ maxNodes: cap }); base = problem; }
  solver.nodes = 0;
  solver.maxNodes = cap;
  try {
    const q = new Position(sfen);
    const r = solver.defend(q, maxLeft, new Position(prevSfen), usiToMove(prevMove));
    self.postMessage({ id, value: r.value === NO_MATE ? null : r.value, move: r.move ? moveToUsi(r.move) : null, futile: !!r.futile });
  } catch (e) {
    self.postMessage({ id, limit: true, error: String(e.message || e) });
  }
};
