import path from 'path'
import { fileURLToPath } from 'url'
import dotenv from 'dotenv'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

dotenv.config({ path: path.resolve(__dirname, '../.env') })

// Перелік товарів приходить або файлом (аргумент «@шлях» — так для великих
// прогонів: один аргумент командного рядка в Linux обмежений 131 072
// байтами, а 1 780 товарів дають понад мегабайт), або base64 у самому
// аргументі — старий формат для дрібних запусків. Файл видаляється одразу
// після читання: він містить лише пошукові запити, але лишати сміття в
// storage нема потреби.
function readItemsArg(raw) {
    if (typeof raw === 'string' && raw.startsWith('@')) {
        const file = raw.slice(1)
        const text = fs.readFileSync(file, 'utf8')
        try { fs.unlinkSync(file) } catch { /* не критично */ }

        return JSON.parse(text)
    }

    return JSON.parse(Buffer.from(raw, 'base64').toString('utf8'))
}

import fs from 'fs'
import https from 'https'
// Звернення до нашого API — з повтором, якщо вебсервер на мить не відповів
// (parser/modules/apiClient.js, 01.10.2026).
import axios from './modules/apiClient.js'
import { searchCompetitors } from './modules/parser.js'
import { startProxyMeter } from './modules/proxyMeter.js'

// PID-файл переписує САМ пошук, а не PHP — див. пояснення в run.js і задачу #56
// (у PHP на руках лише PID обгортки flock, яка не пересилає сигнали дитині).
if (process.env.PARSER_PID_FILE) {
    try {
        fs.writeFileSync(process.env.PARSER_PID_FILE, String(process.pid))
    } catch (e) {
        console.error('⚠ Не вдалось записати PID-файл:', e.message)
    }
}
import { MARKETPLACES } from './modules/marketplaces/marketplaces.js'

// Тонкий CLI-вхід для НОВОГО РЕЖИМУ того самого парсера (Етап 1, пошук
// конкурентів) — той самий принцип, що run.js: env/axios тут, сам скрапінг
// (браузер, селектори, вилучення даних) — повністю в modules/parser.js та
// modules/marketplaces/prom.js, нічого не дублюється.
const API_URL = process.env.PARSER_API_URL || process.env.APP_URL
const token = process.env.PARSER_TOKEN

async function run(marketplaceKey, itemsBase64, proxyBase64) {
    if (!MARKETPLACES[marketplaceKey]) {
        console.error('Маркетплейс не найден:', marketplaceKey)
        process.exit(1)
    }

    const { id: MARKETPLACE_ID } = MARKETPLACES[marketplaceKey]

    let items
    try {
        items = readItemsArg(itemsBase64)
    } catch (e) {
        console.error('💥 Некоректний payload товарів для пошуку:', e.message)
        process.exit(1)
    }

    // Playwright: proxy.username/password мають бути РЯДКОМ або взагалі
    // відсутні в об'єкті — undefined/null ламає browser.newContext()
    // ("expected string, got object" на null; App\Models\Proxy::
    // connectionConfig() з тієї ж причини пропускає ключі, а не шле null) —
    // проксі без автентифікації (лише host:port) валідний випадок.
    const buildProxyConfig = (decoded) => {
        // Браузеру прописується адреса лічильника, а не провайдера. Ім'я і
        // пароль лишаються ті самі — лічильник переливає їх байт у байт, не
        // читаючи. Через цю ж функцію проходять і заміна проксі, і оновлення
        // sticky-сесії, тож окремих гілок не потрібно.
        const cfg = { server: meter ? meter.pointAt(decoded.server) : decoded.server }
        if (decoded.username) {
            cfg.username = decoded.username
            cfg.password = decoded.password
        }
        return cfg
    }

    // Проксі — необов'язковий (App\Services\ProxyPool, PHP-бік). Порожній
    // аргумент/відсутність — той самий принцип fail-open, що blockedShops/
    // rejectedProducts нижче: пошук просто йде без проксі, як і завжди.
    // ЛІЧИЛЬНИК ТРАФІКУ (modules/proxyMeter.js). Браузер ходить не прямо до
    // провайдера, а через нього — і кожен байт, що йде тунелем, потрапляє в
    // облік. Браузерний лічильник лишається запасним: якщо слухача підняти
    // не вдалось, рахуємо як раніше, заниженою цифрою, але прогін не рветься.
    let meter = null
    try {
        meter = await startProxyMeter()
    } catch (e) {
        console.error('⚠️ Не вдалось підняти лічильник трафіку, облік буде занижений:', e?.message || e)
    }

    let proxyConfig = null
    let proxyRunId = null
    let currentProxyId = null
    let currentProxyName = null
    // Момент старту ПОТОЧНОГО сегмента (не всього прогону) — для
    // "Тривалість" у підсумковому лог-блоці, скидається при failover.
    let segmentStartedAt = Date.now()
    // Проксі, які вже пробували в ЦЬОМУ прогоні (failover, ParserController::
    // replaceProxy()) — щоб не пропонував той самий мертвий проксі повторно.
    const triedProxyIds = []
    if (proxyBase64) {
        try {
            const decoded = JSON.parse(Buffer.from(proxyBase64, 'base64').toString('utf-8'))
            proxyRunId = decoded.proxy_run_id ?? null
            currentProxyId = decoded.id ?? null
            currentProxyName = decoded.name ?? null
            // Сервер (resource_type=server, PHP-бік) не шле поле 'server' —
            // це не проксі-провайдер, лишаємо proxyConfig=null (Playwright
            // без proxy), але proxyRunId все одно є для звітування/фіналізації.
            if (decoded.server) {
                proxyConfig = buildProxyConfig(decoded)
                console.log(`🌐 Пошук через проксі: ${decoded.server}${meter ? ' (через лічильник трафіку)' : ''}`)
            } else {
                console.log(`🖥️ Пошук напряму через сервер: ${currentProxyName || '—'}`)
            }
        } catch (e) {
            console.error('⚠️ Не вдалось розібрати проксі-конфіг, продовжуємо без проксі:', e.message)
        }
    }

    const formatDuration = (ms) => {
        const totalSec = Math.round(ms / 1000)
        return `${Math.floor(totalSec / 60)}хв ${totalSec % 60}с`
    }
    const formatTraffic = (bytes) => `${((bytes || 0) / 1048576).toFixed(2)} MB`

    // Друкується КОЖНОГО разу, коли проксі-сегмент завершується (і на
    // failover, і в кінці прогону) — щоб після кількох прогонів можна було
    // порахувати точну статистику (0/10 CAPTCHA, середній трафік тощо), а
    // не покладатись на "здається працює".
    const printSegmentSummary = ({ proxyName, externalIp, captchaCount, candidatesFound, trafficBytes, browserBytes = null }) => {
        console.log('📊 Підсумок прогону проксі')
        console.log(`   Проксі: ${proxyName || '—'}`)
        console.log(`   Зовнішня IP: ${externalIp || '—'}`)
        console.log(`   CAPTCHA: ${captchaCount}`)
        console.log(`   Кандидатів: ${candidatesFound}`)
        console.log(`   Тривалість: ${formatDuration(Date.now() - segmentStartedAt)}`)
        // Дві цифри поруч НАВМИСНО. Перша — байти на виході з сервера, те,
        // за що виставляє рахунок провайдер. Друга — скільки з них бачив
        // браузер: рівно цю, занижену, система показувала раніше. Різниця —
        // рукостискання з сайтами, заголовки, наші власні відправлення й
        // службовий обмін із проксі.
        console.log(`   Трафік: ${formatTraffic(trafficBytes)}`
            + (browserBytes != null ? ` (браузер бачив ${formatTraffic(browserBytes)})` : ''))
    }

    if (!Array.isArray(items) || items.length === 0) {
        console.log('❗ Немає товарів для пошуку конкурентів')
        return
    }

    // Blacklist магазинів — забирається ОДИН РАЗ на старті всього прогону
    // (не на кожен товар/картку): фільтрація відбувається локально в
    // prom.js, GET сюди не повторюється всередині циклу пошуку.
    const fetchBlockedShops = async () => {
        try {
            const { data } = await axios.get(`${API_URL}/api/parser/blocked-shops`, {
                headers: { Authorization: `Bearer ${token}` },
                httpsAgent: new https.Agent({ rejectUnauthorized: false }),
            })
            return {
                companyIds: new Set((data.company_ids || []).map(String)),
                names: new Set(data.names || []),
            }
        } catch (e) {
            console.error('⚠️ Не вдалось завантажити blacklist магазинів, продовжуємо без нього:', e?.message || e)
            return { companyIds: new Set(), names: new Set() }
        }
    }

    // Відхилені раніше (status=skipped) кандидати — забирається ОДИН РАЗ на
    // старті прогону, для ВСІХ товарів цього прогону одразу (не по одному
    // запиту на товар). Дія відхилення діє ЛИШЕ в межах того самого товару —
    // мапа product_id -> Set(prom_product_id).
    // ЗАПИТУЄТЬСЯ ПОРЦІЯМИ, А НЕ ОДНИМ СПИСКОМ (2026-08-26). Список id іде
    // в URL (GET ?product_ids=1,2,3...), а веб-сервер обмежує довжину
    // рядка запиту приблизно 8 КБ. Виміряно на 1 780 товарах під наглядом:
    // список — 8 914 байт, сервер відповідає HTTP 414 (Request-URI Too
    // Long). Помилка тут ловилась і прогін ішов далі "без списку" — тобто
    // на ПОВНОМУ прогоні (і лише на ньому, на десятках товарів усе було
    // гаразд) фільтр раніше відхилених вимикався мовчки, і власникові
    // вдруге пропонувались ті самі кандидати, які він уже відхилив.
    const REJECTED_CHUNK = 200
    const fetchRejectedProducts = async (productIds) => {
        const map = new Map()

        for (let i = 0; i < productIds.length; i += REJECTED_CHUNK) {
            const chunk = productIds.slice(i, i + REJECTED_CHUNK)
            try {
                const { data } = await axios.get(`${API_URL}/api/parser/rejected-products`, {
                    params: { product_ids: chunk.join(',') },
                    headers: { Authorization: `Bearer ${token}` },
                    httpsAgent: new https.Agent({ rejectUnauthorized: false }),
                })
                for (const [productId, ids] of Object.entries(data || {})) {
                    map.set(Number(productId), new Set((ids || []).map(String)))
                }
            } catch (e) {
                // Порція, а не весь список: збій на одній порції не має
                // знеструмлювати фільтр для решти товарів прогону.
                console.error(`⚠️ Не вдалось завантажити відхилені для товарів ${i + 1}–${i + chunk.length}, ця порція йде без фільтра:`, e?.message || e)
            }
        }

        return map
    }

    // Оцінка знайденого між спробами. Порог і сам алгоритм — на боці
    // PHP (ParserController::searchJudge): рішення «шукати далі» мусить
    // спиратись на те саме число, що потім вирішує «це конкурент».
    const judge = async (productId, results) => {
        const { data } = await axios.post(
            `${API_URL}/api/parser/search-judge`,
            { product_id: productId, results },
            { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 },
        )

        return data
    }

    // queryLog — журнал запитів пошуку за тегами (01.10.2026): [{combo, q,
    // cards, new_cards}] на кожен запит товару. Старий шлях його не має —
    // тоді ключ не шлеться зовсім.
    const postResults = async (productId, results, status, statusDetail, queryLog = null) => {
        await axios.post(
            `${API_URL}/api/parser/search-results`,
            {
                product_id: productId,
                marketplace_id: MARKETPLACE_ID,
                results,
                status: status || null,
                status_detail: statusDetail || null,
                ...(Array.isArray(queryLog) && queryLog.length ? { query_log: queryLog } : {}),
            },
            {
                headers: { Authorization: `Bearer ${token}` },
                httpsAgent: new https.Agent({ rejectUnauthorized: false }),
            },
        )
    }

    // Трафік сегмента НА ЦЕЙ МОМЕНТ. Оновлюється з parser.js на кожному
    // тіку прогресу і йде в кожному звіті — щоб прогін, який не дійшов до
    // фінального звіту (зупинили кнопкою, вбив сторож), не втрачав усе, що
    // накачав. Окремі поля live_*, а не ті самі segment_*, бо segment_*
    // навмисно надсилаються лише на фінальному виклику: саме по них
    // ParserController фіналізує ProxyRun і звільняє проксі.
    let liveTrafficBytes = null

    const reportProgress = async (processed, total, currentItem = null, isFinal = false, foundTotal = null, segmentCaptchaCount = null, segmentCandidatesFound = null, segmentItemsTotal = null, segmentExternalIp = null, segmentTrafficBytes = null) => {
        try {
            await axios.post(`${API_URL}/api/parser/search-progress`, {
                marketplace: marketplaceKey,
                processed,
                total,
                current_item: currentItem,
                // is_final — ЯВНИЙ сигнал завершення, а не евристика processed>=total:
                // на 1-товарному пошуку внутрішній onProgress() усередині
                // searchCompetitors() (parser.js) уже сам досягає processed===total
                // ПІСЛЯ обробки останнього товару, але ДО того, як цей-таки finally-блок
                // встигає порахувати foundTotal — evristика раніше плутала «звичайний
                // тік, що випадково дорівнює total» із «справді останній виклик»,
                // і фінальний підсумок «N кандидатів знайдено» губився (2026-08).
                is_final: isFinal,
                // Причина обриву — лише у фінальному сигналі; порожня, коли прогін дійшов до кінця.
                error: isFinal ? fatalError : null,
                found_total: foundTotal,
                // Лише на фінальному виклику — App\Services\ProxyPool фіналізує
                // ProxyRun і звільняє проксі саме тут (ParserController::searchProgress).
                // Сегментні лічильники (не кумулятивні foundTotal/captchaCount
                // вище) — якщо стався failover, стара ProxyRun вже
                // зафіналізована ParserController::replaceProxy() зі СВОЇМ
                // сегментом; тут лише статистика ПОТОЧНОГО (можливо вже
                // іншого) проксі з моменту останнього перемикання.
                proxy_run_id: isFinal ? proxyRunId : null,
                captcha_count: isFinal ? segmentCaptchaCount : null,
                segment_candidates_found: isFinal ? segmentCandidatesFound : null,
                segment_items_total: isFinal ? segmentItemsTotal : null,
                segment_external_ip: isFinal ? segmentExternalIp : null,
                segment_traffic_bytes: isFinal ? segmentTrafficBytes : null,
                // На відміну від усього вище — надсилається ЗАВЖДИ.
                live_proxy_run_id: proxyRunId,
                live_traffic_bytes: liveTrafficBytes,
            }, {
                headers: { Authorization: `Bearer ${token}` },
                httpsAgent: new https.Agent({ rejectUnauthorized: false }),
            })
        } catch (e) {}
    }

    // Обгортка над reportProgress для parser.js: четвертим аргументом звідти
    // приходить статистика сегмента, а четвертий аргумент самого
    // reportProgress — це isFinal, тож напряму передавати не можна.
    const onProgressTick = (processed, total, currentItem = null, stats = null) => {
        // proxyConfig у перевірці — щоб прогін БЕЗ проксі (ресурс типу
        // «сервер») не звітував нульовий трафік замість «не виміряно».
        if (meter && proxyConfig) {
            liveTrafficBytes = meter.bytes()
        } else if (stats && typeof stats.trafficBytes === 'number') {
            liveTrafficBytes = stats.trafficBytes
        }

        processedSoFar = processed

        return reportProgress(processed, total, currentItem)
    }

    // Той самий ендпоінт сповіщень, що вже використовує run.js (sendAlert) —
    // при сплеску CAPTCHA/429 адміну прийде те саме сповіщення (Telegram
    // тощо, через NotificationService), не окремий канал заради пошуку.
    const sendAlert = async (message) => {
        try {
            await axios.post(`${API_URL}/api/parser/alert`, { marketplace: marketplaceKey, message }, {
                headers: { Authorization: `Bearer ${token}` },
                httpsAgent: new https.Agent({ rejectUnauthorized: false }),
            })
        } catch (e) {}
    }

    // Сумарна к-сть знайдених кандидатів по всіх товарах — для підсумку в
    // єдиному центрі активності («N товарів оброблено, M кандидатів знайдено»).
    // На відміну від segment*-лічильників нижче — НЕ скидається при
    // failover, це підсумок за ввесь прогін, не за один проксі-сегмент.
    let foundTotal = 0
    // Скільки товарів РЕАЛЬНО оброблено і чому прогін обірвався (30.09.2026).
    // До того фінальний сигнал завжди слав items.length, і прогін, що впав
    // на 684-му товарі з 7 195, записувався як «оброблено 7 195, успішно».
    let processedSoFar = 0
    let fatalError = null

    // Сегментні лічильники — статистика ЛИШЕ поточного проксі (з моменту
    // останнього failover, якщо він був). Скидаються в onProxyFailover().
    let segmentCandidatesFound = 0
    let segmentCaptchaCount = 0
    let segmentItemsCount = 0

    const blockedShops = await fetchBlockedShops()
    if (blockedShops.companyIds.size || blockedShops.names.size) {
        console.log(`🚫 Blacklist завантажено: ${blockedShops.companyIds.size} за company_id, ${blockedShops.names.size} за назвою`)
    }

    const rejectedProducts = await fetchRejectedProducts(items.map((i) => i.product_id))
    if (rejectedProducts.size) {
        console.log(`⛔ Раніше відхилені кандидати завантажені для ${rejectedProducts.size} товар(ів)`)
    }

    // Викликається parser.js (searchCompetitors), коли виявлено
    // STATUS.PROXY_ERROR (сам проксі не встановив з'єднання) — фіналізує
    // поточну ProxyRun як "failed" на PHP-боці й підбирає наступний активний
    // (виключаючи вже перепробувані В ЦЬОМУ прогоні). Повертає новий
    // Playwright-конфіг АБО null (проксі більше нема — пошук продовжується
    // напряму, не зупиняючись).
    const onProxyFailover = async (reason, segmentStats = {}) => {
        if (!proxyRunId) return null

        if (currentProxyId != null) triedProxyIds.push(currentProxyId)
        console.warn(`⚠️ Проксі #${currentProxyId} недоступний (${reason}) — запитую заміну...`)

        // Сегмент закривається саме тут — забираємо накопичене й починаємо
        // рахунок наново для наступного проксі. Робити це треба ДО
        // buildProxyConfig() нижче, який перенаправить лічильник.
        const segmentWireBytes = meter ? meter.take() : (segmentStats.trafficBytes ?? null)

        // trafficBytes/externalIp — від parser.js (searchCompetitors()
        // onProxyFailover-виклик), не локальні сегментні лічильники search.js
        // (candidatesFound/captchaCount/itemsCount) — обидва набори належать
        // до ЦЬОГО Ж сегмента, просто рахуються різними модулями.
        printSegmentSummary({
            proxyName: currentProxyName,
            externalIp: segmentStats.externalIp,
            captchaCount: segmentCaptchaCount,
            candidatesFound: segmentCandidatesFound,
            trafficBytes: segmentWireBytes,
            browserBytes: segmentStats.trafficBytes ?? null,
        })

        try {
            const { data } = await axios.post(`${API_URL}/api/parser/replace-proxy`, {
                proxy_run_id: proxyRunId,
                excluded_proxy_ids: triedProxyIds,
                candidates_found: segmentCandidatesFound,
                captcha_count: segmentCaptchaCount,
                items_total: segmentItemsCount,
                external_ip: segmentStats.externalIp ?? null,
                traffic_bytes: segmentWireBytes,
                last_error: reason,
            }, {
                headers: { Authorization: `Bearer ${token}` },
                httpsAgent: new https.Agent({ rejectUnauthorized: false }),
            })

            segmentCandidatesFound = 0
            segmentCaptchaCount = 0
            segmentItemsCount = 0
            segmentStartedAt = Date.now()

            if (data.proxy) {
                proxyRunId = data.proxy_run_id
                currentProxyId = data.proxy.id ?? null
                currentProxyName = data.proxy.name ?? null

                if (data.proxy.server) {
                    console.log(`🔁 Перемкнено на проксі: ${data.proxy.server}`)

                    return buildProxyConfig(data.proxy)
                }

                console.log(`🔁 Перемкнено на сервер: ${currentProxyName || '—'}`)

                return null
            }

            console.warn('⚠️ Активних проксі більше немає — продовжуємо без проксі')
            proxyRunId = null
            currentProxyId = null
            currentProxyName = null

            return null
        } catch (e) {
            console.error('💥 Не вдалось замінити проксі, продовжуємо без проксі:', e?.message || e)
            proxyRunId = null
            currentProxyId = null
            currentProxyName = null

            return null
        }
    }

    // Оновлення sticky-сесії ВСЕРЕДИНІ того самого проксі (App\Http\
    // Controllers\Api\ParserController::rotateSession()) — на КОЖНУ
    // CAPTCHA (parser.js викликає це набагато частіше, ніж
    // onProxyFailover, тож без throttle тут: якщо проксі не sticky_session,
    // сервер просто відповідає rotated=false, жодного relaunch). НЕ чіпає
    // proxyRunId/segmentCandidatesFound/segmentCaptchaCount — той самий
    // ProxyRun-сегмент, лише інша реальна IP.
    const onSessionRotate = async (reason) => {
        if (!proxyRunId) return null

        try {
            const { data } = await axios.post(`${API_URL}/api/parser/rotate-session`, {
                proxy_run_id: proxyRunId,
                reason,
            }, {
                headers: { Authorization: `Bearer ${token}` },
                httpsAgent: new https.Agent({ rejectUnauthorized: false }),
            })

            if (data.rotated && data.proxy) {
                console.log(`🔄 Sticky-сесію проксі #${currentProxyId} (${currentProxyName}) оновлено (${reason})`)

                return buildProxyConfig(data.proxy)
            }

            return null
        } catch (e) {
            console.error('💥 Не вдалось оновити сесію проксі:', e?.message || e)

            return null
        }
    }

    // {trafficBytes, externalIp} ОСТАННЬОГО сегмента — від searchCompetitors()
    // (parser.js), не заповнюється, якщо сам виклик впав винятком.
    let lastSegmentStats = { trafficBytes: null, externalIp: null }

    try {
        lastSegmentStats = await searchCompetitors(
            items,
            marketplaceKey,
            async (r) => {
                await postResults(r.product_id, r.results, r.status, r.status_detail, r.query_log)
                foundTotal += r.results.length
                segmentCandidatesFound += r.results.length
                segmentItemsCount++
                if (r.status === 'captcha') segmentCaptchaCount++
                console.log(`📤 Товар #${r.product_id}: знайдено кандидатів ${r.results.length}`)
            },
            onProgressTick,
            sendAlert,
            blockedShops,
            rejectedProducts,
            proxyConfig,
            onProxyFailover,
            onSessionRotate,
            judge,
        )
        console.log(`✅ Пошук конкурентів завершено: ${items.length} товар(ів) оброблено`)
    } catch (error) {
        console.error('💥 Помилка при пошуку конкурентів:', error.message)
        fatalError = error?.message || String(error)
    } finally {
        // Підсумок ОСТАННЬОГО сегмента — лише якщо прогін дійсно ЗАРАЗ на
        // проксі (proxyRunId truthy): якщо proxy не використовувався взагалі
        // або останній failover звів до "без проксі", друкувати підсумок
        // проксі нема сенсу (немає що підсумовувати).
        // Трафік — з лічильника на виході з сервера; браузерна цифра
        // (lastSegmentStats) лишається запасною на випадок, коли лічильник
        // не піднявся.
        const finalWireBytes = meter && proxyConfig ? meter.bytes() : lastSegmentStats.trafficBytes

        if (proxyRunId) {
            printSegmentSummary({
                proxyName: currentProxyName,
                externalIp: lastSegmentStats.externalIp,
                captchaCount: segmentCaptchaCount,
                candidatesFound: segmentCandidatesFound,
                trafficBytes: finalWireBytes,
                browserBytes: lastSegmentStats.trafficBytes ?? null,
            })
        }

        // isFinal=true — ЄДИНЕ місце, звідки шлеться цей прапорець (див. коментар
        // у reportProgress вище). segment* — статистика ЛИШЕ поточного (можливо
        // вже іншого після failover) проксі-сегмента, не всього прогону.
        // Оброблено — справжнє число, а не весь список: якщо прогін упав,
        // панель має показати, де саме він зупинився.
        await reportProgress(
            fatalError ? processedSoFar : items.length, items.length, null, true, foundTotal,
            segmentCaptchaCount, segmentCandidatesFound, segmentItemsCount,
            lastSegmentStats.externalIp, finalWireBytes,
        )

        if (meter) meter.close()
    }
}

const marketplaceKey = process.argv[2]
const itemsBase64 = process.argv[3]
const proxyBase64 = process.argv[4]

if (!marketplaceKey || !itemsBase64) {
    console.error('Використання: node search.js <marketplace> <base64 JSON [{product_id,query,maxPrice}]> [base64 proxy config]')
    process.exit(1)
}

// Жорсткий ліміт часу — той самий принцип, що run.js (MAX_RUNTIME_MS).
//
// PARSER_SEARCH_MAX_MINUTES=0 — без стелі (24.09, рішення власника: «ліміти по часу
// на пошук конкурентів прибрати»). Стеля 420 хв вбила прогін #3552 21.09 на
// 1 836 товарі з 5 097 — довгий пошук по тисячах товарів тепер звична справа.
// Завислий процес без сигналів і далі ловить parser:watchdog на боці Laravel.
const searchMaxMinutes = parseInt(process.env.PARSER_SEARCH_MAX_MINUTES, 10)
const MAX_RUNTIME_MS = (Number.isNaN(searchMaxMinutes) ? 30 : searchMaxMinutes) * 60 * 1000
const watchdog = MAX_RUNTIME_MS > 0
    ? setTimeout(() => {
        console.error(`⏱ Watchdog: пошук конкурентів перевищив ${MAX_RUNTIME_MS / 60000} хв — примусовий вихід`)
        process.exit(1)
    }, MAX_RUNTIME_MS)
    : null

run(marketplaceKey, itemsBase64, proxyBase64)
    .catch((e) => console.error('💥 Необроблена помилка пошуку:', e?.message || e))
    .finally(() => {
        clearTimeout(watchdog)
        process.exit(0)
    })
