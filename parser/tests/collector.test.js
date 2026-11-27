import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startTargetServer } from './rotate-helpers.js'
import * as spool from '../modules/spool.js'

/**
 * Збирач (collector.js): прочитане спершу лягає на диск і не губиться, коли сервер відповідає 500;
 * ті самі сторінки вдруге не читаються; 429 — повна зупинка з причиною; адреси поза дозволеними
 * вузлами не відкриваються. Увесь зовнішній світ — заглушки на 127.0.0.1.
 */
const COLLECTOR_JS = fileURLToPath(new URL('../collector.js', import.meta.url))

function listen(srv) {
    return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)))
}

/** Заглушка основного сервера. leases — що віддати на кожну оренду; resultStatus(n) — код на n-ту відправку. */
async function startApi({ leases, resultStatus = () => 200, settings = { concurrency: 2, batch: 10, idle_seconds: 1, rate_per_min: 0 } }) {
    const calls = { lease: [], results: [], heartbeat: [], order: [] }
    const srv = http.createServer((req, res) => {
        let body = ''
        req.on('data', (c) => { body += c })
        req.on('end', () => {
            const json = body ? JSON.parse(body) : {}
            const reply = (obj, code = 200) => {
                res.writeHead(code, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify(obj))
            }
            if (req.url === '/api/parser/lease') {
                calls.lease.push(json)
                calls.order.push('lease')
                const links = leases[calls.lease.length - 1]
                if (links === 'paused') return reply({ lease_token: null, links: [], settings: { ...settings, paused: true } })
                if (!links) return reply({ lease_token: null, links: [], settings: { ...settings, paused: false } })
                return reply({ lease_token: 'lease-' + calls.lease.length, links, settings: { ...settings, paused: false } })
            }
            if (req.url === '/api/parser/results') {
                calls.results.push(json)
                const code = resultStatus(calls.results.length)
                calls.order.push('results:' + code)
                return reply(code === 200 ? { status: 'success' } : { status: 'error' }, code)
            }
            if (req.url === '/api/parser/heartbeat') {
                calls.heartbeat.push(json)
                return reply({ status: 'ok', paused: !!json.stop_reason })
            }
            res.writeHead(404)
            res.end('{}')
        })
    })
    const port = await listen(srv)
    return { srv, calls, url: `http://127.0.0.1:${port}` }
}

function tmpSpool() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'zbyrach-'))
}

function run(env) {
    return new Promise((resolve) => {
        execFile(process.execPath, [COLLECTOR_JS], {
            env: {
                ...process.env,
                PARSER_ENV_FILE: '/nonexistent/.env',
                PARSER_TOKEN: 'stub-token',
                PARSER_WORKER_NAME: 'parser6',
                COLLECTOR_ALLOWED_HOSTS: '127.0.0.1',
                COLLECTOR_MAX_IDLE_ROUNDS: '2',
                COLLECTOR_MAX_CONCURRENCY: '5', // старі перевірки читають по дві; обережний режим задає 1 сам
                COLLECTOR_RESULT_RETRY_MS: '50',
                COLLECTOR_API_RETRY_MS: '50',
                PARSER_API_RETRY_DELAYS_MS: '0',
                PARSER_HTTP_TIMEOUT: '400',
                PARSER_STALL_MIN: '1',
                ...env,
            },
            timeout: 60000,
            maxBuffer: 8 * 1024 * 1024,
        }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout), stderr: String(stderr) }))
    })
}

const link = (id, url) => ({ id, url, product_id: 0, competitor_id: null, marketplace_id: 1 })

test('збирач: прочитав → передав з номером пачки; чужий вузол не відкривається', async () => {
    const target = await startTargetServer()
    const dir = tmpSpool()
    const api = await startApi({ leases: [[link(1, target.url('/ok1.html')), link(2, target.url('/ok2.html')), link(3, 'https://prom.ua/ua/p3-x.html')]] })
    try {
        const out = await run({ PARSER_API_URL: api.url, COLLECTOR_SPOOL_DIR: dir })
        assert.equal(out.err, null, `збирач упав: ${out.stderr}\n${out.stdout}`)

        const products = api.calls.results.flatMap((r) => r.products)
        const errors = api.calls.results.flatMap((r) => r.errors)
        assert.deepEqual(products.map((p) => p.url_id).sort(), [1, 2])
        assert.equal(products[0].price, '1999')
        assert.deepEqual(errors.map((e) => [e.url_id, e.status]), [[3, 'host_not_allowed']], 'prom.ua не в переліку — помилкою, без запиту')
        assert.ok(api.calls.results.every((r) => r.lease_token === 'lease-1' && /^[0-9a-f-]{36}$/.test(r.batch_id)), 'кожна відправка несе токен оренди й номер пачки')
        assert.equal(new Set(api.calls.results.map((r) => r.batch_id)).size, api.calls.results.length)
        assert.deepEqual(target.hits.sort(), ['/ok1.html', '/ok2.html'], 'кожна сторінка відкрита один раз')
        assert.equal(spool.count(dir), 0, 'запас порожній')
        const hb = api.calls.heartbeat.at(-1)
        assert.equal(hb.worker, 'parser6')
        assert.equal(hb.pending, 0)
        assert.equal(api.calls.heartbeat.reduce((s, h) => s + (h.ok || 0), 0), 2, 'успішних читань — два')
    } finally {
        api.srv.close()
        target.srv.close()
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('збирач: сервер відповідає 500 — та сама пачка повторюється, сторінки не читаються вдруге, нових посилань не беруть', async () => {
    const target = await startTargetServer()
    const dir = tmpSpool()
    const api = await startApi({
        leases: [[link(1, target.url('/ok1.html')), link(2, target.url('/ok2.html'))], [link(3, target.url('/ok3.html'))]],
        resultStatus: (n) => (n <= 3 ? 500 : 200),
    })
    try {
        const out = await run({ PARSER_API_URL: api.url, COLLECTOR_SPOOL_DIR: dir })
        assert.equal(out.err, null, `збирач упав: ${out.stderr}\n${out.stdout}`)

        const first = api.calls.results[0].batch_id
        assert.ok(api.calls.results.slice(0, 4).every((r) => r.batch_id === first), 'три відмови й успіх — одна й та сама пачка')
        assert.deepEqual(api.calls.results[3].products.map((p) => p.url_id).sort(), [1, 2])
        assert.deepEqual(target.hits.filter((h) => h !== '/ok3.html').sort(), ['/ok1.html', '/ok2.html'], 'сторінки першої пачки відкриті по одному разу')
        // Другу оренду взято лише після того, як першу пачку прийнято.
        const secondLease = api.calls.order.indexOf('lease', 1)
        assert.ok(secondLease > api.calls.order.indexOf('results:200'), 'нова оренда — тільки після успішної передачі')
        assert.ok(api.calls.heartbeat.some((h) => h.pending >= 1), 'сервер бачить «не передано»')
        assert.equal(spool.count(dir), 0)
    } finally {
        api.srv.close()
        target.srv.close()
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('збирач: 429 — повна зупинка з причиною, без повторної спроби й без наступних сторінок', async () => {
    const target = await startTargetServer()
    const dir = tmpSpool()
    const api = await startApi({
        leases: [[link(1, target.url('/ok1.html')), link(2, target.url('/429.html')), link(3, target.url('/ok3.html')), link(4, target.url('/ok4.html'))], 'paused', 'paused'],
    })
    try {
        const out = await run({ PARSER_API_URL: api.url, COLLECTOR_SPOOL_DIR: dir })
        assert.equal(out.err, null, `збирач упав: ${out.stderr}\n${out.stdout}`)

        assert.deepEqual(target.hits.sort(), ['/429.html', '/ok1.html'], '429 — один запит; сторінки наступної порції не відкривались')
        const stop = api.calls.heartbeat.filter((h) => h.stop_reason)
        assert.equal(stop.length, 1, 'причину передано один раз')
        assert.match(stop[0].stop_reason, /429/)
        assert.deepEqual(api.calls.results.flatMap((r) => r.products).map((p) => p.url_id), [1], 'прочитане до зупинки передано')
        assert.deepEqual(api.calls.results.flatMap((r) => r.errors).map((e) => [e.url_id, e.status]), [[2, 'http_429']])
        assert.equal(spool.getStop(dir), null, 'позначку зупинки знято після передачі причини')
        assert.match(out.stdout + out.stderr, /зупиняюсь/)
    } finally {
        api.srv.close()
        target.srv.close()
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('збирач: сторінки мовчать — зупинка після трьох, навіть коли читає по одній', async () => {
    const dir = tmpSpool()
    const sockets = []
    const hits = []
    const mute = http.createServer((req, res) => { hits.push(req.url); sockets.push(res) })
    const port = await listen(mute)
    const api = await startApi({
        leases: [[1, 2, 3, 4, 5].map((n) => link(n, `http://127.0.0.1:${port}/p${n}.html`)), 'paused', 'paused'],
        settings: { concurrency: 1, batch: 10, idle_seconds: 1, rate_per_min: 0 },
    })
    try {
        const out = await run({ PARSER_API_URL: api.url, COLLECTOR_SPOOL_DIR: dir, PARSER_HTTP_TIMEOUT: '200' })
        assert.equal(out.err, null, `збирач упав: ${out.stderr}\n${out.stdout}`)
        assert.deepEqual(hits, ['/p1.html', '/p2.html', '/p3.html'], 'після трьох мовчазних сторінок четверта не відкривається; повторних спроб немає')
        const stop = api.calls.heartbeat.filter((h) => h.stop_reason)
        assert.equal(stop.length, 1)
        assert.match(stop[0].stop_reason, /масові відмови/)
        assert.equal(api.calls.heartbeat.reduce((s, h) => s + (h.failed || 0), 0), 3, 'помилки пораховано')
    } finally {
        for (const r of sockets) r.destroy()
        mute.close()
        api.srv.close()
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('збирач: межа сторінок за хвилину діє і між пачками', async () => {
    const dir = tmpSpool()
    const times = []
    const pages = http.createServer((req, res) => {
        times.push(Date.now())
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end('<html><body><div data-qaid="main_product_info"><div data-qaid="product_price" data-qaprice="5">5 грн</div><div data-qaid="product_presence">В наявності</div></div></body></html>')
    })
    const port = await listen(pages)
    const api = await startApi({
        // Три пачки по одній сторінці: без спільної межі вони пішли б одна за одною без паузи.
        leases: [1, 2, 3].map((n) => [link(n, `http://127.0.0.1:${port}/ok${n}.html`)]),
        settings: { concurrency: 1, batch: 10, idle_seconds: 1, rate_per_min: 100 }, // 0,6 с на сторінку
    })
    try {
        const out = await run({ PARSER_API_URL: api.url, COLLECTOR_SPOOL_DIR: dir })
        assert.equal(out.err, null, `збирач упав: ${out.stderr}\n${out.stdout}`)
        assert.equal(times.length, 3)
        assert.ok(times[1] - times[0] >= 550 && times[2] - times[1] >= 550, `між сторінками не менше 0,6 с, було ${times[1] - times[0]} і ${times[2] - times[1]} мс`)
    } finally {
        pages.close()
        api.srv.close()
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('збирач: після перезапуску спершу віддає те, що лишилось на диску', async () => {
    const dir = tmpSpool()
    spool.init(dir)
    const id = spool.save(dir, { lease_token: 'lease-old', marketplace_id: 1, products: [{ url_id: 7, price: '5' }], errors: [] })
    const api = await startApi({ leases: [] })
    try {
        const out = await run({ PARSER_API_URL: api.url, COLLECTOR_SPOOL_DIR: dir })
        assert.equal(out.err, null, `збирач упав: ${out.stderr}\n${out.stdout}`)
        assert.equal(api.calls.order[0], 'results:200', 'перша дія — передати запас')
        assert.equal(api.calls.results[0].batch_id, id)
        assert.equal(api.calls.results[0].lease_token, 'lease-old')
        assert.equal(spool.count(dir), 0)
    } finally {
        api.srv.close()
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('запас: зіпсований файл і багаторазово відкинута пачка відкладаються вбік, а не блокують', () => {
    const dir = tmpSpool()
    spool.init(dir)
    assert.equal(spool.save(dir, { lease_token: 't', marketplace_id: 1, products: [], errors: [] }), null, 'порожня порція не зберігається')
    spool.save(dir, { lease_token: 't', marketplace_id: 1, products: [{ url_id: 1 }], errors: [] })
    const [file] = spool.list(dir)
    assert.equal(spool.bump(dir, file), 1)
    assert.equal(spool.bump(dir, file), 2)
    spool.park(dir, file)
    assert.equal(spool.count(dir), 0)
    assert.equal(fs.readdirSync(path.join(dir, 'parked')).length, 1)
    fs.writeFileSync(path.join(dir, '1-bad.json'), '{не json')
    assert.equal(spool.read(dir, '1-bad.json'), null)
    spool.setStop(dir, 'причина')
    assert.equal(spool.count(dir), 1, 'позначка зупинки — не пачка')
    assert.equal(spool.getStop(dir), 'причина')
    fs.rmSync(dir, { recursive: true, force: true })
})

const OK_PAGE = '<html><body><div data-qaid="main_product_info"><div data-qaid="product_price" data-qaprice="5">5 грн</div><div data-qaid="product_presence">В наявності</div></div></body></html>'

test('збирач, обережний режим: по одній, з паузою, перша дивна відповідь зупиняє все', async () => {
    const dir = tmpSpool()
    const hits = []
    let inFlight = 0
    let maxInFlight = 0
    const pages = http.createServer((req, res) => {
        hits.push({ url: req.url, at: Date.now() })
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        setTimeout(() => {
            inFlight--
            if (req.url.startsWith('/bad')) { res.writeHead(503); return res.end('x') }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
            res.end(OK_PAGE)
        }, 50)
    })
    const port = await listen(pages)
    const u = (p) => `http://127.0.0.1:${port}${p}`
    const api = await startApi({
        leases: [[link(1, u('/ok1.html')), link(2, u('/ok2.html')), link(3, u('/bad3.html')), link(4, u('/ok4.html')), link(5, u('/ok5.html'))], 'paused', 'paused'],
        // Сервер просить 5 з'єднань — збирач однаково тримає одне.
        settings: { concurrency: 5, batch: 10, idle_seconds: 1, rate_per_min: 0 },
    })
    try {
        const out = await run({ PARSER_API_URL: api.url, COLLECTOR_SPOOL_DIR: dir, COLLECTOR_STRICT: '1', COLLECTOR_MAX_CONCURRENCY: '1', COLLECTOR_PAUSE_MIN_MS: '300', COLLECTOR_PAUSE_MAX_MS: '500' })
        assert.equal(out.err, null, `збирач упав: ${out.stderr}\n${out.stdout}`)
        assert.deepEqual(hits.map((h) => h.url), ['/ok1.html', '/ok2.html', '/bad3.html'], 'після дивної відповіді наступні не відкриваються, повторів немає')
        assert.equal(maxInFlight, 1, 'одночасно лише одне з\'єднання')
        assert.ok(hits[1].at - hits[0].at >= 300 && hits[2].at - hits[1].at >= 300, 'між сторінками пауза не менша за задану')
        const stop = api.calls.heartbeat.filter((h) => h.stop_reason)
        assert.equal(stop.length, 1)
        assert.match(stop[0].stop_reason, /обережний режим/)
        assert.deepEqual(api.calls.results.flatMap((r) => r.products).map((p) => p.url_id).sort(), [1, 2], 'прочитане до зупинки передано')
    } finally {
        pages.close()
        api.srv.close()
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('збирач: межа сторінок на запуск — зайвих не відкриває й виходить сам', async () => {
    const dir = tmpSpool()
    const hits = []
    const pages = http.createServer((req, res) => {
        hits.push(req.url)
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(OK_PAGE)
    })
    const port = await listen(pages)
    const api = await startApi({
        leases: [[1, 2, 3, 4].map((n) => link(n, `http://127.0.0.1:${port}/ok${n}.html`)), [link(9, `http://127.0.0.1:${port}/ok9.html`)]],
        settings: { concurrency: 1, batch: 10, idle_seconds: 1, rate_per_min: 0 },
    })
    try {
        const out = await run({ PARSER_API_URL: api.url, COLLECTOR_SPOOL_DIR: dir, COLLECTOR_MAX_PAGES: '2' })
        assert.equal(out.err, null, `збирач упав: ${out.stderr}\n${out.stdout}`)
        assert.deepEqual(hits, ['/ok1.html', '/ok2.html'])
        assert.equal(api.calls.order.filter((c) => c.startsWith('lease')).length, 1, 'другої пачки не просить')
    } finally {
        pages.close()
        api.srv.close()
        fs.rmSync(dir, { recursive: true, force: true })
    }
})
