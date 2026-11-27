import dotenv from 'dotenv'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: path.resolve(__dirname, '.env') })

process.env.PARSER_HTTP_TRANSPORT = 'curl_cffi'
process.env.PARSER_PROXY_ROTATING = '1'
process.env.PARSER_CAPTCHA_PAUSE_STEPS_MIN = '0'

const {
    fetchPage,
    DEFAULT_HEADERS,
    closeTlsTransport,
    parseProxyConfig,
    captureExternalIp,
    fetchServerIp,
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
]

const PHASES = [
    { name: 'Фаза A (спокійний темп)', count: 50, concurrency: 10 },
    { name: 'Фаза B (робочий темп)', count: 100, concurrency: 20 },
    { name: 'Фаза C (високе навантаження)', count: 100, concurrency: 30 },
]
const TARGET_TOTAL = PHASES.reduce((s, p) => s + p.count, 0)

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

function median(nums) {
    if (!nums.length) return 0
    const s = [...nums].sort((a, b) => a - b)
    const mid = Math.floor(s.length / 2)
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

async function auditProxyPool(proxy) {
    console.log('=== ЕТАП 0: АУДИТ ПУЛУ ПРОКСІ ===')
    const serverIp = await fetchServerIp()
    console.log(`Прямий IP сервера: ${serverIp || 'невідомо'}`)

    const ips = []
    const latencies = []
    let failedCount = 0
    for (let i = 0; i < 10; i++) {
        const t0 = Date.now()
        const ip = await captureExternalIp(proxy, null)
        const dt = Date.now() - t0
        if (!ip) {
            failedCount++
            continue
        }
        if (serverIp && ip === serverIp) {
            throw new Error(`Етап 0 провалено: проксі повернув прямий IP сервера (${ip})`)
        }
        latencies.push(dt)
        ips.push(ip)
    }

    if (ips.length < 5) {
        throw new Error(`Етап 0 провалено: успішних пінгів лише ${ips.length}/10 (відмов ${failedCount})`)
    }

    const uniqueIps = new Set(ips)
    console.log(
        `10 запитів через проксі: успішно ${ips.length}/10 (відмов ${failedCount}) | `
        + `унікальних IP = ${uniqueIps.size}/${ips.length} | медіана затримки = ${median(latencies).toFixed(0)} мс`,
    )
    console.log(`Вибірка IP: ${[...uniqueIps].join(', ')}`)
    return { serverIp, okCount: ips.length, failedCount, uniqueIps: uniqueIps.size, medianMs: median(latencies) }
}

async function collectUrls(proxy) {
    console.log(`\n=== ЕТАП 1: ЗБІР ${TARGET_TOTAL} УНІКАЛЬНИХ URL КАРТОК ===`)
    const seen = new Set()
    const urls = []

    for (const catUrl of CATEGORIES) {
        if (urls.length >= TARGET_TOTAL) break
        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                const res = await fetchPage(catUrl, {
                    proxy,
                    headers: DEFAULT_HEADERS,
                    timeoutMs: 20000,
                    maxRedirects: 2,
                    rotating: true,
                })
                const found = extractCategoryCardUrls(res.body)
                let added = 0
                for (const u of found) {
                    if (!seen.has(u)) {
                        seen.add(u)
                        urls.push(u)
                        added++
                        if (urls.length >= TARGET_TOTAL) break
                    }
                }
                const ssrSkipped = /window\._SSR_SKIPPED\s*=\s*true\b/i.test(res.body)
                console.log(`  ${catUrl} (спроба ${attempt}): HTTP ${res.status} | знайдено=${found.length}, нових=${added} | всього=${urls.length}/${TARGET_TOTAL}`)
                if (found.length > 0 || !ssrSkipped) break
            } catch (err) {
                console.log(`  ${catUrl} (спроба ${attempt}): помилка мережі/проксі: ${err.message}`)
            }
        }
    }
    return urls
}

async function main() {
    const rawProxy = process.env.PARSER_PROXY_SERVER
        ? {
            server: process.env.PARSER_PROXY_SERVER,
            username: process.env.PARSER_PROXY_USERNAME || null,
            password: process.env.PARSER_PROXY_PASSWORD || null,
        }
        : null
    if (!rawProxy) {
        throw new Error('У parser/.env відсутній PARSER_PROXY_SERVER')
    }
    const proxy = parseProxyConfig(rawProxy)

    await auditProxyPool(proxy)
    const urls = await collectUrls(proxy)
    if (urls.length === 0) {
        throw new Error('Не вдалось зібрати жодного URL картки')
    }

    const allItems = urls.map((url, idx) => ({
        id: idx + 1,
        url,
        product_id: idx + 1,
        competitor_id: null,
        marketplace_id: 1,
    }))

    console.log('\n=== ЕТАП 2: ПРОГРЕСИВНИЙ БОЙОВИЙ СТРЕС-ТЕСТ ===')
    let offset = 0
    const phaseReports = []
    const sampleProducts = []
    const allErrors = []

    for (const phase of PHASES) {
        const slice = allItems.slice(offset, offset + phase.count)
        offset += slice.length
        if (slice.length === 0) break

        console.log(`\n▶ ${phase.name}: ${slice.length} карток @ concurrency=${phase.concurrency}`)
        const t0 = Date.now()
        const res = await parserHttp(slice, 'prom', null, null, null, rawProxy, {
            lightMode: true,
            concurrency: phase.concurrency,
            retry: true,
            maxRedirects: 2,
            headers: DEFAULT_HEADERS,
            deferBlocking: false,
            rotating: true,
            skipIpCheck: true,
        })
        const elapsedSec = Math.max(0.001, (Date.now() - t0) / 1000)

        const counts = res.statusCounts || {}
        const total = slice.length
        const successCount = counts[STATUS.SUCCESS] || 0
        const c403 = counts[STATUS.HTTP_403] || 0
        const cCaptcha = counts[STATUS.CAPTCHA] || 0
        const c429 = counts[STATUS.HTTP_429] || 0
        const cProxy = counts[STATUS.PROXY_ERROR] || 0
        const cTimeout = counts[STATUS.TIMEOUT] || 0
        const cNoPrice = counts[STATUS.NO_PRICE] || 0
        const cRemoved = counts[STATUS.PRODUCT_REMOVED] || 0
        const bytes = res.trafficBytes || 0
        const avgKb = total > 0 ? (bytes / total) / 1024 : 0
        const rps = total / elapsedSec

        phaseReports.push({
            phase: phase.name,
            concurrency: phase.concurrency,
            total,
            successPct: ((successCount / total) * 100).toFixed(1) + '%',
            http_429: c429,
            http_403: c403,
            captcha: cCaptcha,
            timeout: cTimeout,
            proxy_error: cProxy,
            no_price: cNoPrice,
            product_removed: cRemoved,
            sec: elapsedSec.toFixed(2),
            rps: rps.toFixed(2),
            avgKb: avgKb.toFixed(1),
        })

        for (const p of res.products || []) {
            if (sampleProducts.length < 5) sampleProducts.push(p)
        }
        allErrors.push(...(res.errors || []))

        const hardBlockShare = (c403 + cCaptcha) / total
        const softBlockShare = (c429 + cProxy) / total
        if (hardBlockShare > 0.05 || softBlockShare > 0.15) {
            console.error(
                `🛑 Спрацював запобіжник на "${phase.name}": `
                + `403+captcha=${(hardBlockShare * 100).toFixed(1)}%, 429+proxy_error=${(softBlockShare * 100).toFixed(1)}% — наступні фази зупинено.`,
            )
            break
        }
    }

    console.log('\n=== ЕТАП 3: ПІДСУМКОВИЙ ЗВІТ ===')
    console.table(phaseReports)

    const cleanPhases = phaseReports.filter((r) => r.http_403 === 0 && r.captcha === 0 && r.http_429 === 0 && r.proxy_error === 0)
    const bestPhase = cleanPhases.at(-1) || phaseReports.at(-1)
    if (bestPhase) {
        const bestRps = parseFloat(bestPhase.rps) || 1
        const bestKb = parseFloat(bestPhase.avgKb) || 61
        const hours120k = (120000 / bestRps) / 3600
        const hours200k = (200000 / bestRps) / 3600
        const gb120k = (120000 * bestKb) / (1024 * 1024)
        const gb200k = (200000 * bestKb) / (1024 * 1024)
        console.log(`\nОптимальний орієнтир (${bestPhase.phase}, ${bestPhase.rps} карток/с, ${bestPhase.avgKb} KB/картка):`)
        console.log(`  • 120 000 карток: ~${hours120k.toFixed(2)} год | ~${gb120k.toFixed(2)} GB`)
        console.log(`  • 200 000 карток: ~${hours200k.toFixed(2)} год | ~${gb200k.toFixed(2)} GB`)
    }

    if (allErrors.length > 0) {
        console.log(`\nПомилки (${allErrors.length} всього, перші 10):`)
        for (const e of allErrors.slice(0, 10)) {
            console.log(`  url_id=${e.url_id} status=${e.status} detail=${e.status_detail}`)
        }
    }

    console.log('\nПриклади розпарсених товарів (5):')
    for (const p of sampleProducts) {
        console.log({
            url_id: p.url_id,
            name: p.name?.slice(0, 60),
            price: p.price,
            stock: p.stock,
            sku: p.sku || null,
            company_name: p.company_name || null,
            specs_count: Array.isArray(p.specs) ? p.specs.length : 0,
        })
    }
    return 0
}

try {
    process.exitCode = await main()
} finally {
    await closeTlsTransport().catch(() => {})
}
