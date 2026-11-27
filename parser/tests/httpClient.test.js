import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import zlib from 'node:zlib'
import { fetchPage, withSession, closeTlsTransport } from '../modules/httpClient.js'

/**
 * Транспорт легкого режиму. Тести піднімають локальний http-сервер на
 * випадковому порту й ходять на нього БЕЗ проксі — перевіряється саме
 * логіка редіректів/кодування/сесій, а не мережа до Prom.
 */

function startServer(handler) {
    return new Promise((resolve) => {
        const srv = http.createServer(handler)
        srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }))
    })
}

test('B1: логін проксі від PHP береться ЯК Є, коли sessionId не заданий', () => {
    const login = 'brd-customer-hl_9568__sessid.AbCdEfGhIj'
    assert.equal(withSession(login, null), login)
})

test('B1: явна ротація ЗАМІНЮЄ суфікс сесії, а не доклеює другий', () => {
    const login = 'brd-customer-hl_9568__sessid.AbCdEfGhIj'
    const out = withSession(login, 'zzz123')
    assert.equal(out, 'brd-customer-hl_9568__sessid.zzz123')
    assert.equal(out.match(/__sessid\./g).length, 1)
})

test('D5: при вичерпанні ліміту редіректів finalUrl — ЦІЛЬ останнього 3xx', async () => {
    const { srv, port } = await startServer((req, res) => {
        // Нескінченний ланцюжок: /r1 -> /r2 -> /r3 -> ...
        const n = Number(req.url.slice(2)) || 1
        res.writeHead(302, { Location: `/r${n + 1}` })
        res.end()
    })
    try {
        const r = await fetchPage(`http://127.0.0.1:${port}/r1`, { maxRedirects: 2, timeoutMs: 5000 })
        // Ліміт 2 → пройдено /r1,/r2,/r3; остання відповідь веде на /r4.
        // Раніше повертався /r3 — адреса сторінки, що ВІДДАЛА 3xx, через що
        // isRemoved() не спрацьовував і «товар знятий» ставав зайвим повтором.
        assert.equal(new URL(r.finalUrl).pathname, '/r4')
        assert.equal(r.status, 302)
    } finally {
        srv.close()
    }
})

test('D5: редірект на http:// відпрацьовує (не тільки https)', async () => {
    const { srv, port } = await startServer((req, res) => {
        if (req.url === '/from') {
            res.writeHead(302, { Location: `http://127.0.0.1:${port}/to` })
            return res.end()
        }
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end('<html>ok</html>')
    })
    try {
        const r = await fetchPage(`http://127.0.0.1:${port}/from`, { timeoutMs: 5000 })
        assert.equal(r.status, 200)
        assert.equal(new URL(r.finalUrl).pathname, '/to')
    } finally {
        srv.close()
    }
})

test('D7: gzip розпаковується, невідоме кодування повертає зрозумілу помилку', async () => {
    const body = '<html><div data-qaid="product_price"></div></html>'
    const { srv, port } = await startServer((req, res) => {
        const encoding = req.url === '/gzip' ? 'gzip' : 'unsupported'
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': encoding })
        res.end(zlib.gzipSync(body))
    })
    try {
        const base = `http://127.0.0.1:${port}`
        assert.equal((await fetchPage(base + '/gzip', { timeoutMs: 5000 })).body, body)
        await assert.rejects(
            () => fetchPage(base + '/unknown', { timeoutMs: 5000 }),
            /UNSUPPORTED_CONTENT_ENCODING:unsupported/,
        )
    } finally {
        srv.close()
    }
})

test('звичайна відповідь читається, байти рахуються по тілу', async () => {
    const body = '<html><body>Привіт</body></html>'
    const { srv, port } = await startServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(body)
    })
    try {
        const r = await fetchPage(`http://127.0.0.1:${port}/x`, { timeoutMs: 5000 })
        assert.equal(r.body, body)
        assert.equal(r.bytes, Buffer.byteLength(body, 'utf8'))
    } finally {
        srv.close()
    }
})

test('D6: тунель не висить і не протікає, якщо TLS-рукостискання не завершується', async () => {
    // Проксі-мок: відповідає «200 Connection established», а далі шле не-TLS
    // байти. Живцем це навіть не помилка рукостискання, а ТИША: tls.connect
    // не дає ні secureConnect, ні error (відтворено). Раніше такий запит
    // висів вічно — таймаут http.request діяв лише до CONNECT — і сирий
    // сокет тунелю лишався відкритим, бо у fetchPage змінна socket ще null,
    // тож її finally не мав чого закривати.
    let tunnelSocket = null
    let clientClosed = false
    const srv = http.createServer()
    srv.on('connect', (req, socket) => {
        tunnelSocket = socket
        // FIN/RST з клієнтського боку — ознака, що сокет тунелю таки
        // закрито (сам серверний сокет лишається напіввідкритим, тому
        // перевіряти його .destroyed було б хибним критерієм).
        socket.on('end', () => { clientClosed = true })
        socket.on('close', () => { clientClosed = true })
        socket.on('error', () => { clientClosed = true })
        socket.resume() // без читання сокет не отримає 'end' і тест брехав би
        socket.write('HTTP/1.1 200 Connection established\r\n\r\n')
        socket.write('це не TLS\r\n')
    })
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    try {
        const proxy = { host: '127.0.0.1', port: srv.address().port, username: null, password: null }
        await assert.rejects(
            () => fetchPage('https://example.invalid/p1.html', { proxy, timeoutMs: 1000 }),
            /TLS_HANDSHAKE_TIMEOUT/,
        )
        await new Promise((r) => setTimeout(r, 300))
        assert.equal(clientClosed, true, 'сокет тунелю лишився відкритим')
    } finally {
        try { tunnelSocket?.destroy() } catch (e) {}
        srv.close()
    }
})

test('PARSER_LOCAL_ADDRESS: прямий запит іде з указаної адреси сервера', async () => {
    const { srv, port } = await startServer((req, res) => res.end(req.socket.remoteAddress))
    process.env.PARSER_LOCAL_ADDRESS = '127.0.0.2'
    try {
        const r = await fetchPage(`http://127.0.0.1:${port}/`)
        assert.equal(r.body, '127.0.0.2')
        delete process.env.PARSER_LOCAL_ADDRESS
        const r2 = await fetchPage(`http://127.0.0.1:${port}/`)
        assert.equal(r2.body, '127.0.0.1')
    } finally {
        delete process.env.PARSER_LOCAL_ADDRESS
        srv.close()
    }
})

test('curl_cffi транспорт: gzip, редіректи D5 та збереження cookie jar у межах сесії', async () => {
    const seenCookies = []
    const { srv, port } = await startServer((req, res) => {
        seenCookies.push(req.headers.cookie || '')
        if (req.url === '/login') {
            const payload = '<html>' + 'logged-in '.repeat(40) + '</html>'
            res.writeHead(200, {
                'Content-Type': 'text/html',
                'Set-Cookie': 'cid=abc123; Path=/',
                'Content-Encoding': 'gzip',
            })
            return res.end(zlib.gzipSync(payload))
        }
        if (req.url === '/r1') {
            res.writeHead(302, { Location: '/r2' })
            return res.end()
        }
        if (req.url === '/r2') {
            res.writeHead(302, { Location: '/r3' })
            return res.end()
        }
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end('<html>ok</html>')
    })

    process.env.PARSER_HTTP_TRANSPORT = 'curl_cffi'
    try {
        const r1 = await fetchPage(`http://127.0.0.1:${port}/login`, { sessionId: 'test-sess', timeoutMs: 5000 })
        assert.equal(r1.status, 200)
        assert.match(r1.body, /^<html>logged-in/)
        assert.ok(r1.bytes > 0 && r1.bytes < Buffer.byteLength(r1.body, 'utf8'))

        const r2 = await fetchPage(`http://127.0.0.1:${port}/next`, { sessionId: 'test-sess', timeoutMs: 5000 })
        assert.equal(r2.status, 200)
        assert.match(seenCookies[1], /cid=abc123/)

        const r3 = await fetchPage(`http://127.0.0.1:${port}/r1`, { sessionId: 'test-sess', maxRedirects: 1, timeoutMs: 5000 })
        assert.equal(r3.status, 302)
        assert.equal(new URL(r3.finalUrl).pathname, '/r3')

        await fetchPage(`http://127.0.0.1:${port}/login`, { sessionId: 'rot-sess', rotating: true, timeoutMs: 5000 })
        const rotIdx = seenCookies.length
        await fetchPage(`http://127.0.0.1:${port}/next`, { sessionId: 'rot-sess', rotating: true, timeoutMs: 5000 })
        assert.equal(seenCookies[rotIdx], '')
    } finally {
        delete process.env.PARSER_HTTP_TRANSPORT
        await closeTlsTransport()
        srv.close()
    }
})
