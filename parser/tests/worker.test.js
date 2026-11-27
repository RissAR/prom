import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startTargetServer } from './rotate-helpers.js'
import * as spool from '../modules/spool.js'

/**
 * Робітник черги читання (worker.js): бере пачку з API, читає її рушієм без браузера, віддає
 * результати з lease_token, звітує heartbeat і засинає, коли черга порожня або він на паузі.
 * Увесь зовнішній світ — заглушки: «маркетплейс» (rotate-helpers) і наш API (нижче).
 */
const WORKER_JS = fileURLToPath(new URL('../worker.js', import.meta.url))

function listen(srv) {
    return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)))
}

/** Заглушка API: перша оренда — пачка, друга — порожня, третя — пауза; усе записує. */
async function startQueueApi({ links, settings, nextLinks = null }) {
    const calls = { lease: [], results: [], heartbeat: [], resultTimes: [], leaseTimes: [], order: [] }
    const srv = http.createServer((req, res) => {
        let body = ''
        req.on('data', (c) => { body += c })
        req.on('end', () => {
            const json = body ? JSON.parse(body) : {}
            const reply = (obj) => {
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify(obj))
            }
            if (req.url === '/api/parser/lease') {
                calls.lease.push({ auth: req.headers.authorization, ...json })
                calls.leaseTimes.push(Date.now())
                calls.order.push('lease')
                const n = calls.lease.length
                if (n === 1) return reply({ lease_token: 'lease-1', links, settings: { ...settings, paused: false }, run_id: 7 })
                if (n === 2 && nextLinks) return reply({ lease_token: 'lease-2', links: nextLinks, settings: { ...settings, paused: false }, run_id: 7 })
                if (n === 2) return reply({ lease_token: null, links: [], settings: { ...settings, paused: false } })
                return reply({ lease_token: null, links: [], settings: { ...settings, paused: true } })
            }
            if (req.url === '/api/parser/results') {
                calls.results.push(json)
                calls.resultTimes.push(Date.now())
                calls.order.push('results')
                return reply({ status: 'success' })
            }
            if (req.url === '/api/parser/heartbeat') {
                calls.heartbeat.push(json)
                return reply({ status: 'ok', paused: false })
            }
            res.writeHead(404)
            res.end('{}')
        })
    })
    const port = await listen(srv)
    return { srv, calls, url: `http://127.0.0.1:${port}` }
}

function runWorker(env) {
    const dir = env.PARSER_WORKER_STATE_DIR || mkdtempSync(path.join(os.tmpdir(), 'cinomat-worker-test-'))
    return new Promise((resolve) => {
        execFile(process.execPath, [WORKER_JS], {
            env: {
                ...process.env,
                PARSER_TOKEN: 'stub-token',
                PARSER_WORKER_NAME: 'test-worker',
                PARSER_WORKER_MAX_IDLE_ROUNDS: '2',
                PARSER_WORKER_BATCH_PAUSE_MS: '0',
                PARSER_WORKER_COOLDOWN_MS: '20',
                PARSER_WORKER_MAX_CONCURRENCY: '10',
                PARSER_STALL_MIN: '1',
                PARSER_API_RETRY_DELAYS_MS: '0',
                ...env,
                PARSER_WORKER_STATE_DIR: dir,
            },
            timeout: 25000,
            maxBuffer: 8 * 1024 * 1024,
        }, (err, stdout, stderr) => {
            if (!env.PARSER_WORKER_STATE_DIR) rmSync(dir, { recursive: true, force: true })
            resolve({ err, stdout: String(stdout), stderr: String(stderr) })
        })
    })
}

const link = (id, url) => ({ id, url, product_id: id, competitor_id: 5, marketplace_id: 1 })


test('робітник: пачка → результати з lease_token → heartbeat → порожня черга → пауза → вихід', async () => {
    const target = await startTargetServer()
    const links = [
        { id: 1, url: target.url('/ok1.html'), product_id: 10, competitor_id: 5, marketplace_id: 1 },
        { id: 2, url: target.url('/ok2.html'), product_id: 20, competitor_id: 5, marketplace_id: 1 },
        { id: 3, url: target.url('/500.html'), product_id: 30, competitor_id: 5, marketplace_id: 1 },
    ]
    const api = await startQueueApi({ links, settings: { concurrency: 2, batch: 10, idle_seconds: 1 } })
    try {
        const out = await runWorker({ PARSER_API_URL: api.url })
        assert.equal(out.err, null, `робітник упав: ${out.stderr}\n${out.stdout}`)

        assert.equal(api.calls.lease.length, 3, 'три оренди: пачка, порожня, пауза')
        assert.equal(api.calls.lease[0].auth, 'Bearer stub-token')
        assert.equal(api.calls.lease[0].worker, 'test-worker')
        assert.equal(api.calls.lease[0].marketplace_id, 1)

        const products = api.calls.results.flatMap((r) => r.products)
        const errors = api.calls.results.flatMap((r) => r.errors)
        assert.deepEqual(api.calls.results.map((r) => r.lease_token), api.calls.results.map(() => 'lease-1'), 'кожна відправка несе lease_token')
        assert.equal(products.length, 2, 'дві сторінки з ціною')
        assert.deepEqual(products.map((p) => p.url_id).sort(), [1, 2])
        assert.equal(products[0].price, '1999')
        assert.equal(errors.length, 1, 'помилка сервера збережена')
        assert.equal(errors[0].url_id, 3)
        assert.equal(errors[0].status, 'http_5xx')
        assert.equal(target.hits.filter(url => url === '/500.html').length, 1)

        const hbTotal = api.calls.heartbeat.reduce((s, h) => s + (h.processed || 0), 0)
        assert.equal(hbTotal, 3, 'heartbeat доповів про всі три посилання')
        assert.equal(api.calls.heartbeat.at(-1).captcha, 0)
        assert.equal(api.calls.heartbeat.at(-1).worker, 'test-worker')

        assert.match(out.stdout, /черга порожня/)
        assert.match(out.stdout, /робітник на паузі/)
        assert.match(out.stdout, /зупинився/)
    } finally {
        api.srv.close()
        target.srv.close()
    }
})

test('робітник: HTTP 429 зберігається після одного запиту до картки', async () => {
    const target = await startTargetServer()
    const links = [
        { id: 1, url: target.url('/429.html'), product_id: 10, competitor_id: 5, marketplace_id: 1 },
    ]
    const api = await startQueueApi({ links, settings: { concurrency: 1, batch: 10, idle_seconds: 1 } })
    try {
        const out = await runWorker({ PARSER_API_URL: api.url })
        assert.equal(out.err, null, `робітник упав: ${out.stderr}\n${out.stdout}`)
        assert.deepEqual(target.hits, ['/429.html'])
        assert.deepEqual(api.calls.results.flatMap((r) => r.products), [])
        assert.deepEqual(api.calls.results.flatMap((r) => r.errors), [
            { url_id: 1, marketplace_id: 1, error_type: 0, status: 'http_429', status_detail: '429' },
        ])
        assert.equal(api.calls.heartbeat.reduce((sum, hb) => sum + (hb.captcha || 0), 0), 1)
    } finally {
        api.srv.close()
        target.srv.close()
    }
})

test('робітник: оренда ділиться максимум на 10 карток із паузою 1400 мс після запису', async () => {
    const hits = []
    const target = http.createServer((req, res) => {
        hits.push({ path: req.url, at: Date.now(), agent: req.headers['user-agent'] })
        res.end('<div data-qaid="main_product_info"><div data-qaid="product_price" data-qaprice="100">100</div></div>')
    })
    const port = await listen(target)
    const links = Array.from({ length: 11 }, (_, i) => link(i + 1, `http://127.0.0.1:${port}/p${i + 1}-product.html`))
    const api = await startQueueApi({ links, settings: { concurrency: 20 } })
    try {
        const out = await runWorker({
            PARSER_API_URL: api.url,
            PARSER_WORKER_BATCH_PAUSE_MS: '1400',
            PARSER_WORKER_MAX_IDLE_ROUNDS: '1',
        })
        assert.equal(out.err, null, out.stderr)
        assert.deepEqual(api.calls.results.map(row => row.products.length), [10, 1])
        assert.ok(api.calls.results.every(row => /^[0-9a-f-]{36}$/.test(row.batch_id)))
        assert.ok(hits.every(hit => typeof hit.agent === 'string' && hit.agent.includes('Chrome/') && !hit.agent.includes('Cinomat-PriceMonitor')))
        assert.equal(hits.length, 11)
        assert.ok(hits[10].at - api.calls.resultTimes[0] >= 1400)
    } finally {
        api.srv.close()
        target.close()
    }
})

test('робітник: 429 зупиняє оренду, Retry-After затримує нову оренду', async () => {
    const hits = []
    const target = http.createServer((req, res) => {
        hits.push(req.url)
        if (req.url === '/429.html') {
            res.writeHead(429, { 'Retry-After': '1' }).end()
            return
        }
        res.end('<div data-qaid="main_product_info"><div data-qaid="product_price" data-qaprice="100">100</div></div>')
    })
    const port = await listen(target)
    const at = (url) => `http://127.0.0.1:${port}${url}`
    const api = await startQueueApi({
        links: [link(1, at('/429.html')), link(2, at('/p2-product.html'))],
        nextLinks: [link(2, at('/p2-product.html'))],
        settings: { concurrency: 1 },
    })
    try {
        const out = await runWorker({ PARSER_API_URL: api.url, PARSER_WORKER_MAX_IDLE_ROUNDS: '1' })
        assert.equal(out.err, null, out.stderr)
        assert.deepEqual(hits, ['/429.html', '/p2-product.html'])
        assert.deepEqual(api.calls.results.map(row => row.lease_token), ['lease-1', 'lease-2'])
        assert.equal(api.calls.results[0].errors[0].status, 'http_429')
        assert.equal(api.calls.results[1].products[0].status, 'success')
        assert.ok(api.calls.leaseTimes[1] - api.calls.leaseTimes[0] >= 1000)
        assert.match(out.stdout, /паузу завершено/)
    } finally {
        api.srv.close()
        target.close()
    }
})

for (const [endpoint, status, reason] of [['/403.html', 'http_403', 'HTTP 403'], ['/captcha.html', 'captcha', 'CAPTCHA']]) {
    test(`робітник: ${reason} зберігає ручну паузу після перезапуску`, async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'cinomat-worker-stop-'))
        const target = await startTargetServer()
        const api = await startQueueApi({
            links: [link(1, target.url(endpoint)), link(2, target.url('/ok2.html'))],
            settings: { concurrency: 1 },
        })
        try {
            const env = { PARSER_API_URL: api.url, PARSER_WORKER_STATE_DIR: dir, PARSER_WORKER_MAX_IDLE_ROUNDS: '1' }
            const first = await runWorker(env)
            const second = await runWorker(env)
            assert.equal(first.err, null, first.stderr)
            assert.equal(second.err, null, second.stderr)
            assert.deepEqual(target.hits, [endpoint])
            assert.equal(api.calls.lease.length, 1)
            assert.equal(api.calls.results[0].errors[0].status, status)
            const hold = JSON.parse(readFileSync(path.join(dir, 'stop.json'), 'utf8'))
            assert.equal(hold.reason, reason)
            assert.equal(hold.resumeAt, null)
        } finally {
            api.srv.close()
            target.srv.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })
}

test('робітник: збережені результати надсилаються перед новою орендою', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cinomat-worker-spool-'))
    const api = await startQueueApi({ links: [], settings: {} })
    try {
        const batchId = spool.save(dir, {
            lease_token: 'previous-lease', marketplace_id: 1, products: [{ url_id: 7, price: '1999', stock: 1, status: 'success' }],
        })
        const out = await runWorker({ PARSER_API_URL: api.url, PARSER_WORKER_STATE_DIR: dir, PARSER_WORKER_MAX_IDLE_ROUNDS: '1' })
        assert.equal(out.err, null, out.stderr)
        assert.deepEqual(api.calls.order, ['results', 'lease'])
        assert.equal(api.calls.results[0].batch_id, batchId)
        assert.equal(spool.count(dir), 0)
    } finally {
        api.srv.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

test('робітник без адреси API або ключа не стартує', async () => {
    const out = await runWorker({ PARSER_API_URL: '', APP_URL: '' })
    assert.equal(out.err?.code, 1)
    assert.match(out.stderr, /PARSER_API_URL/)
})
