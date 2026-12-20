# 詰将棋集（tsume.txt）

やねうら王の作者 やねうらお 氏が2020年12月25日に公開した「詰将棋500万問」から、3手・5手・7手・9手・11手詰めをそれぞれ1500問ずつ、ランダムに選んだものです。

- 配布ページ: https://yaneuraou.yaneu.com/2020/12/25/christmas-present/
- 利用条件: 作者は著作権を主張せず、自由に使ってよいとしています（「著作権は主張しませんのでご自由にお使いください。」）
- 選び方: tools/build_tsume.mjs（攻め方の手番で、王手をかける手がある局面だけを残す）
- tsume_src.txt: 選んだ元の問題。1行に1問。「手数<TAB>局面のSFEN」
- tsume.txt: アプリが使う問題集（v77）。tools/solve_tsume.mjs で、元の問題を詰将棋ソルバー（js/tsume.js）で解き直したもの
  - 1行に1問。「手数<TAB>局面のSFEN<TAB>正解手順（USI、空白区切り。! のついた受けは無駄合い）<TAB>無駄合いを除いた手数」
  - 王手の連続で詰み、ソルバーが読みの上限（5万局面）以内に解けた問題だけを残す。アプリでも同じソルバーで判定するため
  - 手数は正解手順の手数。盤上の駒を動かす合駒も無駄合いとして扱うので、元の手数より短くなった問題はその手数のほうに入る
  - 作り方: node tools/solve_tsume.mjs tsume/tsume_src.txt 途中結果.jsonl 4 50000 → node tools/solve_tsume.mjs --write tsume/tsume_src.txt 途中結果.jsonl tsume/tsume.txt
