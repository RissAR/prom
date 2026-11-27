// ЗБИРАЧ — читач карток на окремому сервері (завдання власника 26.11.2026).
//
// Робить лише одне: бере у основного сервера пачку посилань (POST /api/parser/lease), відкриває
// сторінки тим самим рушієм, що й інші читачі (modules/parserHttp.js), і віддає результати
// (POST /api/parser/results). Жодної бази, жодних пріоритетів, жодного розкладу тут немає — усе
// це лишається на основному сервері.
//
// Чим відрізняється від worker.js (його не чіпаємо — ним працюють старі сервери):
//
//  1. ПРОЧИТАНЕ НЕ ГУБИТЬСЯ. Кожну прочитану порцію збирач спершу кладе у файл на диску
//     (modules/spool.js), і лише потім відправляє. Файл видаляється після відповіді «прийнято».
//     Основний сервер недоступний або відповів 500 — збирач повторює ту саму відправку з тим самим
//     номером пачки (batch_id) і НЕ бере нових посилань, доки не віддасть старі. Ті самі сторінки
//     вдруге не читаються.
//  2. ПОВНА ЗУПИНКА. Перша ж відповідь 429 чи капча, або масові таймаути в одній порції — збирач
//     перестає читати, каже серверу причину (heartbeat stop_reason) і чекає, доки його ввімкне людина.
//     Паузи «5/15/30 хвилин і далі» тут немає. Повторної спроби на ту саму сторінку теж немає.
//  3. МЕЖА ШВИДКОСТІ. Читає порціями і між порціями чекає стільки, щоб не перевищити межу
//     сторінок за хвилину, яку дав сервер (settings.rate_per_min).
//  4. ДОЗВОЛЕНІ АДРЕСИ. Збирач відкриває сторінки лише з вузлів, перелічених у COLLECTOR_ALLOWED_HOSTS.
//     Перелік порожній — не відкриває нічого. Поки власник не дозволив, prom.ua в переліку немає.
//  5. Сертифікат основного сервера перевіряється (у worker.js перевірку вимкнено).
//
// Налаштування з .env (PARSER_ENV_FILE або ../.env): PARSER_API_URL, PARSER_TOKEN, PARSER_WORKER_NAME,
// COLLECTOR_ALLOWED_HOSTS (через кому), COLLECTOR_SPOOL_DIR (типово ../spool).

import path from 'path'
import os from 'os'
import https from 'https'
import { fileURLToPath } from 'url'
import dotenv from 'dotenv'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
dotenv.config({ path: process.env.PARSER_ENV_FILE || path.resolve(__dirname, '../.env') })
// Рушій не має ні ставити власні паузи, ні обривати порцію винятком: зупинку вирішує збирач.
process.env.PARSER_STOP_ON_CAPTCHA = '0'
process.env.PARSER_CAPTCHA_PAUSE_STEPS_MIN = '0'

const { default: axios } = await import('./modules/apiClient.js')
const { MARKETPLACES } = await import('./modules/marketplaces/marketplaces.js')
const { parserHttp } = await import('./modules/parserHttp.js')
const spool = await import('./modules/spool.js')

const API_URL = (process.env.PARSER_API_URL || '').replace(/\/+$/, '')
const TOKEN = process.env.PARSER_TOKEN
const NAME = process.env.PARSER_WORKER_NAME || os.hostname()
const MARKETPLACE_KEY = process.env.PARSER_WORKER_MARKETPLACE || 'prom'
const SPOOL_DIR = process.env.COLLECTOR_SPOOL_DIR || path.resolve(__dirname, '../spool')
const ALLOWED_HOSTS = (process.env.COLLECTOR_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)
// 0 — працювати без кінця; N — вийти після N порожніх відповідей поспіль (тести).
const MAX_IDLE_ROUNDS = parseInt(process.env.COLLECTOR_MAX_IDLE_ROUNDS, 10) || 0
// Таймаутів у порції стільки або більше (і не менше за частку) — це вже не випадковість, а відмова.
const TIMEOUT_STOP_MIN = parseInt(process.env.COLLECTOR_TIMEOUT_STOP_MIN, 10) || 3
const TIMEOUT_STOP_SHARE = parseFloat(process.env.COLLECTOR_TIMEOUT_STOP_SHARE) || 0.4
const WINDOW = parseInt(process.env.COLLECTOR_STOP_WINDOW, 10) || 20
const RESULT_RETRY_MS = process.env.COLLECTOR_RESULT_RETRY_MS !== undefined ? parseInt(process.env.COLLECTOR_RESULT_RETRY_MS, 10) : 30000
// Пачку, яку сервер стільки разів відкинув як неправильну (4xx), відкладаємо вбік, щоб не стояти вічно.
const PARK_AFTER = parseInt(process.env.COLLECTOR_PARK_AFTER, 10) || 5
// ОБЕРЕЖНИЙ РЕЖИМ (власник, 26.11.2026 — перше справжнє читання з нової адреси).
// Скільки з'єднань одночасно дозволено щонайбільше, хоч би що сказав сервер. Типово 1.
const MAX_CONCURRENCY = Math.max(1, parseInt(process.env.COLLECTOR_MAX_CONCURRENCY, 10) || 1)
// Випадкова пауза між сторінками, мс (від і до). 0 — без власної паузи, лише межа сервера.
const PAUSE_MIN_MS = Math.max(0, parseInt(process.env.COLLECTOR_PAUSE_MIN_MS, 10) || 0)
const PAUSE_MAX_MS = Math.max(PAUSE_MIN_MS, parseInt(process.env.COLLECTOR_PAUSE_MAX_MS, 10) || 0)
// 1 — зупинятись на БУДЬ-ЯКІЙ відповіді, крім «прочитано», «товару немає» і «ціни немає».
const STRICT = process.env.COLLECTOR_STRICT === '1'
// Скільки сторінок щонайбільше відкрити за один запуск (0 — без межі).
const MAX_PAGES = Math.max(0, parseInt(process.env.COLLECTOR_MAX_PAGES, 10) || 0)
const API_RETRY_SLEEP_MS = process.env.COLLECTOR_API_RETRY_MS !== undefined ? parseInt(process.env.COLLECTOR_API_RETRY_MS, 10) : 30000

if (!API_URL || !TOKEN) {
    console.error('❌ У .env збирача потрібні PARSER_API_URL і PARSER_TOKEN.')
    process.exit(1)
}
if (!MARKETPLACES[MARKETPLACE_KEY]) {
    console.error(`❌ Невідомий маркетплейс: ${MARKETPLACE_KEY}`)
    process.exit(1)
}
const MARKETPLACE_ID = MARKETPLACES[MARKETPLACE_KEY].id

const httpOptions = {
    headers: { Authorization: `Bearer ${TOKEN}` },
    // Сертифікат основного сервера перевіряємо завжди; вимкнути можна лише явно (тести на http).
    httpsAgent: new https.Agent({ rejectUnauthorized: process.env.COLLECTOR_TLS_INSECURE !== '1' }),
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const now = () => new Date().toISOString().slice(11, 19)

let stopping = false
for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
        console.log(`${now()} ⏹ ${sig}: дочитую поточну порцію й виходжу`)
        stopping = true
    })
}

/** Чи можна відкривати цю адресу: вузол має бути в переліку дозволених (сам вузол або його піддомен). */
export function hostAllowed(url, allowed = ALLOWED_HOSTS) {
    let host
    try {
        host = new URL(url).hostname.toLowerCase()
    } catch {
        return false
    }
    return allowed.some((a) => host === a || host.endsWith('.' + a))
}

// Останні сторінки (true — без відповіді): вікно тягнеться через порції й пачки, тому «масові таймаути»
// ловляться й тоді, коли збирач читає по одній-дві сторінки за раз.
const recent = []
// Не раніше цього часу можна починати наступну порцію — одна межа швидкості на весь процес.
let nextAllowedAt = 0

/**
 * Чи пора зупинятись після цієї порції; повертає причину словами або null.
 * 429 чи капча — одразу. Без відповіді (таймаут, обрив, 403) — коли таких серед останніх
 * WINDOW сторінок не менше TIMEOUT_STOP_MIN і не менше TIMEOUT_STOP_SHARE.
 */
export function stopReason(counts, sliceLength, storms = 0, window = recent) {
    if ((counts.http_429 || 0) > 0) return `Prom відповів 429 (забагато запитів): ${counts.http_429} з ${sliceLength} у порції`
    if ((counts.captcha || 0) > 0) return `Prom показав капчу: ${counts.captcha} з ${sliceLength} у порції`
    const bad = (counts.timeout || 0) + (counts.network_error || 0) + (counts.http_403 || 0)
    for (let i = 0; i < sliceLength; i++) window.push(i < bad)
    while (window.length > WINDOW) window.shift()
    const badRecent = window.filter(Boolean).length
    if (storms > 0 || (badRecent >= TIMEOUT_STOP_MIN && badRecent >= Math.ceil(window.length * TIMEOUT_STOP_SHARE))) {
        window.length = 0
        return `масові відмови: ${badRecent} з останніх сторінок не відповіли (таймаут, обрив або 403)`
    }
    return null
}

/** Відповіді, після яких обережний режим читає далі; усе інше — зупинка. */
const CALM = ['success', 'http_404', 'product_removed', 'no_price']

/** Обережний режим: причина зупинки, якщо в порції є будь-що, крім спокійних відповідей; інакше null. */
export function strictReason(counts) {
    const odd = Object.entries(counts || {}).filter(([k, n]) => !CALM.includes(k) && n > 0)
    return odd.length > 0 ? `обережний режим: відповідь не з очікуваних — ${odd.map(([k, n]) => `${k}: ${n}`).join(', ')}` : null
}

/** Випадкова пауза між сторінками, мс. */
export function pauseMs(min = PAUSE_MIN_MS, max = PAUSE_MAX_MS, rnd = Math.random) {
    return max <= 0 ? 0 : Math.round(min + (Math.max(max, min) - min) * rnd())
}

let pagesRead = 0

async function heartbeat(payload) {
    try {
        const { data } = await axios.post(`${API_URL}/api/parser/heartbeat`, { worker: NAME, pending: spool.count(SPOOL_DIR), parked: spool.parkedCount(SPOOL_DIR), ...payload }, httpOptions)
        return { ok: true, paused: !!data?.paused }
    } catch (e) {
        console.error(`${now()} ⚠️ heartbeat не дійшов: ${e?.response?.status || e?.code || e?.message}`)
        return { ok: false, paused: false }
    }
}

/**
 * Відправити все, що лежить у запасі. Повертає true, коли запас порожній.
 * Файл видаляється лише після відповіді 2xx; помилка зв'язку чи 5xx — лишається до наступної спроби.
 */
async function drain() {
    for (const file of spool.list(SPOOL_DIR)) {
        const batch = spool.read(SPOOL_DIR, file)
        if (batch === null) {
            spool.park(SPOOL_DIR, file)
            console.error(`${now()} ⚠️ файл запасу ${file} зіпсований — відкладено вбік`)
            continue
        }
        try {
            await axios.post(`${API_URL}/api/parser/results`, {
                marketplace_id: batch.marketplace_id, lease_token: batch.lease_token, batch_id: batch.batch_id,
                products: batch.products, errors: batch.errors,
            }, httpOptions)
            spool.remove(SPOOL_DIR, file)
            console.log(`${now()} 📤 передано пачку ${batch.batch_id}: товарів ${batch.products.length}, помилок ${batch.errors.length}`)
        } catch (e) {
            const status = e?.response?.status
            // 400 і 422 — сервер каже, що сама пачка неправильна; після кількох спроб відкладаємо вбік.
            // 401, 403, 404 (ключ, права, адреса) — це не про пачку: вона лежить і чекає, доки полагодять.
            if (status === 400 || status === 422) {
                const tries = spool.bump(SPOOL_DIR, file)
                console.error(`${now()} ⚠️ сервер відкинув пачку ${batch.batch_id} (${status}), спроба ${tries} з ${PARK_AFTER}`)
                if (tries >= PARK_AFTER) {
                    spool.park(SPOOL_DIR, file)
                    console.error(`${now()} 🅿️ пачку ${batch.batch_id} відкладено вбік (${SPOOL_DIR}/parked)`)
                    continue
                }
            } else {
                console.error(`${now()} ⚠️ пачка ${batch.batch_id} не передана (${status || e?.code || e?.message}) — лежить на диску, повторю`)
            }
            return false
        }
    }
    return true
}

async function readBatch(leaseToken, links, settings) {
    const concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, parseInt(settings.concurrency, 10) || 1))
    const rate = Math.max(0, parseInt(settings.rate_per_min, 10) || 0)
    let pauseAsked = false

    // Адреси поза переліком дозволених не відкриваємо взагалі — повертаємо помилкою.
    const allowed = []
    const refused = []
    for (const l of links) (hostAllowed(l.url) ? allowed : refused).push(l)
    if (refused.length > 0) {
        spool.save(SPOOL_DIR, { lease_token: leaseToken, marketplace_id: MARKETPLACE_ID, products: [], errors: refused.map((l) => ({
            url_id: l.id, url: l.url, error_type: 0, status: 'host_not_allowed', status_detail: 'вузол не в переліку дозволених збирачеві',
        })) })
        console.error(`${now()} 🚫 ${refused.length} посилань поза дозволеними вузлами — не відкривались`)
    }

    for (let i = 0; i < allowed.length && !stopping && !pauseAsked; i += concurrency) {
        if (MAX_PAGES > 0 && pagesRead >= MAX_PAGES) break
        const slice = allowed.slice(i, MAX_PAGES > 0 ? Math.min(i + concurrency, i + MAX_PAGES - pagesRead) : i + concurrency)
        // Межа швидкості — одна на весь процес: діє і між порціями, і між пачками.
        const waitMs = nextAllowedAt - Date.now()
        if (waitMs > 0) await sleep(waitMs)
        if (rate > 0) nextAllowedAt = Date.now() + (slice.length / rate) * 60000
        const res = await parserHttp(slice, MARKETPLACE_KEY, null, null, null, null, { lightMode: true, concurrency, retry: false })
        pagesRead += slice.length
        // Власна випадкова пауза рахується від кінця читання і не залежить від налаштувань сервера.
        nextAllowedAt = Math.max(nextAllowedAt, Date.now() + pauseMs())
        console.log(`${now()} 📄 ${slice.map((l) => l.url).join(' ')} → ${JSON.stringify(res.statusCounts || {})}`)
        // Спершу на диск, потім у мережу: прочитане не має залежати від того, чи доступний сервер.
        spool.save(SPOOL_DIR, { lease_token: leaseToken, marketplace_id: MARKETPLACE_ID, products: res.products, errors: res.errors })
        const counts = res.statusCounts || {}
        const why = stopReason(counts, slice.length, res.storms || 0) || (STRICT ? strictReason(counts) : null)
        await drain()
        if (why) {
            spool.setStop(SPOOL_DIR, why)
            console.error(`${now()} 🛑 зупиняюсь: ${why}`)
            await heartbeat({ processed: slice.length, ok: res.products.length, failed: res.errors.length, captcha: 0 })
            return { stopped: why }
        }
        const hb = await heartbeat({ processed: slice.length, ok: res.products.length, failed: res.errors.length, captcha: 0, current_item: slice[slice.length - 1]?.url || null })
        if (hb.paused) pauseAsked = true
    }
    return { stopped: null, paused: pauseAsked }
}

async function main() {
    console.log(`${now()} 🚚 Збирач «${NAME}» → ${API_URL}; дозволені вузли: ${ALLOWED_HOSTS.join(', ') || 'жодного'}; запас: ${SPOOL_DIR}; з'єднань до ${MAX_CONCURRENCY}; пауза ${PAUSE_MIN_MS}–${PAUSE_MAX_MS} мс; обережний режим: ${STRICT ? 'так' : 'ні'}; межа запуску: ${MAX_PAGES || '—'}`)
    spool.init(SPOOL_DIR)
    let idleRounds = 0

    while (!stopping) {
        if (MAX_PAGES > 0 && pagesRead >= MAX_PAGES && spool.count(SPOOL_DIR) === 0 && !spool.getStop(SPOOL_DIR)) {
            console.log(`${now()} 🏁 відкрито ${pagesRead} сторінок — межа цього запуску, виходжу`)
            break
        }
        // 1. Спершу віддати все прочитане. Доки запас не порожній — нових посилань не беремо.
        if (!(await drain())) {
            await heartbeat({ processed: 0, current_item: 'чекаю, доки основний сервер прийме прочитане' })
            await sleep(RESULT_RETRY_MS)
            continue
        }
        // 2. Збирач зупинився сам — сказати серверу причину; доки не сказав, не читати.
        const why = spool.getStop(SPOOL_DIR)
        if (why) {
            const hb = await heartbeat({ processed: 0, stop_reason: why })
            if (!hb.ok) {
                await sleep(API_RETRY_SLEEP_MS)
                continue
            }
            spool.clearStop(SPOOL_DIR)
        }
        // 3. Узяти пачку.
        let got
        try {
            const { data } = await axios.post(`${API_URL}/api/parser/lease`, { worker: NAME, marketplace_id: MARKETPLACE_ID }, httpOptions)
            got = data || {}
        } catch (e) {
            console.error(`${now()} ⚠️ сервер не дав пачку (${e?.response?.status || e?.code || e?.message}); спробую через ${API_RETRY_SLEEP_MS / 1000} с`)
            await sleep(API_RETRY_SLEEP_MS)
            continue
        }
        const settings = got.settings || {}
        const links = Array.isArray(got.links) ? got.links : []
        const idleMs = Math.max(1, parseInt(settings.idle_seconds, 10) || 60) * 1000
        if (settings.paused || links.length === 0 || !got.lease_token) {
            idleRounds++
            console.log(`${now()} ${settings.paused ? '⏸ збирач на паузі' : '💤 завдань немає'} — чекаю ${idleMs / 1000} с`)
            if (MAX_IDLE_ROUNDS > 0 && idleRounds >= MAX_IDLE_ROUNDS) break
            await sleep(idleMs)
            continue
        }
        idleRounds = 0
        console.log(`${now()} 📦 пачка: ${links.length} посилань, з'єднань ${settings.concurrency}, межа ${settings.rate_per_min || '—'} стор./хв`)
        try {
            const out = await readBatch(got.lease_token, links, settings)
            if (out.paused) console.log(`${now()} ⏸ сервер попросив зупинитись — наступна пачка не береться`)
        } catch (e) {
            // Рушій упав посеред порції: уже прочитане лежить у запасі й буде передане; решта повернеться в чергу сама.
            console.error(`${now()} 💥 порція не дочитана: ${e?.message || e}`)
            await sleep(API_RETRY_SLEEP_MS)
        }
    }
    console.log(`${now()} 👋 збирач «${NAME}» зупинився; у запасі лишилось пачок: ${spool.count(SPOOL_DIR)}`)
}

if (process.env.COLLECTOR_NO_MAIN !== '1') {
    main()
        .catch((e) => {
            console.error(`${now()} 💥 необроблена помилка збирача: ${e?.message || e}`)
            process.exitCode = 1
        })
        .finally(() => process.exit())
}
