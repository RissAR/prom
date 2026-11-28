// Робітник черги читання цін. Отримує оренду через API і зберігає кожну порцію окремо.
// Пауза між порціями діє і між орендами. При обмеженні решта оренди повертається за строком дії.
import path from 'path'
import os from 'os'
import { mkdirSync } from 'node:fs'
import https from 'https'
import { fileURLToPath } from 'url'
import dotenv from 'dotenv'
import * as spool from './modules/spool.js'
import { STATUS } from './modules/classify.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
// Другий і наступні робітники на тому самому сервері (окрема адреса) мають свій файл налаштувань:
// PARSER_ENV_FILE=/opt/cinomat-parser/.env.2 pm2 start worker.js --name parser-worker-2
const ENV_FILE = process.env.PARSER_ENV_FILE || path.resolve(__dirname, '../.env')
dotenv.config({ path: ENV_FILE })
process.env.PARSER_STOP_ON_CAPTCHA = '0'

const { default: axios } = await import('./modules/apiClient.js')
const { MARKETPLACES } = await import('./modules/marketplaces/marketplaces.js')
const { parserHttp } = await import('./modules/parserHttp.js')
const { DEFAULT_HEADERS, closeTlsTransport, parseProxyConfig, captureExternalIp, fetchServerIp } = await import('./modules/httpClient.js')

const API_URL = (process.env.PARSER_API_URL || process.env.APP_URL || '').replace(/\/+$/, '')
const TOKEN = process.env.PARSER_TOKEN
const NAME = process.env.PARSER_WORKER_NAME || os.hostname()
const MARKETPLACE_KEY = process.env.PARSER_WORKER_MARKETPLACE || 'prom'
// 0 — працювати без кінця; N — вийти після N порожніх відповідей поспіль (тести, разові запуски).
const MAX_IDLE_ROUNDS = parseInt(process.env.PARSER_WORKER_MAX_IDLE_ROUNDS, 10) || 0
const HEARTBEAT_EVERY_MS = 30000
const API_RETRY_SLEEP_MS = 30000
const PARK_AFTER = 5
const MAX_CONCURRENCY = positiveInteger(process.env.PARSER_WORKER_MAX_CONCURRENCY, 10)
const maxRedirectsSetting = Number(process.env.PARSER_WORKER_MAX_REDIRECTS ?? 2)
const MAX_REDIRECTS = Number.isSafeInteger(maxRedirectsSetting) && maxRedirectsSetting >= 0 ? maxRedirectsSetting : 2
const batchPauseSetting = Number(process.env.PARSER_WORKER_BATCH_PAUSE_MS ?? 1400)
const BATCH_PAUSE_MS = Number.isSafeInteger(batchPauseSetting) && batchPauseSetting >= 0 ? batchPauseSetting : 1400
const COOLDOWN_MS = positiveInteger(process.env.PARSER_WORKER_COOLDOWN_MS, 300000)
const ROTATING_429_THRESHOLD = positiveInteger(process.env.PARSER_ROTATING_429_THRESHOLD, 5)
const ROTATING_503_THRESHOLD = positiveInteger(process.env.PARSER_ROTATING_503_THRESHOLD, 5)
const STATE_DIR = process.env.PARSER_WORKER_STATE_DIR
    || path.resolve(path.dirname(ENV_FILE), '.worker-state', `worker-${encodeURIComponent(NAME)}`)
const CARD_HEADERS = {
    ...DEFAULT_HEADERS,
    ...(process.env.PARSER_WORKER_USER_AGENT ? { 'User-Agent': process.env.PARSER_WORKER_USER_AGENT } : {}),
}
const PROXY_CONFIG = process.env.PARSER_PROXY_SERVER
    ? {
        server: process.env.PARSER_PROXY_SERVER,
        username: process.env.PARSER_PROXY_USERNAME || null,
        password: process.env.PARSER_PROXY_PASSWORD || null,
    }
    : null
const PROXY_ROTATING = process.env.PARSER_PROXY_ROTATING === '1'
const IP_CHECK_INTERVAL_MS = 10 * 60 * 1000

function positiveInteger(value, fallback) {
    const number = Number(value)
    return Number.isSafeInteger(number) && number > 0 ? number : fallback
}

if (!API_URL || !TOKEN) {
    console.error('❌ У .env робітника потрібні PARSER_API_URL і PARSER_TOKEN (видає parser:worker-token на сервері).')
    process.exit(1)
}
if (!MARKETPLACES[MARKETPLACE_KEY]) {
    console.error(`❌ Невідомий маркетплейс: ${MARKETPLACE_KEY}`)
    process.exit(1)
}
const MARKETPLACE_ID = MARKETPLACES[MARKETPLACE_KEY].id

const httpOptions = {
    headers: { Authorization: `Bearer ${TOKEN}` },
    httpsAgent: new https.Agent({ rejectUnauthorized: false }),
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const now = () => new Date().toISOString().slice(11, 19)

let stopping = false
let nextBatchAt = 0
for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
        console.log(`${now()} ⏹ ${sig}: дочитую поточну порцію й виходжу`)
        stopping = true
    })
}

async function lease() {
    const { data } = await axios.post(`${API_URL}/api/parser/lease`, { worker: NAME, marketplace_id: MARKETPLACE_ID }, httpOptions)
    return data || {}
}

async function heartbeat(payload) {
    try {
        const { data } = await axios.post(`${API_URL}/api/parser/heartbeat`, { worker: NAME, ...payload }, httpOptions)
        return !!data?.paused
    } catch (e) {
        console.error(`${now()} ⚠️ heartbeat не дійшов: ${e?.message || e}`)
        return false
    }
}

async function drainResults() {
    for (const file of spool.list(STATE_DIR)) {
        const batch = spool.read(STATE_DIR, file)
        if (!batch) {
            spool.park(STATE_DIR, file)
            console.error(`${now()} ⚠️ пошкоджений запис відкладено: ${file}`)
            continue
        }

        const { marketplace_id, lease_token, batch_id, products, errors } = batch
        try {
            await axios.post(
                `${API_URL}/api/parser/results`,
                { marketplace_id, lease_token, batch_id, products, errors },
                httpOptions,
            )
        } catch (error) {
            const status = error?.response?.status
            console.error(`${now()} ⚠️ API не прийняв результати ${batch_id}: ${status || error.code || error.message}`)
            if ((status === 400 || status === 422) && spool.bump(STATE_DIR, file) >= PARK_AFTER) {
                spool.park(STATE_DIR, file)
                console.error(`${now()} ⚠️ результати відкладено: ${file}`)
                continue
            }
            return false
        }

        spool.remove(STATE_DIR, file)
        nextBatchAt = Date.now() + BATCH_PAUSE_MS
        console.log(`${now()} 📤 віддано: товарів ${products.length}, помилок ${errors.length}`)
    }
    return true
}

function getPause(result, sliceLength, isRotating = false) {
    const counts = result.statusCounts
    if (counts[STATUS.CAPTCHA] || counts[STATUS.HTTP_403]) {
        return { reason: counts[STATUS.CAPTCHA] ? 'CAPTCHA' : 'HTTP 403', resumeAt: null }
    }

    const count429 = counts[STATUS.HTTP_429] || 0
    const tooMany429 = isRotating ? count429 >= ROTATING_429_THRESHOLD : count429 > 0
    const networkFailures = (counts[STATUS.TIMEOUT] || 0) + (counts[STATUS.NETWORK_ERROR] || 0)
    if (tooMany429 || result.retryAfterMs > 0 || result.storms || networkFailures === sliceLength) {
        const reason = tooMany429 ? 'HTTP 429'
            : result.retryAfterMs > 0 ? 'HTTP 503 Retry-After' : 'мережеві відмови'
        const resumeAt = Math.min(8640000000000000, Date.now() + Math.max(COOLDOWN_MS, result.retryAfterMs))
        return { reason, resumeAt }
    }

    return null
}

async function readBatch(leaseToken, links, concurrency) {
    const counts = {}
    let paused = false

    if (BATCH_PAUSE_MS === 0 && PROXY_ROTATING) {
        let sentCount = 0
        const urlById = new Map(links.map((item) => [item.id, item.url]))
        const logFailedItems = (errors) => {
            if (!Array.isArray(errors) || errors.length === 0) return
            const limit = Math.min(errors.length, 25)
            for (let i = 0; i < limit; i++) {
                const err = errors[i]
                const url = urlById.get(err.url_id) || `url_id=${err.url_id}`
                const detail = err.status_detail ? ` (${err.status_detail})` : ''
                console.log(`${now()} ⚠️ ${err.status || 'error'}: ${url}${detail}`)
            }
            if (errors.length > limit) {
                console.log(`${now()} ⚠️ ... ще ${errors.length - limit} помилок у цій порції`)
            }
        }
        const onBatch = async (batch) => {
            logFailedItems(batch.errors)
            spool.save(STATE_DIR, {
                lease_token: leaseToken,
                marketplace_id: MARKETPLACE_ID,
                products: batch.products,
                errors: batch.errors,
            })
            await drainResults()
            const batchSize = batch.products.length + batch.errors.length
            sentCount += batchSize
            const hbPaused = await heartbeat({
                processed: batchSize,
                captcha: 0,
                current_item: batch.products.at(-1)?.name ?? null,
            })
            if (hbPaused) paused = true
        }

        const result = await parserHttp(links, MARKETPLACE_KEY, onBatch, null, null, PROXY_CONFIG, {
            lightMode: true,
            concurrency,
            slidingWindow: true,
            flushSize: Math.min(50, concurrency),
            retry: true,
            retryOn429: true,
            rotating429Threshold: ROTATING_429_THRESHOLD,
            rotating503Threshold: ROTATING_503_THRESHOLD,
            maxRedirects: MAX_REDIRECTS,
            headers: CARD_HEADERS,
            deferBlocking: true,
            rotating: true,
            skipIpCheck: true,
        })

        for (const [status, count] of Object.entries(result.statusCounts)) {
            counts[status] = (counts[status] || 0) + count
        }

        const pause = getPause(result, links.length, true)
        if (pause) {
            spool.setStop(STATE_DIR, pause.reason, pause.resumeAt)
            const when = pause.resumeAt === null ? 'до ручного відновлення' : `до ${new Date(pause.resumeAt).toISOString()}`
            console.error(`${now()} 🛑 ${pause.reason}: читання призупинено ${when}`)
        }

        if (result.products.length > 0 || result.errors.length > 0) {
            logFailedItems(result.errors)
            spool.save(STATE_DIR, {
                lease_token: leaseToken,
                marketplace_id: MARKETPLACE_ID,
                products: result.products,
                errors: result.errors,
            })
            await drainResults()
        }

        const remainingProcessed = Math.max(0, links.length - sentCount)
        const count429 = result.statusCounts[STATUS.HTTP_429] || 0
        const reported429 = count429 >= ROTATING_429_THRESHOLD ? count429 : 0
        const captcha = (result.statusCounts[STATUS.CAPTCHA] || 0) + reported429
        if (remainingProcessed > 0 || captcha > 0 || pause) {
            const hbPaused = await heartbeat({
                processed: remainingProcessed,
                captcha,
                current_item: pause?.reason ?? links.at(-1)?.url ?? null,
            })
            if (hbPaused) paused = true
        }
        return { paused, counts }
    }

    for (let i = 0; i < links.length && !stopping; i += concurrency) {
        const waitMs = nextBatchAt - Date.now()
        if (waitMs > 0) await sleep(waitMs)
        if (stopping) break

        const slice = links.slice(i, i + concurrency)
        const result = await parserHttp(slice, MARKETPLACE_KEY, null, null, null, PROXY_CONFIG, {
            lightMode: true,
            concurrency,
            retry: PROXY_ROTATING,
            maxRedirects: MAX_REDIRECTS,
            headers: CARD_HEADERS,
            deferBlocking: true,
            rotating: PROXY_ROTATING,
            skipIpCheck: true,
        })
        for (const [status, count] of Object.entries(result.statusCounts)) {
            counts[status] = (counts[status] || 0) + count
        }

        const pause = getPause(result, slice.length)
        if (pause) {
            spool.setStop(STATE_DIR, pause.reason, pause.resumeAt)
            const when = pause.resumeAt === null ? 'до ручного відновлення' : `до ${new Date(pause.resumeAt).toISOString()}`
            console.error(`${now()} 🛑 ${pause.reason}: читання призупинено ${when}`)
        }

        spool.save(STATE_DIR, {
            lease_token: leaseToken, marketplace_id: MARKETPLACE_ID, products: result.products, errors: result.errors,
        })
        const sent = await drainResults()
        const captcha = (result.statusCounts[STATUS.CAPTCHA] || 0) + (result.statusCounts[STATUS.HTTP_429] || 0) + result.storms
        paused = await heartbeat({
            processed: slice.length,
            captcha,
            current_item: pause?.reason ?? slice.at(-1)?.url ?? null,
        })
        if (!sent || paused || pause) break
    }
    return { paused, counts }
}

async function main() {
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
    spool.init(STATE_DIR)
    console.log(
        `${now()} 🚚 Робітник «${NAME}» → ${API_URL}, ${MARKETPLACE_KEY}, до ${MAX_CONCURRENCY} з'єднань, пауза ${BATCH_PAUSE_MS} мс`
        + (PROXY_CONFIG ? `, проксі ${PROXY_CONFIG.server}${PROXY_ROTATING ? ' (rotating)' : ''}` : ''),
    )
    const parsedProxy = parseProxyConfig(PROXY_CONFIG)
    let serverIp = null
    let lastIpCheckAt = 0
    const verifyWorkerProxyIp = async () => {
        if (!parsedProxy) return
        if (!serverIp) serverIp = await fetchServerIp()
        let extIp = null
        for (let attempt = 1; attempt <= 3; attempt++) {
            extIp = await captureExternalIp(parsedProxy, null)
            if (extIp) {
                if (serverIp && extIp === serverIp) {
                    throw new Error(
                        `Робітник зупинено: проксі повернув прямий IP сервера (${extIp}).`,
                    )
                }
                break
            }
        }
        if (!extIp || !serverIp) {
            throw new Error(
                `Робітник зупинено: проксі не активний або не вдалось перевірити IP (${extIp || 'невідомо'} vs ${serverIp || 'невідомо'}).`,
            )
        }
        lastIpCheckAt = Date.now()
    }
    const waitForWorkerProxyIp = async () => {
        if (!parsedProxy) return true
        const backoffStepsMs = [15000, 30000, 60000, 120000, 300000]
        let failCount = 0
        while (!stopping) {
            try {
                await verifyWorkerProxyIp()
                if (failCount > 0) console.log(`${now()} ✅ проксі відновився, продовжую роботу`)
                return true
            } catch (e) {
                const waitMs = backoffStepsMs[Math.min(failCount, backoffStepsMs.length - 1)]
                failCount++
                console.error(`${now()} ⚠️ ${e?.message || e} — чекаю ${Math.round(waitMs / 1000)} с перед повторною перевіркою`)
                await sleep(waitMs)
            }
        }
        return false
    }
    if (parsedProxy) {
        if (!await waitForWorkerProxyIp()) return
    }
    let idleRounds = 0

    while (!stopping) {
        if (parsedProxy && Date.now() - lastIpCheckAt >= IP_CHECK_INTERVAL_MS) {
            if (!await waitForWorkerProxyIp()) break
        }
        if (!await drainResults()) {
            await sleep(API_RETRY_SLEEP_MS)
            continue
        }
        const hold = spool.readStop(STATE_DIR)
        if (hold?.resumeAt === null || (hold && hold.resumeAt > Date.now())) {
            const manual = hold.resumeAt === null
            if (manual) {
                idleRounds++
                console.log(`${now()} ⏸ робітник на паузі: ${hold.reason}; файл ${path.join(STATE_DIR, 'stop.json')}`)
                await heartbeat({ processed: 0, captcha: 0, current_item: hold.reason })
                if (MAX_IDLE_ROUNDS > 0 && idleRounds >= MAX_IDLE_ROUNDS) break
            } else {
                await heartbeat({ processed: 0, captcha: 0, current_item: `${hold.reason}: пауза` })
            }
            const wait = manual ? HEARTBEAT_EVERY_MS : Math.min(HEARTBEAT_EVERY_MS, hold.resumeAt - Date.now())
            if (!stopping && wait > 0) await sleep(wait)
            continue
        }
        if (hold) {
            spool.clearStop(STATE_DIR)
            console.log(`${now()} ▶ паузу завершено, запитую нову оренду`)
        }

        let got
        try {
            got = await lease()
        } catch (e) {
            console.error(`${now()} ⚠️ сервер не дав пачку (${e?.response?.status || e?.code || e?.message}); спробую через ${API_RETRY_SLEEP_MS / 1000} с`)
            await sleep(API_RETRY_SLEEP_MS)
            continue
        }
        const settings = got.settings || {}
        const links = Array.isArray(got.links) ? got.links : []
        const idleMs = Math.max(5, parseInt(settings.idle_seconds, 10) || 60) * 1000

        if (settings.paused || links.length === 0 || !got.lease_token) {
            idleRounds++
            console.log(`${now()} ${settings.paused ? '⏸ робітник на паузі' : '💤 черга порожня'} — чекаю ${idleMs / 1000} с`)
            if (MAX_IDLE_ROUNDS > 0 && idleRounds >= MAX_IDLE_ROUNDS) break
            await sleep(idleMs)
            continue
        }
        idleRounds = 0

        const concurrency = Math.min(MAX_CONCURRENCY, positiveInteger(settings.concurrency, MAX_CONCURRENCY))
        console.log(`${now()} 📦 пачка: ${links.length} посилань, з'єднань ${concurrency}`)
        const started = Date.now()
        try {
            const { paused, counts } = await readBatch(got.lease_token, links, concurrency)
            const sec = Math.round((Date.now() - started) / 1000)
            console.log(`${now()} 📊 оброблено за ${sec} с: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ')}`)
            if (paused) console.log(`${now()} ⏸ сервер призупинив читання; решта оренди не відкривалась`)
        } catch (e) {
            // Результати не дійшли або рушій упав: оренда протухне на сервері, посилання повернуться в чергу.
            console.error(`${now()} 💥 пачка не віддана: ${e?.message || e}; оренда повернеться в чергу сама`)
            await sleep(API_RETRY_SLEEP_MS)
        }
    }
    console.log(`${now()} 👋 робітник «${NAME}» зупинився`)
}

main()
    .catch((e) => {
        console.error(`${now()} 💥 необроблена помилка робітника: ${e?.message || e}`)
        process.exitCode = 1
    })
    .finally(async () => {
        await closeTlsTransport().catch(() => {})
        process.exit()
    })
