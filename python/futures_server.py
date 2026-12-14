#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""DSH 期货插件 sidecar：TqSdk 登录（模拟/实盘）+ 行情/K 线 JSON 服务。

设计要点
--------
* 只用标准库 + (可选) requests / pandas / tqsdk。tqsdk 不可用时仍能以「公共行情」
  (新浪期货) 提供 K 线与报价，界面不至于空白。
* 只监听 127.0.0.1，并且要求请求头 x-futures-token 与启动参数 --token 一致；
  Node 侧代理负责带这个头，避免同机其它进程读账户/登录。
* TqApi 不是线程安全的：所有 TqApi 调用都在 self.lock 内；一个后台线程跑
  wait_update(deadline=...) 维持实时数据，HTTP 请求临时拿锁读写。
* 密码只在内存里存在本次会话，不落盘、不写日志。

接口（Node 代理把 /futures-api/* 映射成 /api/*）
------------------------------------------------
GET  /api/health
GET  /api/status
POST /api/login    {mode:'sim'|'real', user, password, brokerId?, accountId?,
                    tradePassword?, allowLive?, confirm?}
POST /api/logout
GET  /api/klines?symbol=KQ.m@CZCE.SA&duration=900&limit=400
GET  /api/quote?symbol=...
GET  /api/account?symbol=...
"""
from __future__ import annotations

import argparse
import datetime
import json
import math
import os
import re
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

# --------------------------------------------------------------------------- #
# TqSdk 缓存目录重定向
# --------------------------------------------------------------------------- #
def _prepare_tq_home() -> str:
    """TqSdk 默认把日志与授权缓存写到 ~/.tqsdk。

    在 DSH 沙盒/受限账户下用户主目录经常不可写，登录时会直接抛
    PermissionError: [WinError 5] ... '.tqsdk\\logs'。这里在做任何 tqsdk 导入
    **之前**把 HOME/USERPROFILE 指到插件自己的 var 目录（或 DSH_FUTURES_HOME）。
    """
    base = os.environ.get("DSH_FUTURES_HOME") or os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "var", "tqsdk-home"
    )
    try:
        os.makedirs(os.path.join(base, ".tqsdk", "logs"), exist_ok=True)
        drive, rest = os.path.splitdrive(os.path.abspath(base))
        os.environ["HOME"] = base
        os.environ["USERPROFILE"] = base
        os.environ["HOMEDRIVE"] = drive or "C:"
        os.environ["HOMEPATH"] = rest or os.sep
    except Exception:
        pass
    return base


TQ_HOME_DIR = _prepare_tq_home()


# --------------------------------------------------------------------------- #
# 可选依赖
# --------------------------------------------------------------------------- #
try:
    import requests

    HAS_REQUESTS = True
except Exception:  # pragma: no cover
    requests = None
    HAS_REQUESTS = False

try:
    import pandas as pd  # noqa: F401

    HAS_PANDAS = True
except Exception:  # pragma: no cover
    pd = None
    HAS_PANDAS = False

HAS_TQ = False
TQ_IMPORT_ERROR = ""
try:
    from tqsdk import TqAccount, TqApi, TqAuth, TqKq

    HAS_TQ = True
except Exception as exc:  # pragma: no cover
    TQ_IMPORT_ERROR = f"{type(exc).__name__}: {exc}"
    TqAccount = TqApi = TqAuth = TqKq = None  # type: ignore

DURATIONS = {60: "1分钟", 300: "5分钟", 900: "15分钟", 1800: "30分钟", 3600: "1小时", 86400: "日线"}
SINA_HEADERS = {
    "Referer": "https://finance.sina.com.cn",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) DSH-Futures/1.0",
}
SINA_MINUTE_TYPES = {5, 15, 30, 60}


# --------------------------------------------------------------------------- #
# 小工具
# --------------------------------------------------------------------------- #
def fnum(value, digits: int = 2):
    """float 转 JSON 安全值：None / NaN / inf 一律 None。"""
    try:
        f = float(value)
    except Exception:
        return None
    if math.isnan(f) or math.isinf(f):
        return None
    return round(f, digits)


def to_sina_code(symbol: str) -> str:
    """TqSdk 符号 -> 新浪代码。

    KQ.m@CZCE.SA -> SA0（新浪报价要求大写）
    CZCE.MA701 -> MA2701（新浪用 4 位年月，郑商所 3 位需补全年份）
    CZCE.SA2701 / SHFE.rb2601 -> SA2701 / RB2601
    """
    info = split_symbol(symbol)
    if not info:
        return str(symbol or "").strip().upper().split(".")[-1]
    product = info["product"].upper()
    month = info["month"]
    if info["main"]:
        return product + "0"
    if len(month) == 3:
        year = 2020 + int(month[0])
        now_year = datetime.date.today().year
        while year < now_year:
            year += 10
        month = f"{year % 100:02d}{month[1:3]}"
    return product + month


def norm_duration(raw) -> int:
    try:
        d = int(raw)
    except Exception:
        return 900
    if d in DURATIONS:
        return d
    return min(DURATIONS, key=lambda x: abs(x - d))


def fmt_dt(value) -> str:
    """pandas Timestamp / tqsdk 纳秒整数 / 字符串 → 'YYYY-MM-DD HH:MM:SS'。"""
    if value is None:
        return ""
    try:
        if isinstance(value, (int,)) or (hasattr(value, "dtype") and "int" in str(getattr(value, "dtype", ""))):
            ts = pd.Timestamp(int(value)) if HAS_PANDAS else value
        else:
            ts = value
        if HAS_PANDAS:
            ts = pd.Timestamp(ts)
            return ts.strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        pass
    return str(value)[:19]


# --------------------------------------------------------------------------- #
# 公共行情（新浪）
# --------------------------------------------------------------------------- #
class SinaSource:
    """无需天勤账号的公开行情，用于未登录时的 K 线与报价。"""

    def __init__(self) -> None:
        self.session = requests.Session() if HAS_REQUESTS else None
        if self.session is not None:
            self.session.headers.update(SINA_HEADERS)
        self._minute_cache: dict[str, tuple[float, "pd.DataFrame"]] = {}
        self._lock = threading.Lock()

    # -- quote ---------------------------------------------------------- #
    def quote(self, symbol: str) -> dict:
        code = to_sina_code(symbol)
        url = f"https://hq.sinajs.cn/list=nf_{code}"
        text = self._get(url, gbk=True, timeout=12)
        m = re.search(r'"(.*)"', text or "")
        fields = m.group(1).split(",") if m else []
        if not fields or not fields[0]:
            raise ValueError(f"新浪没有返回 {code} 的行情（代码可能不存在或已换月）")

        def num(i):
            try:
                return float(fields[i])
            except Exception:
                return None

        last = num(6)
        prev_settle = num(10)
        change = None
        if last is not None and prev_settle:
            change = last - prev_settle
        return {
            "provider": "sina",
            "symbol": symbol,
            "code": code,
            "name": fields[0],
            "display": display_symbol(symbol),
            "last": last,
            "open": num(2),
            "high": num(3),
            "low": num(4),
            "prevClose": prev_settle,
            "bid": num(7),
            "ask": num(8),
            "volume": num(14),
            "openInterest": num(13),
            "change": change,
            "changePct": (change / prev_settle * 100.0) if (change is not None and prev_settle) else None,
            "datetime": (fields[17] + " " + fields[1]) if len(fields) > 17 else "",
            "preOpenInterest": None,
        }

    # -- kline ---------------------------------------------------------- #
    def klines(self, symbol: str, duration: int, limit: int) -> dict:
        code = to_sina_code(symbol)
        limit = max(30, min(int(limit or 400), 1500))
        if duration >= 86400:
            bars = self._daily(code, limit)
            actual = 86400
        else:
            base = self._five_min(code)
            if base is None or base.empty:
                raise ValueError(f"新浪没有返回 {code} 的分时数据")
            if duration in (5, 15, 30, 60) or duration == 60:
                pass
            step = 60 if duration < 300 else max(1, duration // 300)
            if step <= 1:
                df = base
            else:
                # 以 5 分钟为最小粒度，按交易日内重采样（不跨日合并）
                df = base.set_index("datetime").groupby(lambda idx: idx.date(), group_keys=False).resample(
                    f"{step * 5}min", label="left", closed="left"
                ).agg(
                    open=("open", "first"),
                    high=("high", "max"),
                    low=("low", "min"),
                    close=("close", "last"),
                    volume=("volume", "sum"),
                    openInterest=("openInterest", "last"),
                )
                df = df.dropna(subset=["close"]).reset_index().rename(columns={"level_1": "datetime"})
            bars = self._rows(df.tail(limit))
            actual = 300 if step <= 1 else min(duration, 3600)
        note = ""
        if duration < 300:
            note = "公共行情最小 5 分钟，已回退显示 5 分钟 K 线；登录天勤账号后可看 1 分钟。"
            actual = 300
        return {
            "provider": "sina",
            "symbol": symbol,
            "duration": actual,
            "requestedDuration": duration,
            "note": note,
            "bars": bars,
        }

    def _five_min(self, code: str):
        if not HAS_PANDAS:
            raise RuntimeError("公共行情需要 pandas，请在插件配置里指定装好 pandas 的 Python")
        now = time.time()
        with self._lock:
            cached = self._minute_cache.get(code)
            if cached and now - cached[0] < 20:
                return cached[1].copy()
        url = (
            "https://stock2.finance.sina.com.cn/futures/api/jsonp.php/"
            f"var%20_x=/InnerFuturesNewService.getFewMinLine?symbol={code}&type=5"
        )
        text = self._get(url, timeout=25)
        m = re.search(r"\((\[.*\])\)", text or "", re.S)
        if not m:
            return None
        rows = json.loads(m.group(1))
        if not rows:
            return None
        df = pd.DataFrame(rows).rename(
            columns={"d": "datetime", "o": "open", "h": "high", "l": "low", "c": "close", "v": "volume", "p": "openInterest"}
        )
        for col in ("open", "high", "low", "close", "volume", "openInterest"):
            if col in df:
                df[col] = pd.to_numeric(df[col], errors="coerce")
        df["datetime"] = pd.to_datetime(df["datetime"])
        df = df[["datetime", "open", "high", "low", "close", "volume", "openInterest"]].dropna(subset=["close"])
        with self._lock:
            self._minute_cache[code] = (now, df)
        return df

    def _daily(self, code: str, limit: int):
        if not HAS_PANDAS:
            raise RuntimeError("公共行情需要 pandas")
        url = (
            "https://stock.finance.sina.com.cn/futures/api/jsonp.php/"
            f"var%20_=/InnerFuturesNewService.getDailyKLine?symbol={code}"
        )
        text = self._get(url, timeout=25)
        m = re.search(r"\((\[.*\])\)", text or "", re.S)
        if not m:
            raise ValueError("新浪日线接口没有返回数据")
        rows = json.loads(m.group(1))
        df = pd.DataFrame(rows).rename(columns={"d": "datetime", "o": "open", "h": "high", "l": "low", "c": "close", "v": "volume", "p": "openInterest"})
        for col in ("open", "high", "low", "close", "volume", "openInterest"):
            if col in df:
                df[col] = pd.to_numeric(df[col], errors="coerce")
        df["datetime"] = pd.to_datetime(df["datetime"]) + pd.Timedelta(hours=15)
        return self._rows(df.dropna(subset=["close"]).tail(limit))

    @staticmethod
    def _rows(df) -> list:
        out = []
        for row in df.itertuples(index=False):
            out.append(
                {
                    "t": fmt_dt(row.datetime),
                    "o": fnum(row.open, 3),
                    "h": fnum(row.high, 3),
                    "l": fnum(row.low, 3),
                    "c": fnum(row.close, 3),
                    "v": fnum(row.volume, 0),
                    "oi": fnum(getattr(row, "openInterest", None), 0),
                }
            )
        return out

    def _get(self, url: str, gbk: bool = False, timeout: int = 20) -> str:
        if self.session is None:
            raise RuntimeError("公共行情需要 requests：pip install requests")
        res = self.session.get(url, timeout=timeout)
        res.encoding = "gbk" if gbk else res.encoding or "utf-8"
        return res.text


# --------------------------------------------------------------------------- #
# 本地纸面账户（不需要任何账号的“虚拟”模式）
# --------------------------------------------------------------------------- #
PAPER_MULTIPLIERS = {
    "rb": 10, "hc": 10, "ss": 5, "SA": 20, "FG": 20, "MA": 10, "TA": 5, "SR": 10,
    "CF": 5, "RM": 10, "OI": 10, "ZC": 100, "AP": 10, "CJ": 5, "UR": 20, "PF": 5,
    "SF": 5, "SM": 5, "ag": 15, "au": 1000, "cu": 5, "al": 5, "zn": 5, "ni": 1,
    "pb": 5, "sn": 1, "i": 100, "j": 100, "jm": 60, "m": 10, "y": 10, "p": 10,
    "c": 10, "cs": 10, "a": 10, "b": 10, "jd": 10, "v": 5, "pp": 5, "l": 5,
    "eb": 5, "eg": 10, "pg": 20, "rr": 10, "lh": 16, "IF": 300, "IH": 300,
    "IC": 200, "IM": 200, "TS": 20000, "TF": 10000, "T": 10000, "TL": 10000,
}


def product_code(symbol: str) -> str:
    """KQ.m@SHFE.rb -> rb，CZCE.SA2605 -> SA"""
    text = symbol.split("@")[-1]
    if "." in text:
        text = text.split(".", 1)[1]
    letters = ""
    for ch in text:
        if ch.isalpha():
            letters += ch
        elif letters:
            break
    return letters or text


# 品种中文名（显示层用：把 KQ.m@CZCE.SA 这类代号变成「纯碱主连」「甲醇701」）
PRODUCT_NAMES = {
    "SA": "纯碱", "MA": "甲醇", "rb": "螺纹钢", "hc": "热卷", "i": "铁矿石", "j": "焦炭",
    "jm": "焦煤", "FG": "玻璃", "TA": "PTA", "SR": "白糖", "CF": "棉花", "CY": "棉纱",
    "RM": "菜粕", "OI": "菜油", "AP": "苹果", "CJ": "红枣", "ZC": "动力煤", "SM": "硅锰",
    "SF": "硅铁", "UR": "尿素", "PF": "短纤", "PK": "花生", "LH": "生猪", "ag": "白银",
    "au": "黄金", "cu": "铜", "al": "铝", "zn": "锌", "pb": "铅", "ni": "镍", "sn": "锡",
    "ss": "不锈钢", "m": "豆粕", "y": "豆油", "p": "棕榈油", "c": "玉米", "cs": "玉米淀粉",
    "a": "豆一", "b": "豆二", "jd": "鸡蛋", "v": "PVC", "pp": "聚丙烯", "l": "塑料",
    "eb": "苯乙烯", "eg": "乙二醇", "pg": "液化气", "rr": "粳米", "lh": "生猪",
    "IF": "沪深300", "IH": "上证50", "IC": "中证500", "IM": "中证1000",
    "TS": "2年期国债", "TF": "5年期国债", "T": "10年期国债", "TL": "30年期国债",
}


def split_symbol(symbol: str):
    """KQ.m@CZCE.SA / CZCE.MA701 / SHFE.rb2601 -> {exchange, product, month, main}"""
    raw = str(symbol or "").strip()
    main = False
    if raw.lower().startswith("kq.m@"):
        raw = raw[5:]
        main = True
    if "." not in raw:
        return None
    exchange, rest = raw.split(".", 1)
    m = re.match(r"^([A-Za-z]+)(\d{2,4})?$", rest)
    if not m:
        return None
    return {"exchange": exchange, "product": m.group(1), "month": m.group(2) or "", "main": main}


def display_symbol(symbol: str, extra=None) -> str:
    """把代码转成「品种名+合约」；主连优先用 underlying_symbol 的真实月份。"""
    info = split_symbol(symbol)
    if not info:
        return str(symbol or "")
    name = PRODUCT_NAMES.get(info["product"], info["product"].upper())
    month = info["month"]
    if info["main"] and extra is not None:
        under = str(getattr(extra, "underlying_symbol", "") or "")
        up = split_symbol(under) if under else None
        if up and up["month"]:
            month = up["month"]
    return name + month if month else name + "主连"


class PaperAccount:
    """本地纸面账户：100 万虚拟资金，按最新价成交，支持开/平多空。"""

    MARGIN_RATE = 0.10

    def __init__(self, sina: SinaSource) -> None:
        self.sina = sina
        self.lock = threading.RLock()
        self.reset()

    def reset(self) -> None:
        with self.lock:
            self.cash = 1_000_000.0
            self.positions = {}   # symbol -> {'long': [vol, avg], 'short': [vol, avg]}
            self.trades = []

    def multiplier(self, symbol: str) -> float:
        return float(PAPER_MULTIPLIERS.get(product_code(symbol), 10))

    def last_price(self, symbol: str):
        try:
            quote = self.sina.quote(symbol)
            return quote.get("last")
        except Exception:
            return None

    def _position(self, symbol: str) -> dict:
        return self.positions.get(symbol) or {"long": [0.0, 0.0], "short": [0.0, 0.0]}

    def account(self, symbol: str = "") -> dict:
        with self.lock:
            rows = []
            margin = 0.0
            float_profit = 0.0
            for sym, pos in list(self.positions.items()):
                last = self.last_price(sym) or 0.0
                mult = self.multiplier(sym)
                for side, label in (("long", "多"), ("short", "空")):
                    vol, avg = pos.get(side) or [0.0, 0.0]
                    if vol <= 0:
                        continue
                    pnl = (last - avg) * mult * vol * (1 if side == "long" else -1) if last else 0.0
                    used = abs(last * mult * vol * self.MARGIN_RATE) if last else 0.0
                    float_profit += pnl
                    margin += used
                    rows.append({
                        "symbol": sym,
                        "side": label,
                        "volume": vol,
                        "avg": fnum(avg, 3),
                        "last": fnum(last, 3),
                        "multiplier": mult,
                        "profit": round(pnl, 2),
                        "margin": round(used, 2),
                    })
            equity = self.cash + float_profit
            out = {
                "provider": "paper",
                "mode": "paper",
                "account": {
                    "balance": round(equity, 2),
                    "available": round(equity - margin, 2),
                    "margin": round(margin, 2),
                    "floatProfit": round(float_profit, 2),
                    "positionProfit": round(float_profit, 2),
                    "riskRatio": round(margin / equity, 4) if equity > 0 else None,
                    "currency": "CNY",
                },
                "positions": rows,
                "trades": self.trades[-8:][::-1],
                "initialCash": 1_000_000.0,
                "marginRate": self.MARGIN_RATE,
            }
            if symbol:
                pos = self._position(symbol)
                out["position"] = {
                    "symbol": symbol,
                    "long": pos["long"][0],
                    "short": pos["short"][0],
                    "longAvg": fnum(pos["long"][1], 3),
                    "shortAvg": fnum(pos["short"][1], 3),
                }
            return out

    def order(self, payload: dict) -> dict:
        symbol = str(payload.get("symbol") or "").strip()
        side = str(payload.get("side") or "long")
        action = str(payload.get("action") or "open")
        try:
            volume = abs(int(payload.get("volume") or 1))
        except Exception:
            volume = 0
        if not symbol:
            raise ValueError("缺少合约代码")
        if side not in ("long", "short"):
            raise ValueError("side 只能是 long 或 short")
        if action not in ("open", "close"):
            raise ValueError("action 只能是 open 或 close")
        if volume <= 0:
            raise ValueError("volume 必须是正整数")
        price = self.last_price(symbol)
        if not price:
            raise RuntimeError("拿不到最新价，无法纸面成交（先确认合约代码）")
        mult = self.multiplier(symbol)
        with self.lock:
            pos = self._position(symbol)
            if side == "long":
                vol, avg = pos["long"]
            else:
                vol, avg = pos["short"]
            if action == "close" and vol <= 0:
                raise ValueError(f"{symbol} 没有可平的{('多' if side == 'long' else '空')}头")
            fill = min(volume, vol) if action == "close" else volume
            if action == "open":
                new_vol = vol + fill
                new_avg = (avg * vol + price * fill) / new_vol
                pos[side] = [new_vol, new_avg]
                pnl = 0.0
            else:
                new_vol = vol - fill
                pnl = (price - avg) * mult * fill * (1 if side == "long" else -1)
                self.cash += pnl
                pos[side] = [new_vol, avg if new_vol > 0 else 0.0]
                if new_vol <= 0:
                    pos[side] = [0.0, 0.0]
            if pos["long"][0] <= 0 and pos["short"][0] <= 0:
                self.positions.pop(symbol, None)
            else:
                self.positions[symbol] = pos
            trade = {
                "t": time.strftime("%H:%M:%S"),
                "symbol": symbol,
                "side": "多" if side == "long" else "空",
                "action": "开" if action == "open" else "平",
                "volume": fill,
                "price": price,
                "pnl": round(pnl, 2),
            }
            self.trades.append(trade)
            return {"trade": trade, **self.account(symbol)}


# --------------------------------------------------------------------------- #
# TqSdk 会话
# --------------------------------------------------------------------------- #
class TqSession:
    def __init__(self, sina: SinaSource) -> None:
        self.sina = sina
        self.paper = PaperAccount(sina)
        self.api = None
        self.lock = threading.RLock()
        self.mode = None            # None | 'sim' | 'real'
        self.workdir = os.getcwd()
        self.user = ""
        self.user_masked = ""
        self.error = None
        self.last_login_error = None
        self.started_at = None
        self.thread: threading.Thread | None = None
        self.stop_evt: threading.Event | None = None
        self._klines: dict[tuple, object] = {}
        self.disable_print_kw = {}

    # -- status --------------------------------------------------------- #
    def status(self) -> dict:
        paper = self.mode == "paper"
        logged = self.api is not None or paper
        provider = "tqsdk" if self.api is not None else ("paper" if paper else "sina")
        return {
            "loggedIn": logged,
            "mode": self.mode or "public",
            "provider": provider,
            "user": self.user_masked,
            "paper": {"initialCash": 1_000_000.0, "marginRate": PaperAccount.MARGIN_RATE},
            "tqsdkAvailable": HAS_TQ,
            "tqsdkError": TQ_IMPORT_ERROR if not HAS_TQ else "",
            "startedAt": self.started_at,
            "error": self.error,
            "lastLoginError": self.last_login_error,
            "durations": [{"value": k, "label": v} for k, v in DURATIONS.items()],
        }

    # -- login ---------------------------------------------------------- #
    def _attempt_log(self, line: str) -> None:
        """把登录尝试写到 var/login-attempts.log，方便事后排障（不记密码）。"""
        try:
            root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
            path = os.path.join(root, "var", "login-attempts.log")
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "a", encoding="utf-8") as fh:
                fh.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {line}\n")
        except Exception:
            pass

    def login(self, payload: dict) -> dict:
        """登录入口：成功/失败都留痕，失败信息同时挂到 status.lastLoginError。"""
        mode = str(payload.get("mode") or "sim")
        user = str(payload.get("user") or "").strip()
        masked = (user[:3] + "****" + user[-2:]) if len(user) > 5 else ("****" if user else "(空)")
        try:
            result = self._login_impl(payload)
        except Exception as exc:
            detail = f"{type(exc).__name__}: {exc}"
            self.last_login_error = detail
            self._attempt_log(f"mode={mode} user={masked} FAIL {detail}")
            raise
        self.last_login_error = None
        self._attempt_log(f"mode={mode} user={masked} OK provider={self.mode}")
        self._save_tq_auth(str(payload.get("user") or "").strip(), str(payload.get("password") or ""), mode)
        return result

    def _save_tq_auth(self, user: str, password: str, mode: str) -> None:
        """把天勤账密写给 futures_system 的 bot（var/secrets/tqsdk_auth.json，仅本机）。

        bot 用它登录 TqSdk 取行情；文件权限 600、目录已在 .gitignore 里。
        """
        if not (user and password):
            return
        try:
            root = Path(self.workdir) / "futures_system" / "var" / "secrets"
            root.mkdir(parents=True, exist_ok=True)
            path = root / "tqsdk_auth.json"
            path.write_text(json.dumps({"user": user, "password": password, "mode": mode,
                                        "saved_at": time.strftime("%Y-%m-%d %H:%M:%S")},
                                       ensure_ascii=False), encoding="utf-8")
            try:
                os.chmod(path, 0o600)
            except Exception:
                pass
        except Exception:
            pass

    def _login_impl(self, payload: dict) -> dict:
        mode = str(payload.get("mode") or "sim")
        if mode not in ("sim", "real"):
            raise ValueError("mode 只能是 sim 或 real")
        user = str(payload.get("user") or "").strip()
        password = str(payload.get("password") or "")
        # 不填账号 = 本地纸面账户（100 万虚拟资金），零配置可用
        if mode == "sim" and not (user and password):
            return self.login_paper()
        if not HAS_TQ:
            raise RuntimeError(f"当前 Python 没有安装 tqsdk（{TQ_IMPORT_ERROR or 'import 失败'}）")
        if not (user and password):
            raise ValueError("请填写天勤账号和密码（信易账户/TqAuth）")
        if hasattr(self.api, "close"):
            self.logout()

        auth = TqAuth(user, password)
        account = None
        if mode == "sim":
            if TqKq is None:
                raise RuntimeError("当前 tqsdk 版本没有 TqKq（快期模拟），请升级 tqsdk")
            account = TqKq()
        else:
            if payload.get("allowLive") is not True or str(payload.get("confirm") or "") != "我已知晓实盘风险":
                raise ValueError("实盘登录需要显式确认：allowLive=true 且 confirm=我已知晓实盘风险")
            broker_id = str(payload.get("brokerId") or "").strip()
            account_id = str(payload.get("accountId") or "").strip()
            trade_password = str(payload.get("tradePassword") or "")
            if not (broker_id and account_id and trade_password):
                raise ValueError("实盘登录需要经纪商代码、资金账号、交易密码")
            account = TqAccount(broker_id, account_id, trade_password)

        api = None
        try:
            kwargs = {"auth": auth, "disable_print": True}
            try:
                api = TqApi(account, **kwargs)
            except TypeError:
                api = TqApi(account, auth=auth)
            # 触发一次同步，尽早暴露密码/网络错误
            api.wait_update()
        except Exception:
            if api is not None:
                try:
                    api.close()
                except Exception:
                    pass
            raise
        with self.lock:
            self.api = api
            self.mode = mode
            self.user = user
            self.user_masked = user[:3] + "****" + user[-2:] if len(user) > 5 else "****"
            self.started_at = time.strftime("%Y-%m-%d %H:%M:%S")
            self.error = None
            self._klines.clear()
            self.stop_evt = threading.Event()
            self.thread = threading.Thread(target=self._loop, args=(api, self.stop_evt), name="tq-updater", daemon=True)
            self.thread.start()
        return self.status()

    def login_paper(self) -> dict:
        if self.api is not None:
            self.logout()
        with self.lock:
            self.mode = "paper"
            self.user = ""
            self.user_masked = "本地模拟"
            self.started_at = time.strftime("%Y-%m-%d %H:%M:%S")
            self.error = None
            self._klines.clear()
        return self.status()

    def paper_order(self, payload: dict) -> dict:
        if self.mode != "paper":
            raise ValueError("纸面下单只在本地模拟模式可用（天勤账户为只读）")
        return self.paper.order(payload)

    def _loop(self, api, stop_evt: threading.Event) -> None:
        while not stop_evt.is_set():
            with self.lock:
                if self.api is not api:
                    return
                try:
                    api.wait_update(deadline=time.time() + 0.25)
                except Exception as exc:
                    if not stop_evt.is_set():
                        self.error = f"{type(exc).__name__}: {exc}"
                    return

    def logout(self) -> dict:
        with self.lock:
            api, thread, stop_evt = self.api, self.thread, self.stop_evt
            self.api = None
            self.mode = None
            self.user = ""
            self.user_masked = ""
            self.started_at = None
            self._klines.clear()
        if stop_evt is not None:
            stop_evt.set()
        if api is not None:
            try:
                api.close()
            except Exception:
                pass
        if thread is not None and thread.is_alive():
            thread.join(timeout=3)
        return self.status()

    def require(self):
        with self.lock:
            if self.api is None:
                raise RuntimeError("尚未登录，请先登录天勤账号")
            return self.api

    # -- data ----------------------------------------------------------- #
    def klines(self, symbol: str, duration: int, limit: int) -> dict:
        limit = max(30, min(int(limit or 400), 2000))
        api = self.require()
        with self.lock:
            key = (symbol, duration)
            serial = self._klines.get(key)
            if serial is None or len(serial) < limit:
                serial = api.get_kline_serial(symbol, duration, data_length=limit)
                self._klines[key] = serial
            else:
                serial = api.get_kline_serial(symbol, duration, data_length=limit)
            df = serial.copy().tail(limit)
        bars = []
        for row in df.itertuples(index=False):
            bars.append(
                {
                    "t": fmt_dt(getattr(row, "datetime", None)),
                    "o": fnum(row.open, 3),
                    "h": fnum(row.high, 3),
                    "l": fnum(row.low, 3),
                    "c": fnum(row.close, 3),
                    "v": fnum(row.volume, 0),
                    "oi": fnum(getattr(row, "close_oi", getattr(row, "open_oi", None)), 0),
                }
            )
        return {
            "provider": "tqsdk",
            "symbol": symbol,
            "duration": duration,
            "requestedDuration": duration,
            "note": "",
            "bars": bars,
        }

    def quote(self, symbol: str) -> dict:
        api = self.require()
        with self.lock:
            q = api.get_quote(symbol)
        last = fnum(getattr(q, "last_price", None), 3)
        pre_close = fnum(getattr(q, "pre_close", None), 3)
        change = None
        if last is not None and pre_close:
            change = round(last - pre_close, 3)
        return {
            "provider": "tqsdk",
            "symbol": symbol,
            "code": symbol,
            "name": getattr(q, "instrument_name", "") or symbol,
            "display": display_symbol(symbol, q),
            "last": last,
            "open": fnum(getattr(q, "open", None), 3),
            "high": fnum(getattr(q, "highest", None), 3),
            "low": fnum(getattr(q, "lowest", None), 3),
            "prevClose": pre_close,
            "bid": fnum(getattr(q, "bid_price1", None), 3),
            "ask": fnum(getattr(q, "ask_price1", None), 3),
            "volume": fnum(getattr(q, "volume", None), 0),
            "openInterest": fnum(getattr(q, "open_interest", None), 0),
            "change": change,
            "changePct": round(change / pre_close * 100.0, 2) if (change is not None and pre_close) else None,
            "datetime": str(getattr(q, "datetime", "") or ""),
            "preOpenInterest": fnum(getattr(q, "pre_open_interest", None), 0),
        }

    def account(self, symbol: str) -> dict:
        if self.mode == "paper":
            return self.paper.account(symbol)
        api = self.require()
        out = {"provider": "tqsdk", "mode": self.mode}
        with self.lock:
            try:
                acc = api.get_account()
                out["account"] = {
                    "balance": fnum(getattr(acc, "balance", None)),
                    "available": fnum(getattr(acc, "available", None)),
                    "margin": fnum(getattr(acc, "margin", None)),
                    "floatProfit": fnum(getattr(acc, "float_profit", None)),
                    "positionProfit": fnum(getattr(acc, "position_profit", None)),
                    "riskRatio": fnum(getattr(acc, "risk_ratio", None), 4),
                    "currency": str(getattr(acc, "currency", "") or "CNY"),
                }
            except Exception as exc:
                out["accountError"] = f"{type(exc).__name__}: {exc}"
            if symbol:
                try:
                    pos = api.get_position(symbol)
                    out["position"] = {
                        "symbol": symbol,
                        "long": fnum(getattr(pos, "pos_long", None), 0),
                        "short": fnum(getattr(pos, "pos_short", None), 0),
                        "longAvg": fnum(getattr(pos, "open_price_long", None), 3),
                        "shortAvg": fnum(getattr(pos, "open_price_short", None), 3),
                        "longProfit": fnum(getattr(pos, "position_profit_long", None)),
                        "shortProfit": fnum(getattr(pos, "position_profit_short", None)),
                        "margin": fnum(getattr(pos, "margin", None)),
                    }
                except Exception as exc:
                    out["positionError"] = f"{type(exc).__name__}: {exc}"
        return out


# --------------------------------------------------------------------------- #
# futures_system 虚拟账户桥（1 万本金，只读）
# --------------------------------------------------------------------------- #
class VacctBridge:
    """读取 futures_system 的虚拟账户：status/approvals/audit/report plan-json。

    纯只读，不改交易侧任何文件；数据缺失返回空结构而不是抛错。
    """

    def __init__(self, workdir: str) -> None:
        self.root = Path(workdir or os.getcwd()) / "futures_system"

    # -- 基础读取 ------------------------------------------------------ #
    def _json(self, path):
        try:
            return json.loads(Path(path).read_text(encoding="utf-8"))
        except Exception:
            return None

    def _statuses(self) -> list:
        out = []
        d = self.root / "var" / "run"
        if d.is_dir():
            for f in d.glob("status_*.json"):
                data = self._json(f)
                if isinstance(data, dict):
                    out.append(data)
        out.sort(key=lambda s: str(s.get("updated") or s.get("ts") or ""), reverse=True)
        return out

    def _plans(self) -> dict:
        """从 var/reports/*.md 的 ```plan-json 块提取计划，按 plan_id 索引。"""
        plans = {}
        d = self.root / "var" / "reports"
        if not d.is_dir():
            return plans
        files = sorted(d.glob("*.md"), key=lambda p: p.stat().st_mtime, reverse=True)[:50]
        for f in files:
            try:
                text = f.read_text(encoding="utf-8")
            except Exception:
                continue
            for m in re.finditer(r"```plan-json\s*(\{.*?\})\s*```", text, re.S):
                try:
                    plan = json.loads(m.group(1))
                except Exception:
                    continue
                pid = plan.get("plan_id")
                if pid and pid not in plans:
                    plan["report"] = f.name
                    plans[pid] = plan
        return plans

    def _approvals(self) -> dict:
        out = {}
        d = self.root / "var" / "approvals"
        if d.is_dir():
            for f in d.glob("*.json"):
                data = self._json(f)
                if isinstance(data, dict):
                    out[f.stem] = data
        return out

    def _audit(self, limit: int = 400) -> list:
        f = self.root / "var" / "audit" / "audit.jsonl"
        recs = []
        if f.is_file():
            try:
                lines = f.read_text(encoding="utf-8", errors="replace").splitlines()[-limit:]
            except Exception:
                lines = []
            for line in lines:
                line = line.strip()
                if not line:
                    continue
                try:
                    recs.append(json.loads(line))
                except Exception:
                    continue
        return recs

    def _capital(self) -> float:
        cfg = self._json(self.root / "config" / "settings.json") or {}
        try:
            return float((cfg.get("run") or {}).get("account_equity") or 10000)
        except Exception:
            return 10000.0

    # -- 汇总 ---------------------------------------------------------- #
    def summary(self) -> dict:
        plans = self._plans()
        approvals = self._approvals()
        statuses = self._statuses()
        audit = self._audit()

        realized = 0.0
        open_px = {}
        dry_runs = {}                      # plan_id -> 最近一次 bot_start 是否是演练
        for rec in audit:
            ev = rec.get("event")
            pid = rec.get("plan_id")
            if ev == "bot_start":
                dry_runs[pid] = bool(rec.get("dry_run"))
                continue
            if dry_runs.get(pid):          # 演练/自测的成交不计入账户
                continue
            if ev == "open":
                try:
                    lots = int(rec.get("lots") or (plans.get(pid, {}) or {}).get("lots") or 1)
                except Exception:
                    lots = 1
                open_px[pid] = {"side": rec.get("side"), "price": rec.get("price"), "lots": lots}
            elif ev == "close" and pid in open_px:
                o = open_px.pop(pid)
                plan = plans.get(pid, {}) or {}
                try:
                    mult = float(plan.get("multiplier") or 10)
                except Exception:
                    mult = 10.0
                try:
                    entry = float(o.get("price") or 0)
                    exit_px = float(rec.get("price") or 0)
                except Exception:
                    continue
                diff = entry - exit_px if o.get("side") == "short" else exit_px - entry
                realized += diff * mult * int(o.get("lots") or 1)

        rows = []
        unrealized = 0.0
        for st in statuses:
            pid = st.get("plan_id")
            plan = plans.get(pid, {}) or {}
            pos = st.get("position") or None
            pnl = st.get("pnl")
            if st.get("phase") == "HOLDING" and isinstance(pnl, (int, float)):
                unrealized += float(pnl)
            entry = None
            if st.get("plan") or plan:
                entry = {
                    "low": (st.get("plan") or {}).get("entry_low"),
                    "high": (st.get("plan") or {}).get("entry_high"),
                    "ref": (plan.get("entry") or {}).get("price"),
                }
            rows.append({
                "plan_id": pid,
                "symbol": st.get("symbol"),
                "mode": st.get("mode"),
                "phase": st.get("phase"),
                "status_text": st.get("status_text"),
                "price": st.get("price"),
                "change": st.get("change"),
                "updated": st.get("updated"),
                "position": pos,
                "pnl": pnl,
                "entry": entry,
                "stop_loss": plan.get("stop_loss"),
                "take_profit": plan.get("take_profit"),
                "lots": plan.get("lots"),
                "multiplier": plan.get("multiplier"),
                "approved": pid in approvals,
                "approved_by": (approvals.get(pid) or {}).get("approved_by"),
                "score": st.get("score"),
                "score_shadow": st.get("score_shadow"),
                "report": plan.get("report"),
            })

        capital = self._capital()
        current = next((r for r in rows if r["phase"] in ("WAITING", "HOLDING")),
                       rows[0] if rows else None)
        return {
            "capital": capital,
            "realized": round(realized, 2),
            "unrealized": round(unrealized, 2),
            "balance": round(capital + realized, 2),
            "equity": round(capital + realized + unrealized, 2),
            "current": current,
            "plans": rows[:10],
            "source": str(self.root),
        }

    def trades(self, limit: int = 50) -> dict:
        audit = self._audit(limit * 6)
        keep = ("open", "close", "stop_moved", "expire", "order_done", "order_fail")
        dry_runs = {}
        out = []
        for rec in audit:
            ev = rec.get("event")
            pid = rec.get("plan_id")
            if ev == "bot_start":
                dry_runs[pid] = bool(rec.get("dry_run"))
                continue
            if ev not in keep or dry_runs.get(pid):
                continue
            item = {"ts": rec.get("ts"), "event": ev, "plan_id": rec.get("plan_id")}
            for k in ("side", "price", "lots", "reason", "old", "new", "error"):
                if rec.get(k) is not None:
                    item[k] = rec[k]
            out.append(item)
        out = out[-limit:]
        out.reverse()
        return {"trades": out, "count": len(out)}


# --------------------------------------------------------------------------- #
# HTTP
# --------------------------------------------------------------------------- #
class App:
    def __init__(self, token: str, workdir: str = "") -> None:
        self.token = token
        self.sina = SinaSource()
        self.tq = TqSession(self.sina)
        self.tq.workdir = workdir or os.getcwd()
        self.vacct = VacctBridge(workdir)

    # -- dispatch ------------------------------------------------------- #
    def handle(self, method: str, path: str, query: dict, body: dict, headers) -> tuple[int, dict]:
        try:
            if path in ("/api/health", "/health"):
                return 200, {"ok": True, "tqsdk": HAS_TQ, "pandas": HAS_PANDAS, "requests": HAS_REQUESTS}
            if path == "/api/status":
                st = self.tq.status()
                st["ok"] = True
                st["pandas"] = HAS_PANDAS
                st["requests"] = HAS_REQUESTS
                return 200, st
            if path == "/api/login" and method == "POST":
                return 200, dict(ok=True, **self.tq.login(body))
            if path == "/api/order" and method == "POST":
                return 200, dict(ok=True, **self.tq.paper_order(body))
            if path == "/api/logout" and method == "POST":
                st = self.tq.logout()
                st["ok"] = True
                return 200, st
            if path == "/api/klines":
                symbol = (query.get("symbol") or ["KQ.m@CZCE.SA"])[0]
                duration = norm_duration((query.get("duration") or ["900"])[0])
                limit = int((query.get("limit") or ["400"])[0] or 400)
                if self.tq.api is not None:
                    data = self.tq.klines(symbol, duration, limit)
                else:
                    data = self.sina.klines(symbol, duration, limit)
                return 200, dict(ok=True, **data)
            if path == "/api/quote":
                symbol = (query.get("symbol") or ["KQ.m@CZCE.SA"])[0]
                q = self.tq.quote(symbol) if self.tq.api is not None else self.sina.quote(symbol)
                return 200, dict(ok=True, **q)
            if path == "/api/account":
                symbol = (query.get("symbol") or [""])[0]
                return 200, dict(ok=True, **self.tq.account(symbol))
            if path == "/api/vacct/summary":
                return 200, dict(ok=True, **self.vacct.summary())
            if path == "/api/vacct/trades":
                try:
                    limit = int((query.get("limit") or ["50"])[0] or 50)
                except Exception:
                    limit = 50
                return 200, dict(ok=True, **self.vacct.trades(max(1, min(limit, 200))))
            return 404, {"ok": False, "error": f"未知接口 {path}"}
        except Exception as exc:
            detail = f"{type(exc).__name__}: {exc}"
            trace = traceback.format_exc(limit=3)
            sys.stderr.write(f"[futures] {path} 失败: {detail}\n{trace}")
            sys.stderr.flush()
            return 400, {"ok": False, "error": detail}


def make_handler(app: App):
    class Handler(BaseHTTPRequestHandler):
        server_version = "DSHFutures/1.0"
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):  # 静音，避免污染 Node 侧日志
            return

        def _send(self, status: int, payload, extra_headers=None):
            raw = b""
            if payload is not None:
                raw = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "content-type,x-futures-token")
            self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
            for k, v in (extra_headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            if raw:
                self.wfile.write(raw)

        def do_OPTIONS(self):  # noqa: N802
            self._send(204, None)

        def do_GET(self):  # noqa: N802
            self._serve("GET")

        def do_POST(self):  # noqa: N802
            self._serve("POST")

        def _serve(self, method: str):
            token = self.headers.get("x-futures-token", "")
            if app.token and token != app.token:
                self._send(403, {"ok": False, "error": "缺少或错误的 x-futures-token"})
                return
            parsed = urlparse(self.path)
            query = parse_qs(parsed.query)
            body = {}
            if method == "POST":
                try:
                    length = int(self.headers.get("content-length") or 0)
                    if length > 0:
                        body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
                except Exception:
                    self._send(400, {"ok": False, "error": "请求体不是合法 JSON"})
                    return
            status, payload = app.handle(method, parsed.path, query, body, self.headers)
            self._send(status, payload)

    return Handler


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--token", default=os.environ.get("DSH_FUTURES_TOKEN", ""))
    ap.add_argument("--workdir", default=os.environ.get("DSH_FUTURES_WORKDIR") or os.getcwd(),
                    help="DSH 工作目录，用于定位 futures_system 虚拟账户")
    args = ap.parse_args()

    app = App(args.token, args.workdir)
    httpd = ThreadingHTTPServer((args.host, args.port), make_handler(app))
    httpd.daemon_threads = True
    port = httpd.server_address[1]
    sys.stdout.write(json.dumps({"ready": True, "port": port, "tqsdk": HAS_TQ}) + "\n")
    sys.stdout.flush()
    try:
        httpd.serve_forever(poll_interval=0.3)
    except KeyboardInterrupt:
        pass
    finally:
        try:
            app.tq.logout()
        except Exception:
            pass
        httpd.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
