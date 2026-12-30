# -*- coding: utf-8 -*-
"""JSON 存檔層：網頁版的「資料庫」。

## 為什麼用 JSON 而不是 SQLite

GitHub Actions 每次都是全新的容器，**狀態只能存在 repo 裡**。
SQLite 是二進位檔，git 每次都會整個換掉、diff 看不出來、體積越滾越大。
JSON 是純文字，git 只記差異，而且**網頁可以直接讀**（不需要後端）。

這是 1151022s-1 驗證過的做法。

## 但運算還是用 SQLite

JSON 是**存檔格式**，不是運算格式。每次執行：

    1. 讀 JSON → 灌進一個暫時的 SQLite（記憶體或暫存檔）
    2. 抓今天的官方資料 → 寫進 SQLite
    3. 用 **和本機版完全相同的 ranking.py** 算榜單
    4. 匯出 JSON → Actions commit

這樣榜單邏輯只有一份，網頁版和本機版不會算出不同的結果。
（1151022s → 1151022s-1 的教訓：邏輯寫兩份一定會分岔。）

## 檔案配置

    data/meta.json              時間戳、延遲、統計、資料來源標示
    data/universe.json          白名單（代號 → 名稱、市場、產業）
    data/latest.json            最新交易日的全市場快照
    data/prices/YYYY-MM.json    每月的全市場行情（給本機同步回來用）
    data/boards/YYYY-MM.json    每月的五張榜單（存到前 300 名）
    data/analysis/*.json        本機推上來的分析結果（不是這支產生的）

## 為什麼按月切檔

單一檔案會無限成長，瀏覽器載入會越來越慢 ——
1151022s-1 踩過，653 KB 的 JSON 就讓網頁變鈍。
按月切之後每個檔案大小封頂，網頁只載需要的月份。

## ★ 壓縮格式：陣列不是物件

    ✗ {"stock_id": "2330", "close": 1500, "volume": 12345}
    ✓ ["2330", 1500, 12345]

欄位名寫在檔頭一次就好，不要每一列重複 —— 體積差 3 倍以上。
"""
import json
import os
from datetime import datetime, timezone

DATA = "data"

# ★ chg（官方漲跌價差）加在**最後面**。
# app.js 是按索引讀 price_fields 的，加在中間會把既有欄位整排錯位 ——
# 那種錯不會報錯，只會讓畫面上的數字靜悄悄全部變成隔壁欄的值。
PRICE_FIELDS = ["stock_id", "open", "high", "low", "close",
                "volume", "amount", "trades", "chg"]
MARGIN_FIELDS = ["stock_id", "mp_balance", "mp_prev", "ss_balance", "ss_prev"]
CHIP_FIELDS = ["stock_id", "foreign_net", "trust_net", "dealer_net", "total_net"]
VAL_FIELDS = ["stock_id", "per", "pbr", "yield_pct"]
#: 注意名單的欄位。kind 在最前面 —— 兩份語義不同，不能混著讀
ATTN_FIELDS = ["kind", "stock_id", "name", "reason", "close", "per"]
BOARD_FIELDS = ["stock_id", "rank", "metric"]

SOURCE_CREDIT = [
    "臺灣證券交易所",
    "證券櫃檯買賣中心",
]
LICENSE_NOTE = (
    "本網站的行情、融資融券、三大法人、本益比等資料來自臺灣證券交易所與"
    "證券櫃檯買賣中心，依「政府資料開放授權條款第 1 版」使用。"
    "資料僅供參考，不構成投資建議。"
)


def _p(*parts):
    return os.path.join(DATA, *parts)


def read(path, default=None):
    if not os.path.exists(path):
        return default
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write(path, obj):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    return path


def month_of(date):
    return str(date)[:7]


# ---------------- 月檔 ----------------

def months(kind):
    """kind: 'prices' | 'boards'。回傳已有的月份清單（升冪）。"""
    d = _p(kind)
    if not os.path.isdir(d):
        return []
    return sorted(f[:-5] for f in os.listdir(d) if f.endswith(".json"))


def load_month(kind, ym):
    return read(_p(kind, ym + ".json"), default={})


def save_month(kind, ym, obj):
    return write(_p(kind, ym + ".json"), obj)


# ---------------- 休市日曆 ----------------

def read_manual_holidays():
    """使用者手動維護的休市日（data/holidays_manual.json）。

    ★ 為什麼需要（2026-12-30）
    官方 holidaySchedule 端點只回「即將到來的年度」—— 年底一翻年，
    今年底還沒過完的休市日就從端點消失了（實測 12/30 抓到的 29 筆
    全是 2027，一筆 2026 都沒有）。像 2026-12-25（行憲紀念日）就這樣
    被捲掉，missing_days 會把它誤報成「漏掉的交易日」。
    這份檔就是補「官方日曆漏掉、但確定休市」的日子，
    使用者在 GitHub 上直接編輯即可，下次抓取就生效。

    容錯：檔案可以不存在；dates 的每一筆可以是字串 "2026-12-25"，
    也可以是物件 {"date":..,"name":..,"note":..}。
    """
    obj = read(_p("holidays_manual.json"), default={}) or {}
    out = []
    for item in (obj.get("dates") or []):
        if isinstance(item, str):
            d, nm, note = item.strip(), "手動", ""
        elif isinstance(item, dict):
            d = str(item.get("date", "")).strip()
            nm = (str(item.get("name", "")).strip() or "手動")
            note = str(item.get("note", "")).strip()
        else:
            continue
        if d:
            out.append((d, nm, note))
    return out


def load_holidays_into_db(conn):
    """把累積的 holidays.json 與使用者手動的 holidays_manual.json
    都灌進 holiday 表。missing_days 讀這張表來排除休市日。

    ★ 之所以要「累積的那份」：見 dump_holidays 的說明。"""
    obj = read(_p("holidays.json"), default={}) or {}
    rows = [(r[0], r[1], r[2]) for r in (obj.get("rows") or [])]
    rows += read_manual_holidays()
    if rows:
        conn.executemany(
            "INSERT OR REPLACE INTO holiday (date,name,note) VALUES (?,?,?)",
            rows)


def dump_holidays(conn):
    """把休市日曆存成 data/holidays.json，讓它**跨執行累積**。

    ★ 為什麼要存（2026-12-30）
    官方端點只回即將到來的年度（見 read_manual_holidays），而休市表
    以前每次執行都重抓、不留存，所以端點一翻年，今年底的休市日就全丟。
    存成 JSON 累積之後，趁端點還有新年度時先存下來，翻年也不會丟 ——
    這是「以後不再復發」的那一半（手動檔負責補已經丟掉的那一個）。

    ★ 不含手動清單
    手動清單（holidays_manual.json）是使用者可增可刪的；若把它也寫進
    這裡，使用者「刪掉」就會失效（刪了還留著）。所以這裡只存官方 feed
    來源的，手動那份每次載入時另外併（load_holidays_into_db）。
    """
    manual = {d for d, _, _ in read_manual_holidays()}
    rows = [[r[0], r[1], r[2]] for r in conn.execute(
        "SELECT date, name, note FROM holiday ORDER BY date")
        if r[0] not in manual]
    return write(_p("holidays.json"),
                 {"fields": ["date", "name", "note"], "rows": rows})


# ---------------- 匯入 SQLite ----------------

def load_into_db(conn, limit_months=None):
    """把 JSON 讀回 SQLite，讓 ranking.py 可以直接用。

    limit_months: 只載最近 N 個月（算榜單只需要最近的資料，
    但「連續在榜天數」需要往前追，所以預設全載）。
    回傳載入的交易日數。
    """
    from core import db

    uni = read(_p("universe.json"), default={})
    rows = [(sid, v[0], v[1], v[2], v[3], v[4])
            for sid, v in (uni.get("stocks") or {}).items()]
    if rows:
        db.upsert_stock(conn, rows)

    ms = months("prices")
    if limit_months:
        ms = ms[-limit_months:]
    days = set()
    for ym in ms:
        obj = load_month("prices", ym)
        for date, rows in (obj.get("days") or {}).items():
            days.add(date)
            # ★ 舊的月檔只有 8 欄（沒有 chg）。用 len(r) 判斷，
            #   不要假設長度 —— repo 裡已經有好幾個月的舊格式檔案。
            db.upsert_price(conn, [
                (r[0], date, r[1], r[2], r[3], r[4], int(r[5] or 0),
                 r[6] or 0, int(r[7] or 0), "web",
                 r[8] if len(r) > 8 else None) for r in rows])
            for r in (obj.get("margin") or {}).get(date, []):
                pass
        for date, rows in (obj.get("margin") or {}).items():
            db.upsert_margin(conn, [
                (r[0], date, r[1], r[2], r[3], r[4], "web") for r in rows])
        for date, rows in (obj.get("chip") or {}).items():
            db.upsert_chip(conn, [
                (r[0], date, r[1], r[2], r[3], r[4], "web") for r in rows])
        for date, rows in (obj.get("valuation") or {}).items():
            db.upsert_valuation(conn, [
                (r[0], date, r[1], r[2], r[3], "web") for r in rows])
        # ★ 注意名單讀回來。沒有這段，累積就等於沒做 ——
        #   :memory: 的資料庫每次都從 JSON 重建。
        for date, rows in (obj.get("attention") or {}).items():
            db.upsert_attention(conn, [
                (date, r[0], r[1], r[2], r[3], r[4], r[5]) for r in rows])

    for ym in months("boards"):
        obj = load_month("boards", ym)
        for date, day in (obj.get("days") or {}).items():
            # ★ 辨識新舊格式：
            #   舊 {board: rows}            -> 全部當成 'all'
            #   新 {market: {board: rows}}  -> 照實載入
            #   'all'/'twse'/'tpex' 不會和榜單代號撞名，所以判斷是明確的。
            if set(day) & {"all", "twse", "tpex"}:
                per_market = day
            else:
                per_market = {"all": day}
            for mk, boards in per_market.items():
                for board, rows in boards.items():
                    conn.executemany(
                        "INSERT OR REPLACE INTO rank_daily "
                        "(date,board,market,stock_id,rank,metric) "
                        "VALUES (?,?,?,?,?,?)",
                        [(date, board, mk, r[0], r[1], r[2]) for r in rows])

    bm = read(_p("benchmark.json"), default={})
    for code, series in (bm.get("series") or {}).items():
        conn.executemany(
            "INSERT OR REPLACE INTO benchmark_daily (code,date,close) "
            "VALUES (?,?,?)", [(code, d, v) for d, v in series.items()])

    # ★ 休市日曆要載回來，否則 missing_days 的休市表是空的，
    #   任何真休市日都會被誤報成「漏掉的交易日」。
    load_holidays_into_db(conn)

    conn.commit()
    return len(days)


# ---------------- 匯出 JSON ----------------

def dump_universe(conn):
    rows = {}
    for sid, name, market, industry, listed, updated in conn.execute(
            "SELECT stock_id,name,market,industry,listed_date,updated "
            "FROM stock ORDER BY stock_id"):
        rows[sid] = [name, market, industry, listed, updated]
    return write(_p("universe.json"),
                 {"fields": ["name", "market", "industry", "listed_date",
                             "updated"],
                  "count": len(rows), "stocks": rows})


def dump_month_prices(conn, ym):
    """把某個月的行情、融資券、法人、本益比寫成一個檔。"""
    obj = {"ym": ym,
           "price_fields": PRICE_FIELDS, "margin_fields": MARGIN_FIELDS,
           "chip_fields": CHIP_FIELDS, "valuation_fields": VAL_FIELDS,
           "attention_fields": ATTN_FIELDS,
           "days": {}, "margin": {}, "chip": {}, "valuation": {},
           "attention": {}}
    for date, in conn.execute(
            "SELECT DISTINCT date FROM price_daily WHERE date LIKE ? "
            "ORDER BY date", (ym + "%",)):
        obj["days"][date] = [
            list(r) for r in conn.execute(
                "SELECT stock_id,open,high,low,close,volume,amount,trades,chg "
                "FROM price_daily WHERE date=? ORDER BY stock_id", (date,))]
        m = [[r[0], r[1], r[2], r[3], r[4]] for r in conn.execute(
            "SELECT stock_id,mp_balance,mp_prev,ss_balance,ss_prev "
            "FROM margin_daily WHERE date=? ORDER BY stock_id", (date,))]
        if m:
            obj["margin"][date] = m
        c = [[r[0], r[1], r[2], r[3], r[4]] for r in conn.execute(
            "SELECT stock_id,foreign_net,trust_net,dealer_net,total_net "
            "FROM chip_daily WHERE date=? ORDER BY stock_id", (date,))]
        if c:
            obj["chip"][date] = c
        v = [[r[0], r[1], r[2], r[3]] for r in conn.execute(
            "SELECT stock_id,per,pbr,yield_pct FROM valuation_daily "
            "WHERE date=? ORDER BY stock_id", (date,))]
        if v:
            obj["valuation"][date] = v
        # ★ 注意名單跟著月檔走（和 margin/chip/valuation 一樣）——
        #   這個 repo 的 SQLite 是 :memory:，沒寫進 JSON 的下次就不存在。
        a = [[r[0], r[1], r[2], r[3], r[4], r[5]] for r in conn.execute(
            "SELECT kind,stock_id,name,reason,close,per FROM attention_daily "
            "WHERE date=? ORDER BY kind, stock_id", (date,))]
        if a:
            obj["attention"][date] = a
    return save_month("prices", ym, obj)


def dump_month_boards(conn, ym):
    """每月的榜單，**三個範圍各存一份**（全市場／上市／上櫃）。

    ★ 格式從 {date: {board: rows}} 變成 {date: {market: {board: rows}}}。
    舊檔案沒有 market 那一層，`load_into_db()` 會自動辨識並當成 'all'。

    ★ 為什麼歷史也要存 per-market
    這個 repo 的 SQLite 是 **:memory:**，每次執行都從 JSON 重建 ——
    沒寫進 JSON 的東西下次就不存在。per-market 的「連續在榜天數」
    需要 per-market 的歷史，不存就永遠是 1 天。

    ★ 體積
    月檔會變成約三倍（326 KB -> 約 1 MB）。這不影響網頁載入速度：
    瀏覽器只載 meta / latest / glossary / universe 四個檔，
    月檔是 Actions 重建資料庫時用的。
    """
    from core import ranking
    obj = {"ym": ym, "fields": BOARD_FIELDS, "store_n": ranking.STORE_N,
           "markets": list(ranking.MARKETS), "days": {}, "close": {}}
    for date, in conn.execute(
            "SELECT DISTINCT date FROM rank_daily WHERE date LIKE ? "
            "ORDER BY date", (ym + "%",)):
        day = {}
        ids = set()
        for mk in ranking.MARKETS:
            per = {}
            for board in ranking.BOARDS:
                rows = [[r[0], r[1], r[2]] for r in conn.execute(
                    "SELECT stock_id,rank,metric FROM rank_daily "
                    "WHERE date=? AND board=? AND market=? ORDER BY rank",
                    (date, board, mk))]
                if rows:
                    per[board] = rows
                    ids.update(r[0] for r in rows)
            if per:
                day[mk] = per
        if day:
            obj["days"][date] = day
            # ★★ close 放在**最上層**，不是放進 day ★★
            # load_into_db() 讀榜單時是 `for mk, boards in day.items()`，
            # 放進 day 會讓 close 被當成第四個「市場」，然後把
            # {股號: 價格} 當成 {榜別: 列表} 往 rank_daily 塞垃圾 ——
            # 而且不會報錯。放在最上層就只會被安靜忽略。
            #
            # ★ 只存那天有上榜的股票（去重後約 1,100 檔/天，而榜單
            #   總列數是 4,000 多 —— 同一股會同時在好幾張榜上）。
            #   2026-11 實測：+213 KB，而改去載價量月檔是 +3,528 KB。
            #
            # ★ 這是**派生資料**，來源是 price_daily（prices/YYYY-MM.json）。
            #   純粹為了讓網頁少載 3.5 MB，load_into_db 不會讀回去。
            px = {}
            for sid, c in conn.execute(
                    "SELECT stock_id, close FROM price_daily WHERE date=?",
                    (date,)):
                if c is not None:
                    px[sid] = c
            got = {sid: px[sid] for sid in sorted(ids) if sid in px}
            if got:
                obj["close"][date] = got
    return save_month("boards", ym, obj)


def dump_benchmark(conn):
    out = {}
    for code, date, close in conn.execute(
            "SELECT code,date,close FROM benchmark_daily ORDER BY code,date"):
        out.setdefault(code, {})[date] = close
    return write(_p("benchmark.json"), {"series": out})


#: 榜單列的欄位。
#: ★★ streak / is_new / is_back / move **不在這裡** ★★
#: 它們隨「顯示前幾名」而變 —— 「連續在前 50 名 5 天」和「連續在前 300 名
#: 5 天」是兩件不同的事。所以這裡存的是 `streaks`（每個顯示深度一個值），
#: 由前端挑出使用者選的那個，其餘三個推出來。
BOARD_ROW_FIELDS = ["stock_id", "rank", "metric", "prev_rank",
                    "back_mask", "streaks"]


def board_payload(conn, board, date, market="all"):
    """一張榜的快照，**每個顯示深度的連續天數都算好**。

    回傳 (rows, gone)：
      rows  [stock_id, rank, metric, prev_rank, back_mask, streaks]
            streaks 只含「深度 >= 本列排名」的那幾個選項，依 TOP_CHOICES
            順序排。前端的取法：off = 第一個 >= rank 的選項索引，
            streak = streaks[選到的深度索引 - off]。
            （不存 rank 以下的深度，因為那時候這一列根本不顯示。）
      gone  [stock_id, prev_rank]，深度 STORE_N 的掉榜清單。
            ★ 淺深度的掉榜前端自己補：「昨天第 30 名、今天第 80 名」在
              深度 50 也是掉榜，但它在深度 300 的清單裡找不到（還在榜上）。
              那種股票一定在 rows 裡且帶著 prev_rank，所以推得出來。

    ★ 為什麼敢只存 streak：三個等價關係在 2026-12-01 的全部 168 個
      (深度 x 榜 x 市場) 組合上實測 0 例外 ——
        is_new <=> streak == 1
        同一檔在不同深度算出的 move 完全一致
        streak 隨深度單調不減
      測試在 _dev/test_depth_streak.py，而且它是直接拿
      ranking.marked() 的輸出逐筆對，不是對我自己的推算。

    成本：168 次 marked() 約 0.7 秒（:memory: SQLite）。
    """
    from core import ranking
    ch = ranking.TOP_CHOICES
    # ★ 最深的顯示選項必須等於儲存深度，否則下拉選到 300 時沒有列可顯示。
    assert ranking.STORE_N == max(ch), (ranking.STORE_N, ch)

    per, deep, deep_gone = {}, [], []
    for n in ch:
        rows, gone = ranking.marked(conn, board, date, top_n=n, market=market)
        per[n] = {r["stock_id"]: r for r in rows}
        if n == ranking.STORE_N:
            deep, deep_gone = rows, gone

    out = []
    for r in deep:
        sid, rk = r["stock_id"], r["rank"]
        streaks, mask = [], 0
        for i, c in enumerate(ch):
            if c < rk:
                continue            # 這個深度看不到這一列
            m = per[c][sid]         # rank <= c，一定在
            streaks.append(m["streak"])
            if m["is_back"]:
                mask |= 1 << i
        # prev_rank 與深度無關：深度 STORE_N 的 move 就是真正的排名差。
        prev_rank = (rk + r["move"]) if r["move"] is not None else None
        out.append([sid, rk, r["metric"], prev_rank, mask, streaks])
    return out, [[g["stock_id"], g["prev_rank"]] for g in deep_gone]


def dump_latest(conn, date):
    """最新交易日的完整快照。網頁一進來就載這個檔。"""
    from core import ranking
    boards = {}
    marks = {}
    for board in ranking.BOARDS:
        boards[board], marks[board] = board_payload(conn, board, date)
    px = [list(r) for r in conn.execute(
        "SELECT stock_id,open,high,low,close,volume,amount,trades,chg "
        "FROM price_daily WHERE date=? ORDER BY stock_id", (date,))]
    # ★ 一定要 ORDER BY：少了它，輸出順序取決於當次的插入順序
    #   （當日抓取 vs 從月檔重建會不一樣），每次跑都整檔 git diff。
    #   價格那條本來就有排序，這條漏了。
    val = [[r[0], r[1], r[2], r[3]] for r in conn.execute(
        "SELECT stock_id,per,pbr,yield_pct FROM valuation_daily "
        "WHERE date=? ORDER BY stock_id", (date,))]
    return write(_p("latest.json"), {
        "date": date,
        "board_fields": BOARD_ROW_FIELDS,
        "top_choices": ranking.TOP_CHOICES,
        "boards": boards, "gone": marks,
        "price_fields": PRICE_FIELDS, "prices": px,
        "valuation_fields": VAL_FIELDS, "valuations": val,
    })


def dump_markets(conn, date):
    """上市／上櫃各自的榜單，**獨立一個檔、延後載入**。

    ★ 為什麼不塞進 latest.json
    latest.json 已經 217 KB，首次載入（meta+latest+glossary+universe）
    約 359 KB，而 check_web 盯著 500 KB 的上限。
    把三個範圍都塞進去會直接超標 —— 首次載入量是這個網站少數幾個
    一旦變大就回不去的指標。

    所以 latest.json 維持只放全市場（前端契約不變），
    切到市場篩選時才載這個檔。和基本面、技術面同一個模式。
    """
    from core import ranking
    out, gone = {}, {}
    for mk in ("twse", "tpex"):
        b, g = {}, {}
        for board in ranking.BOARDS:
            b[board], g[board] = board_payload(conn, board, date, market=mk)
        out[mk] = b
        gone[mk] = g
    return write(_p("markets.json"), {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "date": date,
        "board_fields": BOARD_ROW_FIELDS,
        "top_choices": ranking.TOP_CHOICES,
        "market_zh": ranking.MARKET_ZH,
        "boards": out, "gone": gone,
        "note": "上市與上櫃各自排名。全市場榜單在 latest.json，"
                "這個檔只有切到市場篩選時才載入。",
    })


def dump_meta(conn, date, scheduled=None, started=None, notes=None,
              missing=None):
    """★ 時間戳三件套：排程時間、實際執行時間、資料日期。

    這樣就能測出 GitHub Actions 的實際延遲，以及官方資料幾點才更新 ——
    不用猜，讓它自己記錄。（1151022s-1 就是這樣測出平均延遲 3.1 小時的。）

    ★ 這份紀錄確實派上用場了：把歷史上每一次 commit 的 meta.json 排成
    時間軸，夾出官方資料是**隔天台北 05:30~06:00** 才更新，推翻了上線時
    「收盤後一兩小時」的假設，排程因此整個重排。

    ★ age_days 取代了原本的 same_day
    same_day 永遠是 False —— 因為官方隔天清晨才更新，當天抓到當天
    在物理上就不可能。一個恆為假的欄位沒有資訊量，還會讓人以為
    是暫時現象。改成「資料距今幾個日曆天」，這個數字變大才是真的有事。
    """
    from core import ranking
    days = [r[0] for r in conn.execute(
        "SELECT DISTINCT date FROM price_daily ORDER BY date")]
    age = None
    if date:
        try:
            age = (datetime.now().date()
                   - datetime.strptime(date, "%Y-%m-%d").date()).days
        except ValueError:
            age = None
    now = datetime.now(timezone.utc)
    q = lambda s: conn.execute(s).fetchone()[0]

    # ★ 回補過的日子要在公開頁面上講出來。
    #   price_daily.src 標不住（月檔沒存 src，載回來全變 'web'），
    #   所以 fetch.py 把它寫在 data/backfilled.json，這裡讀回來。
    #   ★ 為什麼非講不可：上櫃回補的來源（資料集 11371）只含整股，
    #   每日路徑走的 openapi 含整股＋零股。那天的成交量與成交金額
    #   會比其他日子略低（2026-11-24 逐檔比對：中位數低 1.73%），
    #   而頁面上看起來完全正常。不講就是把一個看不見的落差留給使用者。
    bf = {}
    try:
        bf = json.load(open(_p("backfilled.json"), encoding="utf-8"))
    except Exception:
        bf = {}
    notes = list(notes or [])
    if bf:
        ds = "、".join(sorted(bf))
        notes.append(
            f"{ds} 的上櫃行情是事後回補的（政府資料開放平臺資料集 11371）。"
            f"該來源只含整股、不含零股，所以這些日子的成交量與成交金額"
            f"會比其他日子略低（中位數約 1.7%），只有零股成交的個股不會"
            f"出現在成交量榜上。漲幅榜、跌幅榜與振幅榜不受影響"
            f"（它們用的是開高低收與官方漲跌價差，和每日來源逐檔相同）。")

    meta = {
        "data_date": date,
        "scheduled": scheduled,
        "run_at": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "run_at_tpe": now.astimezone().strftime("%Y-%m-%d %H:%M:%S"),
        "same_day": (date == datetime.now().strftime("%Y-%m-%d")),
        "age_days": age,
        "missing": list(missing or []),
        # 結構化的回補紀錄（註記是給人看的，這個是給程式/測試看的）
        "backfilled": bf,
        "trading_days": len(days),
        "first_date": days[0] if days else None,
        "stocks": q("SELECT COUNT(*) FROM stock"),
        "price_rows": q("SELECT COUNT(*) FROM price_daily"),
        "board_days": q("SELECT COUNT(DISTINCT date) FROM rank_daily"),
        "store_n": ranking.STORE_N,
        "top_n": ranking.TOP_N,
        # ★ 下拉選項從這裡帶給網頁，不要在 HTML 和 JS 各寫一份 ——
        #   連續在榜天數是**按這些深度**算好的，選項和資料必須同源。
        "top_choices": ranking.TOP_CHOICES,
        "boards": ranking.BOARDS,
        "board_zh": ranking.BOARD_ZH,
        # ★ 「指標值」每張榜是不同的東西，所以表頭要隨榜改名。
        #   名字只在 ranking.METRIC_ZH 寫一次，從這裡帶給網頁 ——
        #   本機 GUI、CSV 匯出、網頁三邊讀同一份，不會分岔。
        #   格式：{board: [欄名, 單位]}，例如 volume -> ["成交量", "張"]。
        "metric_zh": {b: list(v) for b, v in ranking.METRIC_ZH.items()},
        "board_gl": ranking.BOARD_GLOSSARY,
        "sources": SOURCE_CREDIT,
        "license": LICENSE_NOTE,
        "notes": notes or [],
    }
    return write(_p("meta.json"), meta)


# ★ _ytd = 年初至今累計，不是單季。這不是命名潔癖：官方欄位叫
#   「基本每股盈餘」，不帶後綴的話 UI 上會被當成單季盈餘。
#   驗證過程見 core/fundamental.py 的 EPS_ITEMS。
EPS_FIELDS = ["stock_id", "eps_ytd", "revenue_ytd", "op_income_ytd",
              "non_op_ytd", "net_income_ytd"]
REV_FIELDS = ["stock_id", "revenue", "last_month", "last_year", "mom_pct",
              "yoy_pct", "acc", "acc_last_year", "acc_yoy_pct"]


def dump_fundamental(conn):
    """EPS、月營收、本益比匯出成獨立的一個檔。

    ★ 為什麼不塞進 latest.json
    榜單頁每次開啟都會載 latest.json，而基本面只有切到基本面頁才需要。
    合併會讓首次載入憑空多幾百 KB —— 首次載入量是這個網站少數幾個
    一旦變大就回不去的指標，check_web.py 有一條檢查盯著它。

    ★ 為什麼保留全部期別而不是只留最新一季
    「近四季 EPS」要 4 個季報。官方只給最新一季，補不回過去，
    所以從現在開始每一季都要留著 —— 丟掉就永遠拿不回來了。
    """
    from core import db
    eps = {}
    for d, sid, item, v in conn.execute(
            "SELECT date, stock_id, item, value FROM fundamental "
            "WHERE kind='ytd' ORDER BY date, stock_id"):
        eps.setdefault(d, {}).setdefault(sid, {})[item] = v
    eps_out = {d: [[sid] + [m.get(k) for k in EPS_FIELDS[1:]]
                   for sid, m in per.items()]
               for d, per in eps.items()}

    rev = {}
    for row in conn.execute(
            "SELECT ym, stock_id, revenue, last_month, last_year, mom_pct,"
            " yoy_pct, acc, acc_last_year, acc_yoy_pct FROM revenue_month "
            "ORDER BY ym, stock_id"):
        rev.setdefault(row[0], []).append(list(row[1:]))

    vd = db.last_trading_day(conn)
    val = [list(r) for r in conn.execute(
        "SELECT stock_id, per, pbr, yield_pct FROM valuation_daily "
        "WHERE date=? ORDER BY stock_id", (vd,))]

    return write(_p("fundamental.json"), {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "eps_fields": EPS_FIELDS, "eps": eps_out,
        "rev_fields": REV_FIELDS, "revenue": rev,
        "val_fields": VAL_FIELDS, "val_date": vd, "valuation": val,
        "units": {"eps": "元", "revenue": "千元", "acc": "千元",
                  "mom_pct": "%", "yoy_pct": "%", "acc_yoy_pct": "%"},
        "note": "金額單位為千元，與官方原始資料一致（未換算）。"
                "虧損公司沒有本益比，顯示為空白而不是 0。",
    })


def load_fundamental(conn):
    """把 fundamental.json 讀回 SQLite，讓歷史期別累積下去。"""
    from core import db
    obj = read(_p("fundamental.json"), default={})
    if not obj:
        return 0, 0
    n1 = 0
    for d, rows in (obj.get("eps") or {}).items():
        out = []
        for r in rows:
            for i, k in enumerate(EPS_FIELDS[1:], 1):
                if i < len(r) and r[i] is not None:
                    out.append((r[0], d, "ytd", k, r[i]))
        n1 += db.upsert_fundamental(conn, out)
    n2 = 0
    for ym, rows in (obj.get("revenue") or {}).items():
        n2 += db.upsert_revenue(
            conn, [(r[0], ym) + tuple(r[1:9]) for r in rows])
    return n1, n2


def dump_technical(conn, progress=None):
    """算出最新交易日的技術指標並匯出。

    ★ 獨立一個檔、延後載入
    和 fundamental.json 同樣的理由：榜單頁每次開啟都會載 latest.json，
    技術指標只有切到技術面頁才需要。

    ★ ready 一起存
    前端必須知道「這個指標現在算不算得出來」。資料不足時要顯示
    「還需要 N 天」而不是空白 —— 空白看起來像壞掉，而且使用者
    無從得知它什麼時候會有。
    """
    from core import db, technical as tc
    date, rows, ready = tc.compute(conn, allow=db.whitelist(conn),
                                   progress=progress)
    return write(_p("technical.json"), {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "date": date,
        "fields": tc.FIELDS,
        "zh": tc.ZH,
        "ready": ready,
        "rows": rows,
        "note": "價格為還原股價（已調整除權息），與看盤軟體上的成交價不同。"
                "資料不足的指標不顯示數字，改顯示還需要幾個交易日。",
    })


def dump_glossary():
    """把名詞說明匯出成 JSON 給網頁用。

    ★ 單一來源：`core/glossary.py` 同時餵本機 GUI、匯出報告、和這個網頁。
    說明文字只寫一次，三邊永遠一致 —— 分成兩份遲早會分岔，
    而「網頁上的說明和程式裡的行為不一樣」比沒有說明更糟。
    """
    from core import glossary as gl
    return write(_p("glossary.json"),
                 {k: {"label": v["label"], "short": v["short"],
                      "full": v["full"]} for k, v in gl.G.items()})


#: 觀察名單的欄位
WATCH_FIELDS = ["stock_id", "name", "market", "close", "chg6", "ratio",
                "pbr", "pbr_x", "per", "flag", "reason"]

#: 名單長度。實測精確率在前 20 檔最高（20%），50 檔之後召回就不再上升。
WATCH_N = 60


def dump_watchlist(conn):
    """觀察名單。主排序是「最近六個營業日累積漲跌幅」。

    ★ 為什麼用這個指標而不是自己發明一個
    它是官方注意股票最常用的判準（上櫃 14 檔裡 9 檔是第一款），
    所以先天比我們拼湊的條件可信，而且現在就算得出來。

    ★ 為什麼不是選股清單
    2026-12-02 實測：爆量後 5 日超額報酬中位 -1.04%、59% 跑輸大盤。
    方向是負的。這一頁的用途是「值得看一眼」，不是「可以買」。

    ★ 同業 PBR 倍數只當輔助欄，不拿來篩選 ——
    併進篩選會讓名單 20 -> 70 檔、精確率 20% -> 7.1%，只多抓 1 檔。
    """
    import statistics as _st

    dates = [r[0] for r in conn.execute(
        "SELECT DISTINCT date FROM price_daily ORDER BY date")]
    if len(dates) < 6:
        return write(_p("watchlist.json"), {
            "generated": datetime.now(timezone.utc).strftime(
                "%Y-%m-%dT%H:%M:%SZ"),
            "date": dates[-1] if dates else None, "days": len(dates),
            "fields": WATCH_FIELDS, "rows": [], "official": {},
            "note": "累積不足六個交易日，還算不出六日漲跌幅"})
    last = dates[-1]
    win = dates[-6:]

    # 收盤與成交金額（只取需要的範圍，不要整表拉進記憶體）
    close = {}
    amt = {}
    for sid, d, c, a in conn.execute(
            "SELECT stock_id,date,close,amount FROM price_daily"):
        if c is not None:
            close.setdefault(sid, {})[d] = c
        if a:
            amt.setdefault(sid, {})[d] = a

    mk = {r[0]: (r[1], r[2]) for r in conn.execute(
        "SELECT stock_id, market, industry FROM stock")}
    val = {r[0]: (r[1], r[2]) for r in conn.execute(
        "SELECT stock_id, per, pbr FROM valuation_daily WHERE date=?",
        (last,))}

    # 同業 PBR 中位數（至少 5 檔才算 —— 樣本太少的中位數沒有意義）
    by_ind = {}
    for sid, (per, pbr) in val.items():
        if pbr and sid in mk and mk[sid][1]:
            by_ind.setdefault(mk[sid][1], []).append(pbr)
    med_ind = {k: _st.median(v) for k, v in by_ind.items() if len(v) >= 5}

    # 官方名單（最新一天）
    flags = {}
    reasons = {}
    official = {}
    for kind, sid, reason in conn.execute(
            "SELECT kind, stock_id, reason FROM attention_daily WHERE date=?",
            (last,)):
        official[kind] = official.get(kind, 0) + 1
        flags[sid] = kind if sid not in flags else flags[sid] + "+" + kind
        if reason:
            reasons[sid] = reason

    rows = []
    for sid, cs in close.items():
        if sid not in mk:
            continue                      # 只看白名單（官方名單含特別股）
        have = [d for d in win if d in cs]
        if len(have) < 6:
            continue
        p0, p1 = cs[have[0]], cs[have[-1]]
        if not p0:
            continue
        chg6 = (p1 / p0 - 1) * 100
        a = amt.get(sid) or {}
        ratio = None
        if len(a) >= 10:
            med = _st.median(sorted(a.values()))
            if med:
                ratio = max(a.values()) / med
        per, pbr = val.get(sid, (None, None))
        pbr_x = None
        if pbr and mk[sid][1] in med_ind and med_ind[mk[sid][1]]:
            pbr_x = pbr / med_ind[mk[sid][1]]
        rows.append([sid, None, mk[sid][0], round(p1, 2), round(chg6, 2),
                     round(ratio, 2) if ratio else None,
                     pbr, round(pbr_x, 2) if pbr_x else None, per,
                     flags.get(sid, ""), reasons.get(sid, "")])

    rows.sort(key=lambda r: -abs(r[4]))
    keep = rows[:WATCH_N]
    kept = {r[0] for r in keep}
    # ★ 官方標到但沒進前 N 的也要留著 —— 不然頁面永遠看不到自己漏了什麼，
    #   「我們的名單 vs 官方名單」就失去對照的意義。
    keep += [r for r in rows if r[9] and r[0] not in kept]

    return write(_p("watchlist.json"), {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "date": last, "days": len(dates), "n": WATCH_N,
        "fields": WATCH_FIELDS, "rows": keep, "official": official,
        "note": ("主排序是最近六個營業日累積漲跌幅 —— 官方注意股票最常用的"
                 "判準（第一款）。本頁是異常偵測的觀察名單，不是選股清單："
                 "實測爆量後 5 日超額報酬中位 -1.04%、59% 跑輸大盤。"),
    })


def history_index():
    """給網頁用的月份索引，讓它知道有哪些月份可以載。

    ★ board_dates：每個月有哪些交易日。
    ★ 名字刻意不叫 board_days —— meta.json 裡的 board_days 是**筆數**
      （COUNT(DISTINCT date) = 17），不是清單。同名不同義最會害人。
    歷史排名頁要讓使用者選日期，而「有哪些日期」原本只寫在月檔裡 ——
    2026-11.json 是 1.7 MB。為了填一個下拉選單而載 1.7 MB 是本末倒置，
    所以把日期清單提到這個小檔裡。
    一個日期 12 bytes，五年約 1,250 個交易日 ≈ 15 KB；而且 index.json
    不在開站必載的四個檔裡（meta/latest/glossary/universe），
    是點進歷史頁才載。

    ★ 日期直接從已經寫好的月檔讀，不另外查資料庫 ——
    這支函式在月檔都 dump 完之後才呼叫，讀檔是唯一和「網頁實際載得到
    什麼」一致的來源。查資料庫可能和檔案不一致（例如某次 dump 失敗）。
    """
    board_dates = {}
    for ym in months("boards"):
        try:
            with open(_p(os.path.join("boards", ym + ".json")),
                      encoding="utf-8") as f:
                board_dates[ym] = sorted(json.load(f).get("days") or {})
        except Exception:
            # 讀不到就當那個月沒有日期可選，不要讓整個索引寫不出來
            board_dates[ym] = []
    return write(_p("index.json"), {
        "prices": months("prices"),
        "boards": months("boards"),
        "board_dates": board_dates,
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    })
