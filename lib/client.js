/**
 * dsh-futures-tq — 客户端半边。
 *
 * 由 DSH 的模块加载器直接执行（package.json 的 exports["./client"]），
 * 因此这里不经过任何打包：只用 `require('react')` 拿 React，其余全部原生 DOM。
 *
 * 界面挂在两个 Slot 上：
 *  - `sidebar.panellist`：左侧全局面板图标（id = futures-tq）
 *  - `main`（keyed，key = futures-tq）：侧栏图标点开后的整页
 */
window.__ModuleLoader__.load({
  id: 'dsh-futures-tq',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const PANEL_ID = 'futures-tq'
    const PERIODS = [
      { value: 60, label: '1分' },
      { value: 300, label: '5分' },
      { value: 900, label: '15分' },
      { value: 1800, label: '30分' },
      { value: 3600, label: '1时' },
      { value: 86400, label: '日' },
    ]
    const QUICK_SYMBOLS = [
      { code: 'KQ.m@CZCE.SA', name: '纯碱主连' },
      { code: 'KQ.m@SHFE.rb', name: '螺纹主连' },
      { code: 'KQ.m@DCE.m', name: '豆粕主连' },
      { code: 'KQ.m@CZCE.MA', name: '甲醇主连' },
      { code: 'KQ.m@CFFEX.IF', name: '沪深300主连' },
    ]

    // --------------------------------------------------------------- //
    // 显示层：代号 <-> 「品种名 + 合约」（如 KQ.m@CZCE.SA -> 纯碱主连，CZCE.MA701 -> 甲醇701）
    // --------------------------------------------------------------- //
    const PRODUCT_NAMES = {
      SA: '纯碱', MA: '甲醇', rb: '螺纹钢', hc: '热卷', i: '铁矿石', j: '焦炭', jm: '焦煤',
      FG: '玻璃', TA: 'PTA', SR: '白糖', CF: '棉花', CY: '棉纱', RM: '菜粕', OI: '菜油',
      AP: '苹果', CJ: '红枣', ZC: '动力煤', SM: '硅锰', SF: '硅铁', UR: '尿素', PF: '短纤',
      PK: '花生', LH: '生猪', ag: '白银', au: '黄金', cu: '铜', al: '铝', zn: '锌', pb: '铅',
      ni: '镍', sn: '锡', ss: '不锈钢', m: '豆粕', y: '豆油', p: '棕榈油', c: '玉米',
      cs: '玉米淀粉', a: '豆一', b: '豆二', jd: '鸡蛋', v: 'PVC', pp: '聚丙烯', l: '塑料',
      eb: '苯乙烯', eg: '乙二醇', pg: '液化气', rr: '粳米',
      IF: '沪深300', IH: '上证50', IC: '中证500', IM: '中证1000',
      TS: '2年期国债', TF: '5年期国债', T: '10年期国债', TL: '30年期国债',
    }
    const PRODUCT_EXCHANGE = {
      SA: 'CZCE', MA: 'CZCE', FG: 'CZCE', TA: 'CZCE', SR: 'CZCE', CF: 'CZCE', CY: 'CZCE',
      RM: 'CZCE', OI: 'CZCE', AP: 'CZCE', CJ: 'CZCE', ZC: 'CZCE', SM: 'CZCE', SF: 'CZCE',
      UR: 'CZCE', PF: 'CZCE', PK: 'CZCE',
      rb: 'SHFE', hc: 'SHFE', ag: 'SHFE', au: 'SHFE', cu: 'SHFE', al: 'SHFE', zn: 'SHFE',
      pb: 'SHFE', ni: 'SHFE', sn: 'SHFE', ss: 'SHFE',
      i: 'DCE', j: 'DCE', jm: 'DCE', m: 'DCE', y: 'DCE', p: 'DCE', c: 'DCE', cs: 'DCE',
      a: 'DCE', b: 'DCE', jd: 'DCE', v: 'DCE', pp: 'DCE', l: 'DCE', eb: 'DCE', eg: 'DCE',
      pg: 'DCE', rr: 'DCE', LH: 'DCE',
      IF: 'CFFEX', IH: 'CFFEX', IC: 'CFFEX', IM: 'CFFEX',
      TS: 'CFFEX', TF: 'CFFEX', T: 'CFFEX', TL: 'CFFEX',
    }
    const PRODUCT_KEYS = Object.keys(PRODUCT_NAMES)

    function findProduct(text) {
      const t = String(text || '').trim().replace(/(主连|连续|主力|指数)$/, '')
      if (!t) return null
      if (PRODUCT_NAMES[t]) return t
      const lower = t.toLowerCase()
      for (const key of PRODUCT_KEYS) {
        if (key.toLowerCase() === lower) return key
      }
      for (const key of PRODUCT_KEYS) {
        const name = PRODUCT_NAMES[key]
        if (name === t || name.startsWith(t) || t.startsWith(name)) return key
      }
      return null
    }

    function splitSymbol(code) {
      let raw = String(code || '').trim()
      let main = false
      if (/^kq\.m@/i.test(raw)) {
        raw = raw.slice(5)
        main = true
      }
      const m = /^([A-Za-z]+)\.([A-Za-z]+)(\d{2,4})?$/.exec(raw)
      if (!m) return null
      return { exchange: m[1], product: m[2], month: m[3] || '', main }
    }

    function displayNameOf(product) {
      return PRODUCT_NAMES[product] || String(product || '').toUpperCase()
    }

    function displaySymbol(code) {
      const info = splitSymbol(code)
      if (!info) return String(code || '')
      return info.month ? displayNameOf(info.product) + info.month : displayNameOf(info.product) + '主连'
    }

    /** 把输入框文本解析成 TqSdk 符号：支持「甲醇701」「螺纹钢主连」「MA701」「KQ.m@CZCE.SA」 */
    function resolveInput(text) {
      const t = String(text || '').trim().replace(/\s+/g, '')
      if (!t) return null
      const direct = splitSymbol(t)
      if (direct) {
        const product = findProduct(direct.product) || direct.product
        const code = (direct.main ? 'KQ.m@' : '') + direct.exchange.toUpperCase() + '.' + product + direct.month
        return { code, display: displaySymbol(code) }
      }
      const contract = /^([A-Za-z]{1,3})(\d{2,4})$/.exec(t)
      if (contract) {
        const product = findProduct(contract[1])
        const exchange = product && PRODUCT_EXCHANGE[product]
        if (!exchange) return null
        const code = exchange + '.' + product + contract[2]
        return { code, display: displayNameOf(product) + contract[2] }
      }
      const chinese = /^([\u4e00-\u9fa5]+?)(\d{2,4})?$/.exec(t)
      if (chinese) {
        const product = findProduct(chinese[1])
        const exchange = product && PRODUCT_EXCHANGE[product]
        if (!exchange) return null
        if (chinese[2]) {
          return { code: exchange + '.' + product + chinese[2], display: displayNameOf(product) + chinese[2] }
        }
        return { code: 'KQ.m@' + exchange + '.' + product, display: displayNameOf(product) + '主连' }
      }
      return null
    }

    // --------------------------------------------------------------- //
    // 与 host 路由通信
    // --------------------------------------------------------------- //
    function endpoint(path) {
      // 相对页面目录解析，Web 与桌面壳（dsh-app://）都能落到 host 的 /futures-api/*
      return new URL('futures-api' + path, document.baseURI).toString()
    }

    async function call(path, body) {
      const init = body === undefined
        ? { method: 'GET' }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      let res
      try {
        res = await fetch(endpoint(path), init)
      } catch (err) {
        throw new Error('无法连接期货服务：' + (err && err.message ? err.message : String(err)))
      }
      let data = null
      try {
        data = await res.json()
      } catch {
        throw new Error('期货服务返回了非 JSON 响应（HTTP ' + res.status + '）')
      }
      if (!res.ok || (data && data.ok === false)) {
        throw new Error((data && data.error) || 'HTTP ' + res.status)
      }
      return data
    }

    function fmtNumber(value, digits = 2) {
      if (value === null || value === undefined || Number.isNaN(Number(value))) return '—'
      const n = Number(value)
      return n.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits })
    }

    function fmtCompact(value) {
      if (value === null || value === undefined) return '—'
      const n = Number(value)
      if (!Number.isFinite(n)) return '—'
      if (Math.abs(n) >= 1e8) return (n / 1e8).toFixed(2) + '亿'
      if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(2) + '万'
      return String(Math.round(n))
    }

    // 策略虚拟账户辅助
    function numClass(value) {
      return (Number(value) || 0) >= 0 ? 'fut-up' : 'fut-down'
    }

    function phaseText(phase) {
      const map = { WAITING: '等待触发', HOLDING: '持仓中', CLOSED: '已了结', EXPIRED: '已过期', STOPPED: '已止损' }
      return map[phase] || phase || '—'
    }

    function fmtRange(lo, hi) {
      if (lo === null || lo === undefined) return '—'
      const a = fmtNumber(lo)
      const b = fmtNumber(hi)
      return a === b ? a : a + '–' + b
    }

    function tradeText(row) {
      const map = { open: '开仓', close: '平仓', stop_moved: '移动止损', expire: '过期', order_done: '报单完成', order_fail: '报单失败' }
      const ev = map[row.event] || row.event || '—'
      const price = row.price === undefined || row.price === null ? '' : ' @' + fmtNumber(row.price)
      return ev + price
    }

    // --------------------------------------------------------------- //
    // 指标
    // --------------------------------------------------------------- //
    function sma(values, n) {
      const out = new Array(values.length).fill(null)
      let sum = 0
      for (let i = 0; i < values.length; i++) {
        sum += values[i]
        if (i >= n) sum -= values[i - n]
        if (i >= n - 1) out[i] = sum / n
      }
      return out
    }

    function ema(values, n) {
      const out = new Array(values.length).fill(null)
      const k = 2 / (n + 1)
      let prev = null
      let seed = 0
      let count = 0
      for (let i = 0; i < values.length; i++) {
        const value = values[i]
        if (value === null || value === undefined) continue
        if (prev === null) {
          seed += value
          count += 1
          if (count === n) {
            prev = seed / n
            out[i] = prev
          }
          continue
        }
        prev = value * k + prev * (1 - k)
        out[i] = prev
      }
      return out
    }

    // 指标配置：可开关、可改周期，存 localStorage
    const IND_KEY = 'dsh-futures-tq:indicators'
    const MA_COLORS = { ma5: '#f0a53a', ma10: '#4a9ede', ma20: '#b565d8', ma60: '#6f7d8c' }
    const DEFAULT_IND = {
      ma5: 5,
      ma10: 10,
      ma20: 20,
      ma60: 60,
      on5: true,
      on10: true,
      on20: true,
      on60: true,
      vol: true,
      macd: false,
      fast: 12,
      slow: 26,
      sig: 9,
    }

    function loadIndicators() {
      try {
        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(IND_KEY) : ''
        if (raw) return { ...DEFAULT_IND, ...JSON.parse(raw) }
      } catch {
        // 忽略
      }
      return { ...DEFAULT_IND }
    }

    function saveIndicators(ind) {
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(IND_KEY, JSON.stringify(ind))
      } catch {
        // 忽略
      }
    }

    /** 把 sidecar 的英文/文件系统错误翻译成用户能读懂的话。 */
    function humanizeError(text) {
      const raw = String(text || '')
      if (/invalid_grant|用户权限认证失败|Invalid user credentials/i.test(raw)) {
        return '账号或密码不对。模拟模式填的是信易账户/TqAuth 的用户名（手机号或邮箱）和密码；实盘模式填的是期货公司的资金账号和交易密码'
      }
      if (/PermissionError|拒绝访问|WinError 5/i.test(raw) && /tqsdk/i.test(raw)) {
        return '无法写入天勤缓存目录（' + raw.replace(/^.*?[:：]\s*/, '').slice(0, 120) + '）。已切换到插件目录，重启插件后再试一次。'
      }
      if (/PermissionError|拒绝访问|WinError 5/i.test(raw)) {
        return '权限不足：' + raw.slice(0, 160)
      }
      if (/timed out|timeout|超时/i.test(raw)) {
        return '天勤服务器响应超时，请检查网络或代理设置'
      }
      if (/请填写天勤账号和密码/.test(raw)) {
        return '填账号密码 = 连快期模拟；不想填就直接点下面的「进入模拟账户」'
      }
      return raw
    }

    function readTheme(node) {
      const cs = getComputedStyle(node)
      const pick = (name, fallback) => {
        const value = (cs.getPropertyValue(name) || '').trim()
        return value || fallback
      }
      return {
        grid: pick('--dsw-alias-border-l1', 'rgba(127,127,127,0.20)'),
        axis: pick('--dsw-alias-label-secondary', '#8b8b8b'),
        text: pick('--dsw-alias-label-primary', '#e8e8e8'),
        layer: pick('--dsw-alias-bg-layer-2', 'rgba(127,127,127,0.12)'),
        up: '#e5484d',
        down: '#1f9d63',
      }
    }

    // --------------------------------------------------------------- //
    // K 线画布
    // --------------------------------------------------------------- //
    function CandleChart({ bars, loading, ind }) {
      const wrapRef = useRef(null)
      const canvasRef = useRef(null)
      const tipRef = useRef(null)
      const dataRef = useRef(bars)
      const indRef = useRef(ind || DEFAULT_IND)
      indRef.current = ind || DEFAULT_IND
      const viewRef = useRef({ visible: 150, offset: 0, cursor: null, dragging: null })
      const geomRef = useRef({ start: 0, end: 0, step: 2, padL: 6, padR: 62 })
      const drawRef = useRef(() => {})
      dataRef.current = bars

      useEffect(() => {
        const wrap = wrapRef.current
        const canvas = canvasRef.current
        const tip = tipRef.current
        if (!wrap || !canvas) return
        const ctx = canvas.getContext('2d')

        const draw = () => {
          const bars = dataRef.current || []
          const theme = readTheme(wrap)
          const W = wrap.clientWidth || 640
          const H = wrap.clientHeight || 380
          const dpr = Math.min(window.devicePixelRatio || 1, 2)
          if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
            canvas.width = Math.round(W * dpr)
            canvas.height = Math.round(H * dpr)
          }
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
          ctx.clearRect(0, 0, W, H)
          ctx.font = '11px ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif'

          const view = viewRef.current

          if (!bars.length) {
            ctx.fillStyle = theme.axis
            ctx.textAlign = 'center'
            ctx.textBaseline = 'middle'
            ctx.fillText(loading ? '加载行情中…' : '暂无数据', W / 2, H / 2)
            if (tip) tip.style.display = 'none'
            return
          }

          const padL = 6
          const padR = 62
          const padT = 12
          const padB = 22
          const plotW = Math.max(60, W - padL - padR)
          const total = bars.length
          const cfg = indRef.current
          const innerH = H - padT - padB
          const gap = 10
          const panes = []
          if (cfg.vol) panes.push({ key: 'vol', h: Math.max(26, Math.round(innerH * 0.16)) })
          if (cfg.macd) panes.push({ key: 'macd', h: Math.max(34, Math.round(innerH * 0.22)) })
          const extraH = panes.reduce((sum, pane) => sum + pane.h, 0) + panes.length * gap
          const priceTop = padT
          const priceH = Math.max(60, innerH - extraH)
          const priceBot = priceTop + priceH
          let paneY = priceBot
          for (const pane of panes) {
            pane.top = paneY + gap
            pane.bot = pane.top + pane.h
            paneY = pane.bot
          }
          const plotBot = panes.length ? panes[panes.length - 1].bot : priceBot

          const visible = Math.max(20, Math.min(Math.round(view.visible) || 150, total))
          const maxOffset = Math.max(0, total - visible)
          view.offset = Math.max(0, Math.min(view.offset, maxOffset))
          const end = Math.max(visible, Math.min(total, total - view.offset))
          const start = Math.max(0, end - visible)
          const step = plotW / visible
          const x = (i) => padL + (i - start + 0.5) * step

          const closes = bars.map((b) => b.c)
          const maSeries = [
            { key: 'ma5', on: 'on5', color: MA_COLORS.ma5 },
            { key: 'ma10', on: 'on10', color: MA_COLORS.ma10 },
            { key: 'ma20', on: 'on20', color: MA_COLORS.ma20 },
            { key: 'ma60', on: 'on60', color: MA_COLORS.ma60 },
          ].map((def) => ({
            color: def.color,
            values: cfg[def.on] ? sma(closes, Math.max(2, Math.round(Number(cfg[def.key]) || 5))) : null,
          }))

          let lo = Infinity
          let hi = -Infinity
          let volMax = 0
          for (let i = start; i < end; i++) {
            const b = bars[i]
            if (b.l < lo) lo = b.l
            if (b.h > hi) hi = b.h
            if (b.v > volMax) volMax = b.v
          }
          const pad = (hi - lo) * 0.06 || Math.max(hi * 0.002, 0.5)
          lo -= pad
          hi += pad
          const py = (p) => priceBot - ((p - lo) / (hi - lo || 1)) * priceH

          // 网格 + 价格刻度
          ctx.strokeStyle = theme.grid
          ctx.lineWidth = 1
          ctx.setLineDash([])
          ctx.fillStyle = theme.axis
          ctx.textAlign = 'left'
          ctx.textBaseline = 'middle'
          for (let g = 0; g <= 4; g++) {
            const y = priceTop + (priceH * g) / 4
            ctx.beginPath()
            ctx.moveTo(padL, y + 0.5)
            ctx.lineTo(padL + plotW, y + 0.5)
            ctx.stroke()
            const price = hi - ((hi - lo) * g) / 4
            const digits = Math.abs(price) >= 1000 ? 1 : 2
            ctx.fillText(price.toFixed(digits), padL + plotW + 6, y)
          }

          // 蜡烛
          const bodyW = Math.max(1, Math.min(step * 0.66, 14))
          for (let i = start; i < end; i++) {
            const b = bars[i]
            const up = b.c >= b.o
            const color = up ? theme.up : theme.down
            const cx = x(i)
            ctx.strokeStyle = color
            ctx.fillStyle = color
            ctx.beginPath()
            ctx.moveTo(cx, py(b.h))
            ctx.lineTo(cx, py(b.l))
            ctx.stroke()
            const yOpen = py(b.o)
            const yClose = py(b.c)
            const top = Math.min(yOpen, yClose)
            const height = Math.max(1, Math.abs(yClose - yOpen))
            ctx.fillRect(cx - bodyW / 2, top, bodyW, height)
          }

          // 均线
          const drawMA = (values, color) => {
            ctx.strokeStyle = color
            ctx.lineWidth = 1.2
            ctx.beginPath()
            let started = false
            for (let i = start; i < end; i++) {
              const value = values[i]
              if (value === null || value === undefined) continue
              const px = x(i)
              const pyy = py(value)
              if (!started) {
                ctx.moveTo(px, pyy)
                started = true
              } else {
                ctx.lineTo(px, pyy)
              }
            }
            ctx.stroke()
            ctx.lineWidth = 1
          }
          for (const series of maSeries) {
            if (series.values) drawMA(series.values, series.color)
          }

          // 成交量副图
          const volPane = panes.find((pane) => pane.key === 'vol')
          if (volPane) {
            ctx.strokeStyle = theme.grid
            ctx.beginPath()
            ctx.moveTo(padL, volPane.top + 0.5)
            ctx.lineTo(padL + plotW, volPane.top + 0.5)
            ctx.stroke()
            const volScale = volPane.h / (volMax || 1)
            for (let i = start; i < end; i++) {
              const b = bars[i]
              const up = b.c >= b.o
              const color = up ? theme.up : theme.down
              const cx = x(i)
              const barH = Math.max(1, b.v * volScale)
              ctx.globalAlpha = 0.55
              ctx.fillStyle = color
              ctx.fillRect(cx - bodyW / 2, volPane.bot - barH, bodyW, barH)
              ctx.globalAlpha = 1
            }
            ctx.fillStyle = theme.axis
            ctx.fillText(fmtCompact(volMax), padL + plotW + 6, volPane.top + 6)
          }

          // MACD 副图
          const macdPane = panes.find((pane) => pane.key === 'macd')
          if (macdPane) {
            const fast = Math.max(2, Math.round(Number(cfg.fast) || 12))
            const slow = Math.max(3, Math.round(Number(cfg.slow) || 26))
            const sig = Math.max(2, Math.round(Number(cfg.sig) || 9))
            const emaFast = ema(closes, fast)
            const emaSlow = ema(closes, slow)
            const dif = closes.map((_, i) =>
              emaFast[i] === null || emaSlow[i] === null ? null : emaFast[i] - emaSlow[i],
            )
            const dea = ema(dif, sig)
            const hist = dif.map((value, i) => (value === null || dea[i] === null ? null : value - dea[i]))
            let macdLo = 0
            let macdHi = 0
            for (let i = start; i < end; i++) {
              for (const value of [dif[i], dea[i], hist[i]]) {
                if (value === null || value === undefined) continue
                if (value < macdLo) macdLo = value
                if (value > macdHi) macdHi = value
              }
            }
            const macdPad = (macdHi - macdLo) * 0.12 || 1
            macdLo -= macdPad
            macdHi += macdPad
            const my = (value) => macdPane.bot - ((value - macdLo) / (macdHi - macdLo || 1)) * macdPane.h
            ctx.strokeStyle = theme.grid
            ctx.beginPath()
            ctx.moveTo(padL, macdPane.top + 0.5)
            ctx.lineTo(padL + plotW, macdPane.top + 0.5)
            ctx.stroke()
            const zeroY = my(0)
            ctx.setLineDash([3, 3])
            ctx.beginPath()
            ctx.moveTo(padL, zeroY + 0.5)
            ctx.lineTo(padL + plotW, zeroY + 0.5)
            ctx.stroke()
            ctx.setLineDash([])
            for (let i = start; i < end; i++) {
              const value = hist[i]
              if (value === null || value === undefined) continue
              const cx = x(i)
              const y0 = my(0)
              const y1 = my(value)
              ctx.fillStyle = value >= 0 ? theme.up : theme.down
              ctx.globalAlpha = 0.6
              ctx.fillRect(cx - bodyW / 2, Math.min(y0, y1), bodyW, Math.max(1, Math.abs(y1 - y0)))
              ctx.globalAlpha = 1
            }
            const drawLine = (values, color) => {
              ctx.strokeStyle = color
              ctx.lineWidth = 1.2
              ctx.beginPath()
              let started = false
              for (let i = start; i < end; i++) {
                const value = values[i]
                if (value === null || value === undefined) continue
                if (!started) {
                  ctx.moveTo(x(i), my(value))
                  started = true
                } else {
                  ctx.lineTo(x(i), my(value))
                }
              }
              ctx.stroke()
              ctx.lineWidth = 1
            }
            drawLine(dif, '#f0a53a')
            drawLine(dea, '#4a9ede')
            ctx.fillStyle = theme.axis
            ctx.fillText('MACD ' + fast + ',' + slow + ',' + sig, padL + plotW + 6, macdPane.top + 6)
          }

          // 时间刻度
          ctx.textBaseline = 'top'
          const ticks = 4
          for (let g = 0; g <= ticks; g++) {
            const idx = Math.min(end - 1, start + Math.round(((visible - 1) * g) / ticks))
            const label = (bars[idx].t || '').slice(0, 16)
            const text = label.length >= 16 ? label.slice(5, 16) : label.slice(0, 10)
            const px = Math.min(padL + plotW - 40, Math.max(padL, x(idx) - 20))
            ctx.fillStyle = theme.axis
            ctx.fillText(text, px, plotBot + 4)
          }

          // 最新价
          const last = bars[total - 1]
          const lastY = py(last.c)
          const lastColor = last.c >= last.o ? theme.up : theme.down
          ctx.strokeStyle = lastColor
          ctx.setLineDash([4, 4])
          ctx.globalAlpha = 0.7
          ctx.beginPath()
          ctx.moveTo(padL, lastY + 0.5)
          ctx.lineTo(padL + plotW, lastY + 0.5)
          ctx.stroke()
          ctx.globalAlpha = 1
          ctx.setLineDash([])
          const tagH = 16
          ctx.fillStyle = lastColor
          ctx.fillRect(padL + plotW + 2, lastY - tagH / 2, padR - 6, tagH)
          ctx.fillStyle = '#ffffff'
          ctx.textBaseline = 'middle'
          ctx.textAlign = 'left'
          ctx.fillText(fmtNumber(last.c, Math.abs(last.c) >= 1000 ? 1 : 2), padL + plotW + 6, lastY)

          // 十字光标
          if (view.cursor && view.cursor.x >= padL && view.cursor.x <= padL + plotW) {
            const i = Math.max(start, Math.min(end - 1, start + Math.floor((view.cursor.x - padL) / step)))
            const b = bars[i]
            const cx = x(i)
            ctx.strokeStyle = theme.axis
            ctx.setLineDash([3, 3])
            ctx.globalAlpha = 0.8
            ctx.beginPath()
            ctx.moveTo(cx + 0.5, priceTop)
            ctx.lineTo(cx + 0.5, plotBot)
            ctx.moveTo(padL, view.cursor.y + 0.5)
            ctx.lineTo(padL + plotW, view.cursor.y + 0.5)
            ctx.stroke()
            ctx.globalAlpha = 1
            ctx.setLineDash([])
            ctx.fillStyle = theme.layer
            ctx.fillRect(cx - bodyW / 2 - 1, Math.min(py(b.o), py(b.c)) - 1, bodyW + 2, Math.max(2, Math.abs(py(b.c) - py(b.o)) + 2))
            if (tip) {
              const chg = b.o ? ((b.c - b.o) / b.o) * 100 : 0
              tip.style.display = 'block'
              tip.innerHTML =
                '<div class="fut-tip-time">' + (b.t || '') + '</div>' +
                '<div class="fut-tip-row"><span>开</span><b>' + fmtNumber(b.o) + '</b></div>' +
                '<div class="fut-tip-row"><span>高</span><b>' + fmtNumber(b.h) + '</b></div>' +
                '<div class="fut-tip-row"><span>低</span><b>' + fmtNumber(b.l) + '</b></div>' +
                '<div class="fut-tip-row"><span>收</span><b class="' + (b.c >= b.o ? 'fut-up' : 'fut-down') + '">' + fmtNumber(b.c) + '</b></div>' +
                '<div class="fut-tip-row"><span>量</span><b>' + fmtCompact(b.v) + '</b></div>' +
                '<div class="fut-tip-row"><span>持仓</span><b>' + fmtCompact(b.oi) + '</b></div>' +
                '<div class="fut-tip-row"><span>涨跌</span><b class="' + (chg >= 0 ? 'fut-up' : 'fut-down') + '">' + chg.toFixed(2) + '%</b></div>'
              const tw = 132
              const th = 148
              const left = Math.min(W - tw - 8, Math.max(8, view.cursor.x + 16))
              const top = Math.min(H - th - 8, Math.max(8, view.cursor.y + 12))
              tip.style.transform = 'translate(' + left + 'px,' + top + 'px)'
            }
          } else if (tip) {
            tip.style.display = 'none'
          }

          geomRef.current = { start, end, step, padL, padR, plotW }
        }

        drawRef.current = draw

        let raf = 0
        const schedule = () => {
          if (raf) return
          raf = requestAnimationFrame(() => {
            raf = 0
            draw()
          })
        }

        const onMove = (event) => {
          const rect = canvas.getBoundingClientRect()
          const mx = event.clientX - rect.left
          const my = event.clientY - rect.top
          const view = viewRef.current
          if (view.dragging) {
            const g = geomRef.current
            const shifted = Math.round((view.dragging.x - mx) / (g.step || 1))
            view.offset = Math.max(0, view.dragging.offset + shifted)
            view.cursor = null
            schedule()
            return
          }
          view.cursor = { x: mx, y: my }
          schedule()
        }
        const onLeave = () => {
          viewRef.current.cursor = null
          schedule()
        }
        const onDown = (event) => {
          const rect = canvas.getBoundingClientRect()
          const view = viewRef.current
          view.dragging = { x: event.clientX - rect.left, offset: view.offset }
          view.cursor = null
          if (tip) tip.style.display = 'none'
          try { canvas.setPointerCapture(event.pointerId) } catch {}
        }
        const onUp = (event) => {
          viewRef.current.dragging = null
          try { canvas.releasePointerCapture(event.pointerId) } catch {}
        }
        const onWheel = (event) => {
          event.preventDefault()
          const view = viewRef.current
          const total = (dataRef.current || []).length
          const next = Math.round(view.visible * (event.deltaY > 0 ? 1.12 : 0.89))
          view.visible = Math.max(20, Math.min(next, Math.max(20, Math.min(total, 800))))
          schedule()
        }
        const onDblClick = () => {
          const view = viewRef.current
          view.visible = 150
          view.offset = 0
          schedule()
        }

        canvas.addEventListener('pointermove', onMove)
        canvas.addEventListener('pointerleave', onLeave)
        canvas.addEventListener('pointerdown', onDown)
        canvas.addEventListener('pointerup', onUp)
        canvas.addEventListener('pointercancel', onUp)
        canvas.addEventListener('wheel', onWheel, { passive: false })
        canvas.addEventListener('dblclick', onDblClick)

        const observer = new ResizeObserver(schedule)
        observer.observe(wrap)
        draw()

        return () => {
          observer.disconnect()
          canvas.removeEventListener('pointermove', onMove)
          canvas.removeEventListener('pointerleave', onLeave)
          canvas.removeEventListener('pointerdown', onDown)
          canvas.removeEventListener('pointerup', onUp)
          canvas.removeEventListener('pointercancel', onUp)
          canvas.removeEventListener('wheel', onWheel)
          canvas.removeEventListener('dblclick', onDblClick)
          if (raf) cancelAnimationFrame(raf)
          drawRef.current = () => {}
        }
      }, [])

      useEffect(() => {
        drawRef.current()
      }, [bars, ind])

      return h(
        'div',
        { className: 'fut-chart', ref: wrapRef },
        h('canvas', { ref: canvasRef, className: 'fut-canvas' }),
        h('div', { ref: tipRef, className: 'fut-tip' }),
        loading ? h('div', { className: 'fut-chart-loading' }, '加载中…') : null,
      )
    }

    // --------------------------------------------------------------- //
    // 侧栏图标
    // --------------------------------------------------------------- //
    function FuturesIcon({ size = 18, active = false }) {
      const s = size || 18
      return h(
        'svg',
        {
          width: s,
          height: s,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: active ? 2 : 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M4 20V9' }),
        h('path', { d: 'M4 13h4V9H4z', fill: 'currentColor', stroke: 'none' }),
        h('path', { d: 'M12 17V4' }),
        h('path', { d: 'M12 12h4V6h-4z', fill: 'currentColor', stroke: 'none', opacity: 0.75 }),
        h('path', { d: 'M20 21v-7' }),
        h('path', { d: 'M20 17h4v-4h-4z', fill: 'currentColor', stroke: 'none', opacity: 0.5 }),
        h('path', { d: 'M2 4h20', opacity: 0.25 }),
      )
    }

    // --------------------------------------------------------------- //
    // 整页
    // --------------------------------------------------------------- //
    function FuturesPage(props) {
      const [status, setStatus] = useState(null)
      const [quote, setQuote] = useState(null)
      const [bars, setBars] = useState([])
      const firstSymbol = QUICK_SYMBOLS[0].code
      const [symbol, setSymbol] = useState(firstSymbol)
      const [symbolInput, setSymbolInput] = useState(displaySymbol(firstSymbol))
      const [duration, setDuration] = useState(900)
      const [live, setLive] = useState(true)
      const [loadingKlines, setLoadingKlines] = useState(false)
      const [error, setError] = useState('')
      const [note, setNote] = useState('')
      const [account, setAccount] = useState(null)
      const [vacct, setVacct] = useState(null)
      const [vacctTrades, setVacctTrades] = useState([])
      const [busy, setBusy] = useState('')
      const [toast, setToast] = useState('')
      const [ind, setInd] = useState(loadIndicators)
      const [indOpen, setIndOpen] = useState(false)
      const [ask, setAsk] = useState('')
      const [askBusy, setAskBusy] = useState(false)
      const sessionId =
        (props && (props.sessionId || (props.session && props.session.id))) || ''

      const [loginMode, setLoginMode] = useState('sim')
      const [user, setUser] = useState('')
      const [password, setPassword] = useState('')
      const [brokerId, setBrokerId] = useState('')
      const [accountId, setAccountId] = useState('')
      const [tradePassword, setTradePassword] = useState('')
      const [liveConfirm, setLiveConfirm] = useState(false)
      const [tradeVolume, setTradeVolume] = useState('1')

      const stateRef = useRef({})
      stateRef.current = { symbol, duration, live, status }

      const flash = useCallback((text) => {
        setToast(text)
        setTimeout(() => setToast(''), 3200)
      }, [])

      const patchInd = useCallback((patch) => {
        setInd((prev) => {
          const next = { ...prev, ...patch }
          saveIndicators(next)
          return next
        })
      }, [])

      const toggleInd = useCallback((key) => {
        setInd((prev) => {
          const next = { ...prev, [key]: !prev[key] }
          saveIndicators(next)
          return next
        })
      }, [])

      const submitAsk = async () => {
        const text = ask.trim()
        if (!text) return
        setAskBusy(true)
        try {
          await call('/ask', { sessionId, text })
          setAsk('')
          flash('已发到当前会话')
        } catch (err) {
          setError(humanizeError(err.message))
        } finally {
          setAskBusy(false)
        }
      }

      const loadStatus = useCallback(async () => {
        try {
          const data = await call('/status')
          setStatus(data)
          return data
        } catch (err) {
          setError(err.message)
          return null
        }
      }, [])

      const loadKlines = useCallback(async (sym, dur) => {
        setLoadingKlines(true)
        try {
          const data = await call('/klines?symbol=' + encodeURIComponent(sym) + '&duration=' + dur + '&limit=500')
          const nextBars = (data.bars || []).filter((b) => b && b.c !== null)
          setBars(nextBars)
          setNote(data.note || '')
          setError('')
          return data
        } catch (err) {
          setError(err.message)
          return null
        } finally {
          setLoadingKlines(false)
        }
      }, [])

      const loadQuote = useCallback(async (sym) => {
        try {
          const data = await call('/quote?symbol=' + encodeURIComponent(sym))
          setQuote(data)
          if (data && data.display && data.symbol === stateRef.current.symbol) setSymbolInput(data.display)
          if (!data.error) setError('')
        } catch (err) {
          // 轮询失败不清空旧报价，只提示
          setToast(err.message)
        }
      }, [])

      const loadAccount = useCallback(async (sym) => {
        try {
          const data = await call('/account?symbol=' + encodeURIComponent(sym))
          setAccount(data.account ? data : null)
        } catch {
          setAccount(null)
        }
      }, [])

      // futures_system 的 1 万虚拟账户（只读）
      const loadVacct = useCallback(async () => {
        try {
          const data = await call('/vacct/summary')
          setVacct(data && data.ok === false ? null : data)
        } catch {
          setVacct(null)
        }
        try {
          const t = await call('/vacct/trades?limit=6')
          setVacctTrades((t && t.trades) || [])
        } catch {
          setVacctTrades([])
        }
      }, [])

      // 初始化 + 换标的/周期
      useEffect(() => {
        let alive = true
        loadStatus()
        loadQuote(symbol)
        loadKlines(symbol, duration)
        loadAccount(symbol)
        loadVacct()
        return () => {
          alive = false
        }
      }, [symbol, duration])

      // 轮询
      useEffect(() => {
        if (!live) return undefined
        const quoteTimer = setInterval(() => {
          loadQuote(stateRef.current.symbol)
        }, 3000)
        const klineTimer = setInterval(() => {
          loadKlines(stateRef.current.symbol, stateRef.current.duration)
          loadAccount(stateRef.current.symbol)
          loadVacct()
        }, 15000)
        return () => {
          clearInterval(quoteTimer)
          clearInterval(klineTimer)
        }
      }, [live, loadQuote, loadKlines, loadAccount, loadVacct])

      const submitSymbol = () => {
        const resolved = resolveInput(symbolInput)
        if (!resolved) {
          setNote('无法识别「' + symbolInput + '」，可以输入：甲醇701、纯碱主连、rb2601 或 KQ.m@CZCE.SA')
          return
        }
        setNote('')
        setSymbolInput(resolved.display)
        setSymbol(resolved.code)
        setQuote(null)
        setBars([])
      }

      const submitLogin = async () => {
        setBusy('login')
        setError('')
        try {
          const payload = { mode: loginMode, user: user.trim(), password }
          if (loginMode === 'real') {
            payload.brokerId = brokerId.trim()
            payload.accountId = accountId.trim()
            payload.tradePassword = tradePassword
            payload.allowLive = liveConfirm
            payload.confirm = liveConfirm ? '我已知晓实盘风险' : ''
          }
          const data = await call('/login', payload)
          setStatus(data)
          if (data.mode === 'paper') {
            flash('本地模拟已开启：虚拟资金 100 万，行情走公共数据')
          } else {
            flash(loginMode === 'real' ? '实盘账户已连接' : '快期模拟账户已连接')
          }
          setPassword('')
          setTradePassword('')
          await loadKlines(symbol, duration)
          await loadQuote(symbol)
          await loadAccount(symbol)
        } catch (err) {
          setError(humanizeError(err.message))
        } finally {
          setBusy('')
        }
      }

      const submitLogout = async () => {
        setBusy('logout')
        try {
          const data = await call('/logout', {})
          setStatus(data)
          setAccount(null)
          setQuote(null)
          flash('已退出天勤账户')
          await loadKlines(symbol, duration)
          await loadQuote(symbol)
        } catch (err) {
          setError(err.message)
        } finally {
          setBusy('')
        }
      }

      const submitOrder = async (action, side) => {
        setBusy('order')
        setError('')
        try {
          const data = await call('/order', { symbol, action, side, volume: Number(tradeVolume) || 1 })
          setAccount({ account: data.account, positions: data.positions, trades: data.trades })
          const trade = data.trade
          flash(
            action === 'open'
              ? '已开' + (side === 'long' ? '多' : '空') + ' ' + trade.volume + ' 手 @ ' + trade.price
              : '已平' + (side === 'long' ? '多' : '空') + ' ' + trade.volume + ' 手，实现盈亏 ' + trade.pnl,
          )
          await loadAccount(symbol)
        } catch (err) {
          setError(err.message)
        } finally {
          setBusy('')
        }
      }

      const provider = status ? status.provider : 'sina'
      const isPaper = !!status && status.mode === 'paper'
      const modeLabel = !status ? '未知' : status.loggedIn ? (status.mode === 'real' ? '实盘' : isPaper ? '本地模拟' : '快期模拟') : '公共行情'
      const lastQuote = quote
      const up = lastQuote && lastQuote.change !== null && lastQuote.change !== undefined ? lastQuote.change >= 0 : null

      const loginDisabled = busy !== '' || (loginMode === 'real' && !liveConfirm)

      return h(
        'div',
        { className: 'fut-root' },
        // 顶部
        h(
          'div',
          { className: 'fut-head' },
          h(
            'div',
            { className: 'fut-head-left' },
            h('div', { className: 'fut-title' }, '期货行情'),
            h(
              'span',
              { className: 'fut-badge ' + (provider === 'tqsdk' || provider === 'paper' ? 'fut-badge-ok' : '') },
              provider === 'tqsdk' ? '天勤 TqSdk' : provider === 'paper' ? '纸面账户' : '新浪公共行情',
            ),
            h('span', { className: 'fut-badge fut-badge-mode' }, modeLabel),
            h('span', { className: 'fut-dot ' + (live ? 'fut-dot-on' : '') }),
            h('span', { className: 'fut-muted' }, live ? '实时刷新' : '已暂停'),
          ),
          h(
            'div',
            { className: 'fut-head-right' },
            h('input', {
              className: 'fut-input fut-symbol-input',
              value: symbolInput,
              spellCheck: false,
              placeholder: '品种/合约，如 甲醇701',
              onChange: (e) => setSymbolInput(e.target.value),
              onKeyDown: (e) => {
                if (e.key === 'Enter') submitSymbol()
              },
            }),
            h('button', { className: 'fut-btn', onClick: submitSymbol }, '加载'),
            h(
              'button',
              { className: 'fut-btn fut-btn-ghost', onClick: () => setLive((value) => !value) },
              live ? '暂停' : '继续',
            ),
          ),
        ),

        error ? h('div', { className: 'fut-error' }, '⚠ ' + error) : null,
        note ? h('div', { className: 'fut-note' }, 'ⓘ ' + note) : null,

        h(
          'div',
          { className: 'fut-body' },
          // 左侧：账户 / 登录
          h(
            'aside',
            { className: 'fut-side' },
            h(
              'div',
              { className: 'fut-card' },
              h('div', { className: 'fut-card-title' }, '账户'),
              status && status.loggedIn
                ? h(
                    'div',
                    { className: 'fut-account' },
                    h('div', { className: 'fut-kv' }, h('span', null, '模式'), h('b', null, status.mode === 'real' ? '实盘' : status.mode === 'paper' ? '本地模拟' : '快期模拟')),
                    h('div', { className: 'fut-kv' }, h('span', null, '账号'), h('b', null, status.user || '—')),
                    h('div', { className: 'fut-kv' }, h('span', null, '登录于'), h('b', null, status.startedAt || '—')),
                    account && account.account
                      ? h(
                          'div',
                          { className: 'fut-account-nums' },
                          h('div', { className: 'fut-kv' }, h('span', null, '账户权益'), h('b', null, fmtNumber(account.account.balance))),
                          h('div', { className: 'fut-kv' }, h('span', null, '可用资金'), h('b', null, fmtNumber(account.account.available))),
                          h('div', { className: 'fut-kv' }, h('span', null, '占用保证金'), h('b', null, fmtNumber(account.account.margin))),
                          h('div', { className: 'fut-kv' }, h('span', null, '浮动盈亏'), h('b', { className: (account.account.floatProfit || 0) >= 0 ? 'fut-up' : 'fut-down' }, fmtNumber(account.account.floatProfit))),
                          h('div', { className: 'fut-kv' }, h('span', null, '风险度'), h('b', null, account.account.riskRatio === null ? '—' : (account.account.riskRatio * 100).toFixed(1) + '%')),
                        )
                      : h('div', { className: 'fut-muted fut-small' }, '正在读取资金…'),
                    account && account.position
                      ? h(
                          'div',
                          { className: 'fut-pos' },
                          h('div', { className: 'fut-pos-title' }, '当前合约持仓'),
                          h('div', { className: 'fut-kv' }, h('span', null, '多'), h('b', null, fmtCompact(account.position.long))),
                          h('div', { className: 'fut-kv' }, h('span', null, '空'), h('b', null, fmtCompact(account.position.short))),
                        )
                      : null,
                    h('button', { className: 'fut-btn fut-btn-ghost fut-btn-full', disabled: busy !== '', onClick: submitLogout }, busy === 'logout' ? '退出中…' : '退出登录'),
                  )
                : h(
                    'div',
                    { className: 'fut-login' },
                    h(
                      'div',
                      { className: 'fut-tabs' },
                      ['sim', 'real'].map((mode) =>
                        h(
                          'button',
                          {
                            key: mode,
                            className: 'fut-tab' + (loginMode === mode ? ' fut-tab-active' : ''),
                            onClick: () => setLoginMode(mode),
                          },
                          mode === 'sim' ? '模拟' : '实盘',
                        ),
                      ),
                    ),
                    h('label', { className: 'fut-field' }, h('span', null, '天勤账号'), h('input', {
                      className: 'fut-input',
                      value: user,
                      autoComplete: 'username',
                      spellCheck: false,
                      placeholder: '信易账户手机号/邮箱',
                      onChange: (e) => setUser(e.target.value),
                    })),
                    h('label', { className: 'fut-field' }, h('span', null, '天勤密码'), h('input', {
                      className: 'fut-input',
                      type: 'password',
                      value: password,
                      autoComplete: 'current-password',
                      placeholder: '只存在内存，不落盘',
                      onChange: (e) => setPassword(e.target.value),
                    })),
                    loginMode === 'real'
                      ? h(
                          'div',
                          { className: 'fut-real' },
                          h('div', { className: 'fut-warn' }, '实盘会连接真实资金账户。本插件只读取行情与资金，不代你下单。'),
                          h('label', { className: 'fut-field' }, h('span', null, '经纪商代码'), h('input', { className: 'fut-input', value: brokerId, placeholder: '如 GTFUT', onChange: (e) => setBrokerId(e.target.value) })),
                          h('label', { className: 'fut-field' }, h('span', null, '资金账号'), h('input', { className: 'fut-input', value: accountId, onChange: (e) => setAccountId(e.target.value) })),
                          h('label', { className: 'fut-field' }, h('span', null, '交易密码'), h('input', { className: 'fut-input', type: 'password', value: tradePassword, onChange: (e) => setTradePassword(e.target.value) })),
                          h(
                            'label',
                            { className: 'fut-check' },
                            h('input', { type: 'checkbox', checked: liveConfirm, onChange: (e) => setLiveConfirm(e.target.checked) }),
                            h('span', null, '我已知晓实盘风险，同意连接真实账户'),
                          ),
                        )
                      : h(
                          'div',
                          { className: 'fut-muted fut-small' },
                          '不用填账号：直接进入本地模拟账户，100 万虚拟资金，按最新价纸面成交，可开/平多空。想连快期模拟（真实模拟资金）再填信易账号。',
                        ),
                    h(
                      'button',
                      {
                        className:
                          'fut-btn fut-btn-primary fut-btn-full fut-btn-login' + (busy === 'login' ? ' fut-btn-loading' : ''),
                        disabled: loginDisabled,
                        onClick: submitLogin,
                      },
                      busy === 'login' ? '连接中…' : loginMode === 'real' ? '连接实盘账户' : '进入模拟账户（免登录）',
                    ),
                    loginMode === 'sim'
                      ? h('div', { className: 'fut-login-hint' }, '行情走公共数据（免费、免登录）；账户只在本地内存里，不碰真钱。')
                      : null,
                    status && !status.tqsdkAvailable
                      ? h('div', { className: 'fut-warn fut-small' }, '当前 Python 没装 tqsdk，只能看公共行情。安装：pip install tqsdk')
                      : null,
                    status && !status.loggedIn && status.lastLoginError
                      ? h(
                          'div',
                          { className: 'fut-warn fut-small fut-last-error' },
                          '上次登录失败：' + humanizeError(status.lastLoginError),
                        )
                      : null,
                  ),
            ),

            // 策略虚拟账户（futures_system 虚拟盘，只读）
            h(
              'div',
              { className: 'fut-card' },
              h('div', { className: 'fut-card-title' }, '策略虚拟账户 · 1 万'),
              vacct
                ? h(
                    'div',
                    { className: 'fut-account' },
                    h('div', { className: 'fut-kv' }, h('span', null, '权益'), h('b', null, fmtNumber(vacct.equity))),
                    h('div', { className: 'fut-kv' }, h('span', null, '可用余额'), h('b', null, fmtNumber(vacct.balance))),
                    h('div', { className: 'fut-kv' }, h('span', null, '已实现'), h('b', { className: numClass(vacct.realized) }, fmtNumber(vacct.realized))),
                    h('div', { className: 'fut-kv' }, h('span', null, '浮动盈亏'), h('b', { className: numClass(vacct.unrealized) }, fmtNumber(vacct.unrealized))),
                    vacct.current
                      ? h(
                          'div',
                          { className: 'fut-pos' },
                          h('div', { className: 'fut-pos-title' }, '当前计划 · ' + (vacct.current.plan_id || '—')),
                          h('div', { className: 'fut-kv' }, h('span', null, '状态'), h('b', null, phaseText(vacct.current.phase))),
                          h('div', { className: 'fut-kv' }, h('span', null, '入场区'), h('b', null, fmtRange(vacct.current.entry_low, vacct.current.entry_high))),
                          h('div', { className: 'fut-kv' }, h('span', null, '止损 / 止盈'), h('b', null, fmtNumber(vacct.current.stop) + ' / ' + fmtNumber(vacct.current.take))),
                          h('div', { className: 'fut-kv' }, h('span', null, '现价'), h('b', null, fmtNumber(lastQuote && lastQuote.last))),
                          h('div', { className: 'fut-kv' }, h('span', null, '计划浮动'), h('b', { className: numClass(vacct.current.pnl) }, fmtNumber(vacct.current.pnl))),
                          h('div', { className: 'fut-kv' }, h('span', null, '审核'), h('b', null, vacct.current.approved ? '已通过' : '未通过')),
                          h('div', { className: 'fut-kv' }, h('span', null, '打分'), h('b', null, vacct.current.score ? (vacct.current.score.value + ' / ' + vacct.current.score.band) : '未触发')),
                        )
                      : h('div', { className: 'fut-muted fut-small' }, '无进行中的计划'),
                    vacctTrades && vacctTrades.length
                      ? h(
                          'div',
                          { className: 'fut-pos' },
                          h('div', { className: 'fut-pos-title' }, '最近记录'),
                          vacctTrades.slice(0, 5).map((row, index) =>
                            h(
                              'div',
                              { key: index, className: 'fut-kv' },
                              h('span', null, tradeText(row)),
                              h('b', { className: numClass(row.pnl) }, row.pnl === undefined || row.pnl === null ? '' : fmtNumber(row.pnl)),
                            ),
                          ),
                        )
                      : null,
                    h('div', { className: 'fut-muted fut-small' }, '只读 · 数据来自 futures_system 虚拟盘 bot'),
                  )
                : h('div', { className: 'fut-muted fut-small' }, '未读取到 futures_system 账户'),
            ),

            isPaper
              ? h(
                  'div',
                  { className: 'fut-card' },
                  h('div', { className: 'fut-card-title' }, '纸面交易 · ' + ((quote && quote.display) || displaySymbol(symbol))),
                  h(
                    'div',
                    { className: 'fut-trade-row' },
                    h('span', { className: 'fut-muted fut-small' }, '手数'),
                    h('input', {
                      className: 'fut-input',
                      value: tradeVolume,
                      inputMode: 'numeric',
                      onChange: (e) => setTradeVolume(e.target.value.replace(/[^\d]/g, '').slice(0, 4) || '1'),
                    }),
                    h('span', { className: 'fut-muted fut-small' }, '保证金率 ' + ((status && status.paper ? status.paper.marginRate * 100 : 10).toFixed(0)) + '%'),
                  ),
                  h(
                    'div',
                    { className: 'fut-trade-btns' },
                    h('button', { className: 'fut-btn fut-btn-buy', disabled: busy !== '', onClick: () => submitOrder('open', 'long') }, '买多'),
                    h('button', { className: 'fut-btn fut-btn-sell', disabled: busy !== '', onClick: () => submitOrder('open', 'short') }, '卖空'),
                  ),
                  h(
                    'div',
                    { className: 'fut-trade-btns' },
                    h('button', { className: 'fut-btn fut-btn-close', disabled: busy !== '', onClick: () => submitOrder('close', 'long') }, '平多'),
                    h('button', { className: 'fut-btn fut-btn-close', disabled: busy !== '', onClick: () => submitOrder('close', 'short') }, '平空'),
                  ),
                  account && account.positions && account.positions.length
                    ? h(
                        'div',
                        { className: 'fut-pos' },
                        h('div', { className: 'fut-pos-title' }, '持仓（浮动盈亏按最新价）'),
                        account.positions.map((row, index) =>
                          h(
                            'div',
                            { className: 'fut-pos-row', key: row.symbol + row.side + index },
                            h('span', { className: 'fut-pos-side ' + (row.side === '多' ? 'fut-pos-side-long' : 'fut-pos-side-short') }, row.side + fmtNumber(row.volume, 0)),
                            h('span', { className: 'fut-muted' }, fmtNumber(row.avg, 2) + ' → ' + fmtNumber(row.last, 2)),
                            h('span', { className: row.profit >= 0 ? 'fut-up' : 'fut-down' }, fmtNumber(row.profit)),
                          ),
                        ),
                      )
                    : h('div', { className: 'fut-hint' }, '还没有持仓：点「买多」或「卖空」按最新价纸面成交。'),
                  h('div', { className: 'fut-hint' }, '纸面成交不计滑点与手续费；平仓盈亏按合约乘数折算后回写虚拟资金。'),
                )
              : null,

            h(
              'div',
              { className: 'fut-card' },
              h('div', { className: 'fut-card-title' }, '常用主连'),
              h(
                'div',
                { className: 'fut-chips' },
                QUICK_SYMBOLS.map((item) =>
                  h(
                    'button',
                    {
                      key: item.code,
                      className: 'fut-chip' + (symbol === item.code ? ' fut-chip-active' : ''),
                      onClick: () => {
                        setSymbol(item.code)
                        setSymbolInput(displaySymbol(item.code))
                      },
                      title: displaySymbol(item.code),
                    },
                    displaySymbol(item.code),
                  ),
                ),
              ),
              h('div', { className: 'fut-hint' }, '主连换月会跳空，看形态请用具体月份合约或指数。'),
            ),

            h(
              'div',
              { className: 'fut-card fut-ask-card' },
              h('div', { className: 'fut-card-title' }, '问会话'),
              h('div', { className: 'fut-hint' }, '把问题发给当前会话，AI 接着这条对话回答（图在这里不收起）。'),
              h('textarea', {
                className: 'fut-input fut-ask-input',
                rows: 3,
                placeholder: sessionId ? '例如：这波跌破 MA60 还有救吗？' : '未取得会话上下文，无法发送',
                disabled: !sessionId,
                value: ask,
                onChange: (e) => setAsk(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submitAsk()
                },
              }),
              h(
                'div',
                { className: 'fut-ask-row' },
                h(
                  'button',
                  {
                    className: 'fut-btn fut-btn-primary',
                    disabled: askBusy || !sessionId || !ask.trim(),
                    onClick: submitAsk,
                  },
                  askBusy ? '发送中…' : '发到当前会话',
                ),
                h('span', { className: 'fut-muted fut-small' }, 'Ctrl/⌘ + Enter 发送'),
              ),
            ),
          ),

          // 主区
          h(
            'main',
            { className: 'fut-main' },
            h(
              'div',
              { className: 'fut-quote' },
              h(
                'div',
                { className: 'fut-quote-main' },
                h('div', { className: 'fut-quote-name' }, (quote && (quote.display || quote.name)) || displaySymbol(symbol)),
                h(
                  'div',
                  { className: 'fut-quote-price ' + (up === null ? '' : up ? 'fut-up' : 'fut-down') },
                  lastQuote && lastQuote.last !== null ? fmtNumber(lastQuote.last, Math.abs(lastQuote.last) >= 1000 ? 1 : 2) : '—',
                ),
                h(
                  'div',
                  { className: 'fut-quote-chg ' + (up === null ? 'fut-muted' : up ? 'fut-up' : 'fut-down') },
                  lastQuote && lastQuote.change !== null && lastQuote.change !== undefined
                    ? (up ? '+' : '') + fmtNumber(lastQuote.change) + '  ' + (up ? '+' : '') + fmtNumber(lastQuote.changePct) + '%'
                    : '—',
                ),
              ),
              h(
                'div',
                { className: 'fut-quote-grid' },
                h('div', { className: 'fut-kv' }, h('span', null, '开'), h('b', null, fmtNumber(lastQuote && lastQuote.open))),
                h('div', { className: 'fut-kv' }, h('span', null, '高'), h('b', null, fmtNumber(lastQuote && lastQuote.high))),
                h('div', { className: 'fut-kv' }, h('span', null, '低'), h('b', null, fmtNumber(lastQuote && lastQuote.low))),
                h('div', { className: 'fut-kv' }, h('span', null, '昨结'), h('b', null, fmtNumber(lastQuote && lastQuote.prevClose))),
                h('div', { className: 'fut-kv' }, h('span', null, '买/卖'), h('b', null, fmtNumber(lastQuote && lastQuote.bid) + ' / ' + fmtNumber(lastQuote && lastQuote.ask))),
                h('div', { className: 'fut-kv' }, h('span', null, '成交量'), h('b', null, fmtCompact(lastQuote && lastQuote.volume))),
                h('div', { className: 'fut-kv' }, h('span', null, '持仓量'), h('b', null, fmtCompact(lastQuote && lastQuote.openInterest))),
                h('div', { className: 'fut-kv' }, h('span', null, '时间'), h('b', null, (lastQuote && lastQuote.datetime) || '—')),
              ),
            ),

            h(
              'div',
              { className: 'fut-periods' },
              PERIODS.map((period) =>
                h(
                  'button',
                  {
                    key: period.value,
                    className: 'fut-period' + (duration === period.value ? ' fut-period-active' : ''),
                    disabled: provider === 'sina' && period.value === 60,
                    title: provider === 'sina' && period.value === 60 ? '公共行情最小 5 分钟，登录后可看 1 分钟' : '',
                    onClick: () => setDuration(period.value),
                  },
                  period.label,
                ),
              ),
              h(
                'div',
                { className: 'fut-legend' },
                [
                  { on: 'on5', key: 'ma5' },
                  { on: 'on10', key: 'ma10' },
                  { on: 'on20', key: 'ma20' },
                  { on: 'on60', key: 'ma60' },
                ].map((item) =>
                  h(
                    'button',
                    {
                      key: item.key,
                      className: 'fut-ind-chip' + (ind[item.on] ? ' fut-ind-on' : ''),
                      style: ind[item.on] ? { color: MA_COLORS[item.key], borderColor: MA_COLORS[item.key] } : undefined,
                      title: '点击开关（周期可在「指标设置」里改）',
                      onClick: () => toggleInd(item.on),
                    },
                    h('span', { className: 'fut-ind-dot', style: { background: MA_COLORS[item.key] } }),
                    'MA' + ind[item.key],
                  ),
                ),
                h(
                  'button',
                  {
                    key: 'vol',
                    className: 'fut-ind-chip' + (ind.vol ? ' fut-ind-on' : ''),
                    onClick: () => toggleInd('vol'),
                  },
                  'VOL',
                ),
                h(
                  'button',
                  {
                    key: 'macd',
                    className: 'fut-ind-chip' + (ind.macd ? ' fut-ind-on' : ''),
                    onClick: () => toggleInd('macd'),
                  },
                  'MACD',
                ),
                h(
                  'button',
                  { className: 'fut-btn fut-btn-mini', onClick: () => setIndOpen((value) => !value) },
                  indOpen ? '收起' : '指标设置',
                ),
              ),
            ),

            indOpen
              ? h(
                  'div',
                  { className: 'fut-ind-panel' },
                  h(
                    'div',
                    { className: 'fut-ind-fields' },
                    [
                      { key: 'ma5', label: 'MA1' },
                      { key: 'ma10', label: 'MA2' },
                      { key: 'ma20', label: 'MA3' },
                      { key: 'ma60', label: 'MA4' },
                    ].map((item) =>
                      h(
                        'label',
                        { key: item.key, className: 'fut-ind-field' },
                        h('span', null, item.label),
                        h('input', {
                          className: 'fut-input fut-ind-input',
                          type: 'number',
                          min: 2,
                          max: 250,
                          value: ind[item.key],
                          onChange: (e) =>
                            patchInd({
                              [item.key]: Math.max(2, Math.min(250, Math.round(Number(e.target.value) || 2))),
                            }),
                        }),
                      ),
                    ),
                    [
                      { key: 'fast', label: 'MACD快' },
                      { key: 'slow', label: 'MACD慢' },
                      { key: 'sig', label: 'DEA' },
                    ].map((item) =>
                      h(
                        'label',
                        { key: item.key, className: 'fut-ind-field' },
                        h('span', null, item.label),
                        h('input', {
                          className: 'fut-input fut-ind-input',
                          type: 'number',
                          min: 2,
                          max: 250,
                          value: ind[item.key],
                          onChange: (e) =>
                            patchInd({
                              [item.key]: Math.max(2, Math.min(250, Math.round(Number(e.target.value) || 2))),
                            }),
                        }),
                      ),
                    ),
                    h(
                      'button',
                      {
                        className: 'fut-btn fut-btn-mini',
                        onClick: () => {
                          const next = { ...DEFAULT_IND }
                          saveIndicators(next)
                          setInd(next)
                        },
                      },
                      '恢复默认',
                    ),
                  ),
                )
              : null,

            h(CandleChart, { bars, loading: loadingKlines, ind }),

            h(
              'div',
              { className: 'fut-foot' },
              h('span', null, '数据源：' + (provider === 'tqsdk' ? '天勤 TqSdk（实时）' : provider === 'paper' ? '纸面账户 · 新浪公共行情' : '新浪期货（延迟/公开）')),
              h('span', null, '共 ' + bars.length + ' 根 K 线'),
              h('span', null, '合约：' + ((quote && quote.display) || displaySymbol(symbol))),
              h('span', { className: 'fut-muted' }, '仅供研究，不构成投资建议'),
            ),
          ),
        ),

        toast ? h('div', { className: 'fut-toast' }, toast) : null,
      )
    }

    // --------------------------------------------------------------- //
    // 样式（只注入一次）
    // --------------------------------------------------------------- //
    const CSS = `
.fut-root{display:flex;flex-direction:column;height:100%;min-height:0;width:100%;overflow:hidden;
  background:var(--dsw-alias-bg-base,#141414);color:var(--dsw-alias-label-primary,#e8e8e8);
  font-size:13px;line-height:1.45}
.fut-head{display:flex;align-items:center;gap:12px;justify-content:space-between;flex-wrap:wrap;
  padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.2))}
.fut-head-left,.fut-head-right{display:flex;align-items:center;gap:8px;min-width:0}
.fut-title{font-size:14px;font-weight:600;letter-spacing:.2px}
.fut-badge{font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));
  color:var(--dsw-alias-label-secondary,#8b8b8b);white-space:nowrap}
.fut-badge-ok{color:var(--dsw-alias-brand-primary,#4d9fff);border-color:var(--dsw-alias-brand-primary,#4d9fff)}
.fut-badge-mode{color:var(--dsw-alias-label-primary,#e8e8e8)}
.fut-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary,#777)}
.fut-dot-on{background:var(--dsw-alias-state-success-primary,#30a46c);box-shadow:0 0 0 3px rgba(48,164,108,.18)}
.fut-muted{color:var(--dsw-alias-label-secondary,#8b8b8b)}
.fut-small{font-size:11.5px}
.fut-input{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12));color:inherit;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.25));
  border-radius:8px;padding:5px 8px;font-size:12.5px;outline:none;min-width:0}
.fut-input:focus{border-color:var(--dsw-alias-brand-primary,#4d9fff)}
.fut-symbol-input{width:190px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.fut-btn{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12));
  color:inherit;border-radius:8px;padding:5px 11px;font-size:12.5px;cursor:pointer;white-space:nowrap}
.fut-btn:hover{border-color:var(--dsw-alias-brand-primary,#4d9fff)}
.fut-btn:disabled{opacity:.45;cursor:not-allowed}
.fut-btn-ghost{background:transparent}
.fut-btn-primary{background:var(--dsw-alias-brand-primary,#4d9fff);border-color:transparent;color:var(--dsw-alias-bg-base,#0b0d10);font-weight:600}
.fut-btn-buy{background:#c93a3f;border-color:transparent;color:#fff;font-weight:600}
.fut-btn-sell{background:#17864f;border-color:transparent;color:#fff;font-weight:600}
.fut-btn-close{background:transparent;border-color:var(--dsw-alias-border-l2,rgba(127,127,127,.45));font-weight:600}
.fut-trade-row{display:flex;align-items:center;gap:6px;margin-top:7px}
.fut-trade-row .fut-input{width:64px;text-align:center}
.fut-trade-btns{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:6px}
.fut-trade-btns .fut-btn{padding:6px 8px;font-size:12px}
.fut-pos-row{display:flex;justify-content:space-between;gap:8px;font-size:11.5px;padding:3px 0;
  border-bottom:1px dashed var(--dsw-alias-border-l1,rgba(127,127,127,.18));font-variant-numeric:tabular-nums}
.fut-pos-row:last-child{border-bottom:none}
.fut-pos-side{font-weight:600;min-width:26px}
.fut-pos-side-long{color:#e5484d}
.fut-pos-side-short{color:#1f9d63}
.fut-btn-full{width:100%;margin-top:8px;padding:7px 10px}
.fut-body{display:flex;flex:1;min-height:0;gap:12px;padding:12px 14px 8px}
.fut-side{width:266px;flex:none;display:flex;flex-direction:column;gap:10px;overflow:auto}
.fut-card{background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.07));border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.2));
  border-radius:12px;padding:10px 11px}
.fut-card-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#8b8b8b);margin-bottom:8px;letter-spacing:.4px}
.fut-kv{display:flex;justify-content:space-between;gap:8px;padding:2px 0;font-size:12.5px}
.fut-kv span{color:var(--dsw-alias-label-secondary,#8b8b8b)}
.fut-kv b{font-weight:600;font-variant-numeric:tabular-nums;text-align:right}
.fut-tabs{display:flex;gap:6px;margin-bottom:8px}
.fut-tab{flex:1;padding:4px 0;border-radius:8px;border:1px solid transparent;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12));
  color:var(--dsw-alias-label-secondary,#8b8b8b);font-size:12.5px;cursor:pointer}
.fut-tab-active{color:var(--dsw-alias-label-primary,#fff);border-color:var(--dsw-alias-border-l2,rgba(127,127,127,.4));font-weight:600}
.fut-field{display:flex;flex-direction:column;gap:3px;margin-bottom:7px}
.fut-field span{font-size:11.5px;color:var(--dsw-alias-label-secondary,#8b8b8b)}
.fut-check{display:flex;align-items:flex-start;gap:6px;font-size:11.5px;margin:6px 0 2px;color:var(--dsw-alias-state-warn-primary,#d9a03c)}
.fut-warn{color:var(--dsw-alias-state-warn-primary,#d9a03c)}
.fut-real{display:flex;flex-direction:column;gap:0}
.fut-chips{display:flex;flex-wrap:wrap;gap:6px}
.fut-chip{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.25));background:transparent;color:var(--dsw-alias-label-secondary,#8b8b8b);
  border-radius:999px;padding:2px 9px;font-size:11.5px;cursor:pointer}
.fut-chip-active{color:var(--dsw-alias-brand-primary,#4d9fff);border-color:var(--dsw-alias-brand-primary,#4d9fff)}
.fut-hint{font-size:11.5px;color:var(--dsw-alias-label-secondary,#8b8b8b);margin-top:7px;line-height:1.5}
.fut-main{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;gap:8px}
.fut-quote{display:flex;gap:18px;align-items:flex-start;flex-wrap:wrap;
  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.07));border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.2));
  border-radius:12px;padding:10px 12px}
.fut-quote-main{display:flex;flex-direction:column;gap:2px;min-width:150px}
.fut-quote-name{font-size:12.5px;color:var(--dsw-alias-label-secondary,#8b8b8b)}
.fut-quote-price{font-size:26px;font-weight:700;font-variant-numeric:tabular-nums;line-height:1.1}
.fut-quote-chg{font-size:12.5px;font-variant-numeric:tabular-nums}
.fut-quote-grid{display:grid;grid-template-columns:repeat(4,minmax(96px,1fr));gap:1px 16px;flex:1;min-width:0}
.fut-periods{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.fut-period{border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary,#8b8b8b);
  border-radius:7px;padding:2px 8px;font-size:12px;cursor:pointer}
.fut-period:hover{color:var(--dsw-alias-label-primary,#fff)}
.fut-period-active{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,#fff);font-weight:600}
.fut-period:disabled{opacity:.35;cursor:not-allowed}
.fut-legend{display:flex;align-items:center;gap:4px;font-size:11px;color:var(--dsw-alias-label-secondary,#8b8b8b);margin-left:auto}
.fut-legend-dot{display:inline-block;width:7px;height:2px;border-radius:1px}
.fut-chart{position:relative;flex:1;min-height:280px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.2));
  border-radius:12px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.05));overflow:hidden}
.fut-canvas{display:block;width:100%;height:100%;cursor:crosshair}
.fut-chart-loading{position:absolute;right:10px;top:8px;font-size:11px;color:var(--dsw-alias-label-secondary,#8b8b8b)}
.fut-tip{position:absolute;left:0;top:0;display:none;pointer-events:none;z-index:3;
  background:var(--dsw-alias-bg-overlay,#1d1d1d);border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4));
  border-radius:8px;padding:7px 9px;font-size:11.5px;min-width:124px;box-shadow:0 6px 18px rgba(0,0,0,.35)}
.fut-tip-time{font-size:11px;color:var(--dsw-alias-label-secondary,#8b8b8b);margin-bottom:4px;white-space:nowrap}
.fut-tip-row{display:flex;justify-content:space-between;gap:10px;font-variant-numeric:tabular-nums}
.fut-tip-row span{color:var(--dsw-alias-label-secondary,#8b8b8b)}
.fut-up{color:#e5484d}
.fut-down{color:#1f9d63}
.fut-foot{display:flex;gap:14px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary,#8b8b8b);padding-bottom:2px}
.fut-error,.fut-note{margin:0 14px 6px;padding:6px 10px;border-radius:8px;font-size:12px}
.fut-error{background:rgba(229,72,77,.12);border:1px solid rgba(229,72,77,.4);color:#ff8a8d}
.fut-note{background:rgba(217,160,60,.1);border:1px solid rgba(217,160,60,.35);color:#d9a03c}
.fut-toast{position:absolute;left:50%;bottom:22px;transform:translateX(-50%);z-index:9;
  background:var(--dsw-alias-bg-overlay,#1d1d1d);border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4));
  border-radius:10px;padding:7px 14px;font-size:12.5px;box-shadow:0 8px 24px rgba(0,0,0,.4);max-width:80%}
.fut-account-nums{margin:6px 0 2px;border-top:1px dashed var(--dsw-alias-border-l1,rgba(127,127,127,.25));padding-top:6px}
.fut-pos{margin-top:6px;border-top:1px dashed var(--dsw-alias-border-l1,rgba(127,127,127,.25));padding-top:6px}
.fut-pos-title{font-size:11.5px;color:var(--dsw-alias-label-secondary,#8b8b8b);margin-bottom:3px}
.fut-btn-login{background:#2f7fe0;border-color:transparent;color:#fff;min-height:40px;font-size:14px;font-weight:600;letter-spacing:.3px}
.fut-btn-login:hover{background:#3d8bea;border-color:transparent}
.fut-btn-login:disabled{background:#2f7fe0;color:#fff;opacity:.55}
.fut-login-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#777);margin-top:6px;text-align:center;line-height:1.5}
.fut-ind-chip{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.3));
  background:transparent;color:var(--dsw-alias-label-secondary,#8b8b8b);border-radius:999px;padding:1px 8px;font-size:11px;cursor:pointer;line-height:18px}
.fut-ind-chip:hover{border-color:var(--dsw-alias-brand-primary,#4d9fff)}
.fut-ind-on{color:var(--dsw-alias-label-primary,#fff)}
.fut-ind-dot{width:8px;height:2px;border-radius:1px;display:inline-block;opacity:.8}
.fut-ind-on .fut-ind-dot{opacity:1}
.fut-btn-mini{padding:1px 8px;font-size:11px;border-radius:999px;line-height:18px}
.fut-ind-panel{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:8px;padding:8px 10px;
  border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.2));border-radius:10px;
  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.05))}
.fut-ind-fields{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end}
.fut-ind-field{display:flex;flex-direction:column;gap:3px;font-size:11px;color:var(--dsw-alias-label-secondary,#8b8b8b)}
.fut-ind-input{width:64px;padding:3px 6px;font-size:12px;text-align:center}
.fut-ask-card{display:flex;flex-direction:column}
.fut-ask-input{width:100%;resize:vertical;min-height:58px;font-size:12px;line-height:1.5;margin-top:6px;box-sizing:border-box}
.fut-ask-row{display:flex;align-items:center;gap:8px;margin-top:7px}
.fut-ask-row .fut-btn{padding:4px 10px}
@media (max-width:900px){.fut-side{width:220px}.fut-quote-grid{grid-template-columns:repeat(2,minmax(90px,1fr))}}
@media (max-width:720px){.fut-body{flex-direction:column;overflow:auto}.fut-side{width:auto;flex-direction:row;flex-wrap:wrap}.fut-side .fut-card{flex:1;min-width:210px}.fut-main{min-height:420px}}
`

    function installStyles() {
      if (typeof document === 'undefined') return () => {}
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-futures-tq'
      tag.textContent = CSS
      document.head.appendChild(tag)
      return () => {
        tag.remove()
      }
    }

    // --------------------------------------------------------------- //
    // 客户端插件入口
    // --------------------------------------------------------------- //
    const name = 'dsh-futures-tq-client'
    const inject = ['slots']

    function apply(ctx) {
      try {
        ctx.effect(() => installStyles(), 'dsh-futures-tq: styles')
        try {
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              { name: 'sidebar.panellist', id: PANEL_ID, order: 40, label: () => '期货' },
              FuturesIcon,
            ),
          )
        } catch (err) {
          console.error('[dsh-futures-tq] 侧栏图标注册失败（页面不受影响）:', err)
        }
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, FuturesPage),
        )
      } catch (err) {
        console.error('[dsh-futures-tq] 客户端加载失败:', err)
      }
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = name
    return module.exports
  },
})
