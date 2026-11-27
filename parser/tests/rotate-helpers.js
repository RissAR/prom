import http from 'node:http'
import net from 'node:net'

/**
 * Заглушки для тестів ротації sticky-сесії. ЖОДНОГО живого запиту назовні:
 * і цільові сторінки, і сервіс зовнішньої IP, і сам проксі, і API — усе
 * локальне. Причина не лише в швидкості: реальний /api/parser/rotate-session
 * ПИШЕ в базу (increment('session_rotations'), update sticky_session_id), і
 * смикати його з тесту не можна.
 */

const CAPTCHA_HTML = `<html><head><title>Attention Required! | Cloudflare</title></head>
<body><h1>Checking your browser before accessing prom.ua</h1>
<p>captcha: this process is automatic.</p></body></html>`

const OK_HTML = (price) => `<html><body>
<div data-qaid="main_product_info">
  <div data-qaid="product_price" data-qaprice="${price}">${price} грн</div>
  <div data-qaid="product_presence">В наявності</div>
</div>
</body></html>`

function listen(srv) {
    return new Promise((resolve) => {
        srv.listen(0, '127.0.0.1', () => {
            // unref — щоб забутий close() не тримав процес тесту живим.
            srv.unref()
            resolve(srv.address().port)
        })
    })
}

/** Цільовий «маркетплейс»: /captcha.html, /429.html, /ok.html. */
export async function startTargetServer() {
    const hits = []
    const srv = http.createServer((req, res) => {
        hits.push(req.url)
        if (req.url.startsWith('/captcha')) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
            return res.end(CAPTCHA_HTML)
        }
        if (req.url.startsWith('/429')) {
            res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8' })
            return res.end('<html><body>Too Many Requests</body></html>')
        }
        if (req.url.startsWith('/403') || req.url.startsWith('/500')) {
            res.writeHead(req.url.startsWith('/403') ? 403 : 500).end()
            return
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(OK_HTML('1999'))
    })
    const port = await listen(srv)
    return { srv, port, hits, url: (p) => `http://127.0.0.1:${port}${p}` }
}

/**
 * Заглушка api.ipify.org (адреса підставляється через PARSER_IP_CHECK_URL).
 * КОЖНА відповідь — НОВА IP: так тест бачить, що перезамір реально стався,
 * і водночас зовнішня IP ніколи не збігається з «IP сервера» (перша видача),
 * тобто вартовий ip-drift не шумить хибним спрацюванням.
 */
export async function startIpServer() {
    const issued = []
    let n = 0
    const srv = http.createServer((req, res) => {
        const ip = `203.0.113.${++n}`
        issued.push(ip)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ip }))
    })
    const port = await listen(srv)
    return { srv, port, issued, url: `http://127.0.0.1:${port}/ip` }
}

/**
 * Справжній CONNECT-проксі (тунель просто пробрасується на ціль) — саме те,
 * з чим працює httpClient.js. Записує логін КОЖНОГО тунелю: по ньому тест
 * бачить, який proxyConfig реально пішов у мережу і коли він змінився.
 */
export async function startFakeProxy() {
    const logins = []
    const srv = http.createServer((req, res) => {
        res.writeHead(405)
        res.end()
    })
    srv.on('connect', (req, clientSocket, head) => {
        const auth = req.headers['proxy-authorization']
        logins.push(
            auth ? Buffer.from(String(auth).split(' ')[1] || '', 'base64').toString('utf8').split(':')[0] : null,
        )
        const [host, port] = req.url.split(':')
        const upstream = net.connect(Number(port), host, () => {
            clientSocket.write('HTTP/1.1 200 Connection established\r\n\r\n')
            if (head && head.length) upstream.write(head)
            upstream.pipe(clientSocket)
            clientSocket.pipe(upstream)
        })
        upstream.on('error', () => clientSocket.destroy())
        clientSocket.on('error', () => upstream.destroy())
    })
    const port = await listen(srv)
    return { srv, port, logins, server: `http://127.0.0.1:${port}` }
}

/**
 * Заглушка Laravel-API для наскрізного тесту run.js. Реалізує рівно ті
 * маршрути, які смикає парсер, і НІЧОГО не пише в базу.
 * rotateResponse — функція, щоб тест міг віддати і rotated:true, і
 * rotated:false, і 500.
 */
export async function startStubApi({ links = [], rotateResponse = () => ({ rotated: false }) } = {}) {
    const calls = { rotate: [], results: [], progress: [], alert: [] }
    const srv = http.createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8')
            let body = null
            try { body = raw ? JSON.parse(raw) : null } catch (e) { body = raw }
            const send = (code, obj) => {
                res.writeHead(code, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify(obj ?? {}))
            }
            const path = req.url.split('?')[0]
            if (path === '/api/parser/urls') return send(200, links)
            if (path === '/api/parser/rotate-session') {
                calls.rotate.push({ body, auth: req.headers.authorization })
                const r = rotateResponse(calls.rotate.length, body)
                return send(r.status || 200, r.body ?? r)
            }
            if (path === '/api/parser/results') { calls.results.push(body); return send(200, {}) }
            if (path === '/api/parser/progress') { calls.progress.push(body); return send(200, {}) }
            if (path === '/api/parser/alert') { calls.alert.push(body); return send(200, {}) }
            send(404, {})
        })
    })
    const port = await listen(srv)
    return { srv, port, calls, url: `http://127.0.0.1:${port}` }
}

/**
 * Глушник консолі на час прогону рушія. Причина не косметична: рушій пише
 * десятки рядків на чанк, і node --test (окремий процес на файл + v8-
 * серіалізований канал) на такому потоці падає з «Unable to deserialize
 * cloned data» — тест ставав червоним через ЛОГИ, а не через поведінку.
 * Заразом повертає рядки — на них можна перевіряти, що саме рушій повідомив.
 */
export function muteConsole() {
    const orig = { log: console.log, warn: console.warn, error: console.error }
    const lines = []
    const cap = (...a) => lines.push(a.map((x) => String(x)).join(' '))
    console.log = cap
    console.warn = cap
    console.error = cap
    return { lines, restore: () => Object.assign(console, orig) }
}
