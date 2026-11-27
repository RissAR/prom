import dotenv from 'dotenv'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { writeFileSync, readFileSync, unlinkSync } from 'node:fs'
import os from 'node:os'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
dotenv.config({ path: path.resolve(__dirname, '.env') })

process.env.PARSER_HTTP_TRANSPORT = 'curl_cffi'
process.env.PARSER_PROXY_ROTATING = '1'
process.env.PARSER_CAPTCHA_PAUSE_STEPS_MIN = '0'

const {
    fetchPage,
    DEFAULT_HEADERS,
    closeTlsTransport,
    parseProxyConfig,
} = await import('./modules/httpClient.js')
const { parserHttp } = await import('./modules/parserHttp.js')
const { STATUS } = await import('./modules/classify.js')

const CATEGORIES = [
    'https://prom.ua/ua/Instrument',
    'https://prom.ua/ua/Dom-i-sad',
    'https://prom.ua/ua/Elektroinstrument',
    'https://prom.ua/ua/Sadovaya-tehnika',
    'https://prom.ua/ua/Svarochnoe-oborudovanie',
    'https://prom.ua/ua/Kompressory',
    'https://prom.ua/ua/Generatory',
    'https://prom.ua/ua/Benzopily',
    'https://prom.ua/ua/Shurupoverty',
    'https://prom.ua/ua/Bolgarki',
    'https://prom.ua/ua/Perforatory',
    'https://prom.ua/ua/Nasosy',
    'https://prom.ua/ua/Dreli',
    'https://prom.ua/ua/Lobziki',
    'https://prom.ua/ua/Frezery',
    'https://prom.ua/ua/Gazonokosilki',
    'https://prom.ua/ua/Trimmery',
    'https://prom.ua/ua/Motobloki',
    'https://prom.ua/ua/Motokosy',
    'https://prom.ua/ua/Pily-tsepnye',
    'https://prom.ua/ua/Ruchnoj-instrument',
    'https://prom.ua/ua/Nabory-instrumentov',
    'https://prom.ua/ua/Stremyanki-i-lestnitsy',
    'https://prom.ua/ua/Betonomeshalki',
    'https://prom.ua/ua/Stanki',
    'https://prom.ua/ua/Avtozapchasti',
    'https://prom.ua/ua/Avtotovary',
    'https://prom.ua/ua/Santehnika',
    'https://prom.ua/ua/Elektrika',
    'https://prom.ua/ua/Osveschenie',
    'https://prom.ua/ua/Strojmaterialy',
    'https://prom.ua/ua/Krepezh',
    'https://prom.ua/ua/Krasota-i-zdorove',
    'https://prom.ua/ua/Noutbuki',
    'https://prom.ua/ua/Mobilnye-telefony',
    'https://prom.ua/ua/Bytovaya-tehnika',
    'https://prom.ua/ua/Posuda',
    'https://prom.ua/ua/Tekstil',
    'https://prom.ua/ua/Mebel',
    'https://prom.ua/ua/Sport-i-otdyh',
    'https://prom.ua/ua/Turizm-i-kemping',
    'https://prom.ua/ua/Rybalka',
    'https://prom.ua/ua/Zootovary',
    'https://prom.ua/ua/Detskie-tovary',
    'https://prom.ua/ua/Igrushki',
    'https://prom.ua/ua/Kantselyarskie-tovary',
    'https://prom.ua/ua/Otoplenie',
    'https://prom.ua/ua/Konditsionery',
    'https://prom.ua/ua/Ventilyatsiya',
    'https://prom.ua/ua/Vodosnabzhenie',
    'https://prom.ua/ua/Sadovyj-inventar',
    'https://prom.ua/ua/Sistemy-poliva',
    'https://prom.ua/ua/Teplitsy',
    'https://prom.ua/ua/Kliningovoe-oborudovanie',
    'https://prom.ua/ua/Pylesosy',
]

function getRawProxy() {
    if (!process.env.PARSER_PROXY_SERVER) {
        throw new Error('У parser/.env відсутній PARSER_PROXY_SERVER')
    }
    return {
        server: process.env.PARSER_PROXY_SERVER,
        username: process.env.PARSER_PROXY_USERNAME || null,
        password: process.env.PARSER_PROXY_PASSWORD || null,
    }
}

function extractBalancedJson(text, startIdx) {
    let i = startIdx
    while (i < text.length && text[i] !== '{') i++
    if (i >= text.length) return null

    let depth = 0
    let inString = false
    let escape = false
    for (let j = i; j < text.length; j++) {
        const ch = text[j]
        if (inString) {
            if (escape) escape = false
            else if (ch === '\\') escape = true
            else if (ch === '"') inString = false
        } else {
            if (ch === '"') inString = true
            else if (ch === '{') depth++
            else if (ch === '}') {
                depth--
                if (depth === 0) {
                    try {
                        return JSON.parse(text.slice(i, j + 1))
                    } catch {
                        return null
                    }
                }
            }
        }
    }
    return null
}

function extractCategoryCardUrls(html) {
    const urls = []
    const marker = 'window.ApolloCacheState'
    const idx = html.indexOf(marker)
    if (idx === -1) return urls
    const eqIdx = html.indexOf('=', idx + marker.length)
    if (eqIdx === -1) return urls
    const state = extractBalancedJson(html, eqIdx + 1)
    const fc = state?._FAST_CACHE || {}
    for (const [key, val] of Object.entries(fc)) {
        if (!key.startsWith('CategoryListingQuery')) continue
        const products = val?.result?.listing?.page?.products || []
        for (const entry of products) {
            const p = entry?.product
            if (!p?.id || !p?.urlText) continue
            urls.push(`https://prom.ua/ua/p${p.id}-${p.urlText}.html`)
        }
    }
    return urls
}

async function runSingleWorkerMode(inputPath, outputPath, concurrency) {
    const rawProxy = getRawProxy()
    const items = JSON.parse(readFileSync(inputPath, 'utf8'))
    const t0 = Date.now()
    const res = await parserHttp(items, 'prom', null, null, null, rawProxy, {
        lightMode: true,
        concurrency,
        retry: true,
        maxRedirects: 2,
        headers: DEFAULT_HEADERS,
        deferBlocking: false,
        rotating: true,
        skipIpCheck: true,
    })
    const elapsedSec = Math.max(0.001, (Date.now() - t0) / 1000)
    const rssMb = process.memoryUsage().rss / (1024 * 1024)
    writeFileSync(outputPath, JSON.stringify({
        total: items.length,
        elapsedSec,
        trafficBytes: res.trafficBytes || 0,
        statusCounts: res.statusCounts || {},
        rssMb,
    }))
}

function spawnWorkerProcess(items, concurrency, tag) {
    const tmpDir = os.tmpdir()
    const inFile = path.join(tmpDir, `prom-stress-in-${process.pid}-${tag}.json`)
    const outFile = path.join(tmpDir, `prom-stress-out-${process.pid}-${tag}.json`)
    writeFileSync(inFile, JSON.stringify(items))

    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [__filename, '--worker', inFile, outFile, String(concurrency)], {
            stdio: ['ignore', 'ignore', 'pipe'],
            env: process.env,
        })
        let stderr = ''
        child.stderr.on('data', (d) => { stderr += d.toString() })
        child.on('error', reject)
        child.on('exit', (code) => {
            try {
                if (code !== 0) {
                    return reject(new Error(`Worker ${tag} exited ${code}: ${stderr.slice(0, 300)}`))
                }
                const data = JSON.parse(readFileSync(outFile, 'utf8'))
                resolve(data)
            } catch (e) {
                reject(e)
            } finally {
                try { unlinkSync(inFile) } catch {}
                try { unlinkSync(outFile) } catch {}
            }
        })
    })
}

async function collectUrlsParallel(proxy, targetCount = 1400) {
    console.log(`=== ЕТАП 1: ЗБІР ДО ${targetCount} УНІКАЛЬНИХ URL БЕЗ ПАГІНАЦІЇ (${CATEGORIES.length} категорій) ===`)
    const seen = new Set()
    const urls = []
    let okCats = 0
    let failCats = 0

    for (let i = 0; i < CATEGORIES.length && urls.length < targetCount; i += 10) {
        const batch = CATEGORIES.slice(i, i + 10)
        const results = await Promise.all(batch.map(async (catUrl) => {
            try {
                const res = await fetchPage(catUrl, {
                    proxy,
                    headers: DEFAULT_HEADERS,
                    timeoutMs: 20000,
                    maxRedirects: 2,
                    rotating: true,
                })
                return { ok: true, found: extractCategoryCardUrls(res.body) }
            } catch {
                return { ok: false, found: [] }
            }
        }))
        for (const r of results) {
            if (r.ok && r.found.length > 0) okCats++
            else failCats++
            for (const u of r.found) {
                if (!seen.has(u)) {
                    seen.add(u)
                    urls.push(u)
                    if (urls.length >= targetCount) break
                }
            }
        }
    }
    console.log(`Зібрано ${urls.length} унікальних URL (успішних категорій: ${okCats}, порожніх/помилок: ${failCats})`)
    return urls
}

function summarize(name, workers, concurrency, total, elapsedSec, bytes, counts, rssMb) {
    const success = counts[STATUS.SUCCESS] || 0
    const c429 = counts[STATUS.HTTP_429] || 0
    const c403 = counts[STATUS.HTTP_403] || 0
    const cCaptcha = counts[STATUS.CAPTCHA] || 0
    const cTimeout = counts[STATUS.TIMEOUT] || 0
    const cProxy = counts[STATUS.PROXY_ERROR] || 0
    const cOther = total - success - c429 - c403 - cCaptcha - cTimeout - cProxy
    const rps = total / elapsedSec
    const avgKb = total > 0 ? (bytes / total) / 1024 : 0
    return {
        phase: name,
        workers,
        concurrency,
        total,
        successPct: ((success / total) * 100).toFixed(1) + '%',
        http_429: c429,
        http_403: c403,
        captcha: cCaptcha,
        timeout: cTimeout,
        proxy_err: cProxy,
        other_err: cOther,
        sec: elapsedSec.toFixed(1),
        rps: rps.toFixed(2),
        avgKb: avgKb.toFixed(1),
        rssMb: rssMb.toFixed(0),
    }
}

async function main() {
    if (process.argv[2] === '--worker') {
        const [, , , inFile, outFile, concStr] = process.argv
        await runSingleWorkerMode(inFile, outFile, parseInt(concStr, 10) || 20)
        return 0
    }

    const rawProxy = getRawProxy()
    const proxy = parseProxyConfig(rawProxy)
    const urls = await collectUrlsParallel(proxy, 1400)
    const items = urls.map((url, idx) => ({
        id: idx + 1,
        url,
        product_id: idx + 1,
        competitor_id: null,
        marketplace_id: 1,
    }))

    console.log('\n=== ЕТАП 2: СТРЕС-ТЕСТ (1 ВОРКЕР: 20 → 35 → 50, ПОТІМ 2 ПАРАЛЕЛЬНІ ВОРКЕРИ × 25) ===')
    const reports = []
    let offset = 0

    const singlePhases = [
        { name: '1 воркер @ 20', count: 200, concurrency: 20 },
        { name: '1 воркер @ 35', count: 300, concurrency: 35 },
        { name: '1 воркер @ 50', count: 300, concurrency: 50 },
    ]

    let stopped = false
    for (const p of singlePhases) {
        const slice = items.slice(offset, offset + p.count)
        offset += slice.length
        if (slice.length === 0) break

        console.log(`\n▶ ${p.name} (${slice.length} карток)...`)
        const t0 = Date.now()
        const res = await parserHttp(slice, 'prom', null, null, null, rawProxy, {
            lightMode: true,
            concurrency: p.concurrency,
            retry: true,
            maxRedirects: 2,
            headers: DEFAULT_HEADERS,
            deferBlocking: false,
            rotating: true,
            skipIpCheck: true,
        })
        const elapsedSec = Math.max(0.001, (Date.now() - t0) / 1000)
        const row = summarize(
            p.name, 1, p.concurrency, slice.length, elapsedSec,
            res.trafficBytes || 0, res.statusCounts || {},
            process.memoryUsage().rss / (1024 * 1024),
        )
        reports.push(row)
        console.log(`  Готово: ${row.successPct} | ${row.rps} карток/с | ${row.sec} с | 429=${row.http_429} 403=${row.http_403} captcha=${row.captcha}`)

        const hard = (row.http_403 + row.captcha) / slice.length
        const soft = (row.http_429 + row.proxy_err) / slice.length
        if (hard > 0.05 || soft > 0.15) {
            console.error('🛑 Запобіжник спрацював — зупиняємо наступні фази.')
            stopped = true
            break
        }
    }

    if (!stopped && offset < items.length) {
        const remaining = items.slice(offset, offset + 600)
        const mid = Math.floor(remaining.length / 2)
        const part1 = remaining.slice(0, mid)
        const part2 = remaining.slice(mid)
        if (part1.length > 0 && part2.length > 0) {
            console.log(`\n▶ 2 паралельні воркери × 25 (${remaining.length} карток: ${part1.length} + ${part2.length})...`)
            const t0 = Date.now()
            const [r1, r2] = await Promise.all([
                spawnWorkerProcess(part1, 25, 'w1'),
                spawnWorkerProcess(part2, 25, 'w2'),
            ])
            const elapsedSec = Math.max(0.001, (Date.now() - t0) / 1000)
            const mergedCounts = { ...r1.statusCounts }
            for (const [k, v] of Object.entries(r2.statusCounts || {})) {
                mergedCounts[k] = (mergedCounts[k] || 0) + v
            }
            const row = summarize(
                '2 воркери × 25', 2, 50, remaining.length, elapsedSec,
                (r1.trafficBytes || 0) + (r2.trafficBytes || 0),
                mergedCounts,
                (r1.rssMb || 0) + (r2.rssMb || 0),
            )
            reports.push(row)
            console.log(`  Готово: ${row.successPct} | ${row.rps} карток/с | ${row.sec} с | 429=${row.http_429} 403=${row.http_403} captcha=${row.captcha}`)
        }
    }

    console.log('\n=== ПІДСУМКОВА ТАБЛИЦЯ СТРЕС-ТЕСТУ ===')
    console.table(reports)

    const best = [...reports].sort((a, b) => parseFloat(b.rps) - parseFloat(a.rps))[0]
    if (best) {
        const bestRps = parseFloat(best.rps) || 1
        const bestKb = parseFloat(best.avgKb) || 65
        console.log(`\nНайшвидший режим: ${best.phase} → ${best.rps} карток/с (${best.successPct} успіх, ${best.avgKb} KB/картка, RAM ~${best.rssMb} MB)`)
        console.log(`  • 120 000 карток: ~${((120000 / bestRps) / 3600).toFixed(2)} год | ~${((120000 * bestKb) / (1024 * 1024)).toFixed(2)} GB`)
        console.log(`  • 200 000 карток: ~${((200000 / bestRps) / 3600).toFixed(2)} год | ~${((200000 * bestKb) / (1024 * 1024)).toFixed(2)} GB`)
    }
    return 0
}

try {
    process.exitCode = await main()
} finally {
    await closeTlsTransport().catch(() => {})
}
