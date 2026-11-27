import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

/**
 * Шторм відмов (06.11.2026): коли майже всі запити пачки падають по таймауту (Prom заблокував
 * адресу на рівні мережі — з'єднання не встановлюється), рушій рахує це за подію блокування:
 * сповіщення, лічильник шторму, пауза тими самими кроками, що й після капчі.
 */
function listen(srv) {
    return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)))
}

test('пачка суцільних таймаутів — шторм відмов, а не тиха втрата посилань', async () => {
    process.env.PARSER_HTTP_TIMEOUT = '300'
    process.env.PARSER_CAPTCHA_PAUSE_STEPS_MIN = '0'
    process.env.PARSER_STOP_ON_CAPTCHA = '0'
    process.env.PARSER_STALL_MIN = '5'
    const { parserHttp } = await import('../modules/parserHttp.js')

    // «Заблокована» адреса: сервер приймає з'єднання і мовчить.
    const sockets = []
    const mute = http.createServer((req, res) => { sockets.push(res) })
    const port = await listen(mute)
    try {
        const links = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, url: `http://127.0.0.1:${port}/p${i + 1}.html`, product_id: 10 + i, competitor_id: 5, marketplace_id: 1 }))
        const alerts = []
        const res = await parserHttp(links, 'prom', null, null, async (m) => { alerts.push(m) }, null, { lightMode: true, concurrency: 12 })

        assert.equal(res.statusCounts.timeout, 12)
        assert.equal(res.errors.length, 12)
        assert.equal(res.storms, 1, 'одна пачка — одна подія блокування')
        assert.ok(res.blockEvents >= 1)
        assert.ok(alerts.some((m) => /Шторм відмов/.test(m)), 'сповіщення про шторм')
    } finally {
        for (const r of sockets) r.destroy()
        mute.close()
    }
})

test('шторм — від 40 % невдалих у пачці; менше — звичайні помилки без паузи', async () => {
    process.env.PARSER_HTTP_TIMEOUT = '300'
    process.env.PARSER_CAPTCHA_PAUSE_STEPS_MIN = '0'
    process.env.PARSER_STOP_ON_CAPTCHA = '0'
    const { parserHttp } = await import('../modules/parserHttp.js')
    const OK = '<html><body><div data-qaid="main_product_info"><div data-qaid="product_price" data-qaprice="1999">1999 грн</div><div data-qaid="product_presence">В наявності</div></div></body></html>'

    const sockets = []
    // /hang… мовчить, решта відповідає.
    const srv = http.createServer((req, res) => {
        if (req.url.startsWith('/hang')) { sockets.push(res); return }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(OK)
    })
    const port = await listen(srv)
    const links = (hang, total) => Array.from({ length: total }, (_, i) => ({
        id: i + 1, url: `http://127.0.0.1:${port}/${i < hang ? 'hang' : 'ok'}${i + 1}.html`, product_id: 10 + i, competitor_id: 5, marketplace_id: 1,
    }))
    try {
        const five = await parserHttp(links(5, 12), 'prom', null, null, null, null, { lightMode: true, concurrency: 12 })
        assert.equal(five.statusCounts.timeout, 5)
        assert.equal(five.storms, 1, '5 з 12 (42 %) — уже шторм')

        const four = await parserHttp(links(4, 12), 'prom', null, null, null, null, { lightMode: true, concurrency: 12 })
        assert.equal(four.statusCounts.timeout, 4)
        assert.equal(four.storms, 0, '4 з 12 (33 %) — ще ні')
        assert.equal(four.products.length, 8)
    } finally {
        for (const r of sockets) r.destroy()
        srv.close()
    }
})

test('10 невдалих у великій пачці — шторм, навіть якщо це менше за 40 %', async () => {
    process.env.PARSER_HTTP_TIMEOUT = '300'
    process.env.PARSER_CAPTCHA_PAUSE_STEPS_MIN = '0'
    process.env.PARSER_STOP_ON_CAPTCHA = '0'
    const { parserHttp } = await import('../modules/parserHttp.js')
    const OK = '<html><body><div data-qaid="main_product_info"><div data-qaid="product_price" data-qaprice="1999">1999 грн</div><div data-qaid="product_presence">В наявності</div></div></body></html>'
    const sockets = []
    const srv = http.createServer((req, res) => {
        if (req.url.startsWith('/hang')) { sockets.push(res); return }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(OK)
    })
    const port = await listen(srv)
    const links = (hang, total) => Array.from({ length: total }, (_, i) => ({
        id: i + 1, url: `http://127.0.0.1:${port}/${i < hang ? 'hang' : 'ok'}${i + 1}.html`, product_id: 10 + i, competitor_id: 5, marketplace_id: 1,
    }))
    try {
        const ten = await parserHttp(links(10, 60), 'prom', null, null, null, null, { lightMode: true, concurrency: 60 })
        assert.equal(ten.storms, 1, '10 з 60 (17 %) — шторм за штуками')
        const nine = await parserHttp(links(9, 60), 'prom', null, null, null, null, { lightMode: true, concurrency: 60 })
        assert.equal(nine.storms, 0, '9 з 60 — ще ні')
    } finally {
        for (const r of sockets) r.destroy()
        srv.close()
    }
})

test('slidingWindow + retryOn429: одиничний 429 ретраїться на 200 без паузи і retryAfterMs', async () => {
    process.env.PARSER_HTTP_TIMEOUT = '2000'
    process.env.PARSER_CAPTCHA_PAUSE_STEPS_MIN = '0'
    process.env.PARSER_STOP_ON_CAPTCHA = '0'
    const { parserHttp } = await import('../modules/parserHttp.js')
    const OK = '<html><body><div data-qaid="main_product_info"><div data-qaid="product_price" data-qaprice="1999">1999 грн</div><div data-qaid="product_presence">В наявності</div></div></body></html>'
    const seen = new Map()
    const srv = http.createServer((req, res) => {
        const count = (seen.get(req.url) || 0) + 1
        seen.set(req.url, count)
        if (req.url === '/p1-product.html' && count === 1) {
            res.writeHead(429, { 'Retry-After': '60' }).end()
            return
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(OK)
    })
    const port = await listen(srv)
    try {
        const links = Array.from({ length: 10 }, (_, i) => ({
            id: i + 1, url: `http://127.0.0.1:${port}/p${i + 1}-product.html`, product_id: 10 + i, competitor_id: 5, marketplace_id: 1,
        }))
        const res = await parserHttp(links, 'prom', null, null, null, null, {
            lightMode: true,
            concurrency: 5,
            slidingWindow: true,
            retry: true,
            retryOn429: true,
            rotating429Threshold: 5,
            deferBlocking: true,
        })
        assert.equal(res.statusCounts.success, 10)
        assert.equal(res.statusCounts.http_429 || 0, 0)
        assert.equal(res.retryAfterMs, 0)
        assert.equal(res.products.length, 10)
    } finally {
        srv.close()
    }
})
