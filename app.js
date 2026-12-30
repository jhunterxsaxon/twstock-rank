/* 台股排行榜 —— 零依賴、零 CDN。
 *
 * ## 兩個不同的時間，一定要並列
 *   資料日期   資料本身的交易日（週末去抓，拿到的還是週五的）
 *   更新時間   Actions 實際執行的時刻
 * 只看其中一個都會誤判。
 *
 * ## 載入策略
 * 一進來只載 meta.json + latest.json + glossary.json（約 170 KB）。
 * 歷史月份用到才載 —— 1151022s-1 的教訓：一次載完，653 KB 就讓網頁變鈍。
 */
(function () {
  'use strict';

  var S = {
    meta: null, latest: null, gl: {}, idx: null,
    board: 'volume', topN: 100, date: null,
    monthCache: {}, analysis: null,
    sortKey: 'rank', sortDesc: false,
    /* ★ rows/gone 是「搜尋結果覆蓋榜單」用的，目前沒有地方寫入
         （本機 GUI 才有搜尋）。★★ 要是以後有人往 S.rows 塞東西，
         格式必須是 depthRow() 的輸出
         [stock_id, rank, metric, streak, is_new, is_back, move]，
         不是 latest.json 裡的原始列 —— 原始列的第 4 個欄位是
         prev_rank，直接塞進來會把昨天的排名顯示成連續天數。 */
    rows: [], gone: []
  };

  var $ = function (s) { return document.querySelector(s); };

  function get(url) {
    return fetch(url, { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error(url + ' → HTTP ' + r.status);
      return r.json();
    });
  }

  /* ---------------- 格式化 ---------------- */

  function money(v, unit) {
    if (v === null || v === undefined) return '';
    if (unit === '張') return Math.round(v / 1000).toLocaleString('en-US');
    if (unit === '億') return (v / 1e8).toFixed(2);
    if (unit === '%') return v.toFixed(2);
    return v.toLocaleString('en-US');
  }

  /* ★★ 「指標值」每張榜是不同的東西 ★★

     rank_daily.metric 是該榜的排序值，但成交量榜是股數、金額榜是金額、
     漲幅榜是漲跌幅、振幅榜是振幅、法人榜是買賣超金額。
     以前表頭就寫「指標值」—— 對七張榜都成立，對每一張都沒說清楚。

     ★ 名字的來源是 meta.json 的 metric_zh，而 meta.json 是
       core/ranking.py 的 METRIC_ZH 倒出來的 —— 本機 GUI、CSV 匯出、
       這個網頁三邊讀同一份，不會分岔。

     ★ 下面這份是**後備**，只在 meta.json 還是舊版（Actions 還沒重跑過）
       時用得到。不是第二份真相 —— 一旦 Actions 跑過就不會再讀它。
       刻意保留是因為：沒有後備的話，使用者會在改版後的那幾個小時
       看到一欄空白的表頭，那比舊名字糟得多。 */
  var METRIC_FALLBACK = {
    volume: ['成交量', '張'], amount: ['成交金額', '億'],
    change_up: ['漲幅', '%'], change_down: ['跌幅', '%'],
    swing: ['振幅', '%'],
    chip_buy: ['買超金額', '億'], chip_sell: ['賣超金額', '億']
  };

  function metricPair(b) {
    var m = (S.meta && S.meta.metric_zh) || {};
    return m[b] || METRIC_FALLBACK[b] || ['指標值', ''];
  }

  function metricLabel(b) {
    var p = metricPair(b);
    return p[1] ? p[0] + '(' + p[1] + ')' : p[0];
  }

  function metricUnit(b) { return metricPair(b)[1] || ''; }

  /* ★ 千分位在 CSV 裡是壞的：成交量榜的 money() 會產生 "357,749"，
       不加引號寫進 CSV 就被拆成兩欄，整列往右錯位一格。
       這是既有的錯（2026-11-26 發現並修掉）。
       拿掉千分位而不是加引號 —— Excel 會自己加千分位顯示，
       但引號裡的數字它當文字，就不能加總了。 */
  function csvNum(s) { return String(s).replace(/,/g, ''); }

  /* 收盤價查表：latest.json 本來就夾帶全市場的 open/high/low/close，
     但以前完全沒用到 —— 所以多這一欄是 0 KB 成本，首次載入量不變
     （那是這個網站少數幾個一旦變大就回不去的指標）。
     ★ 快取在 S.px，不要每次 render 都重建 1,987 筆的表。 */
  function closeMap() {
    if (S.px) return S.px;
    var m = {}, f = (S.latest && S.latest.price_fields) || [];
    var ci = f.indexOf('close'), si = f.indexOf('stock_id');
    if (ci >= 0 && si >= 0) {
      ((S.latest && S.latest.prices) || []).forEach(function (r) {
        m[r[si]] = r[ci];
      });
    }
    S.px = m;
    return m;
  }

  /* ★ 照欄位名取值，不要照位置 —— price_fields 以後加欄位就不會錯位。 */
  function closeOf(sid) {
    var v = closeMap()[sid];
    return (v === null || v === undefined) ? '' : v.toFixed(2);
  }

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  /* ---------------- 名詞說明 ---------------- */

  function glFull(key) { return (S.gl[key] || {}).full || ''; }
  function glShort(key) { return (S.gl[key] || {}).short || ''; }
  function glLabel(key) { return (S.gl[key] || {}).label || key; }

  /* ★ 原本漏列 chip_buy / chip_sell，靠 || 'board.chip' 接住 ——
       會動，但新增一張榜時也會被靜靜接到「三大法人榜」的說明去
       （本機版的 CSV 匯出就真的出過這個錯：漲幅榜印成法人榜的說明）。
       改成以 meta.json 的 board_gl 為主，後備才用寫死的表。 */
  var GL_FALLBACK = {
    volume: 'board.volume', amount: 'board.amount', swing: 'board.swing',
    change_up: 'board.change', change_down: 'board.change',
    chip_buy: 'board.chip', chip_sell: 'board.chip'
  };

  function boardGlKey(b) {
    return ((S.meta && S.meta.board_gl) || {})[b]
      || GL_FALLBACK[b] || 'board.volume';
  }

  function renderLegend() {
    var keys = [boardGlKey(S.board), 'rank.new', 'rank.streak',
                'rank.back', 'rank.out', 'rank.move'];
    var html = '<h3>名詞說明</h3><div class="items">';
    keys.forEach(function (k) {
      if (!S.gl[k]) return;
      html += '<div data-gl="' + k + '"><b>' + esc(glLabel(k)) + '</b>　'
            + esc(glShort(k)) + '</div>';
    });
    $('#legend').innerHTML = html + '</div>';
  }

  /* ---------------- 新鮮度 ---------------- */

  function renderFreshness() {
    var m = S.meta || {};
    var parts = [];
    parts.push('<span><b>資料日期　' + esc(m.data_date || '—')
             + '</b>（資料本身的交易日）</span>');
    parts.push('<span><b>更新時間　' + esc(m.run_at_tpe || m.run_at || '—')
             + '</b>（自動抓取執行的時刻）</span>');
    /* ★ 2026-12-03 更新理由：換成政府資料開放平臺之後，「當天看到當天」
       **是可能的** —— 2026-12-01 的資料就是當天台北 13:47 抓到的
       （見 data/probe_log.csv）。舊註解寫的「隔天清晨 5:30~6:00 才發布」
       是舊的證交所端點（T+1），已經不是我們用的來源。
       現在真正的落後原因是：上櫃要等約 16:00 ＋ GitHub 排程會延後
       （實測延 14.5~21 小時，不固定）。
       顯示實際落後幾天，只有真的異常（超過一個連假的長度）才標警告色。 */
    var age = m.age_days;
    if (typeof age === 'number' && age >= 1) {
      parts.push('<span' + (age > 4 ? ' class="lag"' : '') + '>落後　<b>'
               + age + ' 天</b>（上市當天約 14:00、上櫃約 16:00 才發布，'
               + '加上 GitHub 排程會延後，遇週末或連假會再拉長）'
               + (age > 4 ? '　⚠ 比平常久，可能是連假，也可能是排程失準' : '')
               + '</span>');
    }
    if (S.analysis && S.analysis.generated) {
      parts.push('<span>分析結果　<b>' + esc(S.analysis.generated)
               + '</b>（本機推送，不會自動更新）</span>');
    }
    $('#freshness').innerHTML = parts.join('');

    var notes = (m.notes || []).filter(Boolean);
    if (notes.length) {
      $('#warn').hidden = false;
      $('#warn').innerHTML = notes.map(esc).join('<br>');
    } else {
      $('#warn').hidden = true;
    }
    $('#credit').textContent =
      '資料來源：' + (m.sources || []).join('、') + '　|　' + (m.license || '');
  }

  /* ---------------- 分頁 ---------------- */

  function renderTabs() {
    var zh = (S.meta && S.meta.board_zh) || {};
    var boards = (S.meta && S.meta.boards) || [];
    var html = '';
    boards.forEach(function (b) {
      html += '<button data-tab="board" data-board="' + b + '">'
            + esc(zh[b] || b) + '</button>';
    });
    /* ★ 放在七張榜之後 —— 它是「那七張榜的過去」，
       不是另一個面向的資料。 */
    html += '<button data-tab="hist">歷史排名</button>';
    html += '<button data-tab="watch">觀察名單</button>';
    html += '<button data-tab="fund">基本面</button>';
    html += '<button data-tab="tech">技術面</button>';
    html += '<button data-tab="analysis">分析與選股</button>';
    html += '<button data-tab="about">說明</button>';
    $('#tabs').innerHTML = html;
    $('#tabs').addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.tab === 'board') {
        S.board = b.dataset.board;
        S.topN = Math.min(S.topN, (S.meta.store_n || 300));
        var def = (S.meta.top_n || {})[S.board];
        if (def) { S.topN = def; $('#top-sel').value = String(def); }
        show('board');
      } else {
        show(b.dataset.tab);
      }
      markTab();
    });
  }

  function markTab() {
    [].forEach.call($('#tabs').children, function (b) {
      var on = (b.dataset.tab === 'board' && S.view === 'board'
                && b.dataset.board === S.board)
            || (b.dataset.tab !== 'board' && S.view === b.dataset.tab);
      b.classList.toggle('on', on);
    });
  }

  function show(v) {
    S.view = v;
    $('#board-view').hidden = v !== 'board';
    $('#hist-view').hidden = v !== 'hist';
    $('#watch-view').hidden = v !== 'watch';
    $('#analysis-view').hidden = v !== 'analysis';
    $('#fund-view').hidden = v !== 'fund';
    $('#tech-view').hidden = v !== 'tech';
    $('#about-view').hidden = v !== 'about';
    if (v === 'board') renderBoard();
    if (v === 'hist') openHist();
    if (v === 'watch') openWatch();
    if (v === 'analysis') renderAnalysis();
    if (v === 'fund') openFund();
    if (v === 'tech') openTech();
    if (v === 'about') renderAbout();
    markTab();
  }

  /* ---------------- 榜單 ---------------- */

  /* ★★ 連續在榜天數隨「顯示前幾名」而變 ★★
     「連續在前 50 名 5 天」和「連續在前 300 名 5 天」是兩件不同的事，
     不能只把表格砍短。
     2026-12-03 修掉的 bug：舊版一律顯示深度 300 的答案 —— 在預設的
     前 100 名畫面上，1826 筆裡有 827 筆連續天數是錯的、370 筆的
     「新進榜／回榜」判定是錯的（前 10 名畫面錯 64.7%）。

     現在伺服器端把每個深度都算好（core/webstore.py 的 board_payload），
     列的格式是 [stock_id, rank, metric, prev_rank, back_mask, streaks]，
     streaks 只含「深度 >= 本列排名」的那幾個選項。
     其餘三個值推出來（三個等價關係在 45,325 筆上實測 0 例外，
     測試見 _dev/test_depth_streak.py）：
       is_new  = streak === 1
       move    = prev_rank - rank（**與深度無關**）
       is_back = is_new 且 back_mask 的第 di 個 bit 是 1 */

  function topChoices() {
    return (S.meta && S.meta.top_choices)
      || [10, 20, 30, 50, 100, 150, 200, 300];
  }

  /* 使用者選的深度在 TOP_CHOICES 裡的位置。
     ★ 防呆：如果 S.topN 不是選項之一（理論上不會，下拉和 meta 都同源），
       退回**最大的、不超過它的**選項 —— 寧可少算幾天，也不要宣稱一個
       比畫面更深的深度。 */
  function depthIdx() {
    var ch = topChoices(), i = -1, k;
    for (k = 0; k < ch.length; k++) { if (ch[k] <= S.topN) i = k; }
    return i < 0 ? 0 : i;
  }

  function depthRow(r, di, ch) {
    /* 新格式 -> 舊格式 [stock_id, rank, metric, streak, is_new, is_back, move]
       （舊格式留著，排序／渲染／CSV 匯出就都不用改） */
    var rk = r[1], off = 0, s;
    while (off < ch.length && ch[off] < rk) { off++; }
    if (di < off) { di = off; }        /* 防呆，見 depthIdx() */
    s = (r[5] || [])[di - off];
    if (s === undefined) { s = 1; }    /* 資料缺漏時當新進榜，不要顯示 NaN */
    var isNew = s === 1;
    var prev = r[3];
    return [r[0], rk, r[2], s, isNew ? 1 : 0,
            (isNew && ((r[4] >> di) & 1)) ? 1 : 0,
            (isNew || prev === null || prev === undefined) ? null : prev - rk];
  }

  /* 原始列（未依深度換算）。掉榜清單要用到，所以單獨拉出來。
     ★ 全市場的榜在 latest.json（首次就載），
       上市／上櫃的榜在 markets.json（切過去才載）。*/
  function boardRaw() {
    var src = (S.market === 'all')
      ? (S.latest.boards || {})
      : (((S.markets || {}).boards || {})[S.market] || {});
    return src[S.board] || [];
  }

  function boardRows() {
    var ch = topChoices(), di = depthIdx();
    return boardRaw().filter(function (r) {
      return r[1] <= S.topN;
    }).map(function (r) { return depthRow(r, di, ch); });
  }

  function goneRows() {
    /* ★ 掉榜也隨深度而變，而且不是「把深度 300 的清單砍短」就好：
       「昨天第 30 名、今天第 80 名」在顯示前 50 名時**是**掉榜，
       但它在深度 300 的掉榜清單裡找不到（它今天還在榜上）。
       那種股票一定在今天的列裡並帶著 prev_rank，所以補得出來。 */
    var src = (S.market === 'all')
      ? (S.latest.gone || {})
      : (((S.markets || {}).gone || {})[S.market] || {});
    var out = (src[S.board] || []).filter(function (g) {
      return g[1] <= S.topN;
    });
    boardRaw().forEach(function (r) {
      var prev = r[3];
      if (r[1] > S.topN && prev !== null && prev !== undefined
          && prev <= S.topN) {
        out.push([r[0], prev]);
      }
    });
    out.sort(function (a, b) { return a[1] - b[1]; });
    return out;
  }

  /* 延後載入 markets.json（約 89 KB）。
     ★ 不跟 latest.json 綁在一起：首次載入量目前 359 KB，
       上限 500 KB，而且那是一旦變大就回不去的指標。 */
  function ensureMarkets(cb) {
    if (S.market === 'all' || S.markets) { cb(); return; }
    get('data/markets.json').then(function (o) {
      S.markets = o;
      cb();
    }).catch(function (e) {
      S.markets = { boards: {}, gone: {} };
      console.error('markets.json 載入失敗', e);
      cb();
    });
  }

  function names() { return S.universe || {}; }

  function renderBoard() {
    if (!S.latest) return;
    var unit = metricUnit(S.board);
    var rows = S.rows.length ? S.rows : boardRows();
    var nm = names();

    /* ★ 表頭隨榜改名。切分頁時要跟著換，不是只在載入時設一次。 */
    var th = $('#th-metric');
    if (th) {
      th.textContent = metricLabel(S.board);
      /* hover 表頭看到的是**這張榜**的說明，不是通用的「排名依據」 */
      th.dataset.gl = boardGlKey(S.board);
    }

    var px = closeMap();
    var sorted = rows.slice();
    var k = S.sortKey, desc = S.sortDesc;
    var idx = { rank: 1, metric: 2, streak: 3, move: 6 }[k];
    sorted.sort(function (a, b) {
      var x, y;
      if (k === 'code') { x = a[0]; y = b[0]; }
      else if (k === 'name') { x = nm[a[0]] || ''; y = nm[b[0]] || ''; }
      /* ★ 收盤價不在榜單列裡，要從 price_fields 查 —— 不能用 idx */
      else if (k === 'close') { x = px[a[0]]; y = px[b[0]]; }
      else { x = a[idx]; y = b[idx]; }
      if (x === null || x === undefined) return 1;
      if (y === null || y === undefined) return -1;
      if (x < y) return desc ? 1 : -1;
      if (x > y) return desc ? -1 : 1;
      return 0;
    });

    var html = '';
    sorted.forEach(function (r) {
      var mark, cls = '';
      if (r[5]) { mark = '↩ 回榜'; cls = 'new'; }
      else if (r[4]) { mark = '🆕 新進榜'; cls = 'new'; }
      else { mark = '連續 ' + r[3] + ' 天'; }
      var mv = r[6];
      var mvHtml = (mv === null || mv === undefined) ? ''
        : '<span class="' + (mv > 0 ? 'up' : mv < 0 ? 'down' : 'muted') + '">'
          + (mv > 0 ? '+' : '') + mv + '</span>';
      html += '<tr>'
        + '<td class="num">' + r[1] + '</td>'
        + '<td class="code">' + esc(r[0]) + '</td>'
        + '<td>' + esc(nm[r[0]] || '') + '</td>'
        + '<td class="num">' + closeOf(r[0]) + '</td>'
        + '<td class="num">' + money(r[2], unit) + '</td>'
        + '<td class="num">' + r[3] + '</td>'
        + '<td class="' + cls + '">' + mark + '</td>'
        + '<td class="num">' + mvHtml + '</td>'
        + '</tr>';
    });
    $('#board-table tbody').innerHTML = html || emptyMsg();

    var gone = (S.gone.length ? S.gone
                : goneRows())
      .filter(function (g) { return g[1] <= S.topN; });
    $('#gone-count').textContent = '（' + gone.length + ' 檔）';
    $('#gone-table tbody').innerHTML = gone.map(function (g) {
      return '<tr><td class="num">' + g[1] + '</td><td class="code">'
        + esc(g[0]) + '</td><td>' + esc(nm[g[0]] || '') + '</td></tr>';
    }).join('');

    $('#board-note').textContent =
      '顯示前 ' + S.topN + ' 名，實際 ' + sorted.length + ' 筆'
      + (sorted.length < S.topN ? '（當天符合條件的就這麼多）' : '')
      /* ★ 深度換了，「連續在榜」的意思也換了 —— 要寫出來，
           否則使用者會以為天數整排變小是資料壞了。 */
      + '；連續在榜 ＝ 連續在「前 ' + S.topN + ' 名」裡幾個交易日';

    [].forEach.call(document.querySelectorAll('#board-table thead th'),
      function (th) {
        th.classList.toggle('sorted', th.dataset.sort === S.sortKey);
        th.classList.toggle('desc', th.dataset.sort === S.sortKey && S.sortDesc);
      });

    renderLegend();
  }

  /* ---------------- 觀察名單 ---------------- */

  /* ★★ 這一頁不是選股清單 ★★
     2026-12-02 實測：爆量後 5 日超額報酬中位 -1.04%、59% 跑輸大盤
     （10~30x 那組 -2.04%、65% 跑輸）。方向是**負**的。
     它的用途是「值得看一眼」，而且名單自己帶官方對照組。

     ★ 主排序用「最近六個營業日累積漲跌幅」，因為那是官方注意股票
       最常用的判準（上櫃 14 檔裡 9 檔是第一款），不是我們發明的。 */
  var WATCH_NS = [10, 20, 30, 50, 'all'];

  var FLAG_ZH = {
    tpex_attention: '上櫃注意',
    twse_note_repeat: '上市累犯'
  };

  function flagHtml(flag, reason) {
    if (!flag) { return ''; }
    var zh = flag.split('+').map(function (k) {
      return FLAG_ZH[k] || k;
    }).join('／');
    /* 理由原文放進 title —— 官方寫的款次說明是最有資訊量的部分，
       但它很長（3441 那檔 237 字），直接攤在表格裡會擠爆版面。 */
    return '<b class="new"' + (reason ? ' title="' + esc(reason) + '"' : '')
      + '>' + esc(zh) + (reason ? ' ⓘ' : '') + '</b>';
  }

  function openWatch() {
    if (S.watch) { renderWatch(); return; }
    $('#watch-body').innerHTML = '<div class="card"><p class="muted">'
      + '載入觀察名單…</p></div>';
    get('data/watchlist.json').then(function (o) {
      S.watch = o;
      renderWatch();
    }).catch(function (e) {
      $('#watch-body').innerHTML = '<div class="card"><h2>觀察名單</h2>'
        + '<p class="muted">載入失敗：' + esc(e.message) + '</p></div>';
    });
  }

  function renderWatch() {
    var o = S.watch, nm = names();
    var F = {};
    (o.fields || []).forEach(function (f, i) { F[f] = i; });
    var all = o.rows || [];
    if (!all.length) {
      $('#watch-body').innerHTML = '<div class="card"><h2>觀察名單</h2>'
        + '<p class="muted">' + esc(o.note || '還沒有資料') + '</p></div>';
      return;
    }
    var nSel = S.watchN === undefined ? 20 : S.watchN;
    var shown = all.slice(0, nSel === 'all' ? all.length : nSel);

    /* ★★ 精確率現場算，不寫死 ★★
       寫死「前 20 檔命中 7 檔」三天後就是過期的謊。
       用頁面手上的官方旗標算 —— 名單變好變壞都會自己顯示。 */
    var flagged = all.filter(function (r) { return r[F.flag]; }).length;
    var hit = shown.filter(function (r) { return r[F.flag]; }).length;

    var html = '<div class="card"><h2>觀察名單</h2>'
      + '<p class="muted">主排序是<b>最近六個營業日累積漲跌幅</b> —— '
      + '官方公布注意股票最常用的那個判準（第一款）。'
      + '資料與榜單同源（官方開放資料），可以公開散布。</p>'

      + '<p class="muted">★★ <b>這不是選股清單，方向其實是負的。</b>'
      + '本站 2026-12-02 用自己累積的資料實測：爆量之後 5 個交易日的'
      + '<b>超額報酬中位數是 −1.04%</b>，59% 跑輸大盤（放大 10~30 倍那組'
      + '是 −2.04%、65% 跑輸）。所以這一頁的用途是「值得看一眼」，'
      + '不是「可以買」。</p>'

      + '<dl class="kv">'
      + '<dt>資料日期</dt><dd>' + esc(o.date || '—') + '</dd>'
      + '<dt>累積天數</dt><dd>' + (o.days || 0) + ' 個交易日</dd>'
      + '<dt>官方當日名單</dt><dd>'
      + '上櫃注意 ' + ((o.official || {}).tpex_attention || 0) + ' 檔　'
      + '上市累犯 ' + ((o.official || {}).twse_note_repeat || 0) + ' 檔'
      + '</dd>'
      + '<dt>目前顯示的 ' + shown.length + ' 檔裡</dt><dd><b>' + hit
      + ' 檔</b>是官方當日名單上的（'
      + (shown.length ? (hit / shown.length * 100).toFixed(1) : '0') + '%）'
      + '；名單內共 ' + flagged + ' 檔被官方標到</dd>'
      + '</dl>'

      + '<p class="muted">★ <b>「上市累犯」和「上櫃注意」不是同一件事。</b>'
      + '上櫃那份是<b>完整的每日注意名單</b>，還附官方理由原文；'
      + '上市那份只有<b>累計次數異常</b>（例如「連續二次」）—— '
      + '上市被標一次不會出現在這裡，因為完整的注意／處置清單'
      + '被證交所放在 Data E-Shop <b>販售</b>，不是開放資料。'
      + '所以不要拿兩邊的檔數互相比較。</p>'

      + '<p class="muted">★ 官方名單<b>只給當日</b>（日期參數被忽略），'
      + '所以本站從 2026-12-02 起一天一天累積，補不回來。'
      + '累積幾週之後才有足夠樣本回答「我們的名單能不能領先官方」。</p>'

      + '<p class="muted">★ <b>同業股價淨值比倍數</b>是官方第六款用的指標'
      + '（本益比與淨值比顯著高於同業），這裡只<b>顯示</b>不拿來篩選 —— '
      + '併進篩選條件會讓名單從 20 檔變 70 檔、命中率掉到三分之一，'
      + '只多抓到 1 檔。</p>'
      + '</div>';

    html += '<div class="card"><div class="toolbar">'
      + '<label>顯示　<select id="watch-n">'
      + WATCH_NS.map(function (v) {
          return '<option value="' + v + '"'
            + (v === nSel ? ' selected' : '') + '>'
            + (v === 'all' ? '全部' : v + ' 檔') + '</option>';
        }).join('')
      + '</select></label>'
      + '<span class="muted">　名單共 ' + all.length + ' 檔'
      + '（前 ' + (o.n || 60) + ' 名，加上官方標到但沒進前 '
      + (o.n || 60) + ' 的）</span>'
      + '<span class="grow"></span>'
      + '<button id="watch-codes" class="btn">複製代號清單</button>'
      + '<button id="watch-csv" class="btn">下載 CSV</button></div>';

    html += '<div class="tablewrap"><table><thead><tr>'
      + '<th class="nosort">#</th><th class="nosort">代號</th>'
      + '<th class="nosort">名稱</th><th class="nosort">市場</th>'
      + '<th class="nosort">收盤價</th><th class="nosort">六日漲跌幅</th>'
      + '<th class="nosort">爆量倍數</th><th class="nosort">同業PBR倍數</th>'
      + '<th class="nosort">本益比</th><th class="nosort">官方</th>'
      + '</tr></thead><tbody>';
    shown.forEach(function (r, i) {
      html += '<tr><td class="num">' + (i + 1) + '</td>'
        + '<td class="code">' + esc(r[F.stock_id]) + '</td>'
        + '<td>' + esc(nm[r[F.stock_id]] || r[F.name] || '') + '</td>'
        + '<td>' + (r[F.market] === 'twse' ? '上市' : '上櫃') + '</td>'
        + '<td class="num">' + fnum(r[F.close]) + '</td>'
        + pct(r[F.chg6])
        + '<td class="num">' + (r[F.ratio] ? fnum(r[F.ratio]) + 'x' : '—')
        + '</td>'
        + '<td class="num">' + (r[F.pbr_x] ? fnum(r[F.pbr_x]) + 'x' : '—')
        + '</td>'
        + '<td class="num">' + fnum(r[F.per]) + '</td>'
        + '<td>' + flagHtml(r[F.flag], r[F.reason]) + '</td></tr>';
    });
    html += '</tbody></table></div></div>';
    $('#watch-body').innerHTML = html;

    $('#watch-n').addEventListener('change', function () {
      S.watchN = this.value === 'all' ? 'all'
        : (parseInt(this.value, 10) || 20);
      renderWatch();
    });
    $('#watch-codes').addEventListener('click', copyWatch);
    $('#watch-csv').addEventListener('click', csvWatch);
  }

  /* ---------------- 歷史排名 ---------------- */

  /* 顯示筆數。★ 上限就是 300 —— 月檔只存到前 300 名
     （dump_month_boards 的 store_n），不是畫面上的限制而是資料的限制。
     所以這裡不能用兩頁共用的 ROW_NS（它有 500 / 800 / 全部）。 */
  var HIST_NS = [50, 100, 200, 300];

  function openHist() {
    if (S.idx) { renderHist(); return; }
    $('#hist-body').innerHTML = '<div class="card"><p class="muted">'
      + '載入月份索引…</p></div>';
    get('data/index.json').then(function (o) {
      S.idx = o;
      renderHist();
    }).catch(function (e) {
      $('#hist-body').innerHTML = '<div class="card"><h2>歷史排名</h2>'
        + '<p class="muted">索引載入失敗：' + esc(e.message) + '</p></div>';
    });
  }

  /* 所有有榜單的交易日，新 -> 舊。
     ★ 來自 index.json 的 board_dates（358 bytes），不是月檔 ——
     為了填一個下拉選單而載 1.7 MB 是本末倒置。 */
  function histDates() {
    var bd = (S.idx && S.idx.board_dates) || {};
    var out = [];
    Object.keys(bd).forEach(function (ym) {
      (bd[ym] || []).forEach(function (d) { out.push(d); });
    });
    return out.sort().reverse();
  }

  /* 月檔延後載入並快取。同一個月切不同日期只會載一次。 */
  function loadHistMonth(ym, cb) {
    if (S.monthCache[ym]) { cb(null); return; }
    get('data/boards/' + ym + '.json').then(function (o) {
      S.monthCache[ym] = o;
      cb(null);
    }).catch(function (e) { cb(e); });
  }

  var HIST_MKT = [['all', '全市場'], ['twse', '上市'], ['tpex', '上櫃']];

  function histMktZh(m) {
    var hit = HIST_MKT.filter(function (x) { return x[0] === m; });
    return hit.length ? hit[0][1] : m;
  }

  function histSelect(id, opts, cur) {
    return '<select id="' + id + '">' + opts.map(function (o) {
      return '<option value="' + esc(o[0]) + '"'
        + (o[0] === cur ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
    }).join('') + '</select>';
  }

  function renderHist() {
    var dates = histDates();
    if (!dates.length) {
      $('#hist-body').innerHTML = '<div class="card"><h2>歷史排名</h2>'
        + '<p class="muted">還沒有任何歷史月檔。</p></div>';
      return;
    }
    /* 選過的日期若已經不在清單裡（例如月檔被重建），退回最新那天。 */
    var d = (S.date && dates.indexOf(S.date) >= 0) ? S.date : dates[0];
    S.date = d;
    var ym = d.slice(0, 7);
    var mkt = S.histMkt || 'all';
    var board = S.histBoard || (S.meta.boards || ['volume'])[0];
    var n = S.histN || 100;
    var zh = (S.meta && S.meta.board_zh) || {};

    var html = '<div class="card"><h2>歷史排名</h2>'
      + '<p class="muted">本站從 ' + esc(dates[dates.length - 1])
      + ' 起累積的每日榜單，目前 ' + dates.length + ' 個交易日。'
      + '資料與榜單頁同源（官方開放資料），可以公開散布。</p>'
      + '<p class="muted">★ <b>這一頁只有「排名」與「指標值」兩個數字。</b>'
      + '「連續在榜」「排名變化」「新進榜」只有最新那天有 —— 它們要靠'
      + '前一個交易日的快照才算得出來，歷史月檔只存代號、排名、指標值'
      + '三欄。</p>'
      + '<p class="muted">★ <b>收盤價是「那一天」的官方收盤價</b>，'
      + '不是現在的價格，也不是還原股價。'
      + '例如 2409 在 2026-11-09 收 28.2，到 12-01 是 26.45 —— '
      + '這一頁顯示的是前者。</p>'
      + '<p class="muted">★ 每張榜只存到<b>前 300 名</b>，所以那天排第 301 名'
      + '之後的股票不會出現在這裡。</p>'
      + '</div>';

    html += '<div class="card"><div class="toolbar">'
      + '<label>日期　' + histSelect('hist-date',
          dates.map(function (x) { return [x, x]; }), d) + '</label>'
      + '<label>　市場　' + histSelect('hist-mkt',
          /* ★ 標籤寫死在 HIST_MKT，和 index.html 的 #mkt-sel 一致。
             market_zh 不在 meta.json 裡（它在延後載入的 markets.json），
             為了三個字去載那個檔不值得。 */
          HIST_MKT, mkt) + '</label>'
      + '<label>　榜別　' + histSelect('hist-board',
          (S.meta.boards || []).map(function (b) {
            return [b, zh[b] || b];
          }), board) + '</label>'
      + '<label>　顯示前　' + histSelect('hist-n',
          HIST_NS.map(function (v) { return [String(v), v + ' 名']; }),
          String(n)) + '</label>'
      + '<span class="grow"></span>'
      + '<button id="hist-codes" class="btn">複製代號清單</button>'
      + '<button id="hist-csv" class="btn">下載 CSV</button>'
      + '</div><div id="hist-box"></div></div>';
    $('#hist-body').innerHTML = html;

    $('#hist-date').addEventListener('change', function () {
      S.date = this.value; renderHist();
    });
    $('#hist-mkt').addEventListener('change', function () {
      S.histMkt = this.value; renderHist();
    });
    $('#hist-board').addEventListener('change', function () {
      S.histBoard = this.value; renderHist();
    });
    $('#hist-n').addEventListener('change', function () {
      S.histN = parseInt(this.value, 10) || 100; renderHist();
    });
    $('#hist-codes').addEventListener('click', copyHist);
    $('#hist-csv').addEventListener('click', csvHist);

    /* 月檔沒載過就先顯示進度 —— 1.7 MB 在慢一點的連線上會有感。 */
    if (!S.monthCache[ym]) {
      $('#hist-box').innerHTML = '<p class="muted">載入 ' + esc(ym)
        + ' 的月檔…（第一次比較久，同一個月之後就不用再載）</p>';
    }
    loadHistMonth(ym, function (err) {
      /* 使用者可能在載入期間又換了日期 —— 那就讓新的那次負責畫。 */
      if (S.date !== d) { return; }
      var box = $('#hist-box');
      if (!box) { return; }
      if (err) {
        box.innerHTML = '<p class="muted">' + esc(ym)
          + ' 的月檔載入失敗：' + esc(err.message) + '</p>';
        return;
      }
      box.innerHTML = histTable(ym, d, mkt, board, n);
    });
  }

  function histTable(ym, d, mkt, board, n) {
    var mo = S.monthCache[ym] || {};
    var day = (mo.days || {})[d] || {};
    var rows = ((day[mkt] || {})[board] || []).slice(0, n);
    var nm = names();
    var unit = metricUnit(board);
    var zh = (S.meta && S.meta.board_zh) || {};

    if (!rows.length) {
      /* ★★ 空表格對使用者沒有幫助，要說清楚為什麼空 ★★
         17 天 × 3 市場 × 7 榜 = 357 個組合裡有 91 個是空的，
         而且原因有三種完全不同的。寫「沒有資料」等於什麼都沒說。 */
      var why;
      if ((board === 'chip_buy' || board === 'chip_sell')
          && mkt === 'twse') {
        /* 官方只開放上櫃的三大法人買賣超（上市那份是對外販售的）。
           ★ 注意「全市場」**有**資料 —— 它就是上櫃那些，
           所以不能說「全市場與上市都沒有」。 */
        why = '官方只開放<b>上櫃</b>的三大法人買賣超（上市那份沒有開放），'
            + '所以「上市」這個範圍不會有這張榜。'
            + '切到「全市場」或「上櫃」看得到。';
      } else if ((board === 'change_up' || board === 'change_down')
                 && d <= '2026-11-19') {
        /* ★ 這個日期是歷史事實，不是設定值：官方漲跌價差（chg）是
           2026-11-20 上市改走開放資料平臺之後才開始存的欄位。
           實測覆蓋率：11-18 之前 0/1,987，11-19 是 876/1,986（44%），
           11-20 起 1,974/1,986（99%）。ranking.py 的門檻是 80%，
           所以 11-19 也不出榜 —— 只有半個市場的漲幅榜會誤導人。 */
        why = '漲跌幅要用官方的<b>漲跌價差</b>算，而那個欄位是 2026-11-20'
            + '（上市改走開放資料平臺）之後才開始存的。'
            + '在那之前的日子算不出來，而 11-19 只有 44% 的股票有'
            + '（低於 80% 門檻就不出榜 —— 只有半個市場的漲幅榜會誤導人）。';
      } else if (board === 'swing'
                 && d === (S.meta && S.meta.first_date)) {
        why = '振幅要用「前一交易日收盤價」當分母，'
            + '所以本站累積的第一天沒有東西可以比。';
      } else {
        why = '那天沒有股票符合這張榜的條件（例如成交金額門檻）。';
      }
      return '<p class="muted">' + esc(d) + ' 的「'
        + esc(zh[board] || board) + '」（' + esc(histMktZh(mkt))
        + '）沒有資料 —— ' + why + '</p>';
    }

    /* ★★ 收盤價一定要從月檔的 close 區塊拿，不能用 closeMap() ★★
       closeMap() 來自 latest.json，是**最新那天**的價格。
       2409 在 2026-11-09 收 28.2、12-01 收 26.45 —— 用 closeMap()
       會在 11-09 的榜上印出 26.45，而且看起來完全正常。

       ★ 月檔沒有 close 區塊的情況要處理：那是舊版 dump 出來的檔案
         （歷史月份只有 --rebuild 才會重新 dump）。這時候整欄省掉並
         說明一句，而不是每一列都印「—」—— 後者看起來像壞了。 */
    var px = (mo.close || {})[d];
    var hasPx = !!px;

    var html = '<p class="muted">' + esc(d) + '　'
      + esc(zh[board] || board) + '　實際 ' + rows.length + ' 筆'
      + (rows.length < n ? '（當天符合條件的就這麼多）' : '')
      + (hasPx ? '' : '　（這個月的檔案還沒有收盤價，'
          + '下次重算歷史時就會有）')
      + '</p><div class="tablewrap"><table><thead><tr>'
      + '<th class="nosort">排名</th><th class="nosort">代號</th>'
      + '<th class="nosort">名稱</th>'
      + (hasPx ? '<th class="nosort">收盤價</th>' : '')
      + '<th class="nosort">' + esc(metricLabel(board)) + '</th>'
      + '</tr></thead><tbody>';
    rows.forEach(function (r) {
      html += '<tr><td class="num">' + r[1] + '</td>'
        + '<td class="code">' + esc(r[0]) + '</td>'
        + '<td>' + esc(nm[r[0]] || '') + '</td>'
        + (hasPx ? '<td class="num">' + fnum(px[r[0]]) + '</td>' : '')
        + '<td class="num">' + money(r[2], unit) + '</td></tr>';
    });
    return html + '</tbody></table></div>';
  }

  /* ---------------- 分析結果 ---------------- */

  function renderAnalysis() {
    var box = $('#analysis-body');
    if (!S.analysis) {
      box.innerHTML = '<div class="card"><h2>還沒有分析結果</h2>'
        + '<p class="muted">分析（回測、選股、分群）需要五年歷史與財報資料，'
        + '那些資料的授權不允許公開散布，所以是在本機電腦上計算的，'
        + '再把<b>結論</b>推送上來。</p>'
        + '<p class="muted">推送之後這裡就會出現。</p></div>';
      return;
    }
    var a = S.analysis, html = '';

    html += '<div class="card"><h2>分析結果</h2><dl class="kv">'
      + '<dt>產生時間</dt><dd>' + esc(a.generated) + '</dd>'
      + '<dt>資料截至</dt><dd>' + esc(a.data_date || '—') + '</dd>'
      + '<dt>標的範圍</dt><dd>' + esc(a.universe || '—') + '</dd>'
      + '</dl><p class="muted">★ 這一頁是本機推送的，<b>不會每天自動更新</b>。'
      + '上面的「產生時間」就是它的新鮮度。</p></div>';

    if (a.screen && a.screen.length) {
      html += '<div class="card"><h2>今日選股</h2>'
        + '<p class="muted">★「進場」是指<b>明天開盤買</b>，不是今天 —— '
        + '回測就是這樣計算的。</p><div class="tablewrap"><table><thead><tr>'
        + '<th>代號</th><th>名稱</th><th>分群</th><th>指派策略</th>'
        + '<th>可信度</th><th>上次驗證</th><th>今日訊號</th>'
        + '<th class="num">訊號強度</th></tr></thead><tbody>';
      a.screen.forEach(function (r) {
        html += '<tr><td class="code">' + esc(r.stock_id) + '</td>'
          + '<td>' + esc(r.name) + '</td><td>' + esc(r.group) + '</td>'
          + '<td>' + esc(r.strategy) + '</td>'
          + '<td class="grade-' + esc(r.grade) + '" data-tipraw="'
          + esc(r.reason) + '">' + esc(r.grade_label) + '</td>'
          + '<td>' + esc(r.verified || '—') + '</td>'
          + '<td>' + esc(r.signal_label) + '</td>'
          + '<td class="num">' + esc(r.strength) + '</td></tr>';
      });
      html += '</tbody></table></div></div>';
    }

    if (a.backtests && a.backtests.length) {
      html += '<div class="card"><h2>策略回測</h2><div class="tablewrap">'
        + '<table><thead><tr><th>策略</th><th class="num">總報酬</th>'
        + '<th class="num">年化</th><th class="num">最大回撤</th>'
        + '<th class="num">夏普</th><th class="num">勝率</th>'
        + '<th class="num">交易次數</th><th class="num">樣本內</th>'
        + '<th class="num">樣本外</th></tr></thead><tbody>';
      a.backtests.forEach(function (b) {
        html += '<tr><td>' + esc(b.name) + '</td>'
          + pct(b.total) + pct(b.cagr) + pct(b.mdd, false)
          + num(b.sharpe) + pct(b.win_rate, false) + num(b.trades, 0)
          + pct(b.in_sample) + pct(b.out_sample) + '</tr>';
      });
      html += '</tbody></table></div>'
        + '<p class="muted">★ 判斷策略能不能用，看<b>樣本外</b>那一欄。'
        + '樣本內好、樣本外差 = 過度最佳化。</p>';
      if (a.benchmark) {
        html += '<p class="muted">同期基準：'
          + Object.keys(a.benchmark).map(function (k) {
              return esc(k) + ' ' + a.benchmark[k].toFixed(2) + '%';
            }).join('　') + '　—— 打不贏基準的策略不值得執行。</p>';
      }
      html += '</div>';
    }

    if (a.trades && a.trades.length) {
      html += '<div class="card"><h2>逐筆交易</h2>'
        + '<p class="muted">★ 價格是<b>還原股價</b>（已調整除權息），'
        + '和當天在看盤軟體上看到的成交價不一樣 —— 直接對 K 線會對不上。</p>'
        + '<div class="tablewrap"><table><thead><tr>'
        + '<th>策略</th><th>代號</th><th>名稱</th><th>進場日</th>'
        + '<th class="num">進場價</th><th>出場日</th><th class="num">出場價</th>'
        + '<th class="num">天數</th><th class="num">報酬</th>'
        + '<th>出場原因</th></tr></thead><tbody>';
      a.trades.slice(0, 500).forEach(function (t) {
        html += '<tr><td>' + esc(t.strategy) + '</td>'
          + '<td class="code">' + esc(t.stock_id) + '</td>'
          + '<td>' + esc(t.name) + '</td><td>' + esc(t.entry_date) + '</td>'
          + num(t.entry_px) + '<td>' + esc(t.exit_date) + '</td>'
          + num(t.exit_px) + num(t.days, 0) + pct(t.ret)
          + '<td>' + esc(t.reason) + '</td></tr>';
      });
      html += '</tbody></table></div>';
      if (a.trades.length > 500) {
        html += '<p class="muted">共 ' + a.trades.length
              + ' 筆，只顯示前 500 筆。</p>';
      }
      html += '</div>';
    }

    if (a.groups && a.groups.length) {
      html += '<div class="card"><h2>分群結果</h2>'
        + '<p class="muted">分群只用<b>事前可觀察的統計特徵</b>'
        + '（Hurst 指數、波動度、流動性），刻意不看任何回測結果 —— '
        + '否則就變成「因為這個策略賺錢所以這檔適合它」的循環論證。</p>'
        + '<div class="tablewrap"><table><thead><tr><th>分群</th>'
        + '<th class="num">檔數</th><th class="num">Hurst</th>'
        + '<th class="num">ATR%</th><th>說明</th></tr></thead><tbody>';
      a.groups.forEach(function (g) {
        html += '<tr><td><b>' + esc(g.name) + '</b></td>'
          + num(g.count, 0) + num(g.hurst, 3) + num(g.atr_pct, 2)
          + '<td class="muted">' + esc(g.note) + '</td></tr>';
      });
      html += '</tbody></table></div></div>';
    }

    if (a.verdict) {
      html += '<div class="card"><h2>結構判斷</h2><p>' + esc(a.verdict)
            + '</p></div>';
    }
    box.innerHTML = html;
  }

  function emptyMsg() {
    /* 空白表格對使用者沒有幫助，要說清楚為什麼空。
       振幅榜最常見：它需要「前一交易日收盤價」當分母，
       所以本站累積的第一天一定是空的。 */
    var why;
    if (S.board === 'swing' && (S.meta.trading_days || 0) < 2) {
      why = '振幅是（最高價 − 最低價）÷ <b>前一交易日收盤價</b>，'
          + '所以本站累積的第一個交易日沒有東西可以比。明天起就會有。';
    } else if (S.board === 'chip_buy' || S.board === 'chip_sell') {
      why = '官方只提供<b>上櫃</b>的三大法人買賣超；'
          + '上市的那份官方沒有開放，本站不會有。';
    } else {
      why = '這一天沒有符合條件的資料。';
    }
    return '<tr><td colspan="7" class="muted" style="white-space:normal;'
         + 'padding:18px 10px">' + why + '</td></tr>';
  }

  function pct(v, plus) {
    if (v === null || v === undefined) return '<td class="num">—</td>';
    var cls = v > 0 ? 'up' : v < 0 ? 'down' : 'muted';
    var s = (plus === false ? '' : (v > 0 ? '+' : '')) + v.toFixed(2) + '%';
    return '<td class="num ' + cls + '">' + s + '</td>';
  }

  function num(v, nd) {
    if (v === null || v === undefined) return '<td class="num">—</td>';
    return '<td class="num">' + v.toFixed(nd === undefined ? 2 : nd) + '</td>';
  }

  /* ---------------- 說明頁 ---------------- */

  /* ---------------- 基本面 ---------------- */

  /* 延後載入：fundamental.json 約 355 KB，只有切到這一頁才需要。
     首次載入量是這個網站少數幾個「一旦變大就回不去」的指標，
     所以不跟 latest.json 綁在一起。 */
  function openFund() {
    if (S.fund) { renderFund(); return; }
    $('#fund-body').innerHTML = '<p class="muted">載入中…</p>';
    get('data/fundamental.json').then(function (o) {
      S.fund = o; renderFund();
    }).catch(function (e) {
      $('#fund-body').innerHTML =
        '<p class="lag">基本面資料載入失敗：' + esc(e.message) + '</p>';
    });
  }

  function qLabel(d) {
    var m = parseInt(String(d).slice(5, 7), 10);
    return String(d).slice(0, 4) + ' 年第 ' + Math.ceil(m / 3) + ' 季';
  }

  /* 官方單位是千元；千元 -> 億元 要除以 100,000。
     換算只在顯示層做 —— 存檔保持官方原始單位，
     否則日後很難查出某個數字是在哪裡被乘過。 */
  function yi(v) {
    if (v === null || v === undefined) return '—';
    return (v / 100000).toFixed(1);
  }

  /* ★ 這裡刻意沒有自己的 pct()。
     上面已經有一支 pct(v, plus)，回傳的是**完整的 <td>**（含 up/down
     漲跌配色），分析與選股頁在用。我原本又寫了一支同名、回傳純文字的
     —— 因為定義在後面會覆蓋掉它，分析頁的表格會少了 <td> 而整個塌掉。
     括號平衡檢查和 check_web.py 都抓不到這種錯，是撞名檢查抓到的。
     結論：沿用既有那支，順便拿到漲跌配色。 */

  function fnum(v, dp) {
    if (v === null || v === undefined) return '—';
    return v.toFixed(dp === undefined ? 2 : dp);
  }

  /* 沒有數值的一律排到最後，不管升冪降冪。
     把 null 當成 0 會讓「虧損所以沒有本益比」的公司排到最前面，
     看起來像是最便宜的股票 —— 那是完全相反的意思。 */
  function cmpNum(a, b, dir) {
    var na = (a === null || a === undefined);
    var nb = (b === null || b === undefined);
    if (na && nb) return 0;
    if (na) return 1;
    if (nb) return -1;
    return (a - b) * dir;
  }

  /* ★ 一份清單同時決定表頭與每一列的儲存格 ★
     原本表頭與 <td> 是分開寫死的，而表格有 13 欄 —— 新增或調動一欄時
     兩邊很容易對不上，而且錯位之後頁面照樣顯示，只是數字跑到別的欄。
     （榜單那張表 2026-11-26 就是為了這個加了「thead 欄數 == td 欄數」
     的檢查。）這裡讓兩邊同源，錯位在結構上就不可能發生。

     每一欄：[表頭文字, 取值的欄位, 第一次點的方向, 產生 <td> 的函式]

     ★ 第一次點的方向很重要 ★
       本益比、股價淨值比        越低越便宜  -> 升冪
       殖利率、EPS、營收、成長率  越高越好    -> 降冪
     全部預設升冪的話，點「殖利率」會先看到最差的那些 ——
     功能是對的，但看起來像壞了。
     這組方向就是原本下拉選單那六個選項所編碼的意圖，照搬過來。

     ★ fnum/yi 回傳純文字，但 pct() 回傳的是**完整的 <td>**（含漲跌配色）。
     兩者混用正是本檔第 531 行註解警告過的坑，所以這裡統一規定：
     每一欄的函式都回傳完整的 <td>。 */
  /* ★ NONE = 這一欄不能點排序。目前只有「排名」是這樣 ——
     排名就是目前排序的順位，點它不會有任何效果，給它 data-sort
     只會製造「點了沒反應」的錯覺。 */
  var ASC = 1, DESC = -1, NONE = 0;
  function tdText(v) { return '<td>' + v + '</td>'; }

  /* 顯示筆數。'all' = 全部（約 1,990 檔）。基本面與技術面共用。
     ★ 原本兩頁都寫死 100 檔 —— 所以用任何欄位排序都只看得到前
     100 筆，想看「本益比第 150 名」根本到不了。那不是顯示上限，
     那是**排序功能只對前 100 筆有效**。
     ★ 共用是故意的：兩頁一邊 800 一邊 500 沒有任何好處。 */
  var ROW_NS = [100, 200, 300, 500, 800, 'all'];
  var ROW_N_DEFAULT = 100;
  function rowNLabel(v) { return v === 'all' ? '全部' : v + ' 檔'; }

  function rowNSelect(id, nSel) {
    return '<label>　顯示　<select id="' + id + '">'
      + ROW_NS.map(function (v) {
          return '<option value="' + v + '"'
            + (v === nSel ? ' selected' : '') + '>'
            + rowNLabel(v) + '</option>';
        }).join('')
      + '</select></label>';
  }

  /* 從下拉的值算出實際要顯示幾筆。'all' 要換成真實筆數，
     不能讓它變成 0 或 NaN（那會變成一筆都不顯示）。 */
  function rowLimit(nSel, total) {
    return nSel === 'all' ? total : (nSel || ROW_N_DEFAULT);
  }

  /* ★ 不能點排序的表頭。目前只有兩頁的「排名」——
     排名就是目前排序的順位，點它升冪等於什麼都沒做、降冪等於再點
     一次目前那一欄。給它 data-sort 只會製造「點了沒反應」的錯覺。
     連 title 的文字都共用，免得兩頁說法不同步。 */
  function nosortTh(label) {
    return '<th class="nosort" title="排名是目前這個排序下的順位，'
      + '算在全市場上（搜尋後看到的是真正的名次）">'
      + esc(label) + '</th>';
  }

  var FUND_COLS = [
    /* ★ __rank 是 renderFund() 排序後現場編上去的，不是資料裡的欄位。
       它算在**全市場**上，所以搜尋之後看到的是真正的順位。 */
    ['排名', '__rank', NONE, function (r) { return tdText(r.__rank); }],
    ['代號', 'id', ASC, function (r) { return tdText(esc(r.id)); }],
    ['名稱', 'name', ASC, function (r) { return tdText(esc(r.name)); }],
    /* ★ close 不是 fundamental.json 的欄位，是 fundRows() 從
       latest.json 併進每一列的（見 slot()）。它是**實際收盤價**，
       不是技術面那個還原股價。 */
    ['收盤價', 'close', DESC,
      function (r) { return tdText(fnum(r.close)); }],
    ['本益比', 'per', ASC, function (r) { return tdText(fnum(r.per)); }],
    ['股價淨值比', 'pbr', ASC, function (r) { return tdText(fnum(r.pbr)); }],
    ['殖利率', 'yield_pct', DESC, function (r) {
      return tdText(r.yield_pct === null || r.yield_pct === undefined
        ? '—' : fnum(r.yield_pct) + '%');
    }],
    ['累計EPS', 'eps_ytd', DESC,
      function (r) { return tdText(fnum(r.eps_ytd)); }],
    ['累計營收(億)', 'revenue_ytd', DESC,
      function (r) { return tdText(yi(r.revenue_ytd)); }],
    ['營業利益(億)', 'op_income_ytd', DESC,
      function (r) { return tdText(yi(r.op_income_ytd)); }],
    ['稅後淨利(億)', 'net_income_ytd', DESC,
      function (r) { return tdText(yi(r.net_income_ytd)); }],
    ['月營收(億)', 'rev_revenue', DESC,
      function (r) { return tdText(yi(r.rev_revenue)); }],
    ['月增', 'rev_mom_pct', DESC, function (r) { return pct(r.rev_mom_pct); }],
    ['年增', 'rev_yoy_pct', DESC, function (r) { return pct(r.rev_yoy_pct); }],
    ['累計年增', 'rev_acc_yoy_pct', DESC,
      function (r) { return pct(r.rev_acc_yoy_pct); }]
  ];

  /* 一開始的排序：本益比低 -> 高，和原本下拉選單的預設選項相同。 */
  var FUND_DEFAULT_KEY = 'per', FUND_DEFAULT_DESC = false;

  function fundCol(key) {
    var hit = FUND_COLS.filter(function (c) { return c[1] === key; });
    return hit[0] || FUND_COLS[2];
  }

  /* 代號與名稱是字串，其餘是數字。
     ★ 數字一律走 cmpNum —— 它把沒有數值的排到最後，**而且不分升降冪**。
     把 null 當 0 會讓「虧損所以沒有本益比」的公司排到最前面，
     看起來像是最便宜的股票。 */
  function fundSorter(key, desc) {
    var dir = desc ? -1 : 1;
    if (key === 'id' || key === 'name') {
      return function (a, b) {
        var x = a[key] || '', y = b[key] || '';
        return (x < y ? -1 : x > y ? 1 : 0) * dir;
      };
    }
    return function (a, b) { return cmpNum(a[key], b[key], dir); };
  }

  function fundRows() {
    var o = S.fund, nm = names();
    var epsDates = Object.keys(o.eps || {}).sort();
    var revYms = Object.keys(o.revenue || {}).sort();
    var ed = epsDates[epsDates.length - 1];
    var ry = revYms[revYms.length - 1];
    var byId = {};
    /* ★ 收盤價從 latest.json 併進來（快取過，呼叫很便宜）。
       併成一般欄位之後，fundSorter 的 cmpNum 就自動適用 ——
       沒有收盤價的（已下市但財報還在）會排到最後，不會被當成 0。 */
    var px = closeMap();
    function slot(id) {
      if (!byId[id]) {
        byId[id] = { id: id, name: nm[id] || '', close: px[id] };
      }
      return byId[id];
    }
    ((o.eps || {})[ed] || []).forEach(function (r) {
      var s = slot(r[0]);
      o.eps_fields.forEach(function (f, i) { if (i) s[f] = r[i]; });
    });
    ((o.revenue || {})[ry] || []).forEach(function (r) {
      var s = slot(r[0]);
      o.rev_fields.forEach(function (f, i) { if (i) s['rev_' + f] = r[i]; });
    });
    (o.valuation || []).forEach(function (r) {
      var s = slot(r[0]);
      o.val_fields.forEach(function (f, i) { if (i) s[f] = r[i]; });
    });
    return {
      rows: Object.keys(byId).map(function (k) { return byId[k]; }),
      epsDate: ed, revYm: ry
    };
  }

  function renderFund() {
    var o = S.fund, d = fundRows();
    var key = S.fundKey || FUND_DEFAULT_KEY;
    var desc = S.fundDesc === undefined ? FUND_DEFAULT_DESC : S.fundDesc;
    var q = (S.fundQ || '').trim();
    /* ★ 先排序 → 編號 → 再篩選（原本是先篩選再排序）。
       畫面順序完全一樣，但排名變成「在全市場這個排序裡的第幾名」。
       搜尋「台」的時候看到「第 480 名」，比看到「第 3 名」有用。
       fundRows() 每次都重建 row 物件，所以寫 __rank 不會殘留。 */
    var all = d.rows.slice().sort(fundSorter(key, desc));
    all.forEach(function (r, i) { r.__rank = i + 1; });
    var rows = all;
    if (q) {
      rows = rows.filter(function (r) {
        return r.id.indexOf(q) >= 0 || (r.name || '').indexOf(q) >= 0;
      });
    }
    var nSel = S.fundN === undefined ? ROW_N_DEFAULT : S.fundN;
    var shown = rows.slice(0, rowLimit(nSel, rows.length));

    var html = '<div class="card"><h2>基本面</h2>'
      + '<p class="muted">資料來自<b>臺灣證券交易所</b>與<b>證券櫃檯買賣中心</b>'
      + '的公開資料（政府資料開放授權條款），與榜單同源，可以公開散布。</p>'
      + '<dl class="kv">'
      + '<dt>財報期別</dt><dd>' + esc(qLabel(d.epsDate))
      + '　<b>累計至該季</b>，不是單季</dd>'
      + '<dt>營收月份</dt><dd>' + esc(d.revYm) + '</dd>'
      + '<dt>本益比日期</dt><dd>' + esc(o.val_date || '—') + '</dd>'
      + '</dl>'
      + '<p class="muted">★ <b>EPS 與財報數字是「年初至今累計」。</b>'
      + '官方端點叫「各年度EPS統計資訊」、欄位叫「基本每股盈餘」，'
      + '沒有任何地方寫著累計 —— 但用月營收交叉驗證過：'
      + 'EPS 表的營業收入，與「累計營收減去最新月份」完全相等（差額 0）。'
      + '所以台積電那筆 78.75 是前三季累計，不是單季賺 78 元。'
      + '要換算單季得用相鄰期別相減，不是把四季相加。</p>'
      + '<p class="muted">金額單位為<b>億元</b>（官方原始資料是千元，'
      + '此處僅在顯示時換算）。虧損的公司沒有本益比，顯示「—」而不是 0，'
      + '排序時一律排在最後。</p>'
      + '<p class="muted">★ <b>收盤價是 '
      + esc((S.latest && S.latest.date) || '—')
      + ' 的收盤價，不是現價</b>，也不是還原股價 —— 和技術面那頁的'
      + '「還原收盤」不一定相同（剛除權息的股票會差一截）。</p>'
      + '<p class="muted">★ <b>排名是「目前這個排序」下的順位</b>，'
      + '不是固定的名次 —— 點別的表頭排名就會重算。它算在全市場上，'
      + '所以搜尋之後看到的還是真正的名次（例如殖利率第 480 名）。</p>'
      + '</div>';

    /* ★ 排序下拉選單拿掉了 —— 改成直接點表頭。
       13 欄都能排，原本的選單只有 6 種；選單那六個選項所編碼的
       方向意圖，已經搬進 FUND_COLS 每一欄的「第一次點的方向」。 */
    html += '<div class="card"><div class="toolbar">'
      + '<span class="muted">點表頭可排序，再點一次反向　</span>'
      + '<label>搜尋　<input id="fund-q" type="search" '
      + 'placeholder="代號或名稱" value="' + esc(q) + '"></label>'
      + rowNSelect('fund-n', nSel)
      + '<span class="muted">　符合 ' + rows.length + ' 檔，顯示 '
      + shown.length + ' 檔</span></div>';

    html += '<div class="tablewrap"><table id="fund-table"><thead><tr>';
    FUND_COLS.forEach(function (c) {
      /* ★ 不能排序的欄位不發 data-sort —— 點擊處理只認 th[data-sort]，
         所以點它不會有任何事發生，而且游標也不會變成可點的手指。 */
      if (c[2] === NONE) { html += nosortTh(c[0]); return; }
      var on = c[1] === key;
      html += '<th data-sort="' + c[1] + '"'
        + (on ? ' class="sorted' + (desc ? ' desc' : '') + '"' : '')
        + '>' + esc(c[0]) + '</th>';
    });
    html += '</tr></thead><tbody>';
    shown.forEach(function (r) {
      html += '<tr>';
      FUND_COLS.forEach(function (c) { html += c[3](r); });
      html += '</tr>';
    });
    html += '</tbody></table></div></div>';
    $('#fund-body').innerHTML = html;

    /* 點表頭排序。同一欄再點一次反向；換欄時用那一欄
       「第一次點的方向」，不要沿用上一欄的方向 ——
       從「本益比低→高」切到「殖利率」時沿用升冪會先看到最差的。 */
    /* ★ 指名 #fund-table，不要用 querySelector('thead')。
       現在 #fund-body 裡只有這一張表，所以兩種寫法都會動；
       但哪天在上面插一張表，querySelector 就會抓錯，而且不會報錯
       （技術面那頁就是這個情況）。 */
    $('#fund-table').querySelector('thead')
      .addEventListener('click', function (e) {
        var th = e.target.closest('th[data-sort]');
        if (!th) return;
        var k = th.dataset.sort;
        if (k === key) S.fundDesc = !desc;
        else { S.fundKey = k; S.fundDesc = fundCol(k)[2] === -1; }
        renderFund();
      });
    $('#fund-n').addEventListener('change', function () {
      S.fundN = this.value === 'all' ? 'all' : (parseInt(this.value, 10)
        || ROW_N_DEFAULT);
      renderFund();
    });
    $('#fund-q').addEventListener('input', function () {
      S.fundQ = this.value;
      renderFund();
      var el = $('#fund-q');
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }

  /* ---------------- 技術面 ---------------- */

  function openTech() {
    if (S.tech) { renderTech(); return; }
    $('#tech-body').innerHTML = '<p class="muted">載入中…</p>';
    get('data/technical.json').then(function (o) {
      S.tech = o; renderTech();
    }).catch(function (e) {
      $('#tech-body').innerHTML =
        '<p class="lag">技術指標載入失敗：' + esc(e.message) + '</p>';
    });
  }

  /* 只顯示「算得出來」的欄位。
     ★ 全是 null 的欄位不該排在表格裡 —— 那看起來像資料壞掉。
     還沒到暖機期的指標改成列在上方，寫清楚還要幾個交易日。 */
  function techCols(o) {
    var ok = [], wait = [];
    o.fields.forEach(function (f) {
      if (f === 'stock_id') return;
      var r = (o.ready || {})[f];
      if (!r) { ok.push(f); return; }     /* close 沒有 ready 條目 */
      if (r.ok) ok.push(f); else wait.push(f);
    });
    return { ok: ok, wait: wait };
  }

  /* 代號與名稱是字串，其餘是數字。
     ★ 數字走 cmpNum —— 沒有數值的排最後，而且不分升降冪。
     技術面很多欄在暖機期內是 null（刻意不顯示數字，因為暖機期內擠出來
     的 RSI 看起來正常，其實只是初始值的殘影）。把 null 當 0 會讓那些
     股票混進排序結果裡，看起來像真的算出來了。 */
  function techSorter(key, desc, idx, nm) {
    var dir = desc ? -1 : 1;
    if (key === 'stock_id' || key === 'name') {
      return function (a, b) {
        var x = key === 'name' ? (nm[a[0]] || '') : a[0];
        var y = key === 'name' ? (nm[b[0]] || '') : b[0];
        return (x < y ? -1 : x > y ? 1 : 0) * dir;
      };
    }
    /* ★ px（實際收盤價）不在 o.fields 裡 —— 它來自 latest.json，
       所以不能走 idx[key]，要單獨查表。 */
    if (key === 'px') {
      var pm = closeMap();
      return function (a, b) { return cmpNum(pm[a[0]], pm[b[0]], dir); };
    }
    var si = idx[key];
    return function (a, b) { return cmpNum(a[si], b[si], dir); };
  }

  function renderTech() {
    var o = S.tech, nm = names();
    var idx = {};
    o.fields.forEach(function (f, i) { idx[f] = i; });
    var cols = techCols(o);
    var anyReady = (o.ready || {})[o.fields[2]];
    var have = anyReady ? anyReady.have : 0;

    var html = '<div class="card"><h2>技術面</h2>'
      + '<p class="muted">從本站累積的官方價量算出來的衍生數值，'
      + '可公開散布。</p>'
      + '<p class="muted">★ <b>這一頁有兩種價格，不要混用。</b>'
      + '<b>收盤價</b>是官方當天公布的實際收盤價。'
      + '<b>還原收盤</b>以及它右邊所有指標（均線、乖離、KD、RSI、'
      + 'MACD、布林、ATR…）算的都是<b>還原股價</b>（已調整除權息）。'
      + '剛除權息過的股票兩欄會不一樣，那是正常的 —— 指標必須用'
      + '還原股價才連續，但拿還原收盤去對看盤軟體的 K 線會對不上。</p>'
      + '<p class="muted">★ <b>排名是「目前這個排序」下的順位</b>，'
      + '點別的表頭就會重算。它算在全市場上，所以搜尋之後看到的'
      + '還是真正的名次。</p>'
      + '<dl class="kv">'
      + '<dt>資料日期</dt><dd>' + esc(o.date || '—') + '</dd>'
      + '<dt>累積天數</dt><dd>' + have + ' 個交易日</dd>'
      + '</dl></div>';

    if (cols.wait.length) {
      html += '<div class="card"><h2>還沒到暖機期的指標</h2>'
        + '<p class="muted">官方 API 不支援查詢過去的日期，所以歷史只能'
        + '從本站上線那天開始一天一天累積，補不回來。'
        + '資料不足時這裡<b>不顯示數字</b> —— 暖機期內擠出來的 RSI '
        + '看起來正常，其實只是初始值的殘影，比留空更危險。</p>'
        + '<div class="tablewrap"><table><thead><tr>'
        + '<th>指標</th><th>最少需要</th><th>還差</th><th>真正穩定需要</th>'
        + '</tr></thead><tbody>';
      cols.wait.forEach(function (f) {
        var r = o.ready[f];
        html += '<tr><td>' + esc((o.zh || {})[f] || f) + '</td>'
          + '<td class="num">' + r.need + ' 天</td>'
          + '<td class="num"><b>' + Math.max(0, r.need - r.have)
          + ' 天</b></td>'
          + '<td class="num">' + r.stable + ' 天</td></tr>';
      });
      html += '</tbody></table></div></div>';
    }

    if (!cols.ok.length) {
      html += '<div class="card"><p class="muted">目前還沒有任何指標'
        + '累積到足夠的天數。</p></div>';
      $('#tech-body').innerHTML = html;
      return;
    }

    /* 排序欄位只取算得出來的那些；代號與名稱永遠可排。
       ★ 這個 fallback 一定要留：暖機期結束時 cols.ok 會變長，
         而使用者先前選的欄位還存在 S 裡 —— 選了一個不存在的欄位會讓
         idx[key] 變 undefined，整欄比較結果都是 0，排序看起來「沒反應」。 */
    var key = S.techKey;
    /* ★ px 也要放過，否則點了「收盤價」會被這裡打回第一個指標欄。 */
    if (key !== 'stock_id' && key !== 'name' && key !== 'px'
        && cols.ok.indexOf(key) < 0) {
      key = cols.ok[0];
    }
    /* ★ 第一次點的方向
       數字一律高 → 低（和原本那兩個下拉選單的預設完全相同），
       代號與名稱是升冪。
       這裡**刻意不像基本面那樣逐欄指定方向** —— 技術指標沒有
       「哪一端才有意義」的通則：RSI 高是超買、低是超賣，兩端都有意義；
       連漲與連跌也是。所以維持原本的預設，第二次點就是另一個方向。 */
    var strKey = (key === 'stock_id' || key === 'name');
    var desc = S.techDesc === undefined ? !strKey : S.techDesc;
    var q = (S.techQ || '').trim();

    var pxm = closeMap();
    /* ★ 和基本面同一套做法：先排序 → 編號 → 再篩選。
       畫面順序完全一樣，但排名變成「在全市場這個排序裡的第幾名」。
       ★ 差別：這一頁的 row 是**陣列**不是物件，不能像基本面那樣
       把 __rank 塞進去，所以排名放在以代號為鍵的查表裡。 */
    var all = o.rows.slice().sort(techSorter(key, desc, idx, nm));
    var rankOf = {};
    all.forEach(function (r, i) { rankOf[r[0]] = i + 1; });
    var rows = all.filter(function (r) {
      if (!q) return true;
      return r[0].indexOf(q) >= 0 || (nm[r[0]] || '').indexOf(q) >= 0;
    });
    var nSel = S.techN === undefined ? ROW_N_DEFAULT : S.techN;
    var shown = rows.slice(0, rowLimit(nSel, rows.length));

    /* ★ 兩個下拉選單（排序欄位 + 方向）都拿掉了 ——改成直接點表頭。
       原本代號與名稱完全不能排（選單只列指標），現在每一欄都能排，
       方向由「再點一次」決定，少一個控制項。 */
    html += '<div class="card"><div class="toolbar">'
      + '<span class="muted">點表頭可排序，再點一次反向　</span>'
      + '<label>　搜尋　<input id="tech-q" type="search" '
      + 'placeholder="代號或名稱" value="' + esc(q) + '"></label>'
      + rowNSelect('tech-n', nSel)
      + '<span class="muted">　符合 ' + rows.length + ' 檔，顯示 '
      + shown.length + ' 檔</span></div>';

    function techTh(k, label) {
      var on = k === key;
      return '<th data-sort="' + k + '"'
        + (on ? ' class="sorted' + (desc ? ' desc' : '') + '"' : '')
        + '>' + esc(label) + '</th>';
    }
    html += '<div class="tablewrap"><table id="tech-table"><thead><tr>'
      + nosortTh('排名')
      + techTh('stock_id', '代號') + techTh('name', '名稱')
      + techTh('px', '收盤價');
    cols.ok.forEach(function (f) {
      /* ★ close 在這一頁一律叫「還原收盤」。
         technical.json 的 zh 說它是「收盤」，但那份字典是和本機 GUI
         共用的 core/technical.py 產生的 —— 改那邊會連 GUI 一起改，
         而 GUI 上的語境不同。所以只在這一頁覆寫顯示名稱。
         不改名的話，表上會有兩欄都叫「收盤」而數字不一樣。 */
      html += techTh(f, f === 'close' ? '還原收盤'
        : ((o.zh || {})[f] || f));
    });
    html += '</tr></thead><tbody>';
    shown.forEach(function (r) {
      /* 代號、名稱、收盤價，然後才是 cols.ok 那些指標 ——
         表頭那邊也是這個順序（stock_id / name / px / cols.ok）。 */
      html += '<tr><td>' + rankOf[r[0]] + '</td>'
        + '<td>' + esc(r[0]) + '</td><td>'
        + esc(nm[r[0]] || '') + '</td>'
        + '<td class="num">' + fnum(pxm[r[0]]) + '</td>';
      cols.ok.forEach(function (f) {
        var v = r[idx[f]];
        if (v === null || v === undefined) { html += '<td class="num">—</td>'; }
        else if (f === 'new_high' || f === 'new_low' || f === 'bull_stack') {
          html += '<td class="num">' + (v ? '是' : '') + '</td>';
        } else { html += '<td class="num">' + v + '</td>'; }
      });
      html += '</tr>';
    });
    html += '</tbody></table></div></div>';
    $('#tech-body').innerHTML = html;

    /* ★ 一定要用 #tech-table 指名，不能用 querySelector('thead') ——
       這一頁在主表**前面**還有一張「還沒到暖機期的指標」表，
       抓到那一張的話點了沒反應，而且完全不會報錯。 */
    $('#tech-table').querySelector('thead')
      .addEventListener('click', function (e) {
        var th = e.target.closest('th[data-sort]');
        if (!th) return;
        var k = th.dataset.sort;
        if (k === key) S.techDesc = !desc;
        else {
          S.techKey = k;
          S.techDesc = !(k === 'stock_id' || k === 'name');
        }
        renderTech();
      });
    $('#tech-n').addEventListener('change', function () {
      S.techN = this.value === 'all' ? 'all' : (parseInt(this.value, 10)
        || ROW_N_DEFAULT);
      renderTech();
    });
    $('#tech-q').addEventListener('input', function () {
      S.techQ = this.value;
      renderTech();
      var el = $('#tech-q');
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }

  function renderAbout() {
    var m = S.meta || {};
    var html = '<div class="card"><h2>這個網站是什麼</h2>'
      + '<p>每天自動抓取臺灣證券交易所與證券櫃檯買賣中心的公開資料，'
      + '計算成交量、成交金額、振幅、三大法人四個面向的排行榜，'
      + '並標記每檔股票連續在榜幾天、是不是今天才進榜。</p>'
      + '<p class="muted">排名是<b>自己計算</b>的，不是直接拿官方的排行榜。'
      + '因為官方的排行只有前 20 名、分上市上櫃兩份，而且'
      + '<b>今天的前 20 名裡有 13 檔是 ETF</b> —— '
      + '直接用的話「前 100 檔股票」會有三分之二不是股票。</p></div>';

    html += '<div class="card"><h2>資料更新</h2><dl class="kv">'
      + '<dt>自動抓取</dt><dd>排程一天 3 次（每天，含週末）。'
      /* ★ 不要寫成固定時間：GitHub 的免費排程會延後，而且延得不穩定。
           實測 2026-12-01 那三次延後約 14.5 小時、12-02 那三次延後約
           21~22 小時（兩天都 3 次全到，但差了 7 小時）。
           寫一個假的固定時間比不寫更糟。 */
      + '★ GitHub 的免費排程會<b>延後</b>，而且延多久不固定 —— '
      + '實測同樣的排程，一天延後約 14.5 小時、隔一天延後約 21 小時，'
      + '所以實際更新到的時間每天不一樣</dd>'
      + '<dt>官方發布時間</dt><dd>上市走政府資料開放平臺，<b>當天約 14:00</b> '
      + '就有；上櫃要等<b>約 16:00</b>。所以下午那兩個小時會出現'
      + '「只有上市」的半套日期 —— 等另一邊補上就會自動完整，'
      + '在那之前榜單仍以前一個完整交易日為準</dd>'
      + '<dt>資料日期</dt><dd>' + esc(m.data_date || '—') + '</dd>'
      + '<dt>累積天數</dt><dd>' + esc(m.trading_days || 0) + ' 個交易日'
      + (m.first_date ? '（自 ' + esc(m.first_date) + ' 起）' : '') + '</dd>'
      + '<dt>白名單</dt><dd>' + esc(m.stocks || 0) + ' 檔</dd>'
      + '</dl>'
      + '<p class="muted">★ 歷史是<b>從本站上線那天開始累積</b>的。'
      + '官方 API 不支援查詢過去的日期（實測確認），所以補不回來。'
      + '「連續在榜天數」要累積一段時間才有參考價值。</p></div>';

    html += '<div class="card"><h2>榜單怎麼算</h2>'
      + '<dl class="kv">'
      + '<dt>成交量榜</dt><dd>' + esc(glShort('board.volume')) + '</dd>'
      + '<dt>成交金額榜</dt><dd>' + esc(glShort('board.amount')) + '</dd>'
      + '<dt>漲幅榜／跌幅榜</dt><dd>' + esc(glShort('board.change')) + '</dd>'
      + '<dt>振幅榜</dt><dd>' + esc(glShort('board.swing')) + '</dd>'
      + '<dt>三大法人榜</dt><dd>' + esc(glShort('board.chip')) + '</dd>'
      + '</dl>'
      + '<p class="muted">榜單排除 ETF、權證、特別股、TDR 與興櫃 —— '
      + '只保留「真正的個股」。做法是用官方的<b>上市／上櫃公司基本資料</b>'
      + '當白名單（ETF 不是公司，根本不在那張表裡），'
      + '再加一層「代號恰好四位純數字」。</p></div>';

    html += '<div class="card"><h2>名詞說明</h2><dl class="kv">';
    Object.keys(S.gl).forEach(function (k) {
      var g = S.gl[k];
      html += '<dt>' + esc(g.label) + '</dt><dd>' + esc(g.short) + '</dd>';
    });
    html += '</dl></div>';

    html += '<div class="card"><h2>資料來源與授權</h2>'
      + '<p>' + esc(m.license || '') + '</p>'
      + '<p class="muted">分析與選股的部分使用了其他來源的歷史資料，'
      + '那些資料的授權不允許再散布，因此本站只公開<b>計算後的結論</b>，'
      + '不公開原始資料。</p></div>';
    $('#about-body').innerHTML = html;
  }

  /* ---------------- 匯出 ---------------- */

  function currentRows() {
    var rows = S.rows.length ? S.rows : boardRows();
    return rows.filter(function (r) { return r[1] <= S.topN; });
  }

  function copyCodes() {
    var txt = currentRows().map(function (r) { return r[0]; }).join(',');
    navigator.clipboard.writeText(txt).then(function () {
      $('#btn-codes').textContent = '已複製 ' + currentRows().length + ' 檔';
      setTimeout(function () {
        $('#btn-codes').textContent = '複製代號清單';
      }, 1800);
    });
  }

  function downloadCsv() {
    var nm = names(), unit = metricUnit(S.board);
    /* ★ 表頭要和畫面一致：第 5 欄寫這張榜真正的排名依據，
         不是籠統的「指標值」。另外多一欄收盤價。 */
    var lines = ['# 收盤價是 ' + (S.latest.date || '') + ' 的收盤，不是現價',
                 ['排名', '代號', '名稱', '收盤價', metricLabel(S.board),
                  '連續在榜', '標記', '排名變化'].join(',')];
    currentRows().forEach(function (r) {
      var mark = r[5] ? '回榜' : (r[4] ? '新進榜' : '連續 ' + r[3] + ' 天');
      /* 代號用 ="0050" 的文字格式，否則 Excel 會把前面的 0 吃掉 */
      lines.push([r[1], '="' + r[0] + '"', nm[r[0]] || '',
                  closeOf(r[0]), csvNum(money(r[2], unit)), r[3], mark,
                  (r[6] === null || r[6] === undefined) ? '' : r[6]].join(','));
    });
    var zh = (S.meta.board_zh || {})[S.board] || S.board;
    var blob = new Blob(['﻿' + lines.join('\n')],
                        { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = S.latest.date + '_' + zh + '_前' + S.topN + '名.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /* ---------------- 複製／匯出（觀察名單、歷史排名共用） ---------------- */

  /* 按鈕按下後暫時改字當回饋，1.8 秒後還原（和主榜 copyCodes 一致）。 */
  function flashBtn(id, msg, restore) {
    var b = document.getElementById(id);
    if (!b) { return; }
    b.textContent = msg;
    setTimeout(function () { b.textContent = restore; }, 1800);
  }

  /* 代號陣列 -> 剪貼簿（逗號分隔，和主榜一致）。 */
  function copyCodesTo(codes, id, restore) {
    navigator.clipboard.writeText(codes.join(',')).then(function () {
      flashBtn(id, '已複製 ' + codes.length + ' 檔', restore);
    });
  }

  /* 共用的 CSV 下載：前置 BOM 讓 Excel 正確辨識 UTF-8 中文。 */
  function saveCsv(lines, filename) {
    var blob = new Blob(['\ufeff' + lines.join('\n')],
                        { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /* 一個 CSV 欄位：含逗號／引號／換行時才加引號並跳脫，否則原樣。 */
  function csvField(s) {
    s = String(s === null || s === undefined ? '' : s);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  /* 數值欄位：null/undefined 給空字串（不要印「—」到 CSV）。 */
  function csvFnum(v, dp) {
    return (v === null || v === undefined)
      ? '' : v.toFixed(dp === undefined ? 2 : dp);
  }

  /* --- 觀察名單 --- */

  /* 目前畫面上顯示的那幾檔（跟著「顯示 N 檔」下拉），連同欄位索引表。
     和 renderWatch 用同一套算法，確保複製／匯出 == 看到的。 */
  function watchShownRows() {
    var o = S.watch;
    if (!o || !o.rows) { return { F: {}, shown: [] }; }
    var F = {};
    (o.fields || []).forEach(function (f, i) { F[f] = i; });
    var nSel = S.watchN === undefined ? 20 : S.watchN;
    var all = o.rows || [];
    return { F: F, shown: all.slice(0, nSel === 'all' ? all.length : nSel) };
  }

  function copyWatch() {
    var w = watchShownRows(), F = w.F;
    if (!w.shown.length) {
      flashBtn('watch-codes', '沒有可複製的資料', '複製代號清單');
      return;
    }
    copyCodesTo(w.shown.map(function (r) { return r[F.stock_id]; }),
                'watch-codes', '複製代號清單');
  }

  function csvWatch() {
    var w = watchShownRows(), F = w.F, nm = names(), o = S.watch || {};
    if (!w.shown.length) {
      flashBtn('watch-csv', '沒有可匯出的資料', '下載 CSV');
      return;
    }
    var lines = ['# 收盤價是 ' + (o.date || '') + ' 的收盤，不是現價',
                 ['排名', '代號', '名稱', '市場', '收盤價', '六日漲跌幅(%)',
                  '爆量倍數', '同業PBR倍數', '本益比', '官方'].join(',')];
    w.shown.forEach(function (r, i) {
      var flag = r[F.flag]
        ? r[F.flag].split('+').map(function (k) { return FLAG_ZH[k] || k; })
            .join('／')
        : '';
      lines.push([
        i + 1,
        '="' + r[F.stock_id] + '"',   /* 文字格式，Excel 才不會吃掉開頭的 0 */
        csvField(nm[r[F.stock_id]] || r[F.name] || ''),
        (r[F.market] === 'twse' ? '上市' : '上櫃'),
        csvFnum(r[F.close]),
        csvFnum(r[F.chg6]),
        csvFnum(r[F.ratio]),
        csvFnum(r[F.pbr_x]),
        csvFnum(r[F.per]),
        csvField(flag)
      ].join(','));
    });
    var nSel = S.watchN === undefined ? 20 : S.watchN;
    saveCsv(lines, '觀察名單_' + (o.date || '') + '_'
      + (nSel === 'all' ? '全部' : '前' + nSel + '名') + '.csv');
  }

  /* --- 歷史排名 --- */

  /* 目前畫面上那張表的資料（跟著日期／市場／榜別／顯示前N 四個下拉）。
     和 histTable 用同一套取值，確保複製／匯出 == 看到的。 */
  function histShownRows() {
    var dates = histDates();
    var d = (S.date && dates.indexOf(S.date) >= 0) ? S.date : dates[0];
    var ym = d ? d.slice(0, 7) : '';
    var mkt = S.histMkt || 'all';
    var board = S.histBoard || (S.meta.boards || ['volume'])[0];
    var n = S.histN || 100;
    var mo = S.monthCache[ym] || {};
    var day = (mo.days || {})[d] || {};
    return {
      d: d, mkt: mkt, board: board, n: n,
      rows: ((day[mkt] || {})[board] || []).slice(0, n),
      px: (mo.close || {})[d], hasPx: !!(mo.close || {})[d]
    };
  }

  function copyHist() {
    var h = histShownRows();
    if (!h.rows.length) {
      flashBtn('hist-codes', '這張表沒有資料', '複製代號清單');
      return;
    }
    copyCodesTo(h.rows.map(function (r) { return r[0]; }),
                'hist-codes', '複製代號清單');
  }

  function csvHist() {
    var h = histShownRows();
    if (!h.rows.length) {
      flashBtn('hist-csv', '這張表沒有資料', '下載 CSV');
      return;
    }
    var nm = names(), unit = metricUnit(h.board);
    var zh = (S.meta && S.meta.board_zh) || {};
    var header = ['排名', '代號', '名稱'];
    if (h.hasPx) { header.push('收盤價'); }
    header.push(metricLabel(h.board));
    var lines = ['# 收盤價是 ' + h.d + ' 的收盤價，不是現價', header.join(',')];
    h.rows.forEach(function (r) {
      var row = [r[1], '="' + r[0] + '"', csvField(nm[r[0]] || '')];
      if (h.hasPx) { row.push(csvFnum(h.px[r[0]])); }
      row.push(csvNum(money(r[2], unit)));
      lines.push(row.join(','));
    });
    saveCsv(lines, h.d + '_' + (zh[h.board] || h.board)
      + '_前' + h.n + '名.csv');
  }

  /* ---------------- 提示框 ---------------- */

  function bindTips() {
    var tip = $('#tip');
    document.addEventListener('mouseover', function (e) {
      var el = e.target.closest('[data-gl],[data-tipraw]');
      if (!el) { tip.classList.remove('on'); return; }
      var txt = el.dataset.tipraw || glFull(el.dataset.gl);
      if (!txt) { tip.classList.remove('on'); return; }
      tip.textContent = txt;
      tip.classList.add('on');
      var r = el.getBoundingClientRect();
      tip.style.left = Math.min(r.left, innerWidth - tip.offsetWidth - 12) + 'px';
      tip.style.top = (r.bottom + 6) + 'px';
    });
    document.addEventListener('mouseout', function () {
      tip.classList.remove('on');
    });
  }

  /* ---------------- 啟動 ---------------- */

  function boot() {
    Promise.all([
      get('data/meta.json'),
      get('data/latest.json'),
      get('data/glossary.json'),
      get('data/universe.json')
    ]).then(function (r) {
      S.meta = r[0]; S.latest = r[1]; S.gl = r[2];
      S.universe = {};
      Object.keys(r[3].stocks || {}).forEach(function (k) {
        S.universe[k] = r[3].stocks[k][0];
      });
      S.market = 'all';
      S.board = (S.meta.boards || ['volume'])[0];
      S.topN = (S.meta.top_n || {})[S.board] || 100;
      $('#top-sel').value = String(S.topN);
      $('#date-sel').innerHTML =
        '<option>' + esc(S.latest.date) + '</option>';
      renderFreshness();
      renderTabs();
      show('board');
      return get('data/analysis/summary.json').catch(function () { return null; });
    }).then(function (a) {
      if (a) { S.analysis = a; renderFreshness(); markTab(); }
    }).catch(function (e) {
      $('#freshness').innerHTML =
        '<span class="lag">載入失敗：' + esc(e.message) + '</span>';
      console.error(e);
    });

    $('#top-sel').addEventListener('change', function () {
      S.topN = parseInt(this.value, 10) || 100;
      renderBoard();
    });
    $('#mkt-sel').addEventListener('change', function () {
      S.market = this.value;
      /* 切到上市／上櫃時才去載 markets.json，載完再畫。 */
      ensureMarkets(function () { renderBoard(); renderLegend(); });
    });
    $('#btn-codes').addEventListener('click', copyCodes);
    $('#btn-csv').addEventListener('click', downloadCsv);
    document.querySelector('#board-table thead')
      .addEventListener('click', function (e) {
        var th = e.target.closest('th[data-sort]');
        if (!th) return;
        if (S.sortKey === th.dataset.sort) S.sortDesc = !S.sortDesc;
        else { S.sortKey = th.dataset.sort; S.sortDesc = false; }
        renderBoard();
      });
    bindTips();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
