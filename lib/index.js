/**
 * dsh-futures-tq — Host 半边。
 *
 * 职责：
 *  1. 拉起 Python sidecar（python/futures_server.py），它封装 TqSdk 的行情与账户接口；
 *  2. 在 host 上注册 /futures-api 前缀路由，把浏览器请求转发给 sidecar（本地回环 + 一次性 token）。
 *
 * sidecar 未就绪/崩溃时，路由返回 503 JSON 而不是挂起，并且会自动重启。
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-futures-tq'
export const inject = ['webServer']

const ROUTE = '/futures-api'
const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, '..', 'python', 'futures_server.py')

function jsonBody(res, status, payload) {
  const text = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(text)
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function pickPython(config, cwd) {
  const candidates = []
  if (config && typeof config.python === 'string' && config.python.trim()) candidates.push(config.python.trim())
  if (process.env.DSH_FUTURES_PYTHON) candidates.push(process.env.DSH_FUTURES_PYTHON)
  const bases = [cwd, process.cwd()].filter(Boolean)
  for (const base of bases) {
    candidates.push(join(base, '.venv', 'Scripts', 'python.exe'))
    candidates.push(join(base, '.venv', 'bin', 'python'))
  }
  candidates.push('python', 'py')
  for (const candidate of candidates) {
    if (candidate === 'python' || candidate === 'py') return { command: candidate, args: [] }
    if (existsSync(candidate)) return { command: candidate, args: [] }
  }
  return { command: 'python', args: [] }
}

/**
 * 管理 Python sidecar 的启动、就绪等待、崩溃重启与退出。
 */
function createSidecar({ config, cwd, log }) {
  const token = randomUUID()
  const { command, args: prefixArgs } = pickPython(config, cwd)
  let child = null
  let port = 0
  let disposed = false
  let failures = 0
  let restartTimer = null
  let stdoutBuffer = ''
  const waiters = new Set()

  const settleWaiters = (error) => {
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      if (error) waiter.reject(error)
      else waiter.resolve(port)
    }
    waiters.clear()
  }

  const whenReady = (timeoutMs) => {
    if (port) return Promise.resolve(port)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(waiter)
        reject(new Error('期货行情服务启动超时，请检查 Python 与 tqsdk 是否可用'))
      }, timeoutMs)
      const waiter = { resolve, reject, timer }
      waiters.add(waiter)
    })
  }

  const launch = () => {
    if (disposed) return
    restartTimer = null
    log.info(`[futures] 启动行情 sidecar: ${command} ${prefixArgs.join(' ')} ${SCRIPT}`.replace(/\s+/g, ' '))
    // tqsdk 会往 ~/.tqsdk 写日志与授权缓存；把 HOME 指到 workspace 内，避免用户主目录权限/沙箱问题
    const tqHome = join(cwd, 'var', 'tqsdk-home')
    try {
      mkdirSync(tqHome, { recursive: true })
    } catch (err) {
      log.warn(`[futures] 无法创建 tqsdk 缓存目录 ${tqHome}：${err.message}`)
    }
    let proc
    try {
      proc = spawn(command, [...prefixArgs, SCRIPT, '--port', '0', '--token', token], {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PYTHONUTF8: '1',
          PYTHONIOENCODING: 'utf-8',
          HOME: tqHome,
          USERPROFILE: tqHome,
          DSH_FUTURES_HOME: tqHome,
          DSH_FUTURES_WORKDIR: cwd,
        },
      })
    } catch (err) {
      log.error(`[futures] 无法启动 Python（${command}）：${err.message}`)
      failures += 1
      restartTimer = setTimeout(launch, Math.min(30_000, 1000 * 2 ** failures))
      return
    }
    child = proc
    stdoutBuffer = ''

    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk
      let index
      while ((index = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, index).trim()
        stdoutBuffer = stdoutBuffer.slice(index + 1)
        if (!line) continue
        try {
          const message = JSON.parse(line)
          if (message && message.ready === true && Number(message.port) > 0) {
            port = Number(message.port)
            failures = 0
            log.info(`[futures] sidecar 就绪：127.0.0.1:${port}（tqsdk=${message.tqsdk === true}）`)
            settleWaiters(null)
          }
        } catch {
          log.info(`[futures] ${line}`)
        }
      }
    })

    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (text) => {
      for (const line of String(text).split(/\r?\n/)) {
        if (line.trim()) log.warn(`[futures] ${line.trim()}`)
      }
    })

    proc.on('error', (err) => {
      log.error(`[futures] Python 启动失败：${err.message}`)
    })

    proc.on('exit', (code, signal) => {
      child = null
      port = 0
      if (disposed) return
      failures += 1
      const delay = Math.min(30_000, 1000 * 2 ** failures)
      log.warn(`[futures] sidecar 退出（code=${code} signal=${signal}），${delay}ms 后重启`)
      settleWaiters(new Error('期货行情服务已退出，正在重启'))
      restartTimer = setTimeout(launch, delay)
    })
  }

  const dispose = () => {
    disposed = true
    if (restartTimer) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
    settleWaiters(new Error('期货行情服务已停止'))
    if (child) {
      const proc = child
      child = null
      port = 0
      try {
        proc.kill()
      } catch {
        // 忽略
      }
    }
  }

  return {
    token,
    get port() {
      return port
    },
    whenReady,
    launch,
    dispose,
  }
}

export function apply(ctx, config = {}) {
  const log = typeof ctx.logger === 'function' ? ctx.logger('dsh-futures-tq') : ctx.logger || console
  const cwd =
    (config && typeof config.workDir === 'string' && config.workDir) ||
    process.env.DSH_FUTURES_WORKDIR ||
    process.cwd()

  const sidecar = createSidecar({ config, cwd, log })

  ctx.effect(() => {
    sidecar.launch()
    return () => sidecar.dispose()
  }, 'dsh-futures-tq: python sidecar')

  /**
   * 把一条问题写进指定会话。
   *
   * 浏览器端只知道 sessionId；Host 侧优先走 sessionController 的 prompt 远程方法
   * （与聊天框发送是同一入口），其次退回 Agent 上可能存在的注入方法。
   */
  const ASK_METHODS = ['prompt', 'send', 'submit', 'deliver', 'followUp', 'appendUserMessage']
  /** Cordis 服务在未 inject 时访问可能直接抛错，这里统一吞掉并返回 undefined。 */
  const getService = (key) => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(key) : ctx[key]
    } catch {
      return undefined
    }
  }
  const handleAsk = async (req, res) => {
    let stage = 'read'
    try {
      let raw = ''
      try {
        raw = (await readBody(req)).replace(/^\uFEFF/, '')
      } catch (err) {
        jsonBody(res, 400, { ok: false, error: '读取请求体失败：' + (err && err.message ? err.message : String(err)) })
        return
      }
      let payload = {}
      try {
        payload = raw ? JSON.parse(raw) : {}
      } catch (err) {
        jsonBody(res, 400, {
          ok: false,
          error: `请求体不是合法 JSON（${err && err.message ? err.message : String(err)}）`,
          rawLength: raw.length,
          rawPreview: raw.slice(0, 160),
          method: req.method,
        })
        return
      }

      const text = String(payload.text ?? '').trim()
      const sessionId = String(payload.sessionId ?? '').trim()
      if (!text) {
        jsonBody(res, 400, { ok: false, error: '请先输入问题' })
        return
      }
      if (!sessionId) {
        jsonBody(res, 400, { ok: false, error: '没有拿到当前会话 ID，请从会话里重新打开插件页' })
        return
      }

      const attempts = []

      stage = 'controller'
      const controller = getService('sessionController')
      if (controller && typeof controller.prompt === 'function') {
        try {
          const requestId = `fut-ask-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
          const abort = new AbortController()
          await controller.prompt(
            {
              requestId,
              sessionId,
              mode: 'queue',
              content: [{ type: 'text', text }],
              clientTimeZone: 'Asia/Shanghai',
            },
            abort.signal,
          )
          jsonBody(res, 200, { ok: true, via: 'sessionController.prompt' })
          return
        } catch (err) {
          attempts.push(`sessionController.prompt: ${err && err.message ? err.message : String(err)}`)
        }
      } else {
        attempts.push('sessionController.prompt: 未注册该服务')
      }

      stage = 'agent'
      const agents = getService('agents')
      const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
      if (agent) {
        for (const method of ASK_METHODS) {
          const fn = agent[method]
          if (typeof fn !== 'function') continue
          try {
            const result = fn.call(agent, text)
            if (result && typeof result.then === 'function') await result
            jsonBody(res, 200, { ok: true, via: `agent.${method}` })
            return
          } catch (err) {
            attempts.push(`agent.${method}: ${err && err.message ? err.message : String(err)}`)
          }
        }
      } else {
        attempts.push('agents.get: 找不到会话（可能已关闭）')
      }

      jsonBody(res, 501, {
        ok: false,
        error: '发送到会话失败：' + (attempts[0] || '未知原因'),
        attempts,
        sessionId,
      })
    } catch (err) {
      jsonBody(res, 500, {
        ok: false,
        error: `[${stage}] ${err && err.message ? err.message : String(err)}`,
        stage,
      })
    }
  }

  const handler = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const relative = url.pathname.startsWith(ROUTE) ? url.pathname.slice(ROUTE.length) : url.pathname
    if (relative === '/ask') {
      await handleAsk(req, res)
      return
    }

    let targetPort = sidecar.port
    if (!targetPort) {
      try {
        targetPort = await sidecar.whenReady(12_000)
      } catch (err) {
        jsonBody(res, 503, { ok: false, error: err.message })
        return
      }
    }
    const target = `http://127.0.0.1:${targetPort}/api${relative}${url.search}`

    let body
    if (req.method === 'POST' || req.method === 'PUT') {
      try {
        const raw = await readBody(req)
        body = raw.length ? raw : undefined
      } catch (err) {
        jsonBody(res, 400, { ok: false, error: err.message })
        return
      }
    }

    const headers = { 'x-futures-token': sidecar.token, accept: 'application/json' }
    if (body) headers['content-type'] = 'application/json'

    try {
      const response = await fetch(target, { method: req.method, headers, body })
      const text = await response.text()
      res.writeHead(response.status, {
        'content-type': response.headers.get('content-type') || 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(text)
    } catch (err) {
      jsonBody(res, 502, { ok: false, error: '转发到期货服务失败：' + (err && err.message ? err.message : String(err)) })
    }
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: ROUTE,
        handler,
      }),
    'dsh-futures-tq: /futures-api route',
  )

  if (!existsSync(SCRIPT)) {
    log.warn(`[futures] 找不到 sidecar 脚本：${resolvePath(SCRIPT)}`)
  }
}
