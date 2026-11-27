import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const TRANSPORT_SCRIPT = path.resolve(__dirname, 'tlsTransport.py')
const VENV_PYTHON = path.resolve(__dirname, '../.venv/bin/python')

let proc = null
let rl = null
let nextId = 1
const pending = new Map()
let closing = false

function resolvePythonBin() {
    if (process.env.PARSER_PYTHON_BIN) return process.env.PARSER_PYTHON_BIN
    if (existsSync(VENV_PYTHON)) return VENV_PYTHON
    return 'python3'
}

export function isCurlCffiAvailable() {
    if (!existsSync(TRANSPORT_SCRIPT)) return false
    if (process.env.PARSER_PYTHON_BIN) return true
    return existsSync(VENV_PYTHON)
}

function buildProxyUrl(proxy, sessionId) {
    if (!proxy) return null
    const host = proxy.host
    const port = proxy.port || 80
    let username = proxy.username || ''
    if (username && sessionId) {
        username = `${username.replace(/__sessid\.[^_]*$/, '')}__sessid.${sessionId}`
    }
    const password = proxy.password ?? ''
    if (username) {
        const auth = `${encodeURIComponent(username)}:${encodeURIComponent(password)}`
        return `http://${auth}@${host}:${port}`
    }
    return `http://${host}:${port}`
}

function rejectAllPending(message) {
    for (const [id, entry] of pending.entries()) {
        clearTimeout(entry.timer)
        entry.reject(new Error(message))
        pending.delete(id)
    }
}

function ensureProcess() {
    if (proc && !proc.killed && proc.exitCode === null) {
        return proc
    }

    closing = false
    const pythonBin = resolvePythonBin()
    const child = spawn(pythonBin, [TRANSPORT_SCRIPT], {
        stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.unref()
    child.stdin?.unref?.()
    child.stdout?.unref?.()
    child.stderr?.unref?.()

    rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    rl.on('line', (line) => {
        if (!line.trim()) return
        let msg
        try {
            msg = JSON.parse(line)
        } catch {
            return
        }
        const entry = pending.get(msg.id)
        if (!entry) return
        pending.delete(msg.id)
        clearTimeout(entry.timer)
        if (msg.ok) {
            entry.resolve({
                status: msg.status,
                headers: msg.headers || {},
                body: msg.body || '',
                bytes: Number(msg.bytes) || 0,
                finalUrl: msg.finalUrl || entry.url,
            })
        } else {
            entry.reject(new Error(msg.error || 'ECONNRESET: tlsTransport error'))
        }
    })

    child.on('error', (err) => {
        if (proc === child) proc = null
        rejectAllPending(`ECONNRESET: tlsTransport spawn error: ${err.message}`)
    })

    child.on('exit', (code, signal) => {
        if (proc === child) proc = null
        try { rl?.close() } catch {}
        rl = null
        if (!closing) {
            rejectAllPending(`ECONNRESET: tlsTransport exited (${code ?? signal})`)
        } else {
            rejectAllPending('ECONNRESET: tlsTransport closed')
        }
    })

    proc = child
    return child
}

function sendCommand(payload, timeoutMs, url = '') {
    const child = ensureProcess()
    const id = nextId++
    const msg = { id, ...payload }

    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pending.delete(id)
            reject(new Error('REQ_TIMEOUT: tlsTransport IPC timeout'))
        }, timeoutMs + 5000)

        pending.set(id, { resolve, reject, timer, url })
        try {
            child.stdin.write(JSON.stringify(msg) + '\n')
        } catch (err) {
            clearTimeout(timer)
            pending.delete(id)
            reject(new Error(`ECONNRESET: tlsTransport write failed: ${err.message}`))
        }
    })
}

export async function fetchPageCurlCffi(
    rawUrl,
    {
        proxy = null,
        sessionId = null,
        timeoutMs = 30000,
        maxRedirects = 3,
        headers = {},
        stopOnRestriction = false,
        localAddress = null,
        impersonate = process.env.PARSER_TLS_IMPERSONATE || 'chrome131',
        rotating = process.env.PARSER_PROXY_ROTATING === '1',
    } = {},
) {
    const proxyUrl = buildProxyUrl(proxy, sessionId)
    const sessionKey = sessionId
        || proxy?.username
        || (localAddress ? `local:${localAddress}` : 'default')

    return sendCommand(
        {
            url: rawUrl,
            proxy: proxyUrl,
            sessionKey,
            localAddress: localAddress || null,
            timeoutMs,
            maxRedirects,
            headers,
            stopOnRestriction: Boolean(stopOnRestriction),
            impersonate,
            rotating: Boolean(rotating),
        },
        timeoutMs,
        rawUrl,
    )
}

export async function resetCurlCffiSession(sessionKey = 'default') {
    if (!proc || proc.killed || proc.exitCode !== null) return
    await sendCommand({ cmd: 'reset_session', sessionKey }, 5000).catch(() => {})
}

export async function closeTlsTransport() {
    if (!proc) return
    closing = true
    const child = proc
    proc = null
    try {
        if (child.stdin && !child.stdin.destroyed) {
            child.stdin.write(JSON.stringify({ cmd: 'shutdown' }) + '\n')
            child.stdin.end()
        }
    } catch {}

    await new Promise((resolve) => {
        if (child.exitCode !== null) return resolve()
        const timer = setTimeout(() => {
            try { child.kill('SIGTERM') } catch {}
            resolve()
        }, 1000)
        child.once('exit', () => {
            clearTimeout(timer)
            resolve()
        })
    })
    try { rl?.close() } catch {}
    rl = null
}
