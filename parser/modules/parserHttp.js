import * as promHttp from './marketplaces/promHttp.js'
import { READY_SELECTOR } from './styles.js'
import { isRemoved } from './helpers.js'
import {
    STATUS,
    STATUS_LABELS,
    isCaptchaPage,
    classifyException,
    classifyHttpStatus,
    decideAttemptStatus,
} from './classify.js'
import { fetchPage, parseProxyConfig, captureExternalIp, fetchServerIp } from './httpClient.js'

/**
 * «Легкий» парсинг БЕЗ браузера — drop-in заміна parser() з parser.js:
 * та сама сигнатура, та сама форма результату, ті самі статуси й батчі.
 * Відрізняється лише тим, ЯК добувається сторінка (звичайний HTTPS-запит
 * через CONNECT-тунель замість Chromium) і як розбирається (parsePromHtml
 * по сирому HTML замість page.evaluate).
 *
 * Класифікація статусів свідомо НЕ продубльована — decideAttemptStatus()
 * з classify.js чиста (у її ж докблоці: «на синтетичних вхідних даних —
 * без запуску браузера чи мережі»), тож обидва режими рахують однаково.
 *
 * Де НЕ застосовується: плановий нічний прогін і «Парсити зараз» лишаються
 * на браузері. Цей шлях вмикається лише для ручного швидкого оновлення
 * (App\Jobs\ParsingMarketplaceLightJob) і вимикається одним env
 * PARSER_LIGHT_ENGINE=browser, без правки коду.
 */

const parsers = {
    prom: promHttp.parsePromHtml,
}

const BATCH_SIZE = parseInt(process.env.PARSER_BATCH, 10) || 150

// Окремо від PARSER_CONCURRENCY (той — для браузера, там кожна «вкладка»
// коштує процес Chromium і ~200 МБ, тож 4). Тут одиниця паралельності —
// це сокет, тому дозволяємо на порядок більше. 20 — свідомо стриманий
// старт; живий замір 22.08 показав стабільні 40 без жодної CAPTCHA на
// 2000 сторінок, але піднімати краще усвідомлено через .env.
const CONCURRENCY = parseInt(process.env.PARSER_HTTP_CONCURRENCY, 10) || 20

const REQ_TIMEOUT = parseInt(process.env.PARSER_HTTP_TIMEOUT, 10) || 30000

// «Сліпої» ротації на кожен запит тут НЕМАЄ навмисно (був вимикач
// PARSER_HTTP_ROTATE_SESSION, прибраний 2026-08-22). Логін приходить від
// PHP уже з суфіксом сесії (App\Models\Proxy::connectionConfig()), і саме
// цей суфікс записаний у proxy_runs.sticky_session_id. Підміна його своїм
// на кожен запит зробила б той запис вигадкою — база описувала б сесію,
// якої не було в жодному реальному запиті.
// Замість неї — ротація на ПОДІЮ (onSessionRotate нижче): нова IP лише
// коли є привід (CAPTCHA/429), і видає її сервер, тому база лишається
// правдивою. Два механізми разом не мають сенсу: сліпа ротація затирала б
// сесію, щойно видану сервером.

// Ті самі змінні оточення, що й у браузерному режимі — щоб «як довго
// відступати при блокуванні» налаштовувалось в одному місці на обидва.
const CAPTCHA_PAUSE_STEPS_MIN = (process.env.PARSER_CAPTCHA_PAUSE_STEPS_MIN || '5,15,30')
    .split(',')
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n) && n > 0)
const CAPTCHA_RESET_MIN = parseInt(process.env.PARSER_CAPTCHA_RESET_MIN, 10) || 60

// Ті самі пороги, що в parser.js — вартові мають поводитись однаково в
// обох режимах.
const STALL_MS = (parseInt(process.env.PARSER_STALL_MIN, 10) || 8) * 60 * 1000
const PAUSE_HEARTBEAT_INTERVAL_MS = 30000

// Як часто перепитувати зовнішню IP посеред прогону. У браузерному режимі
// приводом був рециклінг контексту; тут з'єднання нове на кожен запит, тож
// прив'язуємось до кількості оброблених посилань.
// 50, а не 500 (2026-08-23). Швидке оновлення — це десятки товарів, тож при
// 500 перезамір після старту не спрацьовував ЖОДНОГО разу: у виміряному
// прогоні на 22 посилання перевірка була рівно одна. Один товар — це до 2
// спроб по 4 хопи, тобто 500 товарів = до 4000 запитів між двома замірами.
const IP_RECHECK_EVERY = parseInt(process.env.PARSER_HTTP_IP_RECHECK, 10) || 50

/*
 * ЗУПИНКА НА ПЕРШІЙ КАПЧІ (18.09) — режим випробування, не щоденний.
 *
 * Типова реакція на CAPTCHA/429 — пауза 5/15/30 хв і ротація сесії, тобто
 * прогін триває далі. Це правильно для роботи, але непридатно, коли ми
 * СПЕЦІАЛЬНО з'ясовуємо, на якому запиті майданчик починає нас обмежувати:
 * там потрібне саме число, а не «пригальмували й доїхали».
 *
 * PARSER_STOP_ON_CAPTCHA=1 — обірвати прогін на першій же капчі. Скільки
 * посилань устигли обробити до неї, видно в processed прогону.
 *
 * Типово ВИМКНЕНО: щоденний обхід має переживати капчу, а не падати від неї.
 */
const STOP_ON_CAPTCHA = process.env.PARSER_STOP_ON_CAPTCHA === '1'

class CaptchaStop extends Error {
    constructor(processed) {
        super(`Зупинено на першій CAPTCHA/429 після ${processed} оброблених посилань (PARSER_STOP_ON_CAPTCHA=1)`)
        this.name = 'CaptchaStop'
        this.processedBeforeStop = processed
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * "Спати" durationMs, але кожні PAUSE_HEARTBEAT_INTERVAL_MS кликати
 * onTick(remainingMs). Копія sleepWithHeartbeat() з parser.js і з тієї
 * самої причини: App\Models\ProcessRun::STALE_SECONDS = 90с, тож голий
 * sleep() на 5-30 хв робив із ЖИВОГО прогону «Перервано» у «Активності», а
 * parser:watchdog надсилав Telegram «ПОМИЛКА», поки парсер спокійно спав.
 */
async function sleepWithHeartbeat(durationMs, onTick) {
    const deadline = Date.now() + durationMs
    while (Date.now() < deadline) {
        const remaining = deadline - Date.now()
        await sleep(Math.min(PAUSE_HEARTBEAT_INTERVAL_MS, remaining))
        const remainingAfter = deadline - Date.now()
        if (remainingAfter > 0 && onTick) {
            await onTick(remainingAfter).catch(() => {})
        }
    }
}

/** Чи є на сторінці ознаки того, що картка взагалі відрендерилась. */
function readyMarkersPresent(html, marketplace) {
    const sel = READY_SELECTOR[marketplace]
    if (!sel) return true
    const qaids = [...sel.matchAll(/data-qaid="([^"]+)"/g)].map((m) => m[1])
    if (qaids.length === 0) return true
    return qaids.some((q) => html.includes(`data-qaid="${q}"`))
}

export async function parserHttp(
    data,
    marketplace,
    onBatch = null,
    onProgress = null,
    onAlert = null,
    proxyConfig = null,
    runOptions = {},
    onSessionRotate = null,
) {
    if (!parsers[marketplace]) {
        throw new Error(`HTTP-режим для маркетплейса "${marketplace}" не реалізовано.`)
    }

    // let, а не const: ротація sticky-сесії кладе сюди НОВИЙ конфіг, і всі
    // наступні fetchPage() мають піти вже через нього.
    let proxy = parseProxyConfig(proxyConfig)
    // Паралельність задає той, хто кличе (робітник черги отримує її від сервера, екран
    // «Розклад»); без неї — як і раніше, зі змінної оточення.
    const concurrency = Math.max(1, parseInt(runOptions?.concurrency, 10) || CONCURRENCY)
    console.log(
        `⚡ Легкий режим БЕЗ браузера: ${data.length} посилань, паралельність ${concurrency}` +
        (proxy ? ', через проксі' : ', напряму з сервера'),
    )

    const productsData = []
    const errors = []
    const statusCounts = {}
    let processedCount = 0
    let trafficBytes = 0
    let pausedTotalMs = 0
    let retryAfterMs = 0
    let lastProgress = Date.now()

    const recordStatus = (status) => {
        statusCounts[status] = (statusCounts[status] || 0) + 1
    }

    // Вартовий «проксі відвалився»: якщо зовнішня IP дорівнює IP сервера,
    // трафік іде повз проксі. У браузерному режимі (parser.js::checkIpDrift)
    // це вже є; тут його не було взагалі — саме він мав би того ж дня
    // спіймати випадок, коли 2450 запитів пішли з бойового IP (176.114.10.35),
    // замість того, щоб це виявилось постфактум.
    const serverIp = (proxy && !runOptions?.skipIpCheck) ? await fetchServerIp() : null
    let externalIp = null
    const checkIpDrift = async () => {
        if (!proxy || runOptions?.skipIpCheck) return
        // Та сама сесія, що й у робочих запитів — інакше заміряна IP
        // описувала б окреме з'єднання, а не те, яким реально йдуть дані.
        // sessionId не передаємо: логін уже містить суфікс сесії від PHP,
        // а після ротації — новий, який видав сервер. Своє тут дописувати
        // нічого (див. коментар про прибраний PARSER_HTTP_ROTATE_SESSION).
        externalIp = await captureExternalIp(proxy, null)

        // FAIL-CLOSED (2026-08-23). Було fail-open: captureExternalIp() і
        // fetchServerIp() обидві мають catch -> null, а умова нижче вимагала
        // ОБИДВА значення. Тобто будь-яка невдача заміру — недоступний ipify,
        // таймаут, не-JSON у відповіді — тихо вимикала захист на весь прогін,
        // без жодного рядка в лозі. Відтворено живцем: із недоступним сервісом
        // перевірки прогін із багом agent:false спокійно доходив до кінця.
        //
        // Правило просте: не змогли ДОВЕСТИ, що йдемо через проксі — не йдемо.
        // Захист не має вимикатись саме тоді, коли з мережею щось не так.
        if (!externalIp || !serverIp) {
            throw new Error(
                'Легкий режим зупинено: не вдалось перевірити, звідки виходить трафік '
                + `(зовнішня IP: ${externalIp || 'невідомо'}, IP сервера: ${serverIp || 'невідомо'}). `
                + 'Прогін через проксі без цієї перевірки не запускаємо.',
            )
        }

        if (externalIp === serverIp) {
            const msg = `⚠️ Проксі відвалився на прямий IP сервера (${serverIp}) — легкий режим`
            console.error(msg)
            if (onAlert) await onAlert(msg).catch(() => {})

            // ЗУПИНЯЄМО ПРОГІН, а не просто попереджаємо (2026-08-23).
            // Раніше тут був лише console.error + сповіщення, і прогін ішов
            // далі — саме так 2450 запитів вийшли з бойового IP сервера, а
            // виявилось це постфактум, випадково, з рядка в лозі.
            //
            // Мовчазний перехід на сервер — це НЕ гілка в коді, а ВІДСУТНІСТЬ
            // гілки: якщо налаштування проксі не застосувалось, з'єднання не
            // ламається, воно просто йде напряму й успішно віддає дані. Ніщо
            // не перевіряє, звідки вийшов пакет, крім оцього заміру. Тому він
            // мусить бути ЗАБОРОНОЮ, а не попередженням.
            //
            // Легкий режим за налаштуванням «Швидко оновити (проксі)» ходить
            // ТІЛЬКИ через проксі (ParsingMarketplaceLightJob, excludeServers:
            // true), тож збіг IP означає не інший маршрут, а поламаний тунель.
            // Обірваний прогін дешевший за бан бойового IP.
            //
            // У БРАУЗЕРНОМУ (плановому) режимі цього робити НЕ МОЖНА: там
            // прогін через сервер штатний, і зупинка вбила б увесь парсинг.
            throw new Error(
                `Легкий режим зупинено: трафік іде повз проксі, напряму з IP сервера (${serverIp}). `
                + 'Перевірте проксі-ресурс у «Ресурсах».',
            )
        }
    }
    await checkIpDrift()
    if (externalIp) console.log(`🌐 Зовнішня IP прогону: ${externalIp}`)
    let lastIpCheckAt = 0

    // Ескалація пауз — рахуємо ПОДІЇ блокування, як parser.js, а не
    // кількість уже зроблених пауз. Різниця не косметична: при
    // CONCURRENCY=20 один чанк може дати 20 капч, і крок «за паузами»
    // виріс би лише на 1 — рушій довбив би заблокований проксі помітно
    // довше за браузерний.
    let captchaEpisodeCount = 0
    let lastCaptchaAt = 0
    let lastHandledCaptchaCount = 0

    // ШТОРМ ВІДМОВ (06.11.2026). Блок адреси на боці Prom виглядає не як капча, а як мовчання:
    // TCP-з'єднання не встановлюється, кожен запит падає по таймауту (1 600 за 15 хв з адреси
    // робітника 185.166.217.1 на 200 з'єднаннях), і жодна пауза не спрацьовувала, бо вона
    // реагувала лише на captcha/429. Тепер пачка, у якій майже всі запити впали по таймауту,
    // мережі чи 403, рахується за ОДНУ подію блокування — пауза тими самими кроками
    // (PARSER_CAPTCHA_PAUSE_STEPS_MIN), а робітник черги за ці пачки звітує серверу.
    // 40 %, а не 80 % (власник, 06.11.2026): «якщо почне падати до 40 %, уже треба робити паузу».
    const STORM_SHARE = 0.4
    const STORM_MIN_CHUNK = 10
    // І в штуках: 10 невдалих у пачці — уже шторм, навіть якщо це менше за 40 % (власник: «кожен
    // зайвий стук підтверджує, що ми бот»). Пачка = одночасні з'єднання, усі вилітають разом.
    const STORM_MIN_FAILS = 10
    const BLOCK_LIKE = [STATUS.CAPTCHA, STATUS.HTTP_429, STATUS.HTTP_403, STATUS.TIMEOUT, STATUS.NETWORK_ERROR]
    let stormCount = 0
    const recordStorm = (bad, size) => {
        const now = Date.now()
        if (lastCaptchaAt && now - lastCaptchaAt > CAPTCHA_RESET_MIN * 60000) {
            captchaEpisodeCount = 0
            lastHandledCaptchaCount = 0
        }
        captchaEpisodeCount += 1
        lastCaptchaAt = now
        stormCount += 1
        console.error(`🛑 Шторм відмов: ${bad} з ${size} запитів у пачці без відповіді — схоже на блок адреси`)
    }
    const recordBlockEvent = (status) => {
        if (status !== STATUS.CAPTCHA && status !== STATUS.HTTP_429) return
        // Режим випробування: перша ж капча обриває прогін, щоб зафіксувати
        // точне число запитів, яке витримала адреса.
        if (STOP_ON_CAPTCHA) {
            throw new CaptchaStop(processedCount)
        }
        const now = Date.now()
        if (lastCaptchaAt && now - lastCaptchaAt > CAPTCHA_RESET_MIN * 60000) {
            captchaEpisodeCount = 0
            lastHandledCaptchaCount = 0
        }
        captchaEpisodeCount += 1
        lastCaptchaAt = now
    }

    const maybePauseForBlocking = async () => {
        if (captchaEpisodeCount === 0 || captchaEpisodeCount === lastHandledCaptchaCount) return
        // Порожній список кроків (PARSER_CAPTCHA_PAUSE_STEPS_MIN без жодного
        // додатного числа) = пауза свідомо вимкнена, реакцією лишається сама
        // ротація сесії. Раніше цей самий вхід давав sleepWithHeartbeat(NaN):
        // пауза мовчки ставала no-op, у лог ішло «пауза на undefined хв», і
        // backstop зникав непомітно.
        if (CAPTCHA_PAUSE_STEPS_MIN.length === 0) {
            lastHandledCaptchaCount = captchaEpisodeCount
            return
        }
        const stepIdx = Math.min(captchaEpisodeCount, CAPTCHA_PAUSE_STEPS_MIN.length) - 1
        const pauseMin = CAPTCHA_PAUSE_STEPS_MIN[stepIdx]
        const msg = `Блокування (CAPTCHA/429/шторм відмов) #${captchaEpisodeCount} у цьому епізоді — пауза на ${pauseMin} хв`
        console.error(`🛑 ${msg}`)
        if (onAlert) await onAlert(msg).catch(() => {})
        const pauseStart = Date.now()
        await sleepWithHeartbeat(pauseMin * 60000, async (remainingMs) => {
            // Пауза — не зависання: без цього сторож «немає прогресу 8 хв» убивав би процес
            // посеред паузи на 15–30 хв.
            lastProgress = Date.now()
            if (!onProgress) return
            const remainingMin = Math.ceil(remainingMs / 60000)
            await onProgress(processedCount, data.length, `⏸ Пауза через CAPTCHA — ще ~${remainingMin} хв`)
        })
        // ФАКТИЧНА тривалість, не номінальна: heartbeat-цикл і onProgress
        // усередині додають свій час, і саме фактичне значення показує
        // моніторинг як «у паузі».
        pausedTotalMs += Date.now() - pauseStart
        lastHandledCaptchaCount = captchaEpisodeCount
        lastProgress = Date.now() // пауза — не stall, скидаємо і цей таймер
        console.log('▶ Пауза завершена, парсинг продовжується')
    }

    // Stall-вартовий: 6-годинний watchdog у run.js — надто пізній сигнал для
    // випадку «усі сокети мовчать». Той самий поріг і та сама реакція, що в
    // parser.js; інкрементні батчі вже збережені, тож втрата мінімальна.
    const stallTimer = setInterval(() => {
        if (Date.now() - lastProgress > STALL_MS) {
            console.error(`⏱ Stall: немає прогресу понад ${STALL_MS / 60000} хв — примусовий вихід`)
            process.exit(1)
        }
    }, 30000)
    if (stallTimer.unref) stallTimer.unref()

    async function attempt(item) {
        try {
            const res = await fetchPage(item.url, {
                proxy,
                timeoutMs: REQ_TIMEOUT,
                maxRedirects: runOptions?.maxRedirects,
                headers: runOptions?.headers,
                stopOnRestriction: runOptions?.deferBlocking,
                ...(runOptions?.rotating !== undefined ? { rotating: runOptions.rotating } : {}),
            })
            trafficBytes += res.bytes

            // Черговий робітник зберігає порцію і керує паузою поза орендою.
            let itemRetryAfterMs = 0
            if (runOptions?.deferBlocking) {
                if (res.headers['cf-mitigated'] === 'challenge') {
                    return { error_type: 0, status: STATUS.CAPTCHA, status_detail: `HTTP ${res.status} challenge` }
                }
                const retryAfter = res.headers['retry-after']?.trim()
                if ((res.status === 503 || res.status === 429) && retryAfter) {
                    const waitMs = /^\d+$/.test(retryAfter)
                        ? Number(retryAfter) * 1000
                        : Date.parse(retryAfter) - Date.now()
                    if (Number.isSafeInteger(waitMs) && waitMs > 0) itemRetryAfterMs = waitMs
                }
            }

            // Поганий HTTP-статус — виходимо одразу, не розбираючи сторінку
            // (той самий ранній вихід, що в parser.js::attempt()).
            if (classifyHttpStatus(res.status)) {
                const classified = decideAttemptStatus({
                    hasResponse: true,
                    httpStatus: res.status,
                    selectorFound: false,
                    isRemoved: false,
                    finalUrl: res.finalUrl,
                    captchaDetected: false,
                    parsed: null,
                })
                if (itemRetryAfterMs > 0) classified._retryAfterMs = itemRetryAfterMs
                return classified
            }

            const selectorFound = readyMarkersPresent(res.body, marketplace)
            const removedFlag = isRemoved(item.url, res.finalUrl)
            const captchaDetected = !selectorFound && !removedFlag && isCaptchaPage(res.body)
            const ssrSkipped = !selectorFound && !removedFlag && !captchaDetected
                && /window\._SSR_SKIPPED\s*=\s*true\b/.test(res.body)
            const parsed = !removedFlag ? parsers[marketplace](res.body, item) : null

            const classified = decideAttemptStatus({
                hasResponse: true,
                httpStatus: res.status,
                selectorFound,
                isRemoved: removedFlag,
                finalUrl: res.finalUrl,
                captchaDetected,
                parsed,
            })
            if (ssrSkipped) {
                classified._ssrSkipped = true
                classified.status_detail = 'SSR skipped by Prom'
            }
            return classified
        } catch (e) {
            return { error_type: 0, status: classifyException(e?.message), status_detail: e?.message || null }
        }
    }

    const shouldRetry = (pd) =>
        pd?.status !== STATUS.CAPTCHA &&
        pd?.status !== STATUS.HTTP_403 &&
        (pd?.status !== STATUS.HTTP_429 || Boolean(runOptions?.retryOn429)) && (
            !pd ||
            pd.error_type === 0 ||
            pd.error_type === 2 ||
            (!pd.error_type && (!pd.price || String(pd.price).trim() === ''))
        )

    const flush = async () => {
        if (!onBatch) return
        if (productsData.length === 0 && errors.length === 0) return
        const batch = { products: productsData.splice(0), errors: errors.splice(0) }
        try {
            await onBatch(batch)
        } catch (e) {
            console.error('⚠️ Не вдалось відправити проміжний батч:', e?.message || e)
            productsData.unshift(...batch.products)
            errors.unshift(...batch.errors)
        }
    }

    if (onProgress) onProgress(0, data.length).catch(() => {})

    const recordResult = (item, productData) => {
        if (productData?.status && productData.status !== STATUS.SUCCESS) {
            errors.push({
                url_id: item.id,
                error_type: productData.error_type ?? 0,
                marketplace_id: item.marketplace_id,
                status: productData.status,
                status_detail: productData.status_detail || null,
            })
            recordStatus(productData.status)
            recordBlockEvent(productData.status)
        } else if (!productData?.price || String(productData.price).trim() === '') {
            errors.push({
                url_id: item.id,
                error_type: 2,
                marketplace_id: item.marketplace_id,
                status: STATUS.NO_PRICE,
                status_detail: 'price attribute empty',
            })
            recordStatus(STATUS.NO_PRICE)
        } else {
            productsData.push(productData)
            recordStatus(STATUS.SUCCESS)
        }

        processedCount++
        lastProgress = Date.now()
        if (onProgress && (processedCount % 10 === 0 || processedCount === data.length)) {
            onProgress(processedCount, data.length, productData?.name || null).catch(() => {})
        }
    }

    try {
        if (runOptions?.slidingWindow) {
            let nextIdx = 0
            let stopDispatch = false
            let badTotal = 0
            let count429 = 0
            let count503RetryAfter = 0
            let max503RetryAfterMs = 0
            const max429 = Math.max(1, parseInt(runOptions?.rotating429Threshold, 10) || 5)
            const max503 = Math.max(1, parseInt(runOptions?.rotating503Threshold, 10) || 5)
            const networkRetryDelayMs = runOptions?.networkRetryDelayMs ?? (runOptions?.rotating ? 1500 : 0)
            const ssrRetryDelayMs = runOptions?.ssrRetryDelayMs ?? (runOptions?.rotating ? 400 : 0)
            const maxExtraRetries = runOptions?.rotating
                ? Math.max(1, parseInt(runOptions?.maxTransientRetries, 10) || 3)
                : 1
            const flushThreshold = Math.max(10, parseInt(runOptions?.flushSize, 10) || Math.min(BATCH_SIZE, concurrency))
            let flushPromise = Promise.resolve()

            const triggerFlush = () => {
                if (!onBatch || productsData.length + errors.length < flushThreshold) return
                flushPromise = flushPromise.then(() => flush()).catch(() => {})
            }

            const workerLoop = async () => {
                while (!stopDispatch) {
                    const idx = nextIdx++
                    if (idx >= data.length) break
                    const item = data[idx]
                    let productData = await attempt(item)
                    if (runOptions?.retry !== false) {
                        for (let retryNo = 1; retryNo <= maxExtraRetries && shouldRetry(productData); retryNo++) {
                            const isTransientMultiRetry = runOptions?.rotating && (
                                productData?._ssrSkipped ||
                                productData?.status === STATUS.NETWORK_ERROR
                            )
                            if (retryNo > 1 && !isTransientMultiRetry) break
                            if (networkRetryDelayMs > 0 && (productData?.status === STATUS.NETWORK_ERROR || productData?.status === STATUS.TIMEOUT)) {
                                await new Promise((r) => setTimeout(r, networkRetryDelayMs))
                            } else if (ssrRetryDelayMs > 0 && productData?._ssrSkipped) {
                                await new Promise((r) => setTimeout(r, ssrRetryDelayMs))
                            }
                            productData = await attempt(item)
                        }
                    }
                    recordResult(item, productData)

                    const st = productData?.status
                    if (st && BLOCK_LIKE.includes(st)) badTotal++
                    if (st === STATUS.HTTP_429) count429++
                    if (productData?._retryAfterMs > 0) {
                        if (st === STATUS.HTTP_429) {
                            if (!runOptions?.retryOn429 || count429 >= max429) {
                                retryAfterMs = Math.max(retryAfterMs, productData._retryAfterMs)
                            }
                        } else if (st === STATUS.HTTP_5XX) {
                            count503RetryAfter++
                            max503RetryAfterMs = Math.max(max503RetryAfterMs, productData._retryAfterMs)
                            if (!runOptions?.rotating || count503RetryAfter >= max503) {
                                retryAfterMs = Math.max(retryAfterMs, max503RetryAfterMs)
                            }
                        }
                    }
                    if (runOptions?.deferBlocking) {
                        if (st === STATUS.CAPTCHA || st === STATUS.HTTP_403) {
                            stopDispatch = true
                        } else if (st === STATUS.HTTP_429 && (!runOptions?.retryOn429 || count429 >= max429)) {
                            stopDispatch = true
                        }
                    }
                    if (processedCount % 50 === 0 || processedCount === data.length) {
                        console.log(`📌 Прогрес: ${processedCount}/${data.length}`)
                    }
                    triggerFlush()
                }
            }

            const poolSize = Math.min(concurrency, data.length)
            await Promise.all(Array.from({ length: poolSize }, () => workerLoop()))
            await flushPromise
            if (productsData.length + errors.length > 0 && onBatch) await flush()

            const stormThreshold = runOptions?.rotating
                ? Math.max(STORM_MIN_FAILS, Math.ceil(processedCount * STORM_SHARE))
                : Math.min(STORM_MIN_FAILS, Math.ceil(processedCount * STORM_SHARE))
            if (processedCount >= STORM_MIN_CHUNK && badTotal >= stormThreshold) {
                recordStorm(badTotal, processedCount)
                if (onAlert) await onAlert(`Шторм відмов: ${badTotal} з ${processedCount} запитів без відповіді — схоже на блок адреси`).catch(() => {})
            }
        } else {
        for (let i = 0; i < data.length; i += concurrency) {
            const slice = data.slice(i, i + concurrency)

            const results = await Promise.all(
                slice.map(async (item) => {
                    let productData = await attempt(item)
                    if (runOptions?.retry !== false && shouldRetry(productData)) productData = await attempt(item)
                    return { item, productData }
                }),
            )

            for (const { item, productData } of results) {
                if (productData?._retryAfterMs > 0) {
                    retryAfterMs = Math.max(retryAfterMs, productData._retryAfterMs)
                }
                recordResult(item, productData)
            }

            console.log(`📌 Прогрес: ${processedCount}/${data.length}`)

            if (productsData.length + errors.length >= BATCH_SIZE) await flush()

            // Оновлення sticky-сесії ВСЕРЕДИНІ того самого проксі
            // (App\Http\Controllers\Api\ParserController::rotateSession()) —
            // на КОЖНУ появу CAPTCHA/429 у чанку, а не за порогом. Та сама
            // умова й та сама причина, що в parser.js::searchCompetitors():
            // резидентський пул провайдера дає нову реальну IP за секунди —
            // дешевше й швидше за 5-30-хвилинну паузу.
            //
            // Двошарово, як у пошуку конкурентів, і саме двошарово:
            // recordBlockEvent() вище викликається безумовно, ротація його
            // лічильник НЕ скидає, тож maybePauseForBlocking() лишається
            // backstop-ом на випадки «проксі не sticky», «ендпоінт лежить»
            // або «нова IP не допомогла».
            //
            // Головна відмінність від браузера: там після ротації потрібен
            // relaunch(proxyConfig) — новий контекст. Тут CONNECT-тунель
            // піднімається на кожен запит заново, тож досить підмінити
            // змінну, яку читає fetchPage(). Робимо це МІЖ чанками, коли
            // немає запитів у польоті: інакше частина з'єднань пішла б зі
            // старим логіном уже після ротації.
            const chunkBlocked = results.some(
                ({ productData }) => productData?.status === STATUS.CAPTCHA || productData?.status === STATUS.HTTP_429,
            )
            // proxy && — без проксі ротувати нічого: сесія існує лише в
            // логіні проксі-провайдера.
            if (onSessionRotate && proxy && chunkBlocked) {
                // try/catch, а не .catch(): колбек — чужий код, і синхронний
                // виняток у ньому не повернув би промісу взагалі, тобто вбив
                // би прогін замість fail-open.
                let nextProxyConfig = null
                try {
                    nextProxyConfig = await onSessionRotate('captcha_or_429')
                } catch (e) {
                    console.error('💥 Не вдалось оновити сесію проксі:', e?.message || e)
                }
                // null = сервер відповів rotated:false (проксі не sticky) або
                // виклик не вдався. Обидва означають одне: нічого не міняємо
                // і спокійно працюємо далі старим конфігом.
                const nextProxy = parseProxyConfig(nextProxyConfig)
                if (nextProxy) {
                    proxy = nextProxy
                    // Після зміни сесії старий externalIp — уже брехня, а саме
                    // він їде у фінальний POST (external_ip) і на ньому
                    // тримається вартовий «проксі відвалився». Дзеркалить
                    // captureExternalIp() одразу після relaunch() у браузері.
                    // lastIpCheckAt зсуваємо, щоб плановий перезамір нижче не
                    // ходив у мережу вдруге за той самий чанк.
                    lastIpCheckAt = processedCount
                    await checkIpDrift()
                    console.log(`🔄 Sticky-сесію оновлено через CAPTCHA/429, нова IP: ${externalIp || '—'}`)
                }
            }

            // Перевірка «чи не з'їхали на прямий IP» — між чанками, коли
            // немає запитів у польоті.
            if (processedCount - lastIpCheckAt >= IP_RECHECK_EVERY) {
                lastIpCheckAt = processedCount
                await checkIpDrift()
            }

            const badInChunk = results.filter(({ productData }) => productData?.status && BLOCK_LIKE.includes(productData.status)).length
            if (slice.length >= STORM_MIN_CHUNK && badInChunk >= Math.min(STORM_MIN_FAILS, Math.ceil(slice.length * STORM_SHARE))) {
                recordStorm(badInChunk, slice.length)
                if (onAlert) await onAlert(`Шторм відмов: ${badInChunk} з ${slice.length} запитів без відповіді — схоже на блок адреси`).catch(() => {})
            }
            if (!runOptions?.deferBlocking) await maybePauseForBlocking()
        }
        }
    } finally {
        clearInterval(stallTimer)
    }

    console.log('📊 Підсумок за причинами:')
    for (const [status, count] of Object.entries(statusCounts)) {
        console.log(`   ${STATUS_LABELS[status] || status}: ${count}`)
    }

    // ⚠️ trafficBytes тут — лише байти ТІЛ відповідей (див. httpClient.js::
    // fetchPage), тоді як браузерний режим рахує encodedDataLength з CDP
    // разом із заголовками й підресурсами. Цифри двох режимів у моніторингу
    // навмисно НЕ вирівняні й порівнювати їх між собою не можна.
    return { products: productsData, errors, statusCounts, pausedTotalMs, trafficBytes, externalIp, blockEvents: captchaEpisodeCount, storms: stormCount, retryAfterMs }
}
