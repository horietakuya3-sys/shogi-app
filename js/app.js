import {
  Position, STARTPOS, SENTE, GOTE, HAND_ORDER, PIECE_CHAR, colorOf, typeOf,
  moveToUsi, usiToMove, moveToJa, sameMove, KAN,
} from './shogi.js';
import { pvFutile, capturesDrop } from './mate.js';
import { plainUsi } from './tsume.js';
import { parseGameText, toKif, decodeBytes } from './kif.js';
import { Engine } from './engine.js';
import { AiPlayer, LEVELS, STRATEGIES, CASTLES, castleFits } from './ai.js';
import { loadBook, bookReady } from './book.js';
import { studyLines, studyPoints, gamePoints, lineTags, STUDY_TAGS, tagName, anyJosekiMoves, SUB_RULES, josekiChapters, myLines, saveMyLines, MY_CUT, MY_AI_MIN } from './joseki.js';
import { analyzeGame, judgeMoves, summarize, scoreForGraph, senteWinRate, DEPTHS } from './review.js';
import { playPieceSound, playBeep, unlockAudio } from './sound.js';
import { speechSupported, speakMove, speakClock, speakEnd, speakInterrupt, setVoice, loadVoice, VOICES } from './speech.js';
import {
  getAllGames, getGame, putGame, deleteGame, getAllProblems, putProblem, deleteProblem,
  buildRecord, buildProblems, sideEvals, NEXT_MIN_CP, aggregate, pct, STRATEGY_NAMES, detectStrategy,
} from './records.js';
import { value as lineValue } from './ai.js';
import { computeRatings, rankOf, nextRank, isRated, timeClass, TIME_CLASSES, AI_RATING, PROVISIONAL_GAMES } from './rating.js';

self.__shogiLoaded = true;
const $ = (id) => document.getElementById(id);
const STORE_KEY = 'shogi-app:v1';
const REVIEW_KEY = 'shogi-app:review';
const PLAYCFG_KEY = 'shogi-app:playcfg';
const MAX_PLY = 400;

// ---- 状態 ----
const state = {
  game: { startSfen: STARTPOS, moves: [], header: {}, result: '', summary: '' }, // 本譜
  branch: null, // { base: 本譜の何手目から分岐したか, moves: [] }
  cursor: 0, // 表示中の手数
  flipped: false,
  analyze: false, // 起動時は解析しない（解析ボタンで始める）
  multipv: 3,
  reviewDepth: 'normal',
  sound: true,
  clockSound: true,
  speech: false,
  speechStyle: 'kana',
  voice: 'metan', // 読み上げの声: 'metan'（VOICEVOX:四国めたん）、'tsumugi'（VOICEVOX:春日部つむぎ）、'device'（端末の音声）
  selected: null, // { from } or { drop }
  candidates: [],
  engineReady: false,
  mode: 'study', // study / play
  play: null,
  review: { key: '', results: [], marks: [], running: false, token: 0, done: 0 },
};

const engine = new Engine();

// ---- 手順の扱い ----
function line() {
  const g = state.game;
  if (!state.branch) return g.moves;
  return g.moves.slice(0, state.branch.base).concat(state.branch.moves);
}
let posCache = { key: '', list: [] };
function positions() {
  const ln = line();
  const key = state.game.startSfen + '|' + ln.map((m) => moveToUsi(m.move)).join(' ');
  if (posCache.key === key) return posCache.list;
  const list = [new Position(state.game.startSfen)];
  for (const m of ln) {
    const p = list[list.length - 1].clone();
    p.applyMove(m.move);
    list.push(p);
  }
  posCache = { key, list };
  return list;
}
function mainPositions() {
  const list = [new Position(state.game.startSfen)];
  for (const m of state.game.moves) { const p = list[list.length - 1].clone(); p.applyMove(m.move); list.push(p); }
  return list;
}
const curPos = () => positions()[state.cursor];
const prevMove = () => (state.cursor > 0 ? line()[state.cursor - 1].move : null);
const gameKey = () => state.game.startSfen + '|' + state.game.moves.map((m) => moveToUsi(m.move)).join(' ');
const onMainline = () => !state.branch || state.cursor <= state.branch.base;
// 復習の対象にする側（自分の指し手）。null なら両方
const mySide = () => (state.game.meta && state.game.meta.mySide != null ? state.game.meta.mySide : null);
const isMine = (side) => mySide() == null || side === mySide();
const AI_NAME = /(ぴよ|AI|Lv|レベル|ＣＰＵ|CPU|コンピュータ|やねうら|水匠|elmo|ponanza|bonanza|技巧|dlshogi)/i;
function guessMySide(h = {}) {
  const s = h['先手'] || h['下手'] || '', g = h['後手'] || h['上手'] || '';
  const me = /^(あなた|自分|わたし|私|you)$/i;
  if (me.test(s.trim())) return 0;
  if (me.test(g.trim())) return 1;
  if (AI_NAME.test(g) && !AI_NAME.test(s)) return 0;
  if (AI_NAME.test(s) && !AI_NAME.test(g)) return 1;
  return null;
}

function sound() { if (state.sound) { try { playPieceSound(); } catch { /* 無視 */ } } }
function beep(high) { try { playBeep(high); } catch { /* 無視 */ } }
// 指し手の読み上げ（pos は指す前の局面）。対局中だけ読む
function announce(pos, mv, prevTo) {
  if (!state.speech || state.mode !== 'play') return;
  try {
    speakMove(pos, mv, prevTo, state.speechStyle === 'kanji' ? 'kanji' : 'kana');
  } catch { /* 無視 */ }
}

function playMove(mv) {
  if (state.mode === 'play') { playTurnMove(mv); return; }
  if (state.mode === 'practice' && !exploring()) { answerPractice(mv); return; }
  sound();

  const ln = line();
  const next = ln[state.cursor];
  if (next && sameMove(next.move, mv)) { // 次の手と同じなら進むだけ
    state.cursor++;
  } else if (!state.branch && state.cursor === state.game.moves.length && !state.game.result) {
    // 本譜の最後で指したら本譜に追加
    state.game.moves.push({ move: mv, comment: '' });
    state.cursor++;
  } else if (state.branch && state.cursor >= state.branch.base) {
    const k = state.cursor - state.branch.base;
    state.branch.moves = state.branch.moves.slice(0, k).concat([{ move: mv, comment: '' }]);
    state.cursor++;
  } else {
    state.branch = { base: state.cursor, moves: [{ move: mv, comment: '' }] };
    state.cursor++;
  }
  state.selected = null;
  update();
}

function goTo(n) {
  if (state.mode === 'play' || (state.mode === 'practice' && !exploring())) return;
  state.review.manualAt = Date.now(); // 局後解析中に自分で動かしたら、しばらく盤を解析に合わせない
  const max = line().length;
  state.cursor = Math.max(0, Math.min(max, n));
  state.selected = null;
  update();
}

function backToMainline() {
  if (!state.branch) return;
  state.cursor = Math.min(state.branch.base, state.game.moves.length);
  state.branch = null;
  update();
}

function loadGame(g, { silent = false } = {}) {
  state.game = {
    startSfen: g.startSfen, moves: g.moves, header: g.header || {}, result: g.result || '', summary: g.summary || '',
    meta: { mySide: guessMySide(g.header) },
  };
  state.branch = null;
  state.cursor = 0;
  state.selected = null;
  loadReviewFor();
  update();
  if (!silent) toast(`${g.moves.length}手の棋譜を読み込みました`);
}

// ---- 描画 ----
const boardEl = $('board');
const cells = [];
function buildBoard() {
  boardEl.innerHTML = '';
  for (let i = 0; i < 81; i++) {
    const d = document.createElement('div');
    d.className = 'cell';
    d.addEventListener('click', () => onCellTap(displayToIdx(i)));
    boardEl.appendChild(d);
    cells.push(d);
  }
}
const displayToIdx = (i) => (state.flipped ? 80 - i : i);
const idxToDisplay = (i) => (state.flipped ? 80 - i : i);

function pieceEl(pc, color) {
  const t = typeOf(pc);
  const d = document.createElement('div');
  const flipVisual = state.flipped ? color === SENTE : color === GOTE;
  d.className = 'piece' + (flipVisual ? ' gote' : '') + (t.startsWith('+') ? ' promoted' : '');
  d.textContent = PIECE_CHAR[t];
  return d;
}

function renderLabels() {
  const files = [9, 8, 7, 6, 5, 4, 3, 2, 1];
  const ranks = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  if (state.flipped) { files.reverse(); ranks.reverse(); }
  $('filesLabel').innerHTML = files.map((f) => `<div>${f}</div>`).join('');
  $('ranksLabel').innerHTML = ranks.map((r) => `<div>${KAN[r]}</div>`).join('');
}

function legalTargets() {
  const sel = state.selected;
  if (!sel) return [];
  const ms = curPos().legalMoves();
  return ms.filter((m) => (sel.drop ? m.drop === sel.drop : m.from === sel.from)).map((m) => m.to);
}

function renderBoard() {
  const pos = curPos();
  const last = prevMove();
  const dests = new Set(legalTargets());
  for (let d = 0; d < 81; d++) {
    const idx = displayToIdx(d);
    const el = cells[d];
    el.innerHTML = '';
    let cls = 'cell';
    if (last && last.to === idx) cls += ' last';
    else if (last && last.from === idx) cls += ' lastfrom';
    if (state.selected && state.selected.from === idx) cls += ' sel';
    if (dests.has(idx)) cls += ' dest' + (pos.board[idx] ? ' occupied' : '');
    el.className = cls;
    const pc = pos.board[idx];
    if (pc) el.appendChild(pieceEl(pc, colorOf(pc)));
  }
  renderHand($('handBottom'), state.flipped ? GOTE : SENTE);
  renderHand($('handTop'), state.flipped ? SENTE : GOTE);
}

function playerName(color) {
  if (state.play) return state.play.players[color].label;
  const h = state.game.header || {};
  return (color === SENTE ? h['先手'] || h['下手'] : h['後手'] || h['上手']) || '';
}

function renderHand(el, color) {
  const pos = curPos();
  el.innerHTML = '';
  const lab = document.createElement('span');
  lab.className = 'label';
  lab.textContent = (color === SENTE ? '☗' : '☖') + (pos.turn === color && !state.play ? '手番' : '');
  el.appendChild(lab);
  const nm = playerName(color);
  if (nm) {
    const n = document.createElement('span');
    n.className = 'pname';
    n.textContent = nm;
    el.appendChild(n);
  }
  for (const k of HAND_ORDER) {
    const n = pos.hands[color][k];
    if (!n) continue;
    const hp = document.createElement('div');
    hp.className = 'hp' + (state.selected && state.selected.drop === k && pos.turn === color ? ' sel' : '');
    const pe = pieceEl(k, color);
    pe.classList.remove('gote');
    hp.appendChild(pe);
    if (n > 1) {
      const c = document.createElement('span');
      c.className = 'cnt';
      c.textContent = n;
      hp.appendChild(c);
    }
    hp.addEventListener('click', () => onHandTap(color, k));
    el.appendChild(hp);
  }
  if (state.play && state.play.clock.enabled) {
    const c = document.createElement('span');
    c.className = 'clock';
    c.id = `clock${color}`;
    el.appendChild(c);
  }
}

function renderArrows() {
  const svg = $('arrows');
  const best = state.candidates[0];
  if (aiThinkingTurn() || !state.analyze || !best || !best.pv || !best.pv[0]) { svg.innerHTML = ''; return; }
  const mv = usiToMove(best.pv[0]);
  const center = (idx) => {
    const d = idxToDisplay(idx);
    return [(d % 9) + 0.5, Math.floor(d / 9) + 0.5];
  };
  const [x2, y2] = center(mv.to);
  let body;
  if (mv.drop) {
    body = `<circle cx="${x2}" cy="${y2}" r="0.42" fill="none" stroke="rgba(30,110,220,0.8)" stroke-width="0.08"/>`;
  } else {
    const [x1, y1] = center(mv.from);
    const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy);
    const ux = dx / len, uy = dy / len;
    const ex = x2 - ux * 0.3, ey = y2 - uy * 0.3;
    const hx = x2 - ux * 0.05, hy = y2 - uy * 0.05;
    const px = -uy * 0.18, py = ux * 0.18;
    body = `<line x1="${x1}" y1="${y1}" x2="${ex}" y2="${ey}" stroke="rgba(30,110,220,0.75)" stroke-width="0.14" stroke-linecap="round"/>`
      + `<polygon points="${hx},${hy} ${ex + px},${ey + py} ${ex - px},${ey - py}" fill="rgba(30,110,220,0.85)"/>`;
  }
  svg.innerHTML = body;
}

function markAt(n) {
  if (!onMainline() || state.review.key !== gameKey()) return null;
  return state.review.marks[n] || null;
}

function renderControls() {
  const ln = line();
  const n = state.cursor;
  let txt = n === 0 ? '開始局面' : `${n}手目`;
  if (n > 0) {
    const p = positions()[n - 1];
    const pm = n > 1 ? ln[n - 2].move.to : null;
    txt += ' ' + moveToJa(p, ln[n - 1].move, pm);
  }
  $('plyInfo').textContent = txt;
  $('branchBar').classList.toggle('hidden', !state.branch || state.mode === 'play');
  const cm = n > 0 ? ln[n - 1].comment : '';
  $('comment').textContent = cm || '';
  $('comment').classList.toggle('hidden', !cm);
  const playing = state.mode === 'play' || (state.mode === 'practice' && !exploring());
  for (const id of ['btnFirst', 'btnPrev', 'btnNext', 'btnLast']) $(id).disabled = playing;
}

function renderMoveList() {
  const el = $('moveList');
  const ln = line();
  const ps = positions();
  el.innerHTML = '';
  ln.forEach((m, i) => {
    const s = document.createElement('span');
    const inBranch = state.branch && i >= state.branch.base;
    let mk = !inBranch && state.review.key === gameKey() ? state.review.marks[i + 1] : null;
    if (mk && !isMine(mk.side)) mk = null;
    s.className = 'm' + (i + 1 === state.cursor ? ' cur' : '') + (inBranch ? ' branch' : '')
      + (mk && mk.kind === '悪手' ? ' bad' : mk && mk.kind === '疑問手' ? ' dub' : '');
    s.textContent = `${i + 1} ${moveToJa(ps[i], m.move, i > 0 ? ln[i - 1].move.to : null)}`;
    s.addEventListener('click', () => goTo(i + 1));
    el.appendChild(s);
  });
  if (!state.branch && state.game.result) {
    const r = document.createElement('span');
    r.className = 'res';
    r.textContent = state.game.summary || state.game.result;
    el.appendChild(r);
  }
  // 棋譜の枠の中だけをスクロールする（画面全体は動かさない）
  const cur = el.querySelector('.cur');
  if (cur) {
    const top = cur.offsetTop;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + cur.offsetHeight > el.scrollTop + el.clientHeight) el.scrollTop = top + cur.offsetHeight - el.clientHeight;
  }
}

// 評価値（先手から見た値）
function senteScore(info, turn) {
  const sign = turn === SENTE ? 1 : -1;
  if (info.mate != null) return { mate: info.mate * sign };
  return { cp: (info.cp || 0) * sign };
}
function fmtScore(s) {
  if (!s) return '—';
  if (s.mate != null) {
    const n = Math.abs(s.mate);
    const who = s.mate > 0 ? '▲' : '△';
    if (s.terminal) return `${who}勝ち`;
    return `${who}詰${n >= 999 ? '' : n + '手'}`;
  }
  return (s.cp > 0 ? '+' : '') + s.cp;
}

function pvToJa(pos, pv, prevTo, max = 8) {
  const p = pos.clone();
  const out = [];
  for (const u of pv.slice(0, max)) {
    let mv;
    try { mv = usiToMove(u); } catch { break; }
    if (!mv.drop && !p.board[mv.from]) break;
    out.push(moveToJa(p, mv, prevTo));
    p.applyMove(mv);
    prevTo = mv.to;
  }
  return out;
}

function setEval(s, depth) {
  if (!s) {
    $('evalValue').textContent = '—';
    $('evalSub').textContent = '';
    $('evalFill').style.width = '50%';
    return;
  }
  $('evalValue').textContent = fmtScore(s);
  const wr = senteWinRate(s);
  $('evalSub').textContent = `先手勝率${Math.round(wr * 100)}%` + (depth ? ` ・ 深さ${depth}` : '');
  $('evalFill').style.width = `${wr * 100}%`;
}

function renderCandidates(lines, status) {
  const el = $('candidates');
  const pos = curPos();
  if (status) {
    el.innerHTML = `<div class="cand-empty">${status}</div>`;
    setEval(null);
    return;
  }
  el.innerHTML = '';
  const prevTo = prevMove() ? prevMove().to : null;
  lines.forEach((ln, i) => {
    if (!ln || !ln.pv || !ln.pv.length) return;
    const ja = pvToJa(pos, ln.pv, prevTo);
    if (!ja.length) return;
    const s = senteScore(ln, pos.turn);
    const row = document.createElement('div');
    row.className = 'cand' + (i === 0 ? ' first' : '');
    row.innerHTML = '<span class="no"></span><span class="mv"></span><span class="sc"></span><span class="pv"></span>';
    row.querySelector('.no').textContent = i + 1;
    row.querySelector('.mv').textContent = ja[0];
    row.querySelector('.sc').textContent = fmtScore(s);
    row.querySelector('.pv').textContent = ja.slice(1).join(' ');
    row.addEventListener('click', () => {
      const mv = usiToMove(ln.pv[0]);
      if (curPos().isLegal(mv)) playMove(mv);
    });
    el.appendChild(row);
  });
  if (lines[0]) setEval(senteScore(lines[0], pos.turn), lines[0].depth);
}

// ---- 検討モードの解析 ----
let throttle = 0;
// 対局中にAIが考えている手番か（そのあいだエンジンには触らない）
function aiThinkingTurn() {
  const p = state.play;
  return state.mode === 'play' && p && !p.over && p.players[curPos().turn].type === 'ai';
}

function requestAnalysis() {
  if (!state.engineReady) return;
  if (state.mode === 'practice' && !exploring()) return; // 復習中は答えが見えないようにエンジンを止めておく（定跡の勉強で検討しているときは解析する）
  if (aiThinkingTurn()) {
    state.candidates = [];
    renderArrows();
    renderCandidates([], state.analyze ? 'AIが考えています…' : '解析はオフです（解析ボタンでオン）');
    return;
  }
  if (state.review.running) {
    // 局後解析の結果のうち、いま盤に出ている局面のものを候補手の欄に出す
    const res = !state.branch && state.review.results[state.cursor];
    if (res && res.pv && res.pv.length) {
      const turn = curPos().turn;
      const mover = (sc) => (sc.mate != null ? { mate: turn === SENTE ? sc.mate : -sc.mate } : { cp: turn === SENTE ? sc.cp : -sc.cp });
      const ls = [{ pv: res.pv, ...mover(res.score) }];
      if (res.second && res.score2) ls.push({ pv: [res.second], ...mover(res.score2) });
      state.candidates = ls;
      renderArrows();
      renderCandidates(ls);
    } else {
      state.candidates = [];
      renderArrows();
      renderCandidates([], '局後解析中です…（この局面はこれから解析します）');
    }
    return;
  }
  if (!state.analyze) { engine.stop(); state.candidates = []; renderArrows(); renderCandidates([], '解析はオフです（解析ボタンでオン）'); return; }
  const pos = curPos();
  if (!pos.legalMoves().length) {
    engine.stop();
    state.candidates = [];
    renderArrows();
    renderCandidates([], pos.inCheck() ? '詰んでいます' : '指せる手がありません');
    return;
  }
  state.candidates = [];
  renderArrows();
  renderCandidates([], '考えています…');
  const sfen = pos.toSfen();
  engine.search({
    sfen,
    multipv: state.multipv,
    go: 'go infinite',
    onUpdate: (lines) => {
      if (aiThinkingTurn() || curPos().toSfen() !== sfen) return;
      state.candidates = lines;
      const now = performance.now();
      if (now - throttle < 250) return;
      throttle = now;
      renderCandidates(lines);
      renderArrows();
    },
  });
}

// ---- 対局 ----
function loadPlayCfg() {
  try { return JSON.parse(localStorage.getItem(PLAYCFG_KEY)) || null; } catch { return null; }
}

// 対局の設定。行は「対局者1」「対局者2」で、どちらが先手かは上の先手・後手・ランダムのボタンで決める
// turnPick: '0' 対局者1が先手、'1' 対局者1が後手、'rand' 対局を始めたときにランダムで決める
let turnPick = '0';
function setupPlaySheet() {
  const saved = loadPlayCfg();
  const def = { type: 'human', level: 5, strategy: 'auto', castle: 'auto' };
  let pl = [def, { ...def, type: 'ai' }];
  turnPick = '0';
  if (saved && saved.pl) { pl = saved.pl; turnPick = saved.turn || (saved.p1First === false ? '1' : '0'); }
  else if (saved && saved.players) pl = saved.players; // 前の版の形（先手・後手の順）
  document.querySelectorAll('.side-cfg').forEach((row) => {
    const p = pl[Number(row.dataset.player)] || def;
    const lv = row.querySelector('.p-level');
    const st = row.querySelector('.p-strategy');
    const ty = row.querySelector('.p-type');
    const ca = row.querySelector('.p-castle');
    lv.innerHTML = LEVELS.slice(1).map((l, i) => `<option value="${i + 1}">${l.name}（R${AI_RATING[i + 1]}・${rankOf(AI_RATING[i + 1])}くらい）</option>`).join('');
    st.innerHTML = Object.entries(STRATEGIES).map(([k, v]) => `<option value="${k}">${v.base ? '　' : ''}${v.name}${v.note ? '（相手次第）' : ''}</option>`).join('');
    ca.innerHTML = Object.entries(CASTLES).filter(([, v]) => !v.hidden)
      .map(([k, v]) => `<option value="${k}">${k === 'auto' ? '囲い: ' : ''}${v.name}${v.side ? (v.side === 'right' ? '（振り飛車）' : '（居飛車）') : ''}</option>`).join('');
    ty.value = p.type;
    lv.value = String(p.level);
    st.value = STRATEGIES[p.strategy] ? p.strategy : 'auto';
    ca.value = CASTLES[p.castle] ? p.castle : 'auto';
    const sync = () => {
      const ai = ty.value === 'ai';
      lv.disabled = !ai; st.disabled = !ai; ca.disabled = !ai;
      // 戦法に合わない囲いは選べないようにする
      for (const o of ca.options) o.disabled = o.value !== 'auto' && !castleFits(st.value, o.value);
      if (ca.selectedOptions[0] && ca.selectedOptions[0].disabled) ca.value = 'auto';
    };
    ty.onchange = sync;
    st.onchange = sync;
    sync();
  });
  $('selMain').value = String((saved && saved.main) ?? 600);
  $('selByo').value = String((saved && saved.byo) ?? 30);
  markTurnPick();
  document.querySelectorAll('.turn-pick [data-turn]').forEach((b) => {
    b.onclick = () => { turnPick = b.dataset.turn; markTurnPick(); };
  });
}

function markTurnPick() {
  document.querySelectorAll('.turn-pick [data-turn]').forEach((b) => b.classList.toggle('on', b.dataset.turn === turnPick));
  $('furiResult').textContent = turnPick === 'rand' ? '対局を始めたときに、どちらが先手かをランダムで決めます' : '';
}

function readPlaySheet() {
  const pl = [];
  document.querySelectorAll('.side-cfg').forEach((row) => {
    pl[Number(row.dataset.player)] = {
      type: row.querySelector('.p-type').value,
      level: Number(row.querySelector('.p-level').value),
      strategy: row.querySelector('.p-strategy').value,
      castle: row.querySelector('.p-castle').value,
    };
  });
  const p1First = turnPick === 'rand' ? Math.random() < 0.5 : turnPick === '0';
  if (turnPick === 'rand') toast(`ランダムで、対局者1が${p1First ? '先手' : '後手'}になりました`, 3500);
  const players = p1First ? [pl[0], pl[1]] : [pl[1], pl[0]]; // 先手・後手の順
  const cfg = { pl, turn: turnPick, players, main: Number($('selMain').value), byo: Number($('selByo').value) };
  try { localStorage.setItem(PLAYCFG_KEY, JSON.stringify(cfg)); } catch { /* 無視 */ }
  return cfg;
}

async function startPlay(cfg, fromHere) {
  if (cfg.players.some((p) => p.type === 'ai') && !bookReady()) {
    toast('定跡を読み込んでいます…', 10000);
    try { await Promise.race([loadBook(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 20000))]); toast('定跡を読み込みました', 1500); }
    catch { toast('定跡を読み込めなかったので、定跡なしで始めます', 3000); }
  }
  if (!state.engineReady && cfg.players.some((p) => p.type === 'ai')) {
    toast('エンジンの準備ができてから始めてください');
    return;
  }
  engine.stop();
  const startSfen = fromHere ? curPos().toSfen() : STARTPOS;
  const humans = cfg.players.filter((p) => p.type === 'human').length;
  const players = cfg.players.map((p, side) => {
    if (p.type === 'ai') {
      const ai = new AiPlayer(engine, { level: p.level, strategy: p.strategy, castle: p.castle || 'auto' });
      const real = ai.strategyName + (ai.castleName && !CASTLES[ai.castleKey].hidden && !ai.strategyName.includes(ai.castleName) ? `・${ai.castleName}` : '');
      const stName = p.strategy === 'auto' ? 'ランダム' : real;
      return { ...p, ai, label: `AI ${LEVELS[p.level].name.split(' ')[0]}`, detail: stName, real };
    }
    return { ...p, label: humans === 1 ? 'あなた' : (side === 0 ? '先手' : '後手') };
  });
  const enabled = cfg.main > 0 || cfg.byo > 0;
  state.play = {
    players,
    clock: { enabled, main: [cfg.main * 1000, cfg.main * 1000], byoyomi: cfg.byo * 1000, turnStart: performance.now() },
    timeControl: { main: cfg.main, byo: cfg.byo },
    undoCount: 0,
    thinkId: 0,
    over: false,
    beep: { lastMin: [null, null], marks: new Set(), side: null },
  };
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  state.game = {
    startSfen,
    moves: [],
    header: {
      '開始日時': `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
      '先手': players[0].label + (players[0].ai ? `（${players[0].detail}）` : ''),
      '後手': players[1].label + (players[1].ai ? `（${players[1].detail}）` : ''),
      '持ち時間': cfg.main ? `${cfg.main / 60}分` + (cfg.byo ? `+秒読み${cfg.byo}秒` : '') : (cfg.byo ? `秒読み${cfg.byo}秒` : 'なし'),
    },
    result: '',
    summary: '',
    meta: { mySide: humans === 1 ? players.findIndex((x) => x.type === 'human') : null },
  };
  state.branch = null;
  state.cursor = 0;
  state.selected = null;
  state.mode = 'play';
  state.candidates = [];
  // 人が後手で相手がAIなら、盤を自分側から見る
  if (humans === 1) state.flipped = players[1].type === 'human';
  $('playBar').classList.remove('hidden');
  $('btnUndo').disabled = humans === 0;
  renderPlayInfo();
  update();
  startClockTimer();
  nextTurn();
}

function renderPlayInfo() {
  if (!state.play) return;
  const [a, b] = state.play.players;
  const desc = (p) => p.label + (p.ai && p.detail !== 'おまかせ' ? `・${p.detail}` : '');
  // 序盤は、AIの直前の手が定跡か駒組みか読みかを添える（序盤の確認用）
  const src = state.play.lastSrc && curPos().ply <= 40 ? `（AIの前の手：${state.play.lastSrc}）` : '';
  $('playInfo').textContent = `☗${desc(a)} 対 ☖${desc(b)}${src}`;
}

function elapsedNow() {
  return performance.now() - state.play.clock.turnStart;
}

function clockText(side) {
  const c = state.play.clock;
  const moving = curPos().turn === side && !state.play.over;
  const el = moving ? elapsedNow() : 0;
  const main = c.main[side] - el;
  const fmt = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  if (main > 0 || !c.byoyomi) return { text: fmt(Math.max(0, main)), byo: false, moving };
  const left = c.byoyomi + main; // main は負
  return { text: `秒読み ${Math.max(0, Math.ceil(left / 1000))}`, byo: true, moving };
}

let clockTimer = null;
function startClockTimer() {
  clearInterval(clockTimer);
  clockTimer = setInterval(tickClock, 200);
  tickClock();
}
function tickClock() {
  const p = state.play;
  if (!p || p.over) { clearInterval(clockTimer); return; }
  const c = p.clock;
  if (!c.enabled) return;
  for (const side of [SENTE, GOTE]) {
    const el = $(`clock${side}`);
    if (!el) continue;
    const t = clockText(side);
    el.textContent = t.text;
    el.className = 'clock' + (t.moving ? ' active' : '') + (t.byo && t.moving ? ' byo' : '');
  }
  // 時間の知らせ（人の手番だけ）。残り10分〜3分は1分ごと、2分30秒〜30秒は30秒ごと、20秒、10秒、あとは1秒ごと
  // 読み上げがオンなら声で（「5分」「2分30秒」「20秒」「9」…）、オフなら音で知らせる
  const side = curPos().turn;
  if (p.players[side].type === 'human' && state.clockSound) {
    const b = p.beep;
    const mainLeft = c.main[side] - elapsedNow();
    const phase = mainLeft > 0 ? 'main' : c.byoyomi ? 'byo' : null;
    const leftSec = phase === 'main' ? Math.ceil(mainLeft / 1000) : phase === 'byo' ? Math.ceil((c.byoyomi + mainLeft) / 1000) : 0;
    const key = `${side}:${phase}`;
    if (b.key !== key) { b.key = key; b.prev = null; }
    if (phase && b.prev != null && leftSec < b.prev) {
      const marks = phase === 'main' ? CLOCK_MARKS : CLOCK_MARKS.filter((m) => m < c.byoyomi / 1000);
      const crossed = marks.filter((m) => m < b.prev && m >= leftSec);
      if (crossed.length) clockCall(crossed[crossed.length - 1]);
    }
    b.prev = phase ? leftSec : null;
  }
  // 時間切れ
  const over = elapsedNow() - c.main[side];
  if (over > 0 && (!c.byoyomi || over > c.byoyomi + 300)) {
    endPlay('切れ負け', 1 - side);
  }
}

// 読み上げの声を用意する（四国めたん・春日部つむぎの音声は、声ごとに初回だけ約16MBを読み込む。読み込めるまでは端末の音声で読む）
function prepareVoice() {
  setVoice(state.voice);
  if (!state.speech || state.voice === 'device') return;
  loadVoice((v) => toast(`読み上げの音声（${v.name}、約${v.sizeMB}MB）を読み込んでいます。終わるまでは端末の音声で読みます`, 5000))
    .then((ok) => { if (!ok && state.speech && state.voice !== 'device') toast('読み上げの音声を読み込めませんでした。端末の音声で読みます', 4000); });
}

const CLOCK_MARKS = [600, 540, 480, 420, 360, 300, 240, 180, 150, 120, 90, 60, 30, 20, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
function clockCall(sec) {
  if (state.speech && speechSupported()) {
    const m = Math.floor(sec / 60), r = sec % 60;
    const text = sec < 10 ? String(sec) : m ? `${m}分${r ? r + '秒' : ''}` : `${sec}秒`;
    try { speakClock(sec, text, { dropIfBusy: sec < 10 }); return; } catch { /* 音にする */ }
  }
  beep(sec <= 3);
}

// 定跡の勉強で、答えたあとの局面から自由に指して検討している
function exploring() { return state.mode === 'practice' && state.practice && state.practice.phase === 'explore'; }

function canHumanMove() {
  if (state.mode === 'practice') return state.practice && (state.practice.phase === 'ask' || state.practice.phase === 'explore');
  if (state.mode !== 'play') return true;
  const p = state.play;
  return !p.over && p.players[curPos().turn].type === 'human';
}

function playTurnMove(mv) {
  const p = state.play;
  if (!p || p.over) return;
  const side = curPos().turn;
  const c = p.clock;
  if (c.enabled) c.main[side] = Math.max(0, c.main[side] - elapsedNow());
  c.turnStart = performance.now();
  sound();
  announce(curPos(), mv, prevMove() ? prevMove().to : null);
  state.game.moves.push({ move: mv, comment: '' });
  state.cursor = state.game.moves.length;
  state.selected = null;
  update();
  if (checkEnd()) return;
  nextTurn();
}

function checkEnd() {
  const ps = positions();
  const pos = ps[ps.length - 1];
  if (!pos.legalMoves().length) { endPlay('詰み', 1 - pos.turn); return true; }
  const key = pos.toSfen(false);
  const same = ps.filter((q) => q.toSfen(false) === key).length;
  if (same >= 4) { endPlay('千日手', null); return true; }
  if (state.game.moves.length >= MAX_PLY) { endPlay('持将棋', null); return true; }
  return false;
}

async function nextTurn() {
  const p = state.play;
  if (!p || p.over) return;
  const side = curPos().turn;
  const pl = p.players[side];
  if (pl.type !== 'ai') return;
  const id = ++p.thinkId;
  const t0 = performance.now();
  const pos = curPos().clone();
  const clk = p.clock.enabled ? {
    enabled: true,
    main: [p.clock.main[0] - (side === 0 ? elapsedNow() : 0), p.clock.main[1] - (side === 1 ? elapsedNow() : 0)],
    byoyomi: p.clock.byoyomi,
  } : null;
  const pace = pl.ai.paceMs(clk, side, pos.ply);
  const res = await pl.ai.think(pos, clk);
  if (!res || state.play !== p || p.over || p.thinkId !== id) return;
  // 一瞬で指すと不自然なので少し待つ（AI同士は観戦しやすい間隔）
  const bothAi = p.players.every((x) => x.type === 'ai');
  const minWait = Math.max(bothAi ? 700 : 400, pace);
  const waited = performance.now() - t0;
  if (waited < minWait) await new Promise((r) => setTimeout(r, minWait - waited));
  if (state.play !== p || p.over || p.thinkId !== id) return;
  if (res.resign) { endPlay('投了', 1 - side); return; }
  if (res.win) { endPlay('入玉勝ち', side); return; }
  if (!curPos().isLegal(res.move)) { endPlay('中断', null); return; }
  p.lastSrc = res.joseki ? '定跡' : res.shape ? '定跡の形' : res.book ? 'コンピュータの定跡' : res.plan ? '駒組み' : '読み';
  playTurnMove(res.move);
  renderPlayInfo();
}

function endPlay(word, winner, { record = true } = {}) {
  const p = state.play;
  if (!p || p.over) return;
  p.over = true;
  p.thinkId++;
  engine.stop();
  clearInterval(clockTimer);
  const n = state.game.moves.length;
  state.game.result = word;
  state.game.summary = winner == null
    ? `まで${n}手で${word === '中断' ? '中断' : word}`
    : `まで${n}手で${winner === SENTE ? '先手' : '後手'}の勝ち`;
  state.mode = 'study';
  $('playBar').classList.add('hidden');
  $('btnEngine').classList.toggle('on', state.analyze);
  const humans = p.players.filter((x) => x.type === 'human');
  let head = state.game.summary;
  if (humans.length === 1 && winner != null) {
    const hs = p.players.findIndex((x) => x.type === 'human');
    head = (hs === winner ? 'あなたの勝ち' : 'あなたの負け') + `（${word}）`;
  }
  // 対局の記録を残す（局後解析をすると内容が追加される）
  const aiP = p.players.find((x) => x.type === 'ai');
  const ratedGame = record && humans.length === 1 && aiP;
  const saving = record ? saveRecord('play', humans.length === 1 && aiP ? aiP.level : null, { timeControl: p.timeControl, undo: p.undoCount }) : null;
  if (ratedGame && saving) saving.then((key) => showRatingChange(key, p.undoCount));
  // ランダムにしていたAIの戦法を明かす
  // 実際に指した戦型を棋譜から判定して示し、AIが選んだ方針は括弧に添える
  const reveal = p.players.map((x, i) => {
    if (!x.ai) return '';
    const k = detectStrategy(state.game.startSfen, state.game.moves, i);
    const actual = k && k !== 'unknown' ? STRATEGY_NAMES[k].replace('（その他）', '') : '';
    const plan = `${x.strategy === 'auto' ? 'ランダムで選んだ方針' : '方針'}: ${x.real}`;
    return `${i === 0 ? '☗' : '☖'}${x.label}の戦型: ${actual || '判定できず'}（${plan}）`;
  }).filter(Boolean).join('\n');
  state.play = null;
  setTimeout(askPendingUpdate, 1500);
  $('endRating').textContent = '';
  if (state.speech) {
    const tail = winner == null ? word : winner === SENTE ? '先手の勝ち' : '後手の勝ち';
    const text = `${word === '詰み' ? 'つみ' : word}。${state.game.summary}`;
    // 中断は「中断しました」だけ（手数などは読まない）
    if (word === '中断') setTimeout(() => { try { speakInterrupt(); } catch { /* 無視 */ } }, 600);
    else setTimeout(() => { try { speakEnd(word, n, tail, text); } catch { /* 無視 */ } }, 900);
  }
  $('endText').textContent = (head === state.game.summary ? head : `${head}\n${state.game.summary}`)
    + (reveal ? `\n${reveal}` : '') + (record ? '' : '\n（戦績には記録していません）');
  $('endSheet').classList.remove('hidden');
  update();
}

function undoMove() {
  const p = state.play;
  if (!p || p.over) return;
  const humans = p.players.map((x, i) => (x.type === 'human' ? i : -1)).filter((i) => i >= 0);
  if (!humans.length || !state.game.moves.length) return;
  p.thinkId++;
  p.undoCount++;
  engine.stop();
  state.game.moves.pop();
  // 人対AIなら、人の手番に戻るまで戻す
  while (state.game.moves.length && p.players[positions()[state.game.moves.length].turn].type === 'ai') {
    state.game.moves.pop();
    posCache.key = '';
  }
  posCache.key = '';
  state.cursor = state.game.moves.length;
  p.clock.turnStart = performance.now();
  // 戻した分の駒組みをやり直せるように、AIの進み具合を最初から数え直す
  for (const pl of p.players) if (pl.ai) { pl.ai.planIdx = 0; pl.ai.planFails = 0; pl.ai.stepFails = 0; }
  update();
  nextTurn();
}

// ---- 局後解析 ----
function saveReview() {
  try {
    const r = state.review;
    localStorage.setItem(REVIEW_KEY, JSON.stringify({ key: r.key, results: r.results }));
  } catch { /* 無視 */ }
}
function loadReviewFor() {
  const r = state.review;
  r.token++;
  r.running = false;
  const key = gameKey();
  try {
    const s = JSON.parse(localStorage.getItem(REVIEW_KEY));
    if (s && s.key === key) {
      r.key = key;
      r.results = s.results;
      r.marks = judgeMoves(state.game.startSfen, state.game.moves, r.results);
      return;
    }
  } catch { /* 無視 */ }
  r.key = '';
  r.results = [];
  r.marks = [];
}

async function startReview() {
  if (!state.engineReady) { toast('エンジンの準備ができてから実行してください'); return; }
  if (state.mode === 'play') return;
  if (!state.game.moves.length) { toast('解析する指し手がありません'); return; }
  const r = state.review;
  const key = gameKey();
  if (r.key !== key) { r.key = key; r.results = []; r.marks = []; }
  const token = ++r.token;
  r.running = true;
  r.done = r.results.filter(Boolean).length;
  engine.stop();
  state.candidates = [];
  renderArrows();
  renderCandidates([], '局後解析中です…');
  renderReview();
  const total = state.game.moves.length + 1;
  let last = 0;
  const res = await analyzeGame(engine, state.game.startSfen, state.game.moves, {
    movetime: DEPTHS[state.reviewDepth].movetime,
    results: r.results,
    isCancelled: () => r.token !== token,
    // 見ている手を優先する（本譜上の位置。変化を検討中なら分岐点）
    getFocus: () => (state.branch ? state.branch.base : state.cursor),
    onProgress: (i, results) => {
      if (r.token !== token) return;
      r.done = results.filter(Boolean).length;
      r.results = results;
      r.marks = judgeMoves(state.game.startSfen, state.game.moves, results);
      const now = performance.now();
      if (now - last > 400 || r.done === total || i === state.cursor || i === state.cursor - 1) {
        last = now;
        renderReview();
        renderMoveList();
      }
      // 盤を解析し終えた局面に合わせ、その結果を候補手の欄に出す（自分で手を動かしたあと8秒は合わせない）
      if (!state.branch && state.mode === 'study' && Date.now() - (r.manualAt || 0) >= 8000 && state.cursor !== i) {
        state.cursor = i;
        state.selected = null;
        update();
      } else if (i === state.cursor && !state.branch) requestAnalysis();
    },
  });
  if (r.token !== token) return;
  r.running = false;
  if (res) {
    r.results = res;
    r.marks = judgeMoves(state.game.startSfen, state.game.moves, res);
    saveReview();
    saveRecord(null, null);
    const s = summarize(r.marks);
    const ms = mySide();
    toast(ms == null ? `解析が終わりました（悪手 ☗${s[0].bad} ☖${s[1].bad}）` : `解析が終わりました（あなたの悪手 ${s[ms].bad}・疑問手 ${s[ms].dubious}）`);
  }
  update();
}

function stopReview() {
  const r = state.review;
  if (!r.running) return;
  r.token++;
  r.running = false;
  engine.stop();
  saveReview();
  update();
}

function renderReview() {
  const r = state.review;
  const panel = $('reviewPanel');
  const has = r.key === gameKey() && (r.results.length || r.running);
  panel.classList.toggle('hidden', !has || state.mode === 'play');
  if (!has) return;
  const total = state.game.moves.length + 1;
  $('reviewStatus').textContent = r.running ? `局後解析中 ${r.done}/${total}` : '局後解析';
  $('reviewProgress').classList.toggle('hidden', !r.running);
  $('reviewProgressFill').style.width = `${(r.done / total) * 100}%`;
  $('btnReviewStop').classList.toggle('hidden', !r.running);
  $('selReviewSide').value = mySide() == null ? 'both' : String(mySide());
  renderGraph();
  // 今の手の評価
  const n = state.cursor;
  const box = $('reviewMove');
  box.innerHTML = '';
  if (onMainline() && n > 0 && r.results[n]) {
    const mps = mainPositions();
    const mv = state.game.moves[n - 1].move;
    const prevTo = n > 1 ? state.game.moves[n - 2].move.to : null;
    const ja = moveToJa(mps[n - 1], mv, prevTo);
    const mk0 = r.marks[n];
    const mk = mk0 && isMine(mk0.side) ? mk0 : (mk0 ? { ...mk0, kind: '', note: '' } : mk0);
    const head = document.createElement('div');
    head.append(`${n}手目 ${ja}`);
    if (mk && mk.kind) {
      const sp = document.createElement('span');
      sp.className = mk.kind === '悪手' ? 'bad' : 'dub';
      const why = mk.note || (mk.cpLoss >= 200 && mk.drop < 0.1 ? `評価値 -${mk.cpLoss}` : `勝率 -${Math.round(mk.drop * 100)}%`);
      sp.textContent = ` ${mk.kind}（${why}）`;
      head.append(sp);
    } else if (mk && mk.match) {
      head.append(' 最善手と一致');
    }
    head.append(` ・ 評価値 ${fmtScore(r.results[n].score)}`);
    box.appendChild(head);
    if (mk && mk.best && !mk.match) {
      const bestMv = usiToMove(mk.best);
      const bestRow = document.createElement('div');
      const pv = r.results[n - 1].pv || [];
      const pvJa = pvToJa(mps[n - 1], pv.length ? pv : [mk.best], prevTo, 6);
      bestRow.textContent = `最善は ${pvJa[0] || moveToJa(mps[n - 1], bestMv, prevTo)}` + (pvJa.length > 1 ? `（${pvJa.slice(1).join(' ')}）` : '');
      const btn = document.createElement('button');
      btn.textContent = '最善手を指してみる';
      btn.className = 'mini';
      btn.onclick = () => {
        state.branch = null;
        state.cursor = n - 1;
        playMove(bestMv);
      };
      bestRow.appendChild(btn);
      box.appendChild(bestRow);
    }
  } else if (n === 0 && r.results[0]) {
    box.textContent = `開始局面 ・ 評価値 ${fmtScore(r.results[0].score)}`;
  }
  // まとめ
  const s = summarize(r.marks);
  const line = (side, t) => `${side === 0 ? '☗先手' : '☖後手'}  悪手 ${t.bad}・疑問手 ${t.dubious}・最善手一致率 ${t.moves ? Math.round((t.match / t.moves) * 100) : 0}%`;
  $('reviewSum').innerHTML = '';
  for (const side of [0, 1]) {
    if (!isMine(side)) continue;
    const d = document.createElement('div');
    d.textContent = line(side, s[side]);
    $('reviewSum').appendChild(d);
  }
}

function renderGraph() {
  const svg = $('graph');
  const r = state.review;
  const n = state.game.moves.length;
  const W = 1000, H = 100;
  const x = (i) => (n ? (i / n) * W : 0);
  const y = (sc) => H / 2 - (scoreForGraph(sc) / 3000) * (H / 2 - 4);
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  // 解析済みの区間ごとに線を引く（途中を飛ばして解析することがあるため）
  let lines = '', areas = '';
  let seg = [];
  const flush = () => {
    if (seg.length > 1) {
      lines += `<polyline points="${seg.map(([a, b]) => `${a},${b}`).join(' ')}" fill="none" stroke="#f3ead9" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
      areas += `<path d="M${seg[0][0]},${H / 2} ${seg.map(([a, b]) => `L${a},${b}`).join(' ')} L${seg[seg.length - 1][0]},${H / 2} Z" fill="rgba(243,234,217,0.12)"/>`;
    } else if (seg.length === 1) {
      lines += `<circle cx="${seg[0][0]}" cy="${seg[0][1]}" r="2" fill="#f3ead9"/>`;
    }
    seg = [];
  };
  for (let i = 0; i <= n; i++) {
    const res = r.results[i];
    if (!res) { flush(); continue; }
    seg.push([x(i), y(res.score)]);
  }
  flush();
  let marks = '';
  r.marks.forEach((m, i) => {
    if (!m || !m.kind || !r.results[i] || !isMine(m.side)) return;
    marks += `<circle cx="${x(i)}" cy="${y(r.results[i].score)}" r="${m.kind === '悪手' ? 7 : 5}" fill="${m.kind === '悪手' ? '#e0675a' : '#e8c35a'}" />`;
  });
  const cx = onMainline() ? x(state.cursor) : x(state.branch.base);
  svg.innerHTML = `
    <line x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}" stroke="#5a4a36" stroke-width="1"/>
    ${areas}
    ${lines}
    ${marks}
    <line x1="${cx}" y1="0" x2="${cx}" y2="${H}" stroke="#e07b39" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
}

function jumpMistake(dir) {
  const r = state.review;
  if (state.branch) backToMainline();
  const n = state.game.moves.length;
  for (let i = state.cursor + dir; i >= 1 && i <= n; i += dir) {
    const m = r.marks[i];
    if (m && m.kind && isMine(m.side)) { goTo(i); return; }
  }
  const who = mySide() == null ? '' : (mySide() === 0 ? '先手の' : '後手の');
  toast(dir > 0 ? `この先に${who}悪手・疑問手はありません` : `この前に${who}悪手・疑問手はありません`);
}

// ---- 対局の記録 ----
async function saveRecord(source, aiLevel, extra = {}) {
  if (!state.game.moves.length) return null;
  try {
    const r = state.review;
    const hasReview = r.key === gameKey() && r.results.length && r.results.every(Boolean) && r.results.length === state.game.moves.length + 1;
    const rec = buildRecord(state.game, hasReview ? r : null, { source: source || undefined, aiLevel, ...extra });
    const old = await getGame(rec.key);
    if (old) {
      rec.source = source || old.source;
      rec.aiLevel = aiLevel || old.aiLevel;
      rec.date = old.date || rec.date;
      rec.savedAt = old.savedAt;
      if (!rec.stats && old.stats) rec.stats = old.stats;
      if (!rec.timeControl && old.timeControl) rec.timeControl = old.timeControl;
      if (!extra.undo && old.undo) rec.undo = old.undo;
      if (!hasReview && old.results) rec.results = old.results;
    }
    // 問題づくり（次の一手と詰み筋は、どちらの側の手番からも作る）
    if (hasReview) {
      const have = new Set((await getAllProblems()).map((x) => x.id));
      for (const pb of buildProblems(state.game, r, rec.mySide)) if (!have.has(pb.id)) await putProblem(pb);
    }
    if (!old && !source && rec.mySide == null) return; // 取り込んだ棋譜で自分の側が不明なものは戦績に記録しない
    if (hasReview) rec.results = r.results.map((x) => ({ score: x.score, best: x.best, pv: (x.pv || []).slice(0, 12) }));
    rec.problemsV = 2;
    await putGame(rec);
    return rec.key;
  } catch (e) { console.error('記録の保存に失敗', e); }
  return null;
}

// 終局画面に、レーティングの変化と段級位を出す
async function showRatingChange(key, undo) {
  const el = $('endRating');
  el.textContent = '';
  if (undo) { el.textContent = '待ったをした対局なので、レーティングには入れていません'; return; }
  try {
    const { overall, byTime, perGame } = computeRatings(await getAllGames());
    const g = perGame.get(key);
    if (!g) return;
    const d = Math.round(g.after - g.before);
    const lines = [];
    const prov = overall.n < PROVISIONAL_GAMES ? '（仮）' : '';
    lines.push(`レーティング ${Math.round(g.after)}${prov}（${d >= 0 ? '+' : ''}${d}）　${rankOf(g.after)}`);
    const rb = rankOf(g.before), ra = rankOf(g.after);
    // 仮のうちは段級位が大きく動くので、昇段・昇級の知らせは確定してから
    if (rb !== ra && overall.n >= PROVISIONAL_GAMES) lines.push(g.after > g.before ? `${ra}に昇段・昇級しました！` : `${ra}になりました`);
    if (g.timeKey && g.tAfter != null) {
      const t = byTime[g.timeKey];
      const td = Math.round(g.tAfter - g.tBefore);
      lines.push(`${TIME_CLASSES[g.timeKey]}: ${Math.round(g.tAfter)}（${td >= 0 ? '+' : ''}${td}）　${rankOf(g.tAfter)}` + (t.n < PROVISIONAL_GAMES ? '（仮）' : ''));
    }
    el.textContent = lines.join('\n');
  } catch { /* 表示できなくても対局は終わっている */ }
}

// ---- プロフィール ----
const OUT_JA = { win: '勝ち', lose: '負け', draw: '引き分け', none: '中断' };
// 戦歴の編集（削除する対局を選ぶ）
const profileEdit = { on: false, sel: new Set() };

async function openProfile() {
  const sheet = $('profileSheet');
  sheet.classList.remove('hidden');
  const body = $('profileBody');
  body.textContent = '集計しています…';
  let games = [], probs = [];
  try { [games, probs] = await Promise.all([getAllGames(), getAllProblems()]); } catch { body.textContent = '記録を読み込めませんでした'; return; }
  const a = aggregate(games);
  const todo = probs.filter((x) => x.box < 5).length;
  $('btnProfilePractice').textContent = `問題を解く（残り${todo}問）`;
  const el = (tag, cls, text) => { const d = document.createElement(tag); if (cls) d.className = cls; if (text != null) d.textContent = text; return d; };
  body.innerHTML = '';
  if (!a.total.games) {
    body.appendChild(el('div', 'pf-empty', 'まだ記録がありません。AIと対局するか、自分の対局の棋譜を読み込んで局後解析すると、ここに集計されます。'));
    return;
  }
  const sec = (title) => { const s = el('section', 'pf-sec'); s.appendChild(el('h3', null, title)); body.appendChild(s); return s; };
  // レーティングと段級位
  const rt = computeRatings(games);
  const s0 = sec('レーティング・段級位');
  if (!rt.overall.n) {
    s0.appendChild(el('div', 'pf-sub', 'AIと対局すると計算されます（人1人対AI、待ったなし、勝敗がついた対局）'));
  } else {
    const R = rt.overall.r;
    const row = el('div', 'pf-rating');
    row.appendChild(el('span', 'r', String(Math.round(R))));
    row.appendChild(el('span', 'rank', rankOf(R)));
    if (rt.overall.n < PROVISIONAL_GAMES) row.appendChild(el('span', 'pf-sub', `仮（あと${PROVISIONAL_GAMES - rt.overall.n}局で確定）`));
    s0.appendChild(row);
    const nx = nextRank(R);
    if (nx) s0.appendChild(el('div', 'pf-sub', `${nx.name}まであと${nx.need}点・対局数 ${rt.overall.n}局`));
    if (rt.overall.hist.length >= 2) {
      const h = [1000, ...rt.overall.hist];
      const lo = Math.min(...h) - 50, hi = Math.max(...h) + 50;
      const W = 300, H = 60;
      const pts = h.map((v, i) => `${(i / (h.length - 1)) * W},${H - ((v - lo) / (hi - lo)) * H}`).join(' ');
      const sv = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      sv.setAttribute('viewBox', `0 0 ${W} ${H}`);
      sv.setAttribute('preserveAspectRatio', 'none');
      sv.classList.add('pf-spark');
      sv.innerHTML = `<polyline points="${pts}" fill="none" stroke="#ffc98f" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
      s0.appendChild(sv);
    }
    const keys = Object.keys(TIME_CLASSES).filter((k) => rt.byTime[k]);
    if (keys.length) {
      const tb = el('table', 'pf-table');
      tb.innerHTML = '<tr><th>持ち時間</th><th>R</th><th>段級位</th><th>局</th></tr>';
      for (const k of keys) {
        const t = rt.byTime[k];
        const tr = document.createElement('tr');
        for (const v of [TIME_CLASSES[k], Math.round(t.r) + (t.n < PROVISIONAL_GAMES ? '（仮）' : ''), rankOf(t.r), t.n]) tr.appendChild(el('td', null, String(v)));
        tb.appendChild(tr);
      }
      s0.appendChild(tb);
    }
  }
  s0.appendChild(el('div', 'pf-sub', `このアプリ独自の目安で、公式の段級位とは関係ありません。AIの強さの目安: ${AI_RATING.slice(1).map((r, i) => `Lv${i + 1}=${r}`).join('・')}`));
  // 戦績
  const t = a.total;
  const s1 = sec('戦績');
  const wl = t.win + t.lose;
  s1.appendChild(el('div', 'pf-big', `${t.win}勝 ${t.lose}敗` + (t.draw ? ` ${t.draw}分` : '') + (wl ? `　勝率 ${pct(t.win / wl)}` : '')));
  s1.appendChild(el('div', 'pf-sub', `記録した対局 ${t.games}局`));
  // 指し手の質
  const s2 = sec('指し手の質');
  if (a.q) {
    const grid = el('div', 'pf-grid');
    const cell = (k, v) => { const c = el('div', 'pf-cell'); c.appendChild(el('div', 'pf-v', v)); c.appendChild(el('div', 'pf-k', k)); grid.appendChild(c); };
    cell('悪手率', pct(a.q.badRate));
    cell('疑問手率', pct(a.q.dubRate));
    cell('最善手一致率', pct(a.q.matchRate));
    cell('詰みの見逃し', `${a.q.missedMate}回`);
    cell('頓死', `${a.q.blunderMate}回`);
    cell('解析した対局', `${a.q.games}局`);
    s2.appendChild(grid);
  } else {
    s2.appendChild(el('div', 'pf-sub', '局後解析した対局がまだありません'));
  }
  // 得意・苦手
  const s3 = sec('得意と苦手');
  if (a.fav) s3.appendChild(el('div', 'pf-good', `得意戦法: ${STRATEGY_NAMES[a.fav.key]}（${a.fav.win}勝${a.fav.lose}敗、勝率 ${pct(a.fav.rate)}）`));
  if (a.weak.length) a.weak.forEach((w) => s3.appendChild(el('div', 'pf-weak', w.text)));
  else s3.appendChild(el('div', 'pf-sub', '目立った苦手はまだ見つかっていません（対局が増えると見えてきます）'));
  // 戦法別
  const table = (title, rows, nameFn) => {
    if (!rows.length) return;
    const s = sec(title);
    const tb = el('table', 'pf-table');
    tb.innerHTML = '<tr><th></th><th>局</th><th>勝</th><th>敗</th><th>勝率</th></tr>';
    for (const o of rows) {
      const tr = document.createElement('tr');
      for (const v of [nameFn(o.key), o.games, o.win, o.lose, o.win + o.lose ? pct(o.rate) : '-']) tr.appendChild(el('td', null, String(v)));
      tb.appendChild(tr);
    }
    s.appendChild(tb);
  };
  table('先手・後手別', a.bySide, (k) => (k === 'sente' ? '☗先手' : '☖後手'));
  table('自分の戦法別', a.byMy, (k) => STRATEGY_NAMES[k] || k);
  table('相手の戦法別', a.byOpp, (k) => STRATEGY_NAMES[k] || k);
  table('AIのレベル別', a.byLevel, (k) => k);
  // 戦歴（「編集」で選んで削除できる）
  const s6 = sec('戦歴（新しい順）');
  const editing = profileEdit.on;
  const bar = el('div', 'pf-editbar');
  const bEdit = el('button', 'sub', editing ? 'やめる' : '編集（削除）');
  bEdit.onclick = () => { profileEdit.on = !editing; profileEdit.sel.clear(); openProfile(); };
  bar.appendChild(bEdit);
  if (editing) {
    const bDel = el('button', 'danger', `選んだ${profileEdit.sel.size}局を削除`);
    bDel.disabled = !profileEdit.sel.size;
    bDel.onclick = async () => {
      const n = profileEdit.sel.size;
      const r = await confirmSheet(`選んだ${n}局を戦績から削除しますか？　元に戻せません。レーティングと集計も計算し直します（この対局から作った問題は残ります）`, '削除する');
      if (!r.ok) return;
      for (const k of profileEdit.sel) { try { await deleteGame(k); } catch { /* 無視 */ } }
      profileEdit.on = false;
      profileEdit.sel.clear();
      toast(`${n}局を削除しました`);
      openProfile();
    };
    bar.appendChild(bDel);
    bar.appendChild(el('div', 'pf-sub', '消したい対局をタップして選んでください'));
  }
  s6.appendChild(bar);
  const all = games.filter((g) => g.mySide != null).sort((x, y) => y.savedAt - x.savedAt);
  const list = editing ? all : all.slice(0, 50);
  for (const g of list) {
    const row = el('div', 'pf-game' + (editing && profileEdit.sel.has(g.key) ? ' sel' : ''));
    if (editing) row.appendChild(el('div', 'pf-check', profileEdit.sel.has(g.key) ? '☑' : '☐'));
    const left = el('div', 'pf-gl');
    left.appendChild(el('div', 'pf-gt', `${(g.date || '').slice(0, 16)}　${g.mySide === 0 ? '☗' : '☖'} 対 ${g.opponent || '相手'}`));
    const info = [`${g.moves.length}手`, STRATEGY_NAMES[g.myStrategy] || '', `相手 ${STRATEGY_NAMES[g.oppStrategy] || ''}`];
    if (g.stats) info.push(`悪手${g.stats.bad}・疑問手${g.stats.dubious}`);
    else info.push('未解析');
    left.appendChild(el('div', 'pf-gs', info.join('・')));
    row.appendChild(left);
    row.appendChild(el('div', 'pf-res ' + (g.outcome || ''), OUT_JA[g.outcome] || '-'));
    row.onclick = editing
      ? async () => {
        if (profileEdit.sel.has(g.key)) profileEdit.sel.delete(g.key); else profileEdit.sel.add(g.key);
        const sc = $('profileSheet').querySelector('.sheet-inner');
        const y = sc ? sc.scrollTop : 0;
        await openProfile();
        if (sc) sc.scrollTop = y; // 選ぶたびに一番上へ戻らないように
      }
      : () => openRecord(g);
    s6.appendChild(row);
  }
}

function openRecord(g) {
  $('profileSheet').classList.add('hidden');
  const moves = g.moves.map((u) => ({ move: usiToMove(u), comment: '' }));
  loadGame({ startSfen: g.startSfen, moves, header: g.header, result: g.result, summary: g.summary }, { silent: true });
  state.game.meta = { mySide: g.mySide };
  if (g.results && g.results.length === moves.length + 1) {
    const r = state.review;
    r.key = gameKey();
    r.results = g.results;
    r.marks = judgeMoves(state.game.startSfen, state.game.moves, r.results);
    saveReview();
  }
  state.flipped = g.mySide === GOTE;
  update();
  toast(g.results ? '解析結果つきで開きました' : '開きました。メニューから局後解析できます');
}

async function exportData() {
  try {
    const data = { app: 'shogi-app', version: 1, exportedAt: new Date().toISOString(), games: await getAllGames(), problems: await getAllProblems(), myJoseki: myLines() };
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `shogi-app-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  } catch { toast('書き出せませんでした'); }
}

async function importData(text) {
  try {
    const d = JSON.parse(text);
    if (d.app !== 'shogi-app') throw new Error('形式が違います');
    for (const g of d.games || []) await putGame(g);
    for (const p of d.problems || []) await putProblem(p);
    // 自分の定跡は、同じ手順がなければ足す
    let nj = 0;
    if (Array.isArray(d.myJoseki) && d.myJoseki.length) {
      const all = myLines();
      for (const l of d.myJoseki) if (l && typeof l.moves === 'string' && !all.some((x) => x.moves === l.moves)) { all.push(l); nj++; }
      if (nj) saveMyLines(all);
    }
    toast(`読み込みました（対局${(d.games || []).length}局、問題${(d.problems || []).length}問${nj ? `、自分の定跡${nj}本` : ''}）`);
    openProfile();
  } catch (e) { toast('読み込めませんでした: ' + e.message); }
}

// ---- 復習（悪手を指した局面のやり直し） ----
const MASTERED = 5;
const PTYPE = { mistake: '悪手のやり直し', next: '次の一手', mate: '詰み筋', tsume: '詰将棋' };
const isMateType = (x) => ptype(x) === 'mate' || ptype(x) === 'tsume';

// 詰将棋集（やねうら王「詰将棋500万問」から抜き出したもの）
let tsumeCache = null;
async function loadTsume() {
  if (tsumeCache) return tsumeCache;
  const res = await fetch('tsume/tsume.txt');
  if (!res.ok) throw new Error('詰将棋集を読み込めませんでした');
  // 各行: 手数 \t SFEN \t 正解手順（USI。! は無駄合い） \t 無駄合いを除いた手数（tools/solve_tsume.mjs で作る。v77）
  const out = { 3: [], 5: [], 7: [], 9: [], 11: [], bySfen: new Map() };
  for (const line of (await res.text()).split('\n')) {
    const [n, sfen, pv, counted] = line.split('\t');
    if (!sfen || !out[n] || !pv) continue;
    const e = { n: Number(n), sfen, solution: pv.split(' '), counted: Number(counted) };
    out[n].push(e);
    out.bySfen.set(sfen, e);
  }
  tsumeCache = out;
  return out;
}

// 問題集の正解手順・手数を問題の記録に写す（前の版の記録は、エンジンで求めた手順や元の手数のままなので）
function withTsumeData(x, e) {
  return { ...x, mateIn: e.n, solution: e.solution, counted: e.counted, solOk: true, solV: 77 };
}

async function startTsume(n) {
  let book;
  try { book = await loadTsume(); } catch (e) { toast(e.message); return; }
  let done = [];
  try {
    // 新しい問題集にない問題（ソルバーで解けなかったもの）は出さない
    done = (await getAllProblems()).filter((x) => x.type === 'tsume')
      .map((x) => { const e = book.bySfen.get(x.sfen.replace(/ \d+$/, '')); return e ? withTsumeData(x, e) : null; })
      .filter((x) => x && x.mateIn === n);
  } catch { /* 無視 */ }
  const byId = new Map(done.map((x) => [x.id, x]));
  // 間違えた問題を最大3問、残りはまだ解いていない問題からランダムに
  const retry = done.filter((x) => x.box === 0 && x.tries > 0).sort(() => Math.random() - 0.5).slice(0, 3);
  const fresh = book[n].filter((e) => !byId.has('tsume:' + e.sfen)).sort(() => Math.random() - 0.5).slice(0, 10 - retry.length);
  const queue = [...retry, ...fresh.map((e) => withTsumeData({
    id: 'tsume:' + e.sfen, type: 'tsume', sfen: e.sfen + ' 1', prevTo: null, box: 0, tries: 0, correct: 0, lastAt: 0,
  }, e))];
  if (!queue.length) { toast('この手数の問題は全部解きました'); return; }
  beginPractice(queue, 'tsume');
}
const ptype = (x) => x.type || 'mistake';
// 悪手のやり直しで、実戦の手が最善からこれ以内なら悪手ではなかったとして問題から外す
const MISTAKE_MIN_LOSS = 30;

// 前に記録した対局の解析結果から、詰み筋の問題を作り直す（この機能より前の記録のため）
async function backfillProblems() {
  try {
    const games = await getAllGames();
    const have = new Set((await getAllProblems()).map((x) => x.id));
    for (const g of games) {
      if (g.problemsV >= 2 || !g.results || g.results.length !== g.moves.length + 1) continue;
      const game = { startSfen: g.startSfen, moves: g.moves.map((u) => ({ move: usiToMove(u) })), header: g.header || {} };
      for (const pb of buildProblems(game, { results: g.results }, null)) if (pb.type === 'mate' && !have.has(pb.id)) await putProblem(pb);
      g.problemsV = 2;
      await putGame(g);
    }
  } catch (e) { console.error(e); }
  // 前に作った次の一手・悪手のやり直しのうち、手番側がはっきり不利な局面（-300以下）のものを消す（次の一手はv39、やり直しはv58より前の問題のため）
  try {
    const nexts = (await getAllProblems()).filter((x) => (x.type === 'next' || ptype(x) === 'mistake') && x.cp == null);
    if (nexts.length) {
      const ev = new Map();
      for (const g of await getAllGames()) {
        if (!g.results || g.results.length !== g.moves.length + 1) continue;
        const game = { startSfen: g.startSfen, moves: g.moves.map((u) => ({ move: usiToMove(u) })) };
        for (const [k, v] of sideEvals(game, g.results)) ev.set(k, v);
      }
      for (const x of nexts) {
        const cp = ev.get(x.sfen);
        if (cp == null) continue;
        if (cp <= NEXT_MIN_CP) await deleteProblem(x.id);
        else { x.cp = cp; await putProblem(x); }
      }
    }
  } catch (e) { console.error(e); }
}

// 問題の種類を選ぶ画面
async function openPracticeMenu() {
  await backfillProblems();
  let probs = [];
  try { probs = await getAllProblems(); } catch { /* 無視 */ }
  probs = probs.filter((x) => ptype(x) !== 'tsume');
  const cnt = (t) => probs.filter((x) => (t === 'all' || ptype(x) === t) && x.box < MASTERED).length;
  // 詰将棋集の進み具合
  let solved = {};
  let book = null;
  try { book = await loadTsume(); } catch { /* 無視 */ }
  try {
    for (const x of (await getAllProblems()).filter((y) => y.type === 'tsume' && y.correct > 0)) {
      const e = book && book.bySfen.get(x.sfen.replace(/ \d+$/, ''));
      if (e) solved[e.n] = (solved[e.n] || 0) + 1; // 手数は新しい問題集のもので数える
    }
  } catch { /* 無視 */ }
  for (const n of [3, 5, 7, 9, 11]) $(`btnTs${n}`).textContent = `${n}手詰め（正解 ${solved[n] || 0}/${book ? book[n].length : '?'}）`;
  $('btnPmMistake').textContent = `自分の悪手のやり直し（${cnt('mistake')}問）`;
  $('btnPmNext').textContent = `次の一手（${cnt('next')}問）`;
  $('btnPmMate').textContent = `詰み筋（${cnt('mate')}問）`;
  $('btnPmAll').textContent = `全部まぜて（${cnt('all')}問）`;
  $('practiceMenu').classList.remove('hidden');
}

async function startPractice(type = 'all') {
  if (!state.engineReady) { toast('エンジンの準備ができてから始めてください'); return; }
  if (state.mode === 'play') return;
  let probs = [];
  try { probs = await getAllProblems(); } catch { /* 無視 */ }
  probs = probs.filter((x) => ptype(x) !== 'tsume');
  if (type !== 'all') probs = probs.filter((x) => ptype(x) === type);
  let pool = probs.filter((x) => x.box < MASTERED);
  if (!pool.length) pool = probs;
  if (!pool.length) { toast('この種類の問題はまだありません。対局のあとに局後解析すると、棋譜から問題が作られます', 4000); return; }
  // 間違えた回数が多い（箱が小さい）ものほど先に。同じ箱の中はばらばらに
  pool.sort((a, b) => (a.box - b.box) || (Math.random() - 0.5));
  beginPractice(pool.slice(0, 10), type);
}

function beginPractice(queue, type) {
  stopReview();
  engine.stop();
  if (state.mode !== 'practice') state.saved = { game: state.game, branch: state.branch, cursor: state.cursor, flipped: state.flipped, review: { ...state.review } };
  state.mode = 'practice';
  state.practice = { queue, idx: -1, phase: 'ask', item: null, judge: null, right: 0, type };
  $('practiceBar').classList.remove('hidden');
  nextPractice();
}

// 同じ問題をもう一度（出題の頻度は、最初の解答で決めたまま変えない）
function retryPractice() {
  if (state.practice && state.practice.type === 'joseki') { josekiRetry(); return; }
  const pr = state.practice;
  if (pr && pr.phase === 'explore') josekiExploreEnd();
  if (!pr || pr.phase !== 'done') return;
  pr.idx--;
  pr.retry = true;
  nextPractice();
}

// 問題の判定に使う読み。読むたびに最善手が変わらないよう、局面ごとの結果を端末に覚えておき、同じ局面ではいつも同じ結果を使う
const JUDGE_KEY = 'shogi-app:judge1';
let judgeCache = null;
function judgeStore() {
  if (!judgeCache) {
    try { judgeCache = new Map(JSON.parse(localStorage.getItem(JUDGE_KEY) || '[]')); } catch { judgeCache = new Map(); }
  }
  return judgeCache;
}
function judgeSearch(sfen, multipv, go) {
  const key = `${multipv}|${sfen.split(' ').slice(0, 3).join(' ')}`;
  const c = judgeStore().get(key);
  if (c) return Promise.resolve({ lines: c.map(([pv, cp, mate]) => ({ pv, cp: cp ?? undefined, mate: mate ?? undefined })) });
  return engine.searchOnce({ sfen, multipv, go }).then((r) => {
    const ls = r ? r.lines.filter((l) => l && l.pv && l.pv[0]) : [];
    if (ls.length) {
      const m = judgeStore();
      m.set(key, ls.map((l) => [l.pv.slice(0, 10), l.cp ?? null, l.mate ?? null]));
      while (m.size > 1500) m.delete(m.keys().next().value);
      try { localStorage.setItem(JUDGE_KEY, JSON.stringify([...m])); } catch { /* 容量が足りなければ覚えない */ }
    }
    return r;
  });
}

function nextPractice() {
  if (state.practice && state.practice.type === 'joseki') { josekiNext(); return; }
  const pr = state.practice;
  if (!pr) return;
  const retry = !!pr.retry;
  pr.retry = false;
  pr.retrying = retry;
  pr.idx++;
  if (pr.idx >= pr.queue.length) {
    toast(`おわり（${pr.queue.length}問中 ${pr.right}問正解）`, 3500);
    endPractice();
    return;
  }
  const it = pr.queue[pr.idx];
  pr.item = it;
  pr.phase = 'ask';
  pr.lines = null;
  state.game = { startSfen: it.sfen, moves: [], header: {}, result: '', summary: '', meta: { mySide: null } };
  state.branch = null;
  state.cursor = 0;
  state.selected = null;
  const pos = new Position(it.sfen);
  state.flipped = pos.turn === GOTE;
  const no = `${PTYPE[ptype(it)]} ${pr.idx + 1}/${pr.queue.length}`;
  const turnJa = pos.turn === SENTE ? '☗先手' : '☖後手';
  pr.mateLeft = it.mateIn || 0;
  if (isMateType(it)) {
    pr.judge = null;
    if (ptype(it) === 'tsume') {
      // 正解手順は問題集に入っている（ソルバーで解いたもの）。判定もソルバーで行うのでエンジンは使わない（v77）
      pr.tsumeCount = 0;
      pr.tsumeFutile = 0;
      $('practiceInfo').textContent = `${no}　${it.mateIn}手詰め（${turnJa}の番）。王手の連続で詰ませてください`;
    } else {
      $('practiceInfo').textContent = `${no}　${turnJa}の番。${it.mateIn}手で詰ませてください`;
    }
  } else {
    // 判定用の解析を先に始めておく
    pr.judge = judgeSearch(it.sfen, 5, 'go movetime 2000');
    // 次の一手・悪手のやり直しで、手番側がはっきり不利な局面（-300以下）だとわかったら、その問題は外して次へ
    if (ptype(it) === 'next' || ptype(it) === 'mistake') {
      pr.judge.then(async (res) => {
        if (state.practice !== pr || pr.item !== it || pr.phase !== 'ask' || !res || !res.lines.length) return;
        const ls = res.lines.filter((l) => l && l.pv && l.pv[0]);
        const best = Math.max(...ls.map(lineValue));
        // 悪手のやり直しで、深く読むと実戦の手が最善かほぼ最善（差30以内）なら、悪手ではなかったので外す
        // （局後解析の読みが浅く、悪手と見誤った問題。答えが実戦と同じ手になってしまう）
        const playedLine = ptype(it) === 'mistake' && ls.find((l) => l.pv[0] === it.played);
        const notBad = playedLine && best - lineValue(playedLine) <= MISTAKE_MIN_LOSS;
        if (best > NEXT_MIN_CP && !notBad) return;
        try { await deleteProblem(it.id); } catch { /* 無視 */ }
        toast(notBad ? '深く読むと実戦の手が悪手ではなかったので、この問題は外しました' : '手番側が不利な局面だったので、この問題は外しました', 3000);
        nextPractice();
      });
    }
    if (ptype(it) === 'next') {
      $('practiceInfo').textContent = `${no}　${turnJa}の番。この局面の一手を探してください（2番目の手より大きく良い手があります）`;
    } else {
      const playedJa = moveToJa(pos, usiToMove(it.played), it.prevTo);
      // 前の版で作った問題の「詰みを逃した」は、答えが王手でなければ言い方を直して出す
      let note = it.note || it.kind;
      if (note === '詰みを逃した') {
        try { const q = pos.clone(); q.applyMove(usiToMove(it.best)); if (!q.inCheck()) note = '必至を逃した'; } catch { /* 無視 */ }
      }
      $('practiceInfo').textContent = `${no}　実戦では ${playedJa}（${note}）。もっと良い手を指してください`;
    }
  }
  $('btnPracticeShow').classList.remove('hidden');
  $('btnPracticeUndo').classList.add('hidden');
  // 詰将棋は解いている途中でも次の問題へ進める（v78）
  $('btnPracticeNext').classList.toggle('hidden', ptype(it) !== 'tsume');
  $('btnPracticeRetry').classList.add('hidden');
  $('btnPracticeExplore').classList.add('hidden');
  pr.beforeExplore = null;
  renderCandidates([], `${pos.turn === SENTE ? '☗先手' : '☖後手'}の番です。盤上で指してください` + (retry ? '（やり直し）' : ''));
  update();
}

async function answerPractice(mv) {
  if (state.practice && state.practice.type === 'joseki') { josekiAnswer(mv); return; }
  const pr = state.practice;
  if (!pr) return;
  if (pr.phase !== 'ask') return;
  if (isMateType(pr.item)) { answerMate(mv); return; }
  sound();
  pr.phase = 'judging';
  const it = pr.item;
  const pos = new Position(it.sfen);
  state.game.moves = [{ move: mv, comment: '' }];
  state.cursor = 1;
  state.selected = null;
  update();
  renderCandidates([], '判定しています…');
  const u = moveToUsi(mv);
  const res = await pr.judge;
  if (state.practice !== pr) return;
  let lines = res ? res.lines.filter((l) => l && l.pv && l.pv[0]) : [];
  const bestV = lines.length ? Math.max(...lines.map(lineValue)) : 0;
  let myV = null;
  const hit = lines.find((l) => l.pv[0] === u);
  if (hit) myV = lineValue(hit);
  else if (u === it.best) myV = bestV;
  else {
    const p2 = pos.clone();
    p2.applyMove(mv);
    if (!p2.legalMoves().length) myV = 99999; // 詰ませた
    else {
      const r2 = await judgeSearch(p2.toSfen(), 1, 'go movetime 1000');
      if (state.practice !== pr) return;
      if (r2 && r2.lines[0]) myV = -lineValue(r2.lines[0]);
    }
  }
  const loss = myV == null ? 9999 : Math.max(0, bestV - myV);
  // 実戦と同じ手は「もっと良い手」ではないので不正解にする
  const ok = u !== it.played && (u === it.best || loss <= 80);
  pr.lines = lines;
  pr.phase = 'done';
  if (ok && !pr.retrying) pr.right++;
  // 出題の頻度を更新（やり直しのときは変えない）
  if (!pr.retrying) {
    const upd = { ...it, tries: it.tries + 1, correct: it.correct + (ok ? 1 : 0), box: ok ? Math.min(MASTERED, it.box + 1) : 0, lastAt: Date.now() };
    try { await putProblem(upd); pr.queue[pr.idx] = upd; } catch { /* 無視 */ }
  }
  const myJa = moveToJa(pos, mv, it.prevTo);
  // 最善手は、いま深く読んだ結果を優先して示す
  const bestU = lines[0] ? lines[0].pv[0] : it.best;
  const bestJa = moveToJa(pos, usiToMove(bestU), it.prevTo);
  const head = ok
    ? (u === bestU ? `正解！ ${myJa}は最善手です` : `正解！ ${myJa}も好手です（最善は${bestJa}）`)
    : `不正解：${u === it.played ? '実戦と同じ手です。' : ''}${myJa}は最善より${loss >= 9999 ? '大きく' : loss}損です。もう一度か、答えを見てください`;
  $('practiceInfo').textContent = `復習 ${pr.idx + 1}/${pr.queue.length}　${head}`;
  $('btnPracticeNext').classList.remove('hidden');
  $('btnPracticeRetry').classList.remove('hidden');
  $('btnPracticeExplore').classList.remove('hidden');
  $('btnPracticeExplore').textContent = '検討';
  pr.wrong = !ok;
  pr.lines = lines;
  // 不正解のときは答え（最善手・候補手）を出さない。「答えを見る」で出す
  $('btnPracticeShow').classList.toggle('hidden', ok);
  if (ok) revealCandidates(pos, lines);
  else { state.candidates = []; renderArrows(); renderCandidates([], '答えを見るか、もう一度指してください'); }
}

function revealCandidates(pos, lines) {
  // 出題局面での候補手を見せる（盤は指した後の局面なので、表示だけ問題の局面で作る）
  const el = $('candidates');
  el.innerHTML = '';
  lines.forEach((ln, i) => {
    const s = senteScore(ln, pos.turn);
    const row = document.createElement('div');
    row.className = 'cand' + (i === 0 ? ' first' : '');
    row.innerHTML = '<span class="no"></span><span class="mv"></span><span class="sc"></span><span class="pv"></span>';
    const ja = pvToJa(pos, ln.pv, state.practice && state.practice.item ? state.practice.item.prevTo : null);
    row.querySelector('.no').textContent = i + 1;
    row.querySelector('.mv').textContent = ja[0] || '';
    row.querySelector('.sc').textContent = fmtScore(s);
    row.querySelector('.pv').textContent = ja.slice(1).join(' ');
    el.appendChild(row);
  });
  if (lines[0]) setEval(senteScore(lines[0], pos.turn), lines[0].depth);
}

// 詰み筋: 攻める側の手を1手ずつ判定し、受ける側はエンジンが最善で応じる
async function answerMate(mv) {
  const pr = state.practice;
  const it = pr.item;
  sound();
  pr.phase = 'judging';
  state.game.moves.push({ move: mv, comment: '' });
  state.cursor = state.game.moves.length;
  state.selected = null;
  update();
  const ps = positions();
  const after = ps[ps.length - 1];
  const no = `${PTYPE[ptype(it)]} ${pr.idx + 1}/${pr.queue.length}`;
  if (ptype(it) === 'tsume') { await answerTsume(mv, after, ps[ps.length - 2], no); return; }
  if (!after.legalMoves().length && after.inCheck()) { finishMate(true, '詰みました！'); return; }
  if (pr.judge) { await pr.judge; pr.judge = null; } // 裏の計算が終わるのを待ってからエンジンを使う
  if (state.practice !== pr || pr.item !== it) return;
  const used = state.game.moves.length; // ここまでの手数（攻め方の手を含む）
  const attacker = 1 - after.turn;
  if (used === 1) pr.futCredit = 0;
  const budget = it.mateIn + (pr.futCredit || 0); // 受け方が指した無駄合い（合駒と取る手の2手ずつ）は手数に数えない（v75）
  let reply = null;
  // 確かめた正解手順どおりに進んでいるあいだは、エンジンで読み直さずに受け方も正解手順の手を指す
  // （エンジンは長手数の詰みを短い時間で読み切れず、正しい手を「詰みがなくなりました」と判定することがあるため）。
  // ただし正解手順の受けが無駄合い（打った合駒を次の手で取る）なら使わず、読み直す
  const sol = it.solOk ? it.solution : [];
  if (sol.length > used && state.game.moves.every((m, i) => moveToUsi(m.move) === sol[i])) {
    const sm = usiToMove(sol[used]);
    const nx = sol[used + 1] ? usiToMove(sol[used + 1]) : null;
    if (after.isLegal(sm) && !(sm.drop && nx && !nx.drop && nx.to === sm.to)) {
      // 正解手順の受けが合駒で、それを取っても詰むなら無駄合いなので使わない（v76）
      reply = sm;
    }
  }
  if (!reply) {
    renderCandidates([], '判定しています…');
    let res = await engine.searchOnce({ sfen: after.toSfen(), multipv: 1, go: 'go movetime 1000' });
    if (state.practice !== pr) return;
    // 1秒で詰みが見つからなければ、長めに読み直してから決める
    if (!(res && res.lines[0] && res.lines[0].mate != null && res.lines[0].mate < 0)) {
      renderCandidates([], '判定しています…（長めに読んでいます）');
      res = await engine.searchOnce({ sfen: after.toSfen(), multipv: 1, go: 'go movetime 5000' });
      if (state.practice !== pr) return;
    }
    const l = res && res.lines[0];
    if (!(l && l.mate != null && l.mate < 0)) { finishMate(false, '詰みがなくなりました（エンジンが5秒読んでも詰みを見つけられませんでした）'); return; }
    reply = res.bestmove ? usiToMove(res.bestmove) : null;
    // 受ける側から見て負けの詰みがあり、残りの手数に収まっていれば正しい手
    // エンジンの手数では長いとき、またはエンジンの応手が合駒（駒を打つ手）のときは、無駄合いを除いて数え直す
    if (used + Math.abs(l.mate) > budget || (reply && reply.drop)) {
      const r = await mateWithoutFutile(after, attacker, pr, ps[ps.length - 2], mv);
      if (!r) return; // 問題を終えた・切り替えた
      if (r.escape) { finishMate(false, '詰みがなくなりました'); return; }
      if (!r.reply) { finishMate(true, '詰みました！（残る受けは無駄合いだけです）'); return; }
      if (used + r.left > budget) { finishMate(false, 'まだ詰みますが、手数が長くなりました'); return; }
      reply = r.reply;
      if (r.futile) pr.futCredit = (pr.futCredit || 0) + 2;
    }
  }
  // 受け方の応手
  await new Promise((r) => setTimeout(r, 400));
  if (state.practice !== pr) return;
  if (!after.isLegal(reply)) { finishMate(false, '判定できませんでした'); return; }
  sound();
  state.game.moves.push({ move: reply, comment: '' });
  state.cursor = state.game.moves.length;
  pr.phase = 'ask';
  update();
  const rest = it.mateIn + (pr.futCredit || 0) - state.game.moves.length;
  $('practiceInfo').textContent = `${no}　正しい手です。続けて詰ませてください（残り${rest}手${pr.futCredit ? '、無駄合いの2手は数えません' : ''}）`;
  renderCandidates([], '続けて指してください');
}

// 詰将棋の判定（v77）：王手の連続だけで読む詰将棋ソルバー（js/tsume.js）を使う
// エンジンの詰み手数は、王手でない手を含む読み筋や無駄合いを含んだ手数なので、詰将棋の判定には使わない
// 手数は無駄合い（合駒してすぐ取られ、2手しか伸びない。打つ合駒も駒を動かす合駒も）を除いて数える
const TSUME_CAP = 100000; // ソルバーの読みの上限（局面の数）
let tsumeWorker = null;
let tsumeSeq = 0;
const tsumeWait = new Map();
function tsumeAsk(msg) {
  if (!tsumeWorker) {
    tsumeWorker = new Worker('js/tsume_worker.js', { type: 'module' });
    tsumeWorker.onmessage = (ev) => {
      const f = tsumeWait.get(ev.data.id);
      if (f) { tsumeWait.delete(ev.data.id); f(ev.data); }
    };
    tsumeWorker.onerror = (e) => {
      console.error(e);
      for (const f of tsumeWait.values()) f({ limit: true, error: 'worker' });
      tsumeWait.clear();
      tsumeWorker = null;
    };
  }
  const id = ++tsumeSeq;
  return new Promise((resolve) => { tsumeWait.set(id, resolve); tsumeWorker.postMessage({ ...msg, id }); });
}

// 1手ごとの正解・不正解は出さない（v78。Akitack の希望）。受け方はソルバーでいちばん長い受けを指し、
// 詰んだときに、正解手順より手数が長ければ「より短い手数の手順があります」と伝える
async function answerTsume(mv, after, before, no) {
  const pr = state.practice;
  const it = pr.item;
  const used = state.game.moves.length; // 指した手の数（攻め方のこの手を含む）
  if (used === 1) { pr.tsumeCount = 0; pr.tsumeFutile = 0; pr.tsumeHist = []; }
  // 王手でない手は指せない（v79）：盤を戻して知らせる
  if (!after.inCheck()) {
    state.game.moves.pop();
    state.cursor = state.game.moves.length;
    pr.phase = 'ask';
    update();
    $('practiceInfo').textContent = `${no}　その手は王手ではありません`;
    tsumeUndoButton();
    return;
  }
  const counted = (pr.tsumeCount || 0) + 1; // 無駄合いを除いて数えた、この手までの手数
  if (!after.legalMoves().length) {
    if (after.inCheck()) { finishTsume(counted); return; }
  }
  let reply = null;
  let futile = false;
  const sol = it.solution || [];
  const onSol = sol.length >= used && state.game.moves.every((m, i) => moveToUsi(m.move) === plainUsi(sol[i]));
  if (onSol && sol.length === used) { finishTsume(counted); return; } // 正解手順の最後：受けは無駄合いだけ
  if (onSol) {
    // 正解手順どおりなら、受け方も正解手順の手を指す
    reply = usiToMove(plainUsi(sol[used]));
    futile = sol[used].endsWith('!');
  } else if (after.inCheck()) {
    renderCandidates([], '受け方が考えています…');
    // 受けが無駄合いだけ（＝詰み）かを見分けるため、2手以上は読む
    const r = await tsumeAsk({ problem: it.id, sfen: after.toSfen(), prevSfen: before.toSfen(), prevMove: moveToUsi(mv), maxLeft: Math.max(it.counted - counted, 2), cap: TSUME_CAP });
    if (state.practice !== pr || pr.item !== it) return;
    if (r.value === 0) { finishTsume(counted); return; }
    if (!r.limit && r.move) { reply = usiToMove(r.move); futile = r.value != null && r.futile; }
  }
  if (!reply) {
    // 王手でない手のあとや、読み切れないとき・詰まなくなったときは、エンジンの手で受ける（詰みがなくなっても知らせない）
    reply = await defenderMove(after);
    if (state.practice !== pr || pr.item !== it) return;
    if (!reply) { finishMate(false, '受け方に指せる手がありません'); return; }
  }
  // 待ったで戻せるよう、この手を指す前の数え方を覚えておく
  (pr.tsumeHist = pr.tsumeHist || []).push({ count: pr.tsumeCount || 0, futile: pr.tsumeFutile || 0 });
  // 無駄合いは、合駒とそれを取る手の2手を数えない
  if (futile) pr.tsumeFutile = (pr.tsumeFutile || 0) + 1;
  pr.tsumeCount = futile ? counted - 1 : counted + 1;
  await new Promise((r) => setTimeout(r, 400));
  if (state.practice !== pr || pr.item !== it) return;
  if (!after.isLegal(reply)) { finishMate(false, '判定できませんでした'); return; }
  sound();
  state.game.moves.push({ move: reply, comment: '' });
  state.cursor = state.game.moves.length;
  pr.phase = 'ask';
  update();
  $('practiceInfo').textContent = `${no}　${it.mateIn}手詰め。続けて指してください`;
  renderCandidates([], '続けて指してください');
  tsumeUndoButton();
}

// 詰将棋の「待った」：攻め方の手と受け方の応手を1組戻す（v79）
function tsumeUndoButton() {
  const pr = state.practice;
  const on = !!pr && pr.item && ptype(pr.item) === 'tsume' && pr.phase === 'ask' && state.game.moves.length >= 2;
  $('btnPracticeUndo').classList.toggle('hidden', !on);
}
function tsumeUndo() {
  const pr = state.practice;
  if (!pr || pr.phase !== 'ask' || ptype(pr.item) !== 'tsume' || state.game.moves.length < 2) return;
  state.game.moves.splice(-2, 2);
  state.cursor = state.game.moves.length;
  state.selected = null;
  const h = (pr.tsumeHist || []).pop() || { count: 0, futile: 0 };
  pr.tsumeCount = h.count;
  pr.tsumeFutile = h.futile;
  update();
  const no = `${PTYPE[ptype(pr.item)]} ${pr.idx + 1}/${pr.queue.length}`;
  $('practiceInfo').textContent = `${no}　${pr.item.mateIn}手詰め。1手戻しました`;
  renderCandidates([], '続けて指してください');
  tsumeUndoButton();
}

// 詰んだとき：無駄合いを除いた手数が正解手順より長ければ、短い手順があることを伝える
function finishTsume(counted) {
  const it = state.practice.item;
  const fut = state.practice.tsumeFutile ? '（無駄合いとそれを取る手は手数に数えません）' : '';
  if (counted <= it.counted) finishMate(true, '詰みました！' + fut);
  else finishMate(false, `詰みました。ただ、より短い手数の手順があります${fut}`);
}

// 受け方の手（ソルバーで決められないとき）：エンジンの最善手。エンジンが使えなければ合法手の1つ目
async function defenderMove(pos) {
  const ms = pos.legalMoves();
  if (!ms.length) return null;
  if (state.engineReady) {
    try {
      const r = await engine.searchOnce({ sfen: pos.toSfen(), multipv: 1, go: 'go movetime 500' });
      const m = r && r.bestmove ? usiToMove(r.bestmove) : null;
      if (m && pos.isLegal(m)) return m;
    } catch { /* 無視 */ }
  }
  return ms[0];
}

// 受け方の手を1つずつ読み、無駄合いを除いた残りの手数がいちばん長い受けを選ぶ
// 返り値：{ left, reply }。無駄合いしか受けがなければ reply は null（詰み）。逃れる受けがあれば { escape: true }。途中で問題が変わったら null
async function mateWithoutFutile(after, attacker, pr, pre, atk) {
  renderCandidates([], '判定しています…（合駒を調べています）');
  // 受け方の手を全部読み、それぞれのあとの詰み手数（受け方の手を含む）を出す
  const res = [];
  for (const d of after.legalMoves()) {
    const p2 = after.clone();
    p2.applyMove(d);
    let r2 = await engine.searchOnce({ sfen: p2.toSfen(), multipv: 1, go: `go movetime ${d.drop ? 400 : 600}` });
    if (state.practice !== pr) return null;
    // 短い時間で詰みが見つからなければ、長めに読み直してから「逃れ」とする
    if (!(r2 && r2.lines[0] && r2.lines[0].mate > 0)) r2 = await engine.searchOnce({ sfen: p2.toSfen(), multipv: 1, go: 'go movetime 2500' });
    if (state.practice !== pr) return null;
    const l2 = r2 && r2.lines[0];
    if (!(l2 && l2.mate != null && l2.mate > 0)) return { escape: true };
    const cap = capturesDrop(d, l2.pv);
    // 読み筋が合駒を取らない別の詰みでも、合駒を取って即詰むなら取る手の読み筋として扱う（v76）
    const cm = !cap && d.drop ? captureMates(p2, d.to) : null;
    if (cm) { res.push({ d, raw: 2, left: 2, cap: true, capMove: cm }); continue; }
    res.push({ d, raw: 1 + l2.mate, left: 1 + l2.mate - 2 * pvFutile(p2, l2.pv, attacker), cap, capMove: cap ? usiToMove(l2.pv[0]) : null });
  }
  // 手数は、読み筋の中の無駄合い（打った駒をすぐ取られる）を2手ずつ引いた left で比べる（v71）
  const others = res.filter((x) => !x.cap);
  const realMax = others.length ? Math.max(...others.map((x) => x.left)) : null;
  // 無駄合いの見分け方（Akitackの定義：合駒してそれが直後に取られ、手数がその2手しか伸びない）
  // 1) ほかの受け（合駒でない手）より2手しか長くならない
  // 2) 王手をかけた駒がそのまま合駒を取る（▲８五香 △８四角 ▲同香）とき、その升へ最初から指す手（▲８四香）が指せるなら無駄合い（v73）
  // 合駒しか受けがない（合駒が絶対手）ときは、取ればすぐ詰む合駒だけを無駄合いにする（v72。▲１一龍 △１二角 は無駄合いではない）
  // 無駄合いは「合駒と取る手の2手を除いた手数」（eff）で比べる。それがいちばん長い受けなら、受け方はその無駄合いを指し、
  // 2手は手数に数えない（v75。▲８五香は「無駄合い請求」の手で、▲８四香より2手長くなっても正解。玉が逃げると早く詰むので逃げない）
  const altCache = new Map();
  const altRest = async (to, cands) => {
    if (altCache.has(to)) return altCache.get(to);
    let best = null;
    for (const m of cands) {
      if (!pre.isLegal(m)) continue;
      const q = pre.clone();
      q.applyMove(m);
      const r3 = await engine.searchOnce({ sfen: q.toSfen(), multipv: 1, go: 'go movetime 800' });
      if (state.practice !== pr) return undefined;
      const l3 = r3 && r3.lines[0];
      if (l3 && l3.mate != null && l3.mate < 0) {
        const v = -l3.mate - 2 * pvFutile(q, l3.pv, attacker);
        if (best == null || v < best) best = v;
      }
    }
    altCache.set(to, best);
    return best;
  };
  for (const x of res) {
    x.eff = x.left;
    if (!x.cap) continue;
    if (realMax == null) { if (x.left <= 2) { x.futile = true; x.eff = 0; } continue; }
    if (x.left <= realMax + 2) { x.futile = true; x.eff = x.left - 2; continue; }
    if (!pre || !atk || !x.capMove || x.capMove.from !== atk.to) continue;
    const to = x.d.to;
    const cands = (atk.drop ? [{ drop: atk.drop, to }] : [{ from: atk.from, to, promote: false }, { from: atk.from, to, promote: true }])
      .filter((m) => { try { return pre.isLegal(m); } catch { return false; } });
    if (!cands.length) continue;
    x.futile = true;
    x.eff = x.left - 2;
    // 短い読みは合駒のあとの手数を長めに出すことがあるので、最初からその升へ指した局面の手数でも見て、短いほうを使う
    const a = await altRest(to, cands);
    if (a === undefined) return null;
    if (a != null) x.eff = Math.min(x.eff, a);
  }
  // いちばん長く逃れる受け（同じ手数なら無駄合いでない手、合駒でない手）を応手にする
  res.sort((a, b) => b.eff - a.eff || (a.futile ? 1 : 0) - (b.futile ? 1 : 0) || (a.d.drop ? 1 : 0) - (b.d.drop ? 1 : 0));
  const best = res[0];
  if (best.futile && best.eff <= 0) return { left: 0, reply: null }; // 受けが取ればすぐ詰む無駄合いしかない：詰み
  return { left: best.eff, reply: best.d, futile: !!best.futile };
}

async function finishMate(ok, msg) {
  const pr = state.practice;
  const it = pr.item;
  pr.phase = 'done';
  $('btnPracticeUndo').classList.add('hidden');
  if (ok && !pr.retrying) pr.right++;
  if (!pr.retrying) {
    const upd = { ...it, tries: it.tries + 1, correct: it.correct + (ok ? 1 : 0), box: ok ? Math.min(MASTERED, it.box + 1) : 0, lastAt: Date.now() };
    try { await putProblem(upd); pr.queue[pr.idx] = upd; } catch { /* 無視 */ }
  }
  const sol = pvToJa(new Position(it.sfen), (it.solution || []).map(plainUsi), it.prevTo, 30).join(' ');
  $('practiceInfo').textContent = `${PTYPE[ptype(it)]} ${pr.idx + 1}/${pr.queue.length}　${ok ? '正解！ ' : ''}${msg}` + (ok || !sol ? '' : `。正解手順: ${sol}`);
  $('btnPracticeShow').classList.add('hidden');
  $('btnPracticeNext').classList.remove('hidden');
  $('btnPracticeRetry').classList.remove('hidden');
  $('btnPracticeExplore').classList.remove('hidden');
  $('btnPracticeExplore').textContent = '検討';
  renderCandidates([], ok ? `正解手順の一例: ${sol}` : '「もう一度」で同じ問題をやり直せます');
}

async function revealPractice() {
  if (state.practice && state.practice.type === 'joseki') { josekiShow(); return; }
  const pr = state.practice;
  if (pr && pr.phase === 'explore') josekiExploreEnd();
  // 不正解のあとに「答えを見る」：記録は答えたときに済んでいるので、盤を問題の局面に戻して答えを出すだけ
  const afterWrong = !!pr && pr.phase === 'done' && pr.wrong && !isMateType(pr.item);
  if (!pr || (pr.phase !== 'ask' && !afterWrong)) return;
  if (afterWrong) {
    pr.wrong = false;
    state.game = { ...state.game, moves: [] };
    state.branch = null;
    state.cursor = 0;
    state.selected = null;
    update();
  }
  if (isMateType(pr.item)) {
    pr.phase = 'judging';
    const it0 = pr.item;
    if (pr.judge) await pr.judge; // 正解手順の計算を待つ
    if (state.practice !== pr || pr.item !== it0) return; // 読み切れずに飛ばした
    finishMate(false, '答えを表示しました');
    return;
  }
  pr.phase = 'judging';
  renderCandidates([], '解析しています…');
  const res = await pr.judge;
  if (state.practice !== pr) return;
  const it = pr.item;
  const pos = new Position(it.sfen);
  const lines = res ? res.lines.filter((l) => l && l.pv && l.pv[0]) : [];
  pr.phase = 'done';
  if (!pr.retrying && !afterWrong) {
    const upd = { ...it, tries: it.tries + 1, box: 0, lastAt: Date.now() };
    try { await putProblem(upd); pr.queue[pr.idx] = upd; } catch { /* 無視 */ }
  }
  const bestU = lines[0] ? lines[0].pv[0] : it.best;
  $('practiceInfo').textContent = `復習 ${pr.idx + 1}/${pr.queue.length}　答え: ${moveToJa(pos, usiToMove(bestU), it.prevTo)}`;
  $('btnPracticeShow').classList.add('hidden');
  $('btnPracticeNext').classList.remove('hidden');
  $('btnPracticeRetry').classList.remove('hidden');
  $('btnPracticeExplore').classList.remove('hidden');
  $('btnPracticeExplore').textContent = '検討';
  revealCandidates(pos, lines);
}

// ---- 定跡の勉強 ----
// 選んだ定跡の手順で、自分の手番の手を当てる。判定はエンジンの評価で行い、間違えてもやり直せる
function openJosekiSheet() {
  if (state.mode === 'play') return;
  const lines = studyLines();
  const sel = $('jsStrategy');
  // 戦法の選択肢は開くたびに作り直す（自分の定跡を登録・削除したときのため）
  const isSub = (t) => SUB_RULES.some((r) => r.key === t);
  const keep = sel.value;
  sel.innerHTML = STUDY_TAGS.filter((t) => lines.some((l) => lineTags(l, 0).includes(t) || lineTags(l, 1).includes(t)))
    .map((t) => `<option value="${t}">${isSub(t) ? '　' : ''}${tagName(t)}</option>`).join('');
  if (keep && [...sel.options].some((o) => o.value === keep)) sel.value = keep;
  if (!sel.onchange) {
    sel.onchange = renderJosekiList;
    $('btnJsMine').onclick = () => { $('josekiSheet').classList.add('hidden'); openMyJosekiSheet(); };
    $('jsSide').onchange = renderJosekiList;
    $('jsView').onchange = renderJosekiList;
    $('btnJsClose').onclick = () => $('josekiSheet').classList.add('hidden');
    $('josekiSheet').addEventListener('click', (e) => { if (e.target === $('josekiSheet')) $('josekiSheet').classList.add('hidden'); });
  }
  renderJosekiList();
  // 盤に平手の棋譜を読み込んでいれば、その序盤（40手まで）を問題にできる。プロの棋譜などを自分で読み込んで使う
  const g = state.mode === 'study' ? state.game : state.saved && state.saved.game;
  const gm = g && g.startSfen === STARTPOS && g.moves.length >= 16 ? g.moves.slice(0, 40).map((m) => moveToUsi(m.move)) : null;
  $('btnJsGame').classList.toggle('hidden', !gm);
  $('btnJsGame').onclick = () => {
    const side = Number($('jsSide').value);
    const h = g.header || {};
    const who = side === SENTE ? (h['先手'] || h.sente || '') : (h['後手'] || h.gote || '');
    const l = { fromGame: true, title: `読み込んだ棋譜${who ? `（${who}側）` : ''}`, s: '', g: '', moves: gm.join(' '), points: gamePoints(gm, side) };
    $('josekiSheet').classList.add('hidden');
    startJosekiStudy(l, side);
  };
  $('josekiSheet').classList.remove('hidden');
}

// ---- 自分の定跡の登録：盤の手順（自分で指した手順や、貼り付けた・読み込んだ棋譜）を定跡として端末に保存する ----
const MY_MIN = 4;
function boardLineForJoseki() {
  // 盤で見ている手順（変化を指していればその変化）。問題を解いている間は、その前に盤にあった棋譜
  if (state.mode === 'study') return { g: state.game, moves: line().map((m) => moveToUsi(m.move)), cursor: state.cursor };
  const sv = state.saved;
  if (!sv || !sv.game) return null;
  const mv = sv.game.moves.slice(0, sv.branch ? sv.branch.base : undefined).map((m) => moveToUsi(m.move))
    .concat(sv.branch ? sv.branch.moves.map((m) => moveToUsi(m.move)) : []);
  return { g: sv.game, moves: mv, cursor: sv.cursor };
}

// 戦法の選択肢（大きな戦法の下に細かい戦法）。値は印のキー
function myStrategyOptions(sel, value) {
  const isSub = (t) => SUB_RULES.some((r) => r.key === t);
  sel.innerHTML = STUDY_TAGS.filter((t) => t !== 'mine').map((t) => `<option value="${t}">${isSub(t) ? '　' : ''}${tagName(t)}</option>`).join('');
  sel.value = [...sel.options].some((o) => o.value === value) ? value : 'ibisha';
}
// 細かい戦法を選んだときは、大きな戦法（s・g）と細かい戦法（subS・subG）に分けて保存する
function splitTag(t) {
  const r = SUB_RULES.find((x) => x.key === t);
  return r ? { base: Array.isArray(r.base) ? r.base[0] : r.base, sub: t } : { base: t, sub: null };
}

function openMyJosekiSheet() {
  const src = boardLineForJoseki();
  const ok = src && src.g.startSfen === STARTPOS && src.moves.length >= MY_MIN;
  $('mjForm').classList.toggle('hidden', !ok);
  if (!ok) {
    $('mjInfo').textContent = src && src.g.startSfen !== STARTPOS
      ? '平手の初形から始まる棋譜だけ登録できます'
      : `盤で${MY_MIN}手以上指すか、棋譜を貼り付けて（読み込んで）から開いてください。最初から指したい手順を盤で指していけば、そのまま登録できます`;
  } else {
    const ms = src.moves;
    const end = src.cursor >= MY_MIN && src.cursor < ms.length ? src.cursor : ms.length;
    $('mjInfo').textContent = `盤の手順（${ms.length}手）を、何手目までにするか選んで登録します。いま盤で見ている${src.cursor}手目が初めの値です`;
    const n = $('mjN');
    n.innerHTML = '';
    const ja = movesJa(ms);
    for (let k = MY_MIN; k <= ms.length; k++) n.insertAdjacentHTML('beforeend', `<option value="${k}">${k}手目 ${ja[k - 1]}</option>`);
    n.value = String(end);
    const gm = ms.map((u) => ({ move: usiToMove(u) }));
    const guess = (side) => { const t = detectStrategy(STARTPOS, gm, side); return t === 'unknown' ? 'ibisha' : t; };
    myStrategyOptions($('mjS'), guess(SENTE));
    myStrategyOptions($('mjG'), guess(GOTE));
    const h = src.g.header || {};
    $('mjName').value = '';
    $('mjName').placeholder = h['棋戦'] || h['先手'] ? `例：${[h['先手'], h['後手']].filter(Boolean).join(' 対 ')}` : '例：対ゴキゲン ▲５八金右超急戦';
    $('btnMjSave').disabled = false;
    $('btnMjSave').onclick = async () => {
      if (!state.engineReady) { toast('エンジンの準備ができてから登録してください'); return; }
      const k = Number(n.value);
      const mv = ms.slice(0, k);
      const moves = mv.join(' ');
      const S = splitTag($('mjS').value), G = splitTag($('mjG').value);
      const note = $('mjName').value.trim() || `${tagName($('mjS').value)} 対 ${tagName($('mjG').value)}（${k}手）`;
      // 全部の手をエンジンで読み、互角の手順か、どこで差がついたかを調べる
      $('btnMjSave').disabled = true;
      const r = await evalMyLine(mv, (i) => { $('btnMjSave').textContent = `エンジンで読んでいます… ${i}/${k + 1}`; });
      $('btnMjSave').disabled = false;
      $('btnMjSave').textContent = '登録する';
      if (!r) { toast('読みを中断しました。登録していません'); return; }
      const all = myLines();
      const same = all.findIndex((l) => l.moves === moves);
      const rec = { id: same >= 0 ? all[same].id : `mj${Date.now().toString(36)}`, s: S.base, g: G.base, subS: S.sub, subG: G.sub, note, moves, evals: r.evals, cut: r.cut, cutLoss: r.cutLoss, created: new Date().toISOString() };
      if (same >= 0) all[same] = rec; else all.push(rec);
      try { saveMyLines(all); } catch { toast('保存できませんでした（端末の保存領域がいっぱいかもしれません）'); return; }
      toast(`${same >= 0 ? '同じ手順を上書きしました。' : ''}「${note}」（${k}手）を${myKindText(rec, mv)}として登録しました`, 6000);
      renderMyJosekiList();
    };
  }
  if (!$('btnMjClose').onclick) {
    $('btnMjClose').onclick = () => $('myJosekiSheet').classList.add('hidden');
    $('myJosekiSheet').addEventListener('click', (e) => { if (e.target === $('myJosekiSheet')) $('myJosekiSheet').classList.add('hidden'); });
    $('btnMjStudy').onclick = () => {
      $('myJosekiSheet').classList.add('hidden');
      openJosekiSheet();
      if ([...$('jsStrategy').options].some((o) => o.value === 'mine')) { $('jsStrategy').value = 'mine'; $('jsView').value = 'list'; renderJosekiList(); }
    };
  }
  renderMyJosekiList();
  $('myJosekiSheet').classList.remove('hidden');
}

// 登録する手順の全部の局面をエンジンで読む。{ evals, cut, cutLoss }、シートを閉じたら null
const MY_NODES = 'go nodes 100000';
async function evalMyLine(mv, progress) {
  stopReview();
  engine.stop();
  const pos = new Position();
  const parts = [];
  const vals = [];
  const clip = (v) => Math.max(-9999, Math.min(9999, Math.round(v)));
  for (let i = 0; i <= mv.length; i++) {
    if ($('myJosekiSheet').classList.contains('hidden')) return null;
    progress(i + 1);
    const res = pos.legalMoves().length ? await engine.searchOnce({ sfen: pos.toSfen(), multipv: 1, go: MY_NODES }) : null;
    const l = res && res.lines.find((x) => x && x.pv && x.pv[0]);
    // 指す手がない（詰み）局面は手番側の負け
    const v = l ? clip(lineValue(l)) : -9999;
    vals.push(v);
    if (i < mv.length) parts.push(l ? `${l.pv[0]}:${v}` : '-');
    if (i < mv.length) pos.applyMove(usiToMove(mv[i]));
  }
  parts.push(String(vals[mv.length]));
  let cut = null, cutLoss = null;
  for (let i = 0; i < mv.length; i++) {
    const loss = vals[i] + vals[i + 1]; // 指す前の手番側の値 − 指したあとの（同じ側から見た）値
    if (loss > MY_CUT) { cut = i; cutLoss = Math.round(loss); break; }
  }
  return { evals: parts.join(' '), cut, cutLoss };
}

// 登録した手順の種類の説明
function myKindText(l, mv = l.moves.split(' ')) {
  if (l.cut == null) return l.evals ? '互角の定跡（AIも指す・勉強にも出る）' : '定跡（AIも指す・勉強にも出る）';
  const ja = movesJa(mv.slice(0, l.cut + 1))[l.cut];
  const ai = l.cut >= MY_AI_MIN ? `${l.cut}手目まではAIも指す` : 'AIは使わない';
  return `勉強用の手順（${l.cut + 1}手目${ja}で約${l.cutLoss}の差。${ai}）`;
}

function renderMyJosekiList() {
  const el = $('mjList');
  el.innerHTML = '';
  const all = myLines();
  $('btnMjStudy').classList.toggle('hidden', !all.length);
  if (!all.length) { el.innerHTML = '<div class="pf-sub">まだありません</div>'; return; }
  for (const l of all.slice().reverse()) {
    const ms = l.moves.split(' ');
    const d = document.createElement('div');
    d.className = 'mj-item';
    d.innerHTML = '<div class="mj-text"><span></span><span class="js-sub"></span><span class="js-sub"></span></div><button class="sub mj-del">削除</button>';
    d.querySelector('span').textContent = l.note;
    const tn = (b, sub) => tagName(sub || b);
    const subs = d.querySelectorAll('.js-sub');
    subs[0].textContent = `${tn(l.s, l.subS)} 対 ${tn(l.g, l.subG)}・${ms.length}手　…${movesJa(ms).slice(-3).join(' ')}`;
    subs[1].textContent = myKindText(l);
    d.querySelector('.mj-del').onclick = async () => {
      const r = await confirmSheet(`「${l.note}」を削除しますか？`, '削除');
      if (!r.ok) return;
      saveMyLines(myLines().filter((y) => y.id !== l.id));
      renderMyJosekiList();
    };
    el.appendChild(d);
  }
}

function renderJosekiList() {
  const tag = $('jsStrategy').value;
  const side = Number($('jsSide').value);
  if ($('jsView').value === 'ch') { renderChapterList(tag, side); return; }
  // 選んだ手番の定跡を先に、その戦法がもう一方の手番にしかない定跡はそのあとに（その手番で出す）
  const all = studyLines();
  const mine = all.filter((l) => lineTags(l, side).includes(tag)).map((l) => [l, side]);
  const other = all.filter((l) => !lineTags(l, side).includes(tag) && lineTags(l, 1 - side).includes(tag)).map((l) => [l, 1 - side]);
  const el = $('jsList');
  el.innerHTML = '';
  if (!mine.length && !other.length) { el.innerHTML = `<div class="pf-sub">${tagName(tag)}の定跡はまだありません</div>`; return; }
  const head = (text) => { const d = document.createElement('div'); d.className = 'pf-sub js-head'; d.textContent = text; el.appendChild(d); };
  let headDone = false;
  const list = [...mine, ...other];
  for (const [i, [l, sd]] of list.entries()) {
    if (sd !== side && !headDone) {
      headDone = true;
      head(mine.length ? `${side === SENTE ? '後手' : '先手'}で指す${tagName(tag)}` : `${side === SENTE ? '先手' : '後手'}で${tagName(tag)}の定跡はまだないので、${side === SENTE ? '後手' : '先手'}で指す定跡を出します`);
    }
    const ms = l.moves.split(' ');
    // 最後の数手を見せて、ほかの手順と見分けられるようにする
    const p = new Position();
    const ja = [];
    let prevTo = null;
    for (const u of ms) {
      const mv = usiToMove(u);
      ja.push(moveToJa(p, mv, prevTo));
      prevTo = mv.to;
      p.applyMove(mv);
    }
    const b = document.createElement('button');
    b.innerHTML = `<span></span><span class="js-sub"></span>`;
    b.firstChild.textContent = `${sd === SENTE ? '☗' : '☖'}${l.title}（${ms.length}手・ポイント${studyPoints(l, sd).length}問）`;
    b.lastChild.textContent = `${tagName(l.s)} 対 ${tagName(l.g)}　…${ja.slice(-3).join(' ')}`;
    // 選んだ定跡のあとは、一覧の続きの定跡を順に出す
    b.onclick = () => { $('josekiSheet').classList.add('hidden'); startJosekiStudy(l, sd, list.slice(i + 1)); };
    el.appendChild(b);
  }
}

// 手順を日本語の指し手に（最後の数手を見せる・悪手の説明に使う）
function movesJa(ms) {
  const p = new Position();
  const ja = [];
  let prevTo = null;
  for (const u of ms) {
    const mv = usiToMove(u);
    ja.push(moveToJa(p, mv, prevTo));
    prevTo = mv.to;
    p.applyMove(mv);
  }
  return ja;
}

const CH_KIND = { success: '成功例', even: '互角の変化', fail: '失敗例' };
const CH_POINTS_MAX = 10;

// 章立て：定跡書のように、基本図 → 成功例（相手が悪手を指して狙い筋が決まる）→ 最善を尽くして互角になる変化、の順に指す
function renderChapterList(tag, side) {
  const el = $('jsList');
  el.innerHTML = '';
  const chs = josekiChapters(tag, side).filter((c) => c.vars.length >= 2 || c.success > 0);
  if (!chs.length) { el.innerHTML = `<div class="pf-sub">${side === SENTE ? '先手' : '後手'}で指す${tagName(tag)}の章はまだありません。手番を変えるか、一覧で勉強してください</div>`; return; }
  for (const [i, ch] of chs.entries()) {
    const ms = ch.key.split(' ');
    const b = document.createElement('button');
    b.innerHTML = `<span></span><span class="js-sub"></span>`;
    const cnt = ['success', 'even', 'fail'].filter((k) => ch[k]).map((k) => `${CH_KIND[k]}${ch[k]}`).join('・');
    b.firstChild.textContent = `${side === SENTE ? '☗' : '☖'}${ch.title}（基本図${ms.length}手目・${cnt}）`;
    b.lastChild.textContent = `基本図まで …${movesJa(ms).slice(-3).join(' ')}`;
    b.onclick = () => { $('josekiSheet').classList.add('hidden'); startChapter(ch, chs.slice(i + 1)); };
    el.appendChild(b);
  }
}

// 章の変化を1本ずつ定跡の手順として指す。基本図から先の自分の手を問題にし、定跡のあとのエンジン相手の問題はしない
function chapterQueue(ch, rest = []) {
  const q = ch.vars.map((v, i) => {
    const n = v.line.moves.split(' ').length;
    const pts = [];
    for (let k = ch.base; k < n && pts.length < CH_POINTS_MAX; k++) if (k % 2 === ch.side) pts.push(k);
    const same = ch.vars.filter((x) => x.kind === v.kind);
    const label = `${CH_KIND[v.kind]}${same.length > 1 ? same.indexOf(v) + 1 : ''}`;
    return [{ title: `${ch.title} ${label}`, s: v.line.s, g: v.line.g, moves: v.line.moves, points: pts, noExt: true, chapter: { ...v, base: ch.base, label, idx: i, n: ch.vars.length, rest } }, ch.side];
  });
  return q;
}

function startChapter(ch, rest) {
  const [first, ...q] = chapterQueue(ch, rest);
  startJosekiStudy(first[0], first[1], q);
  toast(`基本図（${ch.base}手目）から、${ch.vars.map((v) => CH_KIND[v.kind]).filter((x, i, a) => a.indexOf(x) === i).join('→')}の順に指します`, 4000);
}

const EXT_MAX = 5; // 定跡の手順が終わったあと、エンジンを相手に続けて指す問題の数
const EXT_PASS = 80; // その先の問題で、最善からこの差までなら正解

// hist：この勉強で前に指した手順 [{ line, side, asked, right }]（前の問題に戻るため）。atEnd：最後の問題から始める
function startJosekiStudy(l, side, queue = [], total = null, hist = [], atEnd = false) {
  if (!state.engineReady) { toast('エンジンの準備ができてから始めてください'); return; }
  stopReview();
  engine.stop();
  if (state.mode !== 'practice') state.saved = { game: state.game, branch: state.branch, cursor: state.cursor, flipped: state.flipped, review: { ...state.review } };
  state.mode = 'practice';
  const points = l.points ? l.points.filter((k) => k % 2 === side) : studyPoints(l, side);
  state.practice = {
    type: 'joseki', line: l, side, moves: l.moves.split(' '), lineLen: l.moves.split(' ').length, points, k: -1, phase: 'ask',
    right: 0, asked: 0, ext: null, queue, total: total || { asked: 0, right: 0, lines: 0 }, hist, seen: new Set(),
  };
  $('practiceBar').classList.remove('hidden');
  if (atEnd && points.length) josekiAsk(points[points.length - 1]);
  else josekiNext();
}

// ---- 前の問題に戻る ----
// その先（エンジン相手）の問題 → 1つ前のその先の問題か、定跡の最後のポイント。ポイント → 1つ前のポイント。最初のポイント → 前の定跡の最後の問題
function josekiPrevTarget() {
  const pr = state.practice;
  if (!pr || pr.type !== 'joseki') return null;
  if (pr.phase === 'judging' || pr.phase === 'wait') return null;
  if (pr.chEnd) return pr.points.length ? { k: pr.points[pr.points.length - 1] } : null;
  if (pr.ext) {
    if (pr.ext.n > 1) return { k: pr.k - 2, ext: true };
    return pr.points.length ? { k: pr.points[pr.points.length - 1] } : pr.hist.length ? { line: true } : null;
  }
  const prev = pr.points.filter((x) => x < pr.k);
  if (prev.length) return { k: prev[prev.length - 1] };
  return pr.hist.length ? { line: true } : null;
}

function josekiPrev() {
  const pr = state.practice;
  const t = josekiPrevTarget();
  if (!t) return;
  if (pr.phase === 'explore') josekiExploreEnd();
  pr.beforeExplore = null;
  if (t.line) {
    // 前の定跡に戻る。前の定跡の分の通算は引いておく（もう一度数えるので）
    const h = pr.hist[pr.hist.length - 1];
    const tot = pr.total;
    tot.lines--; tot.asked -= h.asked; tot.right -= h.right;
    startJosekiStudy(h.line, h.side, [[pr.line, pr.side], ...pr.queue], tot, pr.hist.slice(0, -1), true);
    return;
  }
  pr.chEnd = false;
  if (t.ext) {
    pr.ext.n--;
    pr.moves = pr.moves.slice(0, t.k);
  } else if (pr.ext) {
    pr.ext = null;
    pr.moves = pr.moves.slice(0, pr.lineLen);
  }
  josekiAsk(t.k);
}

function updatePrevBtn() {
  const pr = state.practice;
  const show = !!pr && pr.type === 'joseki' && pr.phase !== 'explore' && !!josekiPrevTarget();
  $('btnPracticePrev').classList.toggle('hidden', !show);
}

function josekiSetBoard(n) {
  const pr = state.practice;
  state.game = { startSfen: STARTPOS, moves: pr.moves.slice(0, n).map((u) => ({ move: usiToMove(u), comment: '' })), header: {}, result: '', summary: '', meta: { mySide: null } };
  state.branch = null;
  state.cursor = n;
  state.selected = null;
}

function josekiPos(n) {
  const p = new Position();
  for (const u of state.practice.moves.slice(0, n)) p.applyMove(usiToMove(u));
  return p;
}

function josekiHead() {
  const pr = state.practice;
  if (pr.ext) return `${pr.line.title}　その先 ${pr.ext.n}/${EXT_MAX}（${pr.k + 1}手目）`;
  const i = pr.points.indexOf(pr.k);
  return `${pr.line.fromGame ? '' : '定跡 '}${pr.line.title}　ポイント${i + 1}/${pr.points.length}（${pr.k + 1}手目）`;
}

const josekiWord = () => (state.practice.line.fromGame ? '棋譜' : '定跡');

// 次の問題へ。定跡のポイント → その先（エンジン相手に5問）→ 同じ戦法の次の定跡
async function josekiNext() {
  const pr = state.practice;
  if (!pr.ext) {
    // ポイントの手だけを問題にし、あいだの手は進めておく
    const k = pr.points.find((x) => x > pr.k);
    if (k != null) { josekiAsk(k); return; }
    if (pr.line.noExt) { chapterVarEnd(); return; }
    // 定跡の手順が終わったら、その先をエンジン相手に続ける
    pr.moves = pr.moves.slice(0, pr.lineLen);
    pr.ext = { n: 0 };
  }
  if (pr.ext.n >= EXT_MAX) { josekiLineDone(); return; }
  // 相手の番ならエンジンが指す
  let pos = josekiPos(pr.moves.length);
  if (pos.turn !== pr.side) {
    josekiSetBoard(pr.moves.length);
    update();
    $('practiceInfo').textContent = `${pr.line.title}　その先：相手が考えています…`;
    $('btnPracticeNext').classList.add('hidden');
    pr.phase = 'wait';
    const r = await judgeSearch(pos.toSfen(), 1, 'go movetime 800');
    if (state.practice !== pr) return;
    const u = r && r.lines[0] && r.lines[0].pv && r.lines[0].pv[0];
    if (!u || u === 'resign' || u === 'win') { josekiLineDone(); return; }
    pr.moves.push(u);
    sound();
    pos = josekiPos(pr.moves.length);
  }
  if (!pos.legalMoves().length) { josekiLineDone(); return; }
  pr.ext.n++;
  josekiAsk(pr.moves.length);
}

function josekiAsk(k) {
  const pr = state.practice;
  pr.k = k;
  pr.phase = 'ask';
  // 前の問題に戻って解き直した問題は、正解数・問題数に数えない
  const key = `${pr.ext ? 'e' : 'p'}${k}`;
  pr.first = !pr.seen.has(key);
  pr.seen.add(key);
  pr.lines = null;
  josekiSetBoard(k);
  state.flipped = pr.side === GOTE;
  const pos = josekiPos(k);
  pr.judge = judgeSearch(pos.toSfen(), pr.ext ? 3 : 5, 'go movetime 1500');
  let ask = pr.ext ? '定跡のあとの局面です。よい手を指してください' : `${josekiWord()}の手を指してください`;
  const c = pr.line.chapter;
  // 自分の定跡（一覧から）：前の問題からここまでに大きく損した手があれば知らせる
  if (!c && !pr.ext && pr.line.bads && pr.line.bads.length) {
    const i = pr.points.indexOf(k);
    const prev = i > 0 ? pr.points[i - 1] : -1;
    const b = pr.line.bads.find((x) => x.ply < k && x.ply > prev);
    if (b) {
      const bp = josekiPos(b.ply);
      const prevTo = b.ply > 0 ? usiToMove(pr.moves[b.ply - 1]).to : null;
      const ja = moveToJa(bp, usiToMove(pr.moves[b.ply]), prevTo);
      const best = moveToJa(bp, usiToMove(b.best), prevTo);
      const mine = b.ply % 2 === pr.side;
      ask = `${ja}は${mine ? 'こちらの' : ''}悪手です（最善は${best}、評価値で約${b.loss}の損）。${mine ? 'この手順はここから不利になります。続きの手を指してください' : 'とがめる手を指してください'}`;
    }
  }
  if (c) {
    const i = pr.points.indexOf(k);
    const prev = i > 0 ? pr.points[i - 1] : c.base - 1;
    const pre = i === 0 ? `基本図（${c.base}手目）から、${c.label}（${c.idx + 1}/${c.n}）。` : '';
    // 成功例：相手の悪手（やらせの手）を、指されたところで知らせる
    if (c.bad && c.bad.ply < k && c.bad.ply > prev) {
      const bp = josekiPos(c.bad.ply);
      const prevTo = c.bad.ply > 0 ? usiToMove(pr.moves[c.bad.ply - 1]).to : null;
      const ja = moveToJa(bp, usiToMove(pr.moves[c.bad.ply]), prevTo);
      const best = moveToJa(bp, usiToMove(c.bad.best), prevTo);
      ask = `${pre}${ja}は悪手です（最善は${best}、評価値で約${c.bad.loss}の損）。とがめる手を指してください`;
    } else ask = `${pre}${ask}`;
  }
  $('practiceInfo').textContent = `${josekiHead()}（${pos.turn === SENTE ? '☗先手' : '☖後手'}の番）。${ask}`;
  $('btnPracticeShow').classList.remove('hidden');
  $('btnPracticeNext').classList.add('hidden');
  $('btnPracticeRetry').classList.add('hidden');
  $('btnPracticeExplore').classList.add('hidden');
  renderCandidates([], '盤上で指してください');
  update();
}

// 章の変化の終わり：最後の局面まで進め、勉強する側から見た評価値で結果を出す
function chapterVarEnd() {
  const pr = state.practice;
  const c = pr.line.chapter;
  if (pr.chEnd) { josekiLineDone(); return; }
  pr.chEnd = true;
  pr.phase = 'done';
  josekiSetBoard(pr.lineLen);
  state.candidates = [];
  const me = pr.side === SENTE ? '先手' : '後手';
  const v = `${c.final > 0 ? '+' : ''}${c.final}`;
  const res = c.kind === 'success' ? `成功：${me}がはっきり良くなりました（${me}から見て評価値${v}）`
    : c.kind === 'even' ? `互角：お互いに最善を尽くすと、このくらいの形勢です（${me}から見て${v}）`
      : `失敗：${me}が悪くなる変化です（${me}から見て${v}）`;
  const next = pr.queue.length ? `次は${pr.queue[0][0].chapter.label}` : c.rest && c.rest.length ? `次の章（${c.rest[0].title}）へ` : '';
  $('practiceInfo').textContent = `${pr.line.title}（${pr.lineLen}手目まで）　${res}。${next ? `「次の問題」で${next}` : '「次の問題」で終わります'}`;
  for (const id of ['btnPracticeShow', 'btnPracticeRetry']) $(id).classList.add('hidden');
  $('btnPracticeNext').classList.remove('hidden');
  $('btnPracticeExplore').classList.remove('hidden');
  $('btnPracticeExplore').textContent = '検討';
  renderCandidates([], '◀▶で手順を見直せます');
  update();
}

// 1本終わったら、同じ戦法の次の定跡へ続ける
function josekiLineDone() {
  const pr = state.practice;
  const t = pr.total;
  t.asked += pr.asked; t.right += pr.right; t.lines++;
  const msg = `${pr.line.title}はここまで（${pr.asked}問中 ${pr.right}問を1回で正解）`;
  const rest = pr.line.chapter && pr.line.chapter.rest;
  if (!pr.queue.length && rest && rest.length) {
    const [ch, ...more] = rest;
    const [first, ...q] = chapterQueue(ch, more);
    toast(`${msg}。次の章：${ch.title}（基本図${ch.base}手目）`, 4000);
    startJosekiStudy(first[0], first[1], q, t, pr.hist.concat([{ line: pr.line, side: pr.side, asked: pr.asked, right: pr.right }]));
    return;
  }
  if (!pr.queue.length) {
    toast(`${msg}。${t.lines > 1 ? `今回は${t.lines}本・${t.asked}問中 ${t.right}問を1回で正解でした` : ''}`, 5000);
    endPractice();
    return;
  }
  const [l, sd] = pr.queue[0];
  toast(`${msg}。次の定跡：${l.title}`, 4000);
  startJosekiStudy(l, sd, pr.queue.slice(1), t, pr.hist.concat([{ line: pr.line, side: pr.side, asked: pr.asked, right: pr.right }]));
}

async function josekiAnswer(mv) {
  const pr = state.practice;
  if (pr.phase !== 'ask') return;
  sound();
  pr.phase = 'judging';
  const k = pr.k;
  const pos = josekiPos(k);
  const prevTo = k > 0 ? usiToMove(pr.moves[k - 1]).to : null;
  state.game.moves = state.game.moves.slice(0, k).concat([{ move: mv, comment: '' }]);
  state.cursor = k + 1;
  state.selected = null;
  update();
  renderCandidates([], '判定しています…');
  const u = moveToUsi(mv);
  const res = await pr.judge;
  if (state.practice !== pr) return;
  const lines = res ? res.lines.filter((l) => l && l.pv && l.pv[0]).sort((a, b) => lineValue(b) - lineValue(a)) : [];
  const bestV = lines.length ? lineValue(lines[0]) : 0;
  let myV = null;
  const rank = lines.findIndex((l) => l.pv[0] === u);
  if (rank >= 0) myV = lineValue(lines[rank]);
  else {
    const p2 = pos.clone();
    p2.applyMove(mv);
    const r2 = await judgeSearch(p2.toSfen(), 1, 'go movetime 1000');
    if (state.practice !== pr) return;
    if (r2 && r2.lines[0]) myV = -lineValue(r2.lines[0]);
  }
  const loss = myV == null ? null : Math.max(0, bestV - myV);
  const isLine = !pr.ext && u === pr.moves[k];
  const isOther = !pr.ext && !isLine && !pr.line.fromGame && anyJosekiMoves(pos).includes(u);
  // 何の手か（定跡・最善・次善…）と、最善との差を言葉で出す
  const kind = (r, l) => (r === 0 || l === 0 ? '最善手' : r === 1 ? '次善手' : l != null && l <= 50 ? '互角に近い手'
    : l != null && l <= 150 ? 'やや損な手' : l != null && l <= 300 ? '疑問手' : '悪手');
  const myJa = moveToJa(pos, mv, prevTo);
  const bestJa = lines.length ? moveToJa(pos, usiToMove(lines[0].pv[0]), prevTo) : '';
  const isBest = rank === 0 || loss === 0;
  const diff = loss == null ? '' : `最善の${bestJa}とは評価値で${loss}の差`;
  if (pr.first) pr.asked++;
  pr.lines = lines;
  pr.phase = 'done';
  // 章立ての変化では、手順の手でなくても最善手なら正解にする（この先は手順の手で進める）
  const chBest = !!pr.line.chapter && !isLine && isBest;
  const ok = pr.ext ? isBest || (loss != null && loss <= EXT_PASS) : isLine || chBest;
  let msg;
  if (chBest) msg = `正解！ ${myJa}は最善手です。この先は手順の${moveToJa(pos, usiToMove(pr.moves[k]), prevTo)}で進めます`;
  // 定跡（棋譜）の手と一致したら正解。エンジンの最善手と違っても、そのことは言わない
  if (isLine) msg = `正解！ ${myJa}は${josekiWord()}の手です`;
  else if (pr.ext && ok) msg = isBest ? `正解！ ${myJa}は最善手です` : `正解！ ${myJa}は${kind(rank, loss)}です（${diff}）`;
  // 不正解のときは最善手の名前を出さない（答えを見るまで隠す）
  const diffNo = loss == null ? '' : `最善との差${loss}`;
  if (!ok && pr.ext) msg = `不正解：${myJa}は${kind(rank, loss)}です（${diffNo}。${EXT_PASS}を超えると不正解）。もう一度か、答えを見てください`;
  else if (!ok && isOther) msg = `不正解：${myJa}は別の定跡の手です${isBest ? '（最善手）' : `（${diffNo}）`}。この定跡の手ではありません。もう一度か、答えを見てください`;
  else if (!ok) msg = `不正解：${myJa}は${kind(rank, loss)}${isBest ? '' : `（${diffNo}）`}ですが、この${josekiWord()}の手ではありません。もう一度か、答えを見てください`;
  $('practiceInfo').textContent = `${josekiHead()}　${msg}`;
  if (ok) {
    if (pr.first) pr.right++;
    if (pr.ext) pr.moves = pr.moves.slice(0, k).concat([u]);
    $('btnPracticeShow').classList.add('hidden');
    $('btnPracticeNext').classList.remove('hidden');
  } else {
    $('btnPracticeShow').classList.remove('hidden');
    $('btnPracticeNext').classList.add('hidden');
  }
  pr.first = false;
  pr.lastOk = ok;
  josekiDoneButtons();
  // 不正解のときは候補手（答え）を出さない。正解なら3つまで
  if (ok) revealCandidates(pos, lines.slice(0, 3));
  else { state.candidates = []; renderArrows(); renderCandidates([], '答えを見るか、もう一度指してください'); }
}

// 答えたあと（正解でも間違いでも、答えを見たあとでも）：もう一度・この先を検討を出す
function josekiDoneButtons() {
  $('btnPracticeRetry').classList.remove('hidden');
  $('btnPracticeExplore').classList.remove('hidden');
  $('btnPracticeExplore').textContent = '検討';
}

// 検討：いまの盤（指した手、または答え）から両方の手を自由に指し、解析を見る。「問題に戻る」で元に戻る
function josekiExplore() {
  const pr = state.practice;
  if (pr.phase === 'explore') { josekiExploreEnd(); return; }
  pr.beforeExplore = {
    phase: pr.phase, info: $('practiceInfo').textContent, game: state.game, cursor: state.cursor,
    cands: $('candidates').innerHTML, candidates: state.candidates,
    show: ['btnPracticeShow', 'btnPracticeRetry', 'btnPracticeNext'].filter((id) => !$(id).classList.contains('hidden')),
  };
  state.game = { ...state.game, moves: state.game.moves.slice(0, state.cursor) };
  state.branch = null;
  pr.phase = 'explore';
  // 検討のあいだは解析をつける（終わったら元に戻す）
  pr.beforeExplore.analyze = state.analyze;
  state.analyze = true;
  $('btnEngine').classList.add('on');
  for (const id of ['btnPracticeShow', 'btnPracticeRetry', 'btnPracticeNext']) $(id).classList.add('hidden');
  $('btnPracticeExplore').textContent = '問題に戻る';
  const head = pr.type === 'joseki' ? josekiHead() : `${PTYPE[ptype(pr.item)]} ${pr.idx + 1}/${pr.queue.length}`;
  $('practiceInfo').textContent = `${head}　検討中：両方の手を自由に指せます。◀▶で戻ったり進んだりでき、候補手と評価値が出ます`;
  update();
  requestAnalysis();
}

function josekiExploreEnd() {
  const pr = state.practice;
  const b = pr.beforeExplore;
  engine.stop();
  pr.phase = b.phase;
  state.analyze = b.analyze;
  $('btnEngine').classList.toggle('on', state.analyze);
  state.game = b.game;
  state.cursor = b.cursor;
  state.branch = null;
  state.selected = null;
  state.candidates = [];
  $('practiceInfo').textContent = b.info;
  for (const id of ['btnPracticeShow', 'btnPracticeRetry', 'btnPracticeNext']) $(id).classList.toggle('hidden', !b.show.includes(id));
  $('btnPracticeExplore').textContent = '検討';
  update();
  if (pr.type !== 'joseki') {
    // 問題を解く：検討の前の候補手の欄と矢印をそのまま戻す（不正解なら答えは隠したまま）
    $('candidates').innerHTML = b.cands;
    state.candidates = b.candidates || [];
    renderArrows();
  } else if (pr.lines && pr.lastOk) revealCandidates(josekiPos(pr.k), pr.lines.slice(0, 3));
  else renderCandidates([], '答えを見るか、もう一度指してください');
}

function josekiRetry() {
  const pr = state.practice;
  pr.beforeExplore = null;
  pr.phase = 'ask';
  josekiSetBoard(pr.k);
  const pos = josekiPos(pr.k);
  const ask = pr.ext ? 'よい手を指してください' : `${josekiWord()}の手を指してください`;
  $('practiceInfo').textContent = `${josekiHead()}（${pos.turn === SENTE ? '☗先手' : '☖後手'}の番）。もう一度、${ask}`;
  $('btnPracticeShow').classList.remove('hidden');
  $('btnPracticeRetry').classList.add('hidden');
  $('btnPracticeNext').classList.add('hidden');
  $('btnPracticeExplore').classList.add('hidden');
  renderCandidates([], '盤上で指してください（やり直し）');
  update();
}

async function josekiShow() {
  const pr = state.practice;
  pr.lastOk = true;
  if (pr.first) pr.asked++;
  pr.first = false;
  pr.phase = 'done';
  const k = pr.k;
  const pos = josekiPos(k);
  const prevTo = k > 0 ? usiToMove(pr.moves[k - 1]).to : null;
  $('btnPracticeShow').classList.add('hidden');
  $('btnPracticeRetry').classList.add('hidden');
  let lines;
  if (pr.ext) {
    // その先の問題の答えは、エンジンの最善手
    $('practiceInfo').textContent = `${josekiHead()}　答えを調べています…`;
    const res = pr.lines ? { lines: pr.lines } : await pr.judge;
    if (state.practice !== pr) return;
    lines = res ? res.lines.filter((l) => l && l.pv && l.pv[0]).sort((a, b) => lineValue(b) - lineValue(a)) : [];
    if (!lines.length) { josekiLineDone(); return; }
    pr.moves = pr.moves.slice(0, k).concat([lines[0].pv[0]]);
    josekiSetBoard(k + 1);
    $('practiceInfo').textContent = `${josekiHead()}　最善手は ${moveToJa(pos, usiToMove(lines[0].pv[0]), prevTo)} です`;
  } else {
    josekiSetBoard(k + 1);
    $('practiceInfo').textContent = `${josekiHead()}　${josekiWord()}は ${moveToJa(pos, usiToMove(pr.moves[k]), prevTo)} です`;
  }
  $('btnPracticeNext').classList.remove('hidden');
  josekiDoneButtons();
  update();
  if (!lines) {
    const res = pr.lines ? { lines: pr.lines } : await pr.judge;
    if (state.practice !== pr) return;
    lines = res ? res.lines.filter((l) => l && l.pv && l.pv[0]).sort((a, b) => lineValue(b) - lineValue(a)) : [];
    // 答えは定跡の手だけを示す（最善手との比較は書かない）
    const ja = moveToJa(pos, usiToMove(pr.moves[k]), prevTo);
    $('practiceInfo').textContent = `${josekiHead()}　${josekiWord()}は ${ja} です`;
  }
  revealCandidates(pos, lines.slice(0, 3));
}

function endPractice() {
  if (state.mode !== 'practice') return;
  if (exploring() && state.practice.beforeExplore) josekiExploreEnd(); // 検討でつけた解析を元に戻す
  setTimeout(askPendingUpdate, 500);
  state.practice = null;
  state.mode = 'study';
  engine.stop();
  $('practiceBar').classList.add('hidden');
  $('btnPracticeExplore').classList.add('hidden');
  $('btnPracticeUndo').classList.add('hidden');
  const sv = state.saved;
  if (sv) {
    state.game = sv.game; state.branch = sv.branch; state.cursor = sv.cursor; state.flipped = sv.flipped;
    loadReviewFor();
  }
  state.saved = null;
  update();
}

function openPlaySheet() { setupPlaySheet(); $('playSheet').classList.remove('hidden'); }

// ---- 操作 ----
function onCellTap(idx) {
  if (!canHumanMove()) return;
  const pos = curPos();
  const pc = pos.board[idx];
  const sel = state.selected;
  if (sel) {
    const ms = pos.legalMoves().filter((m) => m.to === idx && (sel.drop ? m.drop === sel.drop : m.from === sel.from));
    if (ms.length === 1) { playMove(ms[0]); return; }
    if (ms.length === 2) { askPromotion(ms); return; }
  }
  if (pc && colorOf(pc) === pos.turn && !(sel && sel.from === idx)) {
    state.selected = { from: idx };
  } else {
    state.selected = null;
  }
  renderBoard();
  if (state.play) tickClock();
}

function onHandTap(color, k) {
  if (!canHumanMove()) return;
  const pos = curPos();
  if (pos.turn !== color) return;
  state.selected = state.selected && state.selected.drop === k ? null : { drop: k };
  renderBoard();
  if (state.play) tickClock();
}

function askPromotion(ms) {
  const yes = ms.find((m) => m.promote), no = ms.find((m) => !m.promote);
  const sheet = $('promoSheet');
  sheet.classList.remove('hidden');
  const done = (mv) => {
    sheet.classList.add('hidden');
    $('btnPromoYes').onclick = $('btnPromoNo').onclick = sheet.onclick = null;
    if (mv) playMove(mv); else { state.selected = null; renderBoard(); }
  };
  $('btnPromoYes').onclick = (e) => { e.stopPropagation(); done(yes); };
  $('btnPromoNo').onclick = (e) => { e.stopPropagation(); done(no); };
  sheet.onclick = (e) => { if (e.target === sheet) done(null); };
}

function toast(msg, ms = 2500) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), ms);
}

function loadText(text) {
  if (state.mode === 'play') { toast('対局中は読み込めません'); return; }
  try {
    loadGame(parseGameText(text));
  } catch (e) {
    toast('読み込めませんでした: ' + e.message, 4000);
  }
}

async function loadFile(file) {
  const buf = await file.arrayBuffer();
  loadText(decodeBytes(buf));
}

function kifText() {
  return toKif(state.game.startSfen, state.game.moves, state.game.header, state.game.result, state.game.summary);
}

function saveKif() {
  const blob = new Blob([kifText()], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  a.href = URL.createObjectURL(blob);
  a.download = `shogi_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}.kifu`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function persist() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      startSfen: state.game.startSfen,
      moves: state.game.moves.map((m) => [moveToUsi(m.move), m.comment]),
      header: state.game.header,
      result: state.game.result,
      summary: state.game.summary,
      meta: state.game.meta || {},
      branch: state.branch && { base: state.branch.base, moves: state.branch.moves.map((m) => moveToUsi(m.move)) },
      cursor: state.cursor,
      flipped: state.flipped,
      multipv: state.multipv,
      reviewDepth: state.reviewDepth,
      sound: state.sound,
      clockSound: state.clockSound,
      speech: state.speech,
      speechStyle: state.speechStyle,
      voice: state.voice,
    }));
  } catch { /* 保存できなくても動作は続ける */ }
}

// 設定だけを読み戻す。盤は毎回、平手の初形から始める
function restore() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const s = JSON.parse(raw);
      state.multipv = s.multipv || 3;
      state.reviewDepth = s.reviewDepth || 'normal';
      state.sound = s.sound !== false;
      state.clockSound = s.clockSound !== false;
      state.speech = !!s.speech;
      state.speechStyle = 'kana';
      state.voice = ['device', 'tsumugi'].includes(s.voice) ? s.voice : 'metan';
    }
  } catch { /* 無視 */ }
  state.game = { startSfen: STARTPOS, moves: [], header: {}, result: '', summary: '', meta: { mySide: null } };
  state.branch = null;
  state.cursor = 0;
  loadReviewFor();
}

function update() {
  updatePrevBtn();
  $('btnNewGame').classList.toggle('hidden', state.mode !== 'study');
  renderLabels();
  renderBoard();
  renderControls();
  renderMoveList();
  renderArrows();
  renderReview();
  if (state.play) tickClock();
  persist();
  requestAnalysis();
}

// 共有で受け取った棋譜
async function checkShared() {
  const p = new URLSearchParams(location.search);
  const kind = p.get('shared');
  if (!kind) return;
  history.replaceState(history.state, '', location.pathname);
  try {
    const c = await caches.open('share');
    const key = kind === 'file' ? 'shared-file' : 'shared-text';
    const res = await c.match(key);
    if (!res) return;
    await c.delete(key);
    if (kind === 'file') loadText(decodeBytes(await res.arrayBuffer()));
    else loadText(await res.text());
  } catch (e) {
    toast('共有された棋譜を読めませんでした');
  }
}

function bindUi() {
  $('btnFirst').onclick = () => goTo(0);
  $('btnPrev').onclick = () => goTo(state.cursor - 1);
  $('btnNext').onclick = () => goTo(state.cursor + 1);
  $('btnLast').onclick = () => goTo(line().length);
  $('btnMainline').onclick = backToMainline;
  $('btnNewGame').onclick = () => openPlaySheet();
  $('btnEngine').onclick = () => {
    state.analyze = !state.analyze;
    $('btnEngine').classList.toggle('on', state.analyze);
    persist();
    requestAnalysis();
    renderArrows();
  };
  $('btnEngine').classList.toggle('on', state.analyze);
  const menu = $('menuSheet');
  $('btnMenu').onclick = () => {
    // 対局中・問題を解いている間は、止めずに変えられる設定だけを出す
    menu.classList.toggle('limited', state.mode === 'play' || state.mode === 'practice');
    menu.classList.remove('hidden');
  };
  menu.addEventListener('click', async (e) => {
    if (e.target === menu) { menu.classList.add('hidden'); return; }
    const act = e.target.dataset && e.target.dataset.act;
    if (!act) return;
    menu.classList.add('hidden');
    if (act === 'play') openPlaySheet();
    if (act === 'review') startReview();
    if (act === 'profile') openProfile();
    if (act === 'practice') openPracticeMenu();
    if (act === 'openFile') $('fileInput').click();
    if (act === 'paste') { $('pasteSheet').classList.remove('hidden'); $('pasteText').focus(); }
    if (act === 'saveKif') saveKif();
    if (act === 'copyKif') {
      try { await navigator.clipboard.writeText(kifText()); toast('KIFをコピーしました'); } catch { toast('コピーできませんでした'); }
    }
    if (act === 'flip') { state.flipped = !state.flipped; update(); }
    if (act === 'settings') $('settingsSheet').classList.remove('hidden');
    if (act === 'joseki') openJosekiSheet();
    if (act === 'newGame') loadGame({ startSfen: STARTPOS, moves: [], header: {}, result: '' }, { silent: true });
  });
  const st = $('settingsSheet');
  st.addEventListener('click', (e) => { if (e.target === st) st.classList.add('hidden'); });
  $('btnSettingsClose').onclick = () => st.classList.add('hidden');
  $('btnSettingsTerms').onclick = () => { location.href = 'terms.html'; };
  $('selMultiPV').value = String(state.multipv);
  $('selMultiPV').onchange = (e) => { state.multipv = Number(e.target.value); persist(); requestAnalysis(); };
  $('chkSpeech').checked = state.speech;
  $('chkSpeech').disabled = !speechSupported();
  $('chkSpeech').onchange = (e) => {
    state.speech = e.target.checked;
    persist();
    prepareVoice();
  };
  $('selVoice').value = state.voice;
  $('selVoice').onchange = (e) => {
    state.voice = e.target.value;
    persist();
    prepareVoice();
  };
  $('chkClockSound').checked = state.clockSound;
  $('chkClockSound').onchange = (e) => { state.clockSound = e.target.checked; persist(); if (state.clockSound) beep(false); };
  $('chkSound').checked = state.sound;
  $('chkSound').onchange = (e) => { state.sound = e.target.checked; persist(); if (state.sound) sound(); };
  // シートを開いている間は後ろの画面をスクロールさせない
  const lock = () => document.body.classList.toggle('noscroll', !!document.querySelector('.sheet:not(.hidden)'));
  const mo = new MutationObserver(lock);
  document.querySelectorAll('.sheet').forEach((el) => mo.observe(el, { attributes: true, attributeFilter: ['class'] }));
  $('selReviewDepth').value = state.reviewDepth;
  $('selReviewDepth').onchange = (e) => { state.reviewDepth = e.target.value; persist(); };
  $('fileInput').onchange = (e) => {
    const f = e.target.files[0];
    if (f) loadFile(f);
    e.target.value = '';
  };
  $('btnPasteLoad').onclick = () => {
    $('pasteSheet').classList.add('hidden');
    loadText($('pasteText').value);
    $('pasteText').value = '';
  };
  $('btnPasteCancel').onclick = () => $('pasteSheet').classList.add('hidden');

  // 対局
  $('btnPlayStart').onclick = () => {
    $('playSheet').classList.add('hidden');
    startPlay(readPlaySheet(), $('chkFromHere').checked);
  };
  $('btnPlayCancel').onclick = () => $('playSheet').classList.add('hidden');
  $('btnUndo').onclick = undoMove;
  $('btnResign').onclick = () => {
    const p = state.play;
    if (!p || p.over) return;
    const humans = p.players.map((x, i) => (x.type === 'human' ? i : -1)).filter((i) => i >= 0);
    if (!humans.length) return;
    const side = humans.length === 1 ? humans[0] : curPos().turn;
    confirmSheet('投了しますか？', '投了する', true).then((r) => { if (r.ok && state.play === p) endPlay('投了', 1 - side, { record: r.checked }); });
  };
  $('btnAbort').onclick = () => {
    const p = state.play;
    confirmSheet('対局を中断しますか？', '中断する', false).then((r) => { if (r.ok && state.play === p) endPlay('中断', null, { record: r.checked }); });
  };
  $('btnEndReview').onclick = () => { $('endSheet').classList.add('hidden'); state.cursor = 0; startReview(); };
  $('btnEndClose').onclick = () => $('endSheet').classList.add('hidden');
  $('btnEndNewGame').onclick = () => { $('endSheet').classList.add('hidden'); openPlaySheet(); };
  $('endSheet').addEventListener('click', (e) => { if (e.target === $('endSheet')) $('endSheet').classList.add('hidden'); });
  for (const id of ['playSheet', 'pasteSheet']) {
    $(id).addEventListener('click', (e) => { if (e.target === $(id)) $(id).classList.add('hidden'); });
  }

  // プロフィール・復習
  $('btnProfileClose').onclick = () => { profileEdit.on = false; profileEdit.sel.clear(); $('profileSheet').classList.add('hidden'); };
  $('btnProfilePractice').onclick = () => { $('profileSheet').classList.add('hidden'); openPracticeMenu(); };
  const pm = (t) => () => { $('practiceMenu').classList.add('hidden'); startPractice(t); };
  $('btnPmMistake').onclick = pm('mistake');
  $('btnPmNext').onclick = pm('next');
  $('btnPmMate').onclick = pm('mate');
  $('btnPmAll').onclick = pm('all');
  $('btnPmClose').onclick = () => $('practiceMenu').classList.add('hidden');
  for (const n of [3, 5, 7, 9, 11]) $(`btnTs${n}`).onclick = () => { $('practiceMenu').classList.add('hidden'); startTsume(n); };
  $('btnExport').onclick = exportData;
  $('btnImport').onclick = () => $('importInput').click();
  $('importInput').onchange = async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) importData(await f.text()); };
  $('btnPracticeShow').onclick = () => revealPractice();
  $('btnPracticeNext').onclick = () => nextPractice();
  $('btnPracticeUndo').onclick = () => tsumeUndo();
  $('btnPracticeRetry').onclick = () => retryPractice();
  $('btnPracticeEnd').onclick = () => endPractice();
  $('btnPracticeExplore').onclick = () => josekiExplore();
  $('btnPracticePrev').onclick = () => josekiPrev();

  // 局後解析
  $('btnReviewStop').onclick = stopReview;
  $('selReviewSide').onchange = (e) => {
    const v = e.target.value;
    state.game.meta = { ...(state.game.meta || {}), mySide: v === 'both' ? null : Number(v) };
    update();
  };
  $('btnPrevBad').onclick = () => jumpMistake(-1);
  $('btnNextBad').onclick = () => jumpMistake(1);
  $('graph').addEventListener('click', (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const n = state.game.moves.length;
    const i = Math.round(((e.clientX - rect.left) / rect.width) * n);
    if (state.branch) backToMainline();
    goTo(i);
  });

  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'TEXTAREA') return;
    if (e.key === 'ArrowLeft') goTo(state.cursor - 1);
    if (e.key === 'ArrowRight') goTo(state.cursor + 1);
  });
}

// 確認用の小さな画面（ブラウザのダイアログは使わない）
// recordDefault を渡すと「戦績に記録する」のチェックを出す。戻り値 { ok, checked }
function confirmSheet(msg, okLabel = 'はい', recordDefault = null) {
  return new Promise((resolve) => {
    const sh = $('confirmSheet');
    $('confirmText').textContent = msg;
    $('btnConfirmOk').textContent = okLabel;
    const row = $('confirmRecordRow');
    row.classList.toggle('hidden', recordDefault == null);
    $('chkConfirmRecord').checked = !!recordDefault;
    sh.classList.remove('hidden');
    const done = (v) => {
      sh.classList.add('hidden');
      $('btnConfirmOk').onclick = $('btnConfirmCancel').onclick = sh.onclick = null;
      resolve({ ok: v, checked: $('chkConfirmRecord').checked });
    };
    $('btnConfirmOk').onclick = (e) => { e.stopPropagation(); done(true); };
    $('btnConfirmCancel').onclick = (e) => { e.stopPropagation(); done(false); };
    sh.onclick = (e) => { if (e.target === sh) done(false); };
  });
}

// ---- 更新の確認 ----
// 新しい版が届いたら、すぐには切り替えず「更新しますか？」と聞く。対局中は終わってから聞く
let pendingWorker = null;
let updateAsked = false;
async function setupUpdates() {
  if (!('serviceWorker' in navigator)) return;
  const reg = await navigator.serviceWorker.ready;
  const check = () => { if (reg.waiting && navigator.serviceWorker.controller) askUpdate(reg.waiting); };
  reg.addEventListener('updatefound', () => {
    const w = reg.installing;
    if (w) w.addEventListener('statechange', () => { if (w.state === 'installed') check(); });
  });
  check();
  const poll = () => reg.update().catch(() => { /* つながらないときは次の機会に */ });
  poll();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') poll(); });
  setInterval(poll, 60 * 60 * 1000);
  // 今の版を表示する
  navigator.serviceWorker.addEventListener('message', (ev) => {
    if (ev.data && ev.data.type === 'VERSION') $('appVersion').textContent = `版 ${ev.data.version}`;
  });
  if (navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage('GET_VERSION');
}

async function askUpdate(worker) {
  pendingWorker = worker;
  if (updateAsked) return;
  if (state.mode === 'play' || state.mode === 'practice') return; // 対局や問題の途中では聞かない
  updateAsked = true;
  let info = null;
  try { info = await (await fetch('version.json', { cache: 'no-store' })).json(); } catch { /* 変更点なしで聞く */ }
  const list = $('updateNotes');
  list.innerHTML = '';
  for (const n of (info && info.notes) || []) {
    const li = document.createElement('li');
    li.textContent = n;
    list.appendChild(li);
  }
  $('updateTitle').textContent = `新しい版${info && info.version ? `（${info.version}）` : ''}があります。更新しますか？`;
  $('updateSheet').classList.remove('hidden');
  $('btnUpdateNow').onclick = () => {
    $('btnUpdateNow').disabled = true;
    navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
    worker.postMessage('SKIP_WAITING');
  };
  $('btnUpdateLater').onclick = () => {
    $('updateSheet').classList.add('hidden');
    toast('次にアプリを開いたときに、もう一度お知らせします');
  };
}
// 対局や問題が終わったあとに、保留していた更新を聞く
function askPendingUpdate() {
  if (pendingWorker && !updateAsked && pendingWorker.state === 'installed') askUpdate(pendingWorker);
}

// 初めて開いたときに、利用規約の確認を出す
const TERMS_KEY = 'shogi-app:terms';
const TERMS_VERSION = '1';
function checkTerms() {
  let agreed = false;
  try { agreed = localStorage.getItem(TERMS_KEY) === TERMS_VERSION; } catch { /* 無視 */ }
  if (agreed) return;
  $('termsSheet').classList.remove('hidden');
  $('btnTermsAgree').onclick = () => {
    try { localStorage.setItem(TERMS_KEY, TERMS_VERSION); } catch { /* 無視 */ }
    $('termsSheet').classList.add('hidden');
  };
}

// Googleサイトなどに埋め込まれていたら、単独で開くための案内を出す
function checkEmbedded() {
  let embedded = false;
  try { embedded = self !== self.top; } catch { embedded = true; }
  if (!embedded) return;
  const bar = document.createElement('a');
  bar.className = 'embed-bar';
  bar.href = location.href.split('?')[0];
  bar.target = '_blank';
  bar.rel = 'noopener';
  bar.textContent = '埋め込み表示ではAIが動きません。ここを押して新しいタブで開いてください';
  document.body.prepend(bar);
}

// ブラウザ（端末）の戻るボタン：ページを離れずに、開いているシートや問題を閉じる
function setupBackButton() {
  history.replaceState({ shogi: 'base' }, '');
  history.pushState({ shogi: 'top' }, '');
  addEventListener('popstate', () => {
    if (handleBack()) history.pushState({ shogi: 'top' }, '');
    else history.back();
  });
}

function handleBack() {
  const open = [...document.querySelectorAll('.sheet:not(.hidden)')].filter((el) => el.id !== 'termsSheet' && el.id !== 'updateSheet');
  if (open.length) {
    const el = open[open.length - 1];
    if (el.id === 'confirmSheet' || el.id === 'promoSheet') el.click(); // 取り消しと同じ
    else el.classList.add('hidden');
    return true;
  }
  if (exploring()) { josekiExploreEnd(); return true; }
  if (state.mode === 'practice') {
    const joseki = state.practice && state.practice.type === 'joseki';
    endPractice();
    if (joseki) openJosekiSheet(); // 定跡の勉強からは、戦法の一覧に戻る
    return true;
  }
  if (state.branch) { $('btnMainline').click(); return true; }
  if (state.mode === 'play') { toast('対局をやめるときは、中断か投了を押してください'); return true; }
  return false;
}

async function main() {
  if (new URLSearchParams(location.search).has('debug')) { self.__shogiState = state; self.__engine = engine; self.__playMove = playMove; self.__mateWithoutFutile = mateWithoutFutile; self.__beginPractice = beginPractice; self.__loadTsume = loadTsume; self.__withTsumeData = withTsumeData; } // 動作確認用
  checkEmbedded();
  unlockAudio();
  restore();
  prepareVoice();
  buildBoard();
  bindUi();
  update();
  self.__shogiStarted = true;
  checkTerms();
  setupBackButton();
  setupUpdates().catch(() => { /* 更新の確認ができなくても動作は続ける */ });
  await checkShared();
  // 盤を先に画面に出してからエンジンを起動する（起動で手間取っても盤は見えるように）
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 50)));
  try {
    await engine.init();
    state.engineReady = true;
    requestAnalysis();
    loadBook().catch(() => { /* 対局を始めるときにもう一度読む */ });
  } catch (e) {
    let msg = e.message === 'crossOriginIsolated'
      ? 'エンジンの準備中です。表示が変わらなければページを再読み込みしてください'
      : 'エンジンを起動できませんでした: ' + e.message;
    // 埋め込み表示（Googleサイトなど）や、対応していないブラウザ
    let reloaded = false;
    try { reloaded = !!sessionStorage.getItem('coiReloaded'); } catch { /* 無視 */ }
    if (self !== self.top) msg = '埋め込み表示ではAIが動きません。上のオレンジの帯を押して、新しいタブで開いてください';
    else if (e.message === 'crossOriginIsolated' && reloaded) msg = 'このブラウザではAIが動きません。Chrome、Edge、Firefox、Safari（16.4以降）などの新しいブラウザで開いてください。盤と棋譜の読み込みは使えます';
    renderCandidates([], msg);
    console.error(e);
  }
}

main();
