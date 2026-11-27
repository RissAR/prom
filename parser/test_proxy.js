import path from 'path'
import { fileURLToPath } from 'url'
import dotenv from 'dotenv'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

dotenv.config({ path: path.resolve(__dirname, '../.env') })

import { searchCompetitors } from './modules/parser.js'
import { startProxyMeter } from './modules/proxyMeter.js'

// Ізольований діагностичний CLI для кнопки "Тест проксі" (App\Services\
// ProxyTester) — НАВМИСНО без жодного HTTP-звернення до Laravel API
// (на відміну від search.js): не пише в competitor_candidates, не займає
// blockedShops/rejectedProducts — це перевірка ПРОКСІ (чи взагалі
// відповідає Prom через нього), не повноцінний пошук. Викликає ТОЙ САМИЙ
// searchCompetitors() з modules/parser.js — реальний Prom-скрапінг, не
// імітація.
const marketplaceKey = process.argv[2]
const itemsBase64 = process.argv[3]
const proxyBase64 = process.argv[4]

if (!marketplaceKey || !itemsBase64 || !proxyBase64) {
    console.error('Використання: node test_proxy.js <marketplace> <base64 JSON [{product_id,query,maxPrice}]> <base64 proxy config>')
    process.exit(1)
}

// Той самий принцип, що search.js::buildProxyConfig() — Playwright не
// приймає null для username/password, лише рядок або відсутність ключа.
function buildProxyConfig(decoded, meter = null) {
    // Той самий лічильник трафіку, що в бойових прогонах: перевірка проксі
    // теж витрачає пакет провайдера, і мірятись вона має так само, інакше
    // «Трафік» у звіті тесту й «Трафік» у прогоні означали б різне.
    const cfg = { server: meter ? meter.pointAt(decoded.server) : decoded.server }
    if (decoded.username) {
        cfg.username = decoded.username
        cfg.password = decoded.password
    }
    return cfg
}

async function run() {
    let items
    try {
        items = JSON.parse(Buffer.from(itemsBase64, 'base64').toString('utf-8'))
    } catch (e) {
        console.error('💥 Некоректний payload товарів:', e.message)
        process.exit(1)
    }

    let meter = null
    try {
        meter = await startProxyMeter()
    } catch (e) {
        console.error('⚠️ Не вдалось підняти лічильник трафіку, облік буде занижений:', e?.message || e)
    }

    let proxyConfig
    try {
        proxyConfig = buildProxyConfig(JSON.parse(Buffer.from(proxyBase64, 'base64').toString('utf-8')), meter)
    } catch (e) {
        console.error('💥 Некоректний proxy-конфіг:', e.message)
        process.exit(1)
    }

    const startedAt = Date.now()
    const results = []
    let index = -1
    let firstFailure = null

    // Порядок onProduct-викликів = порядок вхідних items (Promise.all
    // зберігає порядок незалежно від concurrency, чанки йдуть по черзі) —
    // тому ordinal "N-й запит" рахується просто інкрементом.
    const onProduct = async (r) => {
        index++
        const item = items[index]
        const entry = { query: item?.query ?? null, status: r.status || null, candidates: r.results.length }
        results.push(entry)
        if (r.status && firstFailure === null) {
            firstFailure = { index, status: r.status }
        }
    }

    let stats = { trafficBytes: null, externalIp: null }
    try {
        stats = await searchCompetitors(items, marketplaceKey, onProduct, null, null, null, null, proxyConfig, null)
    } catch (e) {
        console.error('💥 Помилка тестового прогону:', e?.message || e)
    }

    const successCount = results.filter((r) => !r.status).length

    const summary = {
        results,
        success_count: successCount,
        total: items.length,
        first_failure: firstFailure,
        external_ip: stats.externalIp,
        traffic_bytes: meter ? meter.bytes() : stats.trafficBytes,
        duration_ms: Date.now() - startedAt,
    }

    // Префікс-маркер — щоб App\Services\ProxyTester міг надійно виловити
    // саме цей рядок серед усіх console.log() з searchCompetitors() вище
    // (📌/📤 тощо), а не парсити весь stdout як JSON.
    console.log('TEST_RESULT:' + JSON.stringify(summary))

    if (meter) meter.close()
}

const MAX_RUNTIME_MS = (parseInt(process.env.PARSER_TEST_PROXY_MAX_SECONDS, 10) || 100) * 1000
const watchdog = setTimeout(() => {
    console.error(`⏱ Watchdog: тест проксі перевищив ${MAX_RUNTIME_MS / 1000}с — примусовий вихід`)
    process.exit(1)
}, MAX_RUNTIME_MS)

run()
    .catch((e) => console.error('💥 Необроблена помилка тесту проксі:', e?.message || e))
    .finally(() => {
        clearTimeout(watchdog)
        process.exit(0)
    })
