// Обмеження часу запитів до нашого API (parser/modules/apiClient.js,
// 05.10.2026): сервер, що прийняв з'єднання й мовчить, не тримає пошук —
// запит обривається і повторюється.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createApiClient, apiTimeout, DEFAULT_API_TIMEOUT_MS } from '../modules/apiClient.js'

test('сервер мовчить на перший запит — другий проходить після обмеження часу', async () => {
    let hits = 0
    const server = http.createServer((req, res) => {
        hits++
        if (hits === 1) return // перший запит лишаємо без відповіді
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"ok":true}')
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${server.address().port}/api/parser/search-results`

    const client = createApiClient([10, 10], 200)
    const pochatok = Date.now()
    const { data } = await client.post(url, { product_id: 1 })

    assert.deepEqual(data, { ok: true })
    assert.equal(hits, 2)
    assert.ok(Date.now() - pochatok < 5000, 'не чекає довше за обмеження')
    server.closeAllConnections()
    server.close()
})

test('обмеження за замовчуванням — хвилина, зі змінної — своє', () => {
    assert.equal(apiTimeout(undefined), DEFAULT_API_TIMEOUT_MS)
    assert.equal(apiTimeout('15000'), 15000)
    assert.equal(apiTimeout('абищо'), DEFAULT_API_TIMEOUT_MS)
    assert.equal(DEFAULT_API_TIMEOUT_MS, 60000)
})
