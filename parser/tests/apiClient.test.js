// Повтор запитів до нашого API (parser/modules/apiClient.js): відповідь
// вебсервера «not found on this server» і 502 повторюються, 404 від Laravel,
// 422 і 500 — ні.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createApiClient, shouldRetry } from '../modules/apiClient.js'

const APACHE_404 = '<!DOCTYPE HTML PUBLIC "-//IETF//DTD HTML 2.0//EN"><html><head><title>404 Not Found</title></head>'
    + '<body><h1>Not Found</h1><p>The requested URL was not found on this server.</p></body></html>'

/** Сервер, що віддає відповіді з переліку по черзі; останню — для решти запитів. */
function serve(responses) {
    let i = 0
    const hits = []
    const server = http.createServer((req, res) => {
        let body = ''
        req.on('data', (c) => { body += c })
        req.on('end', () => {
            hits.push(body)
            const [status, type, text] = responses[Math.min(i, responses.length - 1)]
            i++
            res.writeHead(status, { 'Content-Type': type })
            res.end(text)
        })
    })

    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve({ server, hits, url: `http://127.0.0.1:${server.address().port}/api/parser/results` }))
    })
}

test('сторінка вебсервера 404 повторюється, і дані доходять', async () => {
    const { server, hits, url } = await serve([
        [404, 'text/html', APACHE_404],
        [404, 'text/html', APACHE_404],
        [200, 'application/json', '{"ok":true}'],
    ])
    try {
        const client = createApiClient([10, 10, 10])
        const res = await client.post(url, { products: [{ url_id: 7, price: 415.65 }] })
        assert.equal(res.status, 200)
        assert.equal(hits.length, 3)
        // Повтор шле те самі дані, а не порожній запит.
        assert.deepEqual(JSON.parse(hits[2]), { products: [{ url_id: 7, price: 415.65 }] })
    } finally {
        server.close()
    }
})

test('після трьох повторів помилка віддається далі', async () => {
    const { server, hits, url } = await serve([[502, 'text/html', 'Bad Gateway']])
    try {
        const client = createApiClient([10, 10, 10])
        await assert.rejects(() => client.post(url, { a: 1 }), (e) => e.response.status === 502)
        assert.equal(hits.length, 4)
    } finally {
        server.close()
    }
})

test('404 від Laravel, 422 і 500 не повторюються', async () => {
    for (const reply of [
        [404, 'application/json', '{"message":"Not Found"}'],
        [422, 'application/json', '{"message":"product_id обов\'язковий"}'],
        [500, 'text/html', '<html><body>Server Error</body></html>'],
    ]) {
        const { server, hits, url } = await serve([reply])
        try {
            const client = createApiClient([10, 10, 10])
            await assert.rejects(() => client.post(url, { a: 1 }))
            assert.equal(hits.length, 1, `статус ${reply[0]} не мав повторюватись`)
        } finally {
            server.close()
        }
    }
})

test('обрив мережі повторюється', () => {
    assert.equal(shouldRetry({ config: {}, code: 'ECONNRESET' }), true)
    assert.equal(shouldRetry({ config: {}, response: { status: 404, data: { message: 'x' } } }), false)
    assert.equal(shouldRetry({ config: {}, response: { status: 404, data: APACHE_404 } }), true)
    assert.equal(shouldRetry(undefined), false)
})
