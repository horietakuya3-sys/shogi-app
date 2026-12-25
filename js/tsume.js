// 詰将棋ソルバー（王手の連続だけで詰める・無駄合いは手数に数えない）
// エンジン（やねうら王）の詰み手数は、攻め方が王手でない手を指す読み筋や、無駄合いを含んだ手数になることがあるので、
// 詰将棋の判定にはこのソルバーを使う（v77）。
//
// 手数の数え方（Akitack の定義）
// ・攻め方は毎回王手をかける。受け方は詰みをいちばん長く逃れる手を指す
// ・合駒（駒を打つ合駒も、盤上の駒を動かす合駒も）をして、それを直後に取られ、手数がその2手しか伸びないものは無駄合い。
//   無駄合いの2手は手数に数えない
//   1) 合駒でない受け（玉が逃げる・王手の駒を取る）があるとき：その受けより2手以内しか長くならない合駒
//   2) 受けが合駒だけのとき：取れば詰む合駒。取ったあとの受けがまた無駄合いだけなら、それも詰みとみる（v81）
//      （▲１一龍 △１二角 ▲同龍 △同玉 のような、取っても詰まない合駒は無駄合いではない）
//   3) 王手をかけた駒がそのまま合駒を取るとき、その升へ最初から指す手が指せるなら無駄合い（▲８五香 △８四角 ▲同香）
// ・受け方の逆王手（王手をかけ返す手）には、攻め方は王手を外しながら王手をかけなければならない
import { usiToMove, moveToUsi, typeOf, colorOf, STEP, SLIDE, SENTE } from './shogi.js';

const HAND_TYPES = ['R', 'B', 'G', 'S', 'N', 'L', 'P'];

export const NO_MATE = 1e9;

export class TsumeSolver {
  constructor({ maxNodes = 3e6 } = {}) {
    this.tt = new Map(); // 攻め方の手番の局面 → { exact: 詰み手数, none: この手数までは詰まない }
    this.nodes = 0;
    this.maxNodes = maxNodes;
  }

  // 攻め方の王手になる合法手（{ m, q }。q は指したあとの局面）
  checks(p) {
    const me = p.turn;
    const ek = p.kingSq(1 - me);
    const res = [];
    if (ek < 0) return res;
    const mk = p.kingSq(me);
    const selfCheck = mk >= 0 && p.attacked(mk, 1 - me);
    for (const m of p.pseudoMoves(false)) {
      const q = p.clone();
      q.applyMove(m);
      if (!q.attacked(ek, me)) continue; // 王手でない
      const k2 = p.board[m.from] === p.board[mk] ? m.to : mk;
      if (mk >= 0 && q.attacked(k2, 1 - me)) continue; // 自玉が取られる
      res.push({ m, q });
    }
    // 打つ手：玉に利く升だけ
    for (const t of HAND_TYPES) {
      if (!p.hands[me][t]) continue;
      for (const to of dropCheckSquares(p, t, me, ek)) {
        const m = { from: null, to, drop: t };
        const q = p.clone();
        q.applyMove(m);
        if (selfCheck && q.attacked(mk, 1 - me)) continue;
        if (t === 'P' && q.isMate()) continue; // 打ち歩詰め
        res.push({ m, q });
      }
    }
    return res;
  }

  // 王手された受け方に、王手を外す手が1つでもあるか（詰みかどうかだけを速く調べる。玉の手から見る）
  hasEvasion(q) {
    const me = q.turn;
    const k = q.kingSq(me);
    if (k < 0) return true;
    const kp = q.board[k];
    const ms = q.pseudoMoves(false);
    ms.sort((a, b) => (q.board[b.from] === kp) - (q.board[a.from] === kp));
    for (const m of ms) {
      const c = q.clone();
      c.applyMove(m);
      if (!c.attacked(q.board[m.from] === kp ? m.to : k, 1 - me)) return true;
    }
    const blocks = blockSquares(q, k, me);
    if (!blocks.size) return false;
    for (const t of HAND_TYPES) {
      if (!q.hands[me][t]) continue;
      for (const to of blocks) {
        if (!canDrop(q, t, me, to)) continue;
        const c = q.clone();
        c.applyMove({ from: null, to, drop: t });
        if (c.attacked(k, 1 - me)) continue;
        if (t === 'P') { const ok2 = c.kingSq(1 - me); if (ok2 >= 0 && c.attacked(ok2, me) && c.isMate()) continue; }
        return true;
      }
    }
    return false;
  }

  // 王手された受け方の合法手（{ m, c }）。打つ手は王手をさえぎる升だけ。玉の手・取る手・合駒の順
  evasions(q) {
    const me = q.turn;
    const k = q.kingSq(me);
    const kp = q.board[k];
    const res = [];
    for (const m of q.pseudoMoves(false)) {
      const c = q.clone();
      c.applyMove(m);
      const isKing = q.board[m.from] === kp;
      if (c.attacked(isKing ? m.to : k, 1 - me)) continue;
      res.push({ m, c, o: isKing ? 0 : q.board[m.to] ? 1 : 2 });
    }
    const blocks = blockSquares(q, k, me);
    if (blocks.size) {
      for (const t of HAND_TYPES) {
        if (!q.hands[me][t]) continue;
        for (const to of blocks) {
          if (!canDrop(q, t, me, to)) continue;
          const m = { from: null, to, drop: t };
          const c = q.clone();
          c.applyMove(m);
          if (c.attacked(k, 1 - me)) continue;
          if (t === 'P') { const ok2 = c.kingSq(1 - me); if (ok2 >= 0 && c.attacked(ok2, me) && c.isMate()) continue; }
          res.push({ m, c, o: 3 });
        }
      }
    }
    res.sort((x, y) => x.o - y.o);
    return res;
  }

  // 攻め方の手番：d 手以内（攻め方の手を含む）で詰む最短手数。詰まなければ NO_MATE
  attack(p, d) {
    if (d < 1) return NO_MATE;
    if (++this.nodes > this.maxNodes) throw new Error('tsume: node limit');
    const key = p.toSfen(false);
    const e = this.tt.get(key);
    if (e) {
      if (e.exact != null) return e.exact <= d ? e.exact : NO_MATE;
      if (e.none >= d) return NO_MATE;
    }
    const cs = this.checks(p);
    let best = NO_MATE;
    // 浅い手数から順に探す（短い詰みを先に見つけて、深い読みを打ち切るため）
    for (let lim = 1; lim <= d && best === NO_MATE; lim += 2) {
      for (const { m, q } of cs) {
        const r = this.defendValue(q, lim - 1, p, m);
        if (r + 1 <= lim && r + 1 < best) best = r + 1;
        if (best === 1) break;
      }
    }
    if (best !== NO_MATE) this.tt.set(key, { exact: best });
    else this.tt.set(key, { none: Math.max(d, e && e.none ? e.none : 0) });
    return best;
  }

  defendValue(q, d, prevPos, prevMove) {
    const r = this.defend(q, d, prevPos, prevMove);
    return r.value;
  }

  // 受け方の手番（王手されている）：無駄合いを除いて数えた、詰みまでの手数（受け方の手を含む）がいちばん長い受け
  // 返り値 { value, move, futile, list }。value が NO_MATE なら d 手以内には詰まない（逃れ）
  defend(q, d, prevPos, prevMove) {
    if (d < 2) return { value: this.hasEvasion(q) && !this.onlyFutile(q) ? NO_MATE : 0, move: null, list: [] };
    const ms = this.evasions(q);
    if (!ms.length) return { value: 0, move: null, list: [] };
    const list = [];
    for (const { m, c } of ms) {
      const block = isBlock(q, m);
      let a = this.attack(c, d - 1);
      // 無駄合いは2手数えないので、合駒のあとは2手多く読む。無駄合いになるのは直後に取るときだけなので、取る手だけを読む
      if (a === NO_MATE && block) a = this.captureAttack(c, m.to, d + 1);
      if (a === NO_MATE) return { value: NO_MATE, move: m, list: [] };
      list.push({ m, c, block, v: 1 + a });
    }
    const real = list.filter((x) => !x.block);
    const realMax = real.length ? Math.max(...real.map((x) => x.v)) : null;
    for (const x of list) {
      x.eff = x.v;
      x.futile = false;
      if (!x.block) continue;
      if (realMax == null) {
        // 受けが合駒だけ：取れば詰む合駒だけが無駄合い
        if (x.v === 2 && this.captureMates(x.c, x.m.to)) { x.futile = true; x.eff = 0; }
        continue;
      }
      if (!this.captureIsShortest(x.c, x.m.to, x.v - 1, q, x.m)) continue;
      if (x.v <= realMax + 2) { x.futile = true; x.eff = x.v - 2; continue; }
      // 王手をかけた駒がそのまま合駒を取り、その升へ最初から指せたなら無駄合い
      // （その読みの中では、読みが膨らまないよう、この判定はしない）
      if (prevPos && prevMove && !this.inDirect && this.directPossible(prevPos, prevMove, x.m.to, x.c, x.v - 2)) { x.futile = true; x.eff = x.v - 2; }
    }
    // いちばん長く逃れる受け。同じ手数なら合駒でない手、無駄合いでない手を選ぶ
    list.sort((a, b) => b.eff - a.eff || (a.futile ? 1 : 0) - (b.futile ? 1 : 0) || (a.block ? 1 : 0) - (b.block ? 1 : 0));
    const best = list[0];
    if (best.futile && best.eff <= 0) return { value: 0, move: null, list }; // 無駄合いしか受けがない：詰み
    if (best.eff > d) return { value: NO_MATE, move: best.m, list };
    return { value: best.eff, move: best.m, futile: best.futile, list };
  }

  // 合駒 to を取る王手から、d 手以内で詰む最短手数。詰まなければ NO_MATE
  captureAttack(c, to, d) {
    let best = NO_MATE;
    for (const { m, q: r } of this.checks(c)) {
      if (m.drop || m.to !== to) continue;
      const v = this.defendValue(r, d - 1, c, m);
      if (v + 1 <= d && v + 1 < best) best = v + 1;
    }
    return best;
  }

  // 合駒 to を取って詰みにできるか。取ったあとの受けがまた無駄合いだけのときも詰み（▲１一龍 △２一角 ▲同龍 △３一金 ▲同龍）
  captureMates(c, to) {
    for (const { m, q: r } of this.checks(c)) {
      if (m.drop || m.to !== to) continue;
      if (!this.hasEvasion(r) || this.onlyFutile(r)) return true;
    }
    return false;
  }

  // 受けが、取れば詰む合駒だけか（＝詰みとみる）。合駒でない受けや、取っても詰まない合駒が1つでもあれば false
  onlyFutile(q) {
    const ms = this.evasions(q);
    return ms.every(({ m }) => isBlock(q, m)) && ms.every(({ m, c }) => this.captureMates(c, m.to));
  }

  // 合駒を取る王手で、最短の詰み（a 手）になるか
  captureIsShortest(c, to, a, q, blockMove) {
    for (const { m, q: r } of this.checks(c)) {
      if (m.drop || m.to !== to) continue;
      const v = this.defendValue(r, a - 1, c, m);
      if (v + 1 <= a) return true;
    }
    return false;
  }

  // 王手をかけた駒（prevMove）が、合駒の升 to へ最初から指して、同じ手数以内で詰ませられたか（無駄合い請求）
  // 最初からその升へ指すと詰まない（または長くなる）なら、その合駒には意味があるので無駄合いではない
  directPossible(prevPos, prevMove, to, c, eff) {
    // 合駒を取るのが王手をかけた駒であること
    const capByChecker = this.checks(c).some(({ m }) => !m.drop && m.from === prevMove.to && m.to === to);
    if (!capByChecker) return false;
    for (const { m, q } of this.checks(prevPos)) {
      const same = prevMove.drop ? m.drop === prevMove.drop : (!m.drop && m.from === prevMove.from);
      if (!same || m.to !== to) continue;
      this.inDirect = (this.inDirect || 0) + 1;
      let v;
      try { v = this.defendValue(q, eff, prevPos, m); } finally { this.inDirect--; }
      if (v <= eff) return true;
    }
    return false;
  }

  // 正解手順（USI）。攻め方の手は最短の詰み、受け方はいちばん長い受け
  // 返り値 { length, pv }。length は無駄合いを除いた手数、詰まなければ null
  solve(pos, maxLen) {
    const n = this.attack(pos, maxLen);
    if (n === NO_MATE) return null;
    return { length: n, pv: this.line(pos, n) };
  }

  line(pos, n) {
    const pv = [];
    let p = pos.clone();
    let left = n;
    for (let guard = 0; guard < 60 && left > 0; guard++) {
      // 攻め方：left 手で詰む王手
      let pick = null;
      for (const { m, q } of this.checks(p)) {
        const r = this.defend(q, Math.max(left - 1, 2), p, m); // 2手以上読まないと「無駄合いしかない」を詰みと見なせない
        if (r.value !== NO_MATE && r.value + 1 <= left) { pick = { m, q, r }; break; }
      }
      if (!pick) break;
      pv.push(moveToUsi(pick.m));
      if (pick.r.value === 0) break;
      pv.push(moveToUsi(pick.r.move) + (pick.r.futile ? '!' : '')); // ! は無駄合い（2手数えない）
      const nq = pick.q.clone();
      nq.applyMove(pick.r.move);
      // 無駄合いは2手数えないので、取る手を含めて2手多く残る
      left = pick.r.value - 1 + (pick.r.futile ? 2 : 0);
      p = nq;
    }
    return pv;
  }

  // 攻め方が指した手のあと（受け方の手番）の、受け方の応手を決める
  // 返り値 { value, move, futile }。value 0 は詰み、NO_MATE は逃れ（maxLeft 手以内に詰まない）
  reply(q, maxLeft, prevPos, prevMove) {
    return this.defend(q, maxLeft, prevPos, prevMove);
  }
}

// 王手されている受け方の手 m が合駒か（駒を打つ、または玉以外の駒を空いた升へ動かして王手をさえぎる）
export function isBlock(q, m) {
  if (m.drop) return true;
  const pc = q.board[m.from];
  if (!pc || typeOf(pc) === 'K') return false;
  return !q.board[m.to];
}

// 正解手順の印（! = 無駄合い）を外した USI
export const plainUsi = (u) => u.replace('!', '');

// type の駒（color 側）が from にいるとき、to に利くか
function pieceHits(board, type, color, from, to) {
  const dir = color === SENTE ? 1 : -1;
  const fr = Math.floor(from / 9), fc = from % 9, tr = Math.floor(to / 9), tc = to % 9;
  const dr = (tr - fr) * dir, dc = tc - fc;
  const steps = STEP[type];
  if (steps) for (const [a, b] of steps) if (a === dr && b === dc) return true;
  const slides = SLIDE[type];
  if (slides) for (const [a, b] of slides) {
    let k = 0;
    if (a !== 0) { if (dr % a !== 0) continue; k = dr / a; } else if (dr !== 0) continue;
    if (b !== 0) { if (dc % b !== 0) continue; const k2 = dc / b; if (a !== 0 && k2 !== k) continue; k = k2; } else if (dc !== 0) continue;
    if (k <= 0) continue;
    let clear = true;
    for (let s = 1; s < k; s++) if (board[(fr + a * s * dir) * 9 + fc + b * s]) { clear = false; break; }
    if (clear) return true;
  }
  return false;
}

// 玉 k（color 側）に遠くから王手している駒とのあいだの空き升（合駒を打てる升）
function blockSquares(q, k, color) {
  const out = new Set();
  if (k < 0) return out;
  const kr = Math.floor(k / 9), kc = k % 9;
  for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
    if (!dr && !dc) continue;
    const path = [];
    let r = kr + dr, c = kc + dc;
    while (r >= 0 && r <= 8 && c >= 0 && c <= 8) {
      const pc = q.board[r * 9 + c];
      if (pc) {
        if (path.length && colorOf(pc) !== color && pieceHits(q.board, typeOf(pc), 1 - color, r * 9 + c, k)) for (const x of path) out.add(x);
        break;
      }
      path.push(r * 9 + c);
      r += dr; c += dc;
    }
  }
  return out;
}

// type の駒を to に打てるか（行き所のない駒・二歩）
function canDrop(p, type, color, to) {
  const row = Math.floor(to / 9);
  const r = color === SENTE ? row : 8 - row;
  if ((type === 'P' || type === 'L') && r === 0) return false;
  if (type === 'N' && r <= 1) return false;
  if (type === 'P') {
    const pawn = color === SENTE ? 'P' : 'p';
    for (let rr = 0; rr < 9; rr++) if (p.board[rr * 9 + (to % 9)] === pawn) return false;
  }
  return true;
}

// type の駒を打って玉 ek に王手になる空き升
function dropCheckSquares(p, type, color, ek) {
  const out = [];
  const dir = color === SENTE ? 1 : -1;
  const kr = Math.floor(ek / 9), kc = ek % 9;
  const steps = STEP[type];
  if (steps) for (const [a, b] of steps) {
    const r = kr - a * dir, c = kc - b;
    if (r < 0 || r > 8 || c < 0 || c > 8) continue;
    const to = r * 9 + c;
    if (!p.board[to] && canDrop(p, type, color, to)) out.push(to);
  }
  const slides = SLIDE[type];
  if (slides) for (const [a, b] of slides) {
    let r = kr - a * dir, c = kc - b;
    while (r >= 0 && r <= 8 && c >= 0 && c <= 8) {
      const to = r * 9 + c;
      if (p.board[to]) break;
      if (canDrop(p, type, color, to) && !out.includes(to)) out.push(to);
      r -= a * dir; c -= b;
    }
  }
  return out;
}
