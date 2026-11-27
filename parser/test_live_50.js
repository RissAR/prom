process.env.PARSER_HTTP_TRANSPORT = 'curl_cffi'
process.env.PARSER_CAPTCHA_PAUSE_STEPS_MIN = '0'

const { fetchPage, DEFAULT_HEADERS, closeTlsTransport } = await import('./modules/httpClient.js')
const { parserHttp } = await import('./modules/parserHttp.js')
const { STATUS } = await import('./modules/classify.js')

const CATEGORIES = [
    'https://prom.ua/ua/Instrument',
    'https://prom.ua/ua/Dom-i-sad',
    'https://prom.ua/ua/Elektroinstrument',
]

const TARGET_CARDS = 50
const CHUNK_SIZE = 10
const CONCURRENCY = 2
const CHUNK_PAUSE_MS = 1200

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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

async function main() {
    console.log('🚀 Підготовка тестового прогону Prom.ua через curl_cffi (Chrome TLS/HTTP2 + Cookie Jar)...')
    const seen = new Set()
    const cardUrls = []

    for (const catUrl of CATEGORIES) {
        if (cardUrls.length >= TARGET_CARDS) break
        const res = await fetchPage(catUrl, {
            headers: DEFAULT_HEADERS,
            timeoutMs: 20000,
            maxRedirects: 2,
        })
        const hasXIsBotTrue = /window\.xIsBot\s*=\s*true\b/i.test(res.body)
        const hasSsrSkipped = /window\._SSR_SKIPPED\s*=\s*true\b/i.test(res.body)
        const hasSetCookie = Boolean(res.headers['set-cookie'])
        const found = extractCategoryCardUrls(res.body)
        for (const u of found) {
            if (!seen.has(u)) {
                seen.add(u)
                cardUrls.push(u)
                if (cardUrls.length >= TARGET_CARDS) break
            }
        }
        console.log(
            `📂 ${catUrl}: HTTP ${res.status} | ${(res.bytes / 1024).toFixed(1)} KB | `
            + `set-cookie=${hasSetCookie} | xIsBot=${hasXIsBotTrue} | ssrSkipped=${hasSsrSkipped} | `
            + `зібрано URL: ${found.length} (всього унікальних: ${cardUrls.length})`,
        )
        if (res.status === 403 || res.status === 429 || hasXIsBotTrue) {
            console.error('🛑 Отримано обмеження ще на категорії — зупиняємося без ретраїв.')
            return 2
        }
        await sleep(800)
    }

    const items = cardUrls.slice(0, TARGET_CARDS).map((url, idx) => ({
        id: idx + 1,
        url,
        product_id: idx + 1,
        competitor_id: null,
        marketplace_id: 1,
    }))

    console.log(`\n🔎 Запускаємо парсинг ${items.length} карток товарів (concurrency=${CONCURRENCY}, чанки по ${CHUNK_SIZE}, пауза ${CHUNK_PAUSE_MS} мс)...`)

    const startedAt = Date.now()
    const allProducts = []
    const allErrors = []
    const totalCounts = {}
    let totalBytes = 0

    for (let i = 0; i < items.length; i += CHUNK_SIZE) {
        const chunk = items.slice(i, i + CHUNK_SIZE)
        const chunkRes = await parserHttp(
            chunk,
            'prom',
            null,
            null,
            null,
            null,
            {
                lightMode: true,
                concurrency: CONCURRENCY,
                retry: true,
                maxRedirects: 2,
                headers: DEFAULT_HEADERS,
                deferBlocking: false,
            },
        )

        allProducts.push(...chunkRes.products)
        allErrors.push(...chunkRes.errors)
        totalBytes += chunkRes.trafficBytes || 0
        for (const [k, v] of Object.entries(chunkRes.statusCounts || {})) {
            totalCounts[k] = (totalCounts[k] || 0) + v
        }

        const blocked = (chunkRes.statusCounts?.[STATUS.HTTP_403] || 0)
            + (chunkRes.statusCounts?.[STATUS.HTTP_429] || 0)
            + (chunkRes.statusCounts?.[STATUS.CAPTCHA] || 0)

        console.log(
            `  Чанк ${Math.floor(i / CHUNK_SIZE) + 1}: `
            + Object.entries(chunkRes.statusCounts || {}).map(([k, v]) => `${k}=${v}`).join(' ')
            + ` | ${(chunkRes.trafficBytes / 1024).toFixed(1)} KB`,
        )

        if (blocked > 0) {
            console.error('🛑 Зафіксовано блокування (403/429/CAPTCHA) — зупиняємо прогін негайно.')
            for (const e of chunkRes.errors.filter((x) => [STATUS.HTTP_403, STATUS.HTTP_429, STATUS.CAPTCHA].includes(x.status))) {
                console.error(`   url_id=${e.url_id} status=${e.status} detail=${e.status_detail}`)
            }
            break
        }

        if (i + CHUNK_SIZE < items.length) {
            await sleep(CHUNK_PAUSE_MS)
        }
    }

    const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000)
    const processed = allProducts.length + allErrors.length
    const avgKb = processed > 0 ? (totalBytes / processed) / 1024 : 0
    const forecast200kGb = (avgKb * 200000) / (1024 * 1024)

    console.log('\n==================== ЗВІТ ПРОГОНУ ====================')
    console.log(`Оброблено карток: ${processed}/${items.length}`)
    console.log(`Статуси: ${JSON.stringify(totalCounts)}`)
    console.log(`Час прогону: ${elapsedSec.toFixed(2)} с (${(processed / elapsedSec).toFixed(2)} карток/с)`)
    console.log(`Стиснутий трафік: ${(totalBytes / 1024).toFixed(1)} KB (${(totalBytes / (1024 * 1024)).toFixed(2)} MB)`)
    console.log(`Середня картка: ${avgKb.toFixed(1)} KB | Прогноз на 200 000 карток: ${forecast200kGb.toFixed(2)} GB`)

    if (allErrors.length > 0) {
        console.log('\nПомилки (перші 10):')
        for (const e of allErrors.slice(0, 10)) {
            console.log(`  url_id=${e.url_id} status=${e.status} detail=${e.status_detail}`)
        }
    }

    console.log('\nПриклади розпарсених товарів (перші 5):')
    for (const p of allProducts.slice(0, 5)) {
        console.log({
            url_id: p.url_id,
            name: p.name?.slice(0, 60),
            price: p.price,
            stock: p.stock,
            sku: p.sku || null,
            company_name: p.company_name || null,
            image_url: p.image_url ? p.image_url.slice(0, 55) + '...' : null,
            specs_count: Array.isArray(p.specs) ? p.specs.length : 0,
            has_description: Boolean(p.description),
            has_kit: Boolean(p.kit),
        })
    }
    return 0
}

try {
    const code = await main()
    process.exitCode = code
} finally {
    await closeTlsTransport().catch(() => {})
}
