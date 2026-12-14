# 期货行情（TqSdk）

DSH 侧栏里的期货面板：模拟 / 实盘账户登录、实时报价、持仓与资金，以及可缩放、可拖动的 K 线图（MA5/10/20/60 + 成交量 + 持仓量）。

没登录天勤时自动回落**新浪公共行情**，装上就能看盘；登录后行情与报价切到 **TqSdk 实时数据**。

## 它做了什么

| 能力 | 说明 |
| --- | --- |
| 公共行情 | 新浪期货接口（`hq.sinajs.cn`）：最新价、涨跌、开高低、买卖、成交/持仓；K 线 5/15/30/60 分钟、日线 |
| 本地模拟账户 | 不需要任何天勤账号：100 万虚拟资金，按最新价撮合成交，可开平多空，权益/保证金/浮盈全部本地计算 |
| 快期模拟 | TqSdk `TqKq()` 快速模拟账户（不涉及真钱），需要信易账户/TqAuth 登录 |
| 实盘登录 | TqSdk `TqAccount(经纪商, 资金账号, 交易密码)`，**只读持仓与资金，不下单** |
| K 线图 | 蜡烛 + 成交量子图 + 最新价线；滚轮缩放、拖动平移、双击复位、悬停十字光标 |
| 指标设置 | 图例旁按「指标设置」可改均线周期（MA/EMA 各 4 条并开关）、切换成交量/MACD 副图，配置存 localStorage |
| 问会话 | 卡片里直接提问，经 host 交给当前 DSH 会话回答（与在聊天框发送效果一致，会真的触发 AI 回复） |
| 账户卡片 | 权益、可用、占用保证金、浮动盈亏、风险度、当前合约多空持仓 |
| 自动重连 | Python sidecar 崩溃/退出后指数退避重启；未就绪时接口返回 503 JSON |

## 安装

```powershell
# 已在 workspace 装了带 tqsdk 的 venv
$py = "C:\Users\Administrator\Documents\deepseek-harness\default-workspace\.venv\Scripts\python.exe"
& $py -m pip show tqsdk    # 没有则：& $py -m pip install tqsdk

# 本地目录安装（作为 bundle）
```

然后在 DSH 里用插件管理器安装这个目录（或把本包发布到 npm 后 `install_bundle dsh-futures-tq`）：

```
plugin_manager  action=install_bundle  target=C:\Users\Administrator\Documents\deepseek-harness\default-workspace\plugins\dsh-futures-tq
```

装完刷新 Web 页面，左侧栏出现蜡烛图标「期货」。

## 配置

`cordis.patch.yml` 里两个键，装到别的机器上改成自己的路径：

```yaml
- insert:
    - id: futures-tq
      name: dsh-futures-tq
      config:
        python: "C:/…/.venv/Scripts/python.exe"   # 装了 tqsdk 的解释器
        workDir: "C:/…/default-workspace"          # sidecar 的工作目录
```

优先级：`config.python` → 环境变量 `DSH_FUTURES_PYTHON` → `<workDir>/.venv/…` → 系统 `python`。

> 系统 python 没装 tqsdk 也能跑：插件只用到标准库（urllib/json/http.server），公共行情照常。

## 接口（host 代理 → 本地 sidecar）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/futures-api/status` | 登录状态、数据源、可用周期 |
| POST | `/futures-api/login` | `{mode:'sim'|'real', user, password, brokerId?, accountId?, tradePassword?, allowLive?, confirm?}` |
| POST | `/futures-api/logout` | 退出天勤账户 |
| GET | `/futures-api/quote?symbol=KQ.m@CZCE.SA` | 实时报价 |
| GET | `/futures-api/klines?symbol=…&duration=900&limit=500` | K 线 + 成交量 + 持仓量 |
| GET | `/futures-api/account?symbol=…` | 权益、资金、当前合约多空 |
| POST | `/futures-api/ask` | `{sessionId, text}`：把一句话写进当前 DSH 会话（host 侧调 sessionController.prompt） |
| GET | `/futures-api/vacct/summary` | 策略虚拟账户（futures_system 1 万）：权益/可用余额/已实现/浮动盈亏 + 当前计划状态 |
| GET | `/futures-api/vacct/trades?limit=20` | 最近成交与事件记录（open/close/stop_moved/expire…，含已实现盈亏） |
| GET | `/futures-api/vacct/plans?limit=20` | 最近计划列表（plan_id、方向、入场区、止损止盈、审核、阶段） |

本地模拟账户的登录是 `{mode:'sim'}` 且不带账号密码；带账号则是快期模拟（TqKq）。

合约写法跟 TqSdk 一致：`KQ.m@CZCE.SA`（纯碱主连）、`KQ.m@SHFE.rb`（螺纹主连），或具体月份 `CZCE.SA2605`。

## 策略虚拟账户（1 万）

侧栏「策略虚拟账户 · 1 万」卡片只读展示 `futures_system` 的虚拟盘账本，数据来源：

| 读的文件 | 内容 |
| --- | --- |
| `var/run/status_<plan_id>.json` | bot 每 30 秒刷新的运行状态（最新价、阶段、持仓、计划入场区） |
| `var/run/trades.jsonl` | 成交/事件流水（开仓、平仓、移动止损、过期、报单失败） |
| `var/plans/*.json` | 计划册（入场区、止损止盈、方向、审核人） |
| `var/approvals/<plan_id>.json` | 审批记录（未审核的计划在卡片上显示「未通过」） |

- 账本目录默认 `<workDir>/futures_system`，可用环境变量 `FUTURES_SYSTEM_DIR` 覆盖。
- 插件**只读**这些文件，不写账本、不下单；下单与风控全在 futures_system 的 bot 里（`scripts/gen_bot.py` 生成，`--mode virtual --source sina` 可不依赖天勤账号跑）。
- 计划里没写「已实现盈亏」时按 0 计，所以卡片上的权益 = 1 万 + 已实现 + 当前计划浮动。

## 安全说明

- 天勤账号密码/交易密码只放在 host 进程的 Python 内存里，**不写盘、不进 localStorage**；刷新页面后需重新登录（行情不受影响）。
- 实盘登录需要额外勾选风险确认（前端勾选 + 后端要求 `allowLive=true` 且 `confirm === "我已知晓实盘风险"`），否则直接拒绝。
- 本插件**没有下单代码**。要加交易功能，在 `python/futures_server.py` 里用 `TargetPosTask`，并自己加二次确认与风控（参考 `skills/tqsdk-trading-and-data`）。
- sidecar 只监听 `127.0.0.1`，随机端口 + 每次启动生成的 token（`x-futures-token`），host 代理注入；浏览器拿不到 token。
- 天勤 SDK 会往 `~/.tqsdk` 写日志与登录缓存；sidecar 在 `import tqsdk` 之前把 HOME/USERPROFILE 指到 `var/tqsdk-home`，避免沙箱里写用户目录被拒（`PermissionError: [WinError 5] .tqsdk\logs`）。
- 本地模拟账户的持仓与资金只存在 Python 进程内存里，退出后重置。

## 目录

```
dsh-futures-tq/
├── lib/index.js          # Host：拉起 Python sidecar + 注册 /futures-api 代理路由
├── lib/client.js         # Web：侧栏图标 + 整页（登录卡片 / 报价 / K线 canvas / 账户卡）
├── python/futures_server.py  # sidecar：标准库 HTTP 服务 + 新浪行情 + TqSdk 会话
├── locale/{zh,en}.json   # 插件列表里的标题与描述
├── cordis.patch.yml      # 插入 profile 的 bundle 补丁
└── icon.svg
```

## 排障

| 现象 | 处理 |
| --- | --- |
| 面板显示「新浪公共行情」 | 未登录，正常；登录后变「天勤 TqSdk」 |
| `tqsdkAvailable:false` | 配置里的 python 没装 tqsdk：`python -m pip install tqsdk` |
| 接口 503「服务未就绪」 | 首次启动 Python 需 2~5 秒；持续出现就看 DSH 日志里的 `[futures]` 行 |
| 1 分钟 K 线按钮禁用 | 公共行情最小 5 分钟，登录后才支持 1 分钟 |
| `PermissionError: [WinError 5] …\.tqsdk\logs` | sidecar 还在用旧版脚本（HOME 未重定向）：禁用再启用插件让 sidecar 重启 |
| 登录按钮点了没反应 | 先看卡片下方红字；「进入模拟账户（无需账号）」不依赖任何账号，能立刻进入 |
| 问会话报「session not found」 | 页面刷新后会话 ID 会变：刷新一次插件页再问 |
| 主连跳空 | `KQ.m@` 是主连，换月会跳空；看形态用指数或具体月份 |
