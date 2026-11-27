import { chromium } from 'playwright'
import * as promParser from './marketplaces/prom.js'
import * as rozetkaParser from './marketplaces/rozetka.js'
import { setupPage, isRemoved } from './helpers.js'
import { READY_SELECTOR } from './styles.js'
import { STATUS, STATUS_LABELS, isCaptchaPage, classifyException, classifyHttpStatus, decideAttemptStatus } from './classify.js'
import { retrySameProxy, proxyRetryDelays } from './proxyRetry.js'

// READY_SELECTOR -> modules/styles.js, isRemoved -> modules/helpers.js
// (2026-08-22): обидва тепер потрібні і легкому HTTP-режиму (parserHttp.js),
// який навмисно не імпортує цей файл, щоб не тягнути playwright.

const BATCH_SIZE = parseInt(process.env.PARSER_BATCH, 10) || 150
const RECYCLE_EVERY = parseInt(process.env.PARSER_RECYCLE, 10) || 400

// Таймаут на «браузерні» операції (newPage/newContext/close). БЕЗ нього мертвий після
// OOM рендерер примушує context.newPage() висіти НАЗАВЖДИ — саме так парсер замерзав
// на пів-прогоні до 6-годинного watchdog. Тепер така операція впаде за OP_TIMEOUT,
// браузер перезапуститься, прогін поїде далі.
const OP_TIMEOUT = parseInt(process.env.PARSER_OP_TIMEOUT, 10) || 30000

// Якщо взагалі немає прогресу понад STALL_MS — примусовий вихід. Бекап на будь-який
// непередбачений stall; інкрементні батчі вже збережені, тож втрата мінімальна.
const STALL_MS = (parseInt(process.env.PARSER_STALL_MIN, 10) || 8) * 60 * 1000

// Автопауза при CAPTCHA/429 — ЕСКАЛАЦІЙНА, з першого ж блокування.
// Стара версія чекала THRESHOLD (5) подій у ковзному вікні —
// тобто ігнорувала перші 4 капчі, а це саме момент, коли Prom нас уже
// помітив і починати відступати треба негайно, не чекаючи підтвердження.
// Список хвилин, не формула — просто читати й підправити вручну через .env,
// не виводити зростання з коефіцієнта. 5/15/30 — кожен крок "звична" відмітка
// на годиннику (чверть, півгодини), останнє значення — СТЕЛЯ: наступні капчі
// в тому самому епізоді й далі чекають стільки ж. Свідомо НЕ росте
// необмежено — довший блок це вже не rate-limit і чеканням довше не
// лікується, а необмежене зростання ризикує паузою на багато годин в
// одному прогоні непомітно для нікого.
const CAPTCHA_PAUSE_STEPS_MIN = (process.env.PARSER_CAPTCHA_PAUSE_STEPS_MIN || '5,15,30')
    .split(',')
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n) && n > 0)
// Скільки часу мовчання (без жодної CAPTCHA/429) означає "інцидент минув",
// і наступна капча знову починає з першого (найкороткого) кроку. Навмисно
// ДОВШИЙ за найдовшу паузу зі списку вище (30 хв): інакше "прокинулись
// після паузи, і одразу ж знову заблокували" виглядало б як новий епізод
// замість продовження ескалації — рівно та поведінка, якої ескалація мала
// б уникати.
const CAPTCHA_RESET_MIN = parseInt(process.env.PARSER_CAPTCHA_RESET_MIN, 10) || 60

// Пауза МІЖ пачками (chunks) паралельних пошуків конкурентів у
// searchCompetitors() нижче — окремо від паузи ПЕРЕД кожним окремим
// зверненням до Prom (marketplaces/prom.js::searchCompetitorsProm(),
// 1.2-2.8с). Раніше чанки йшли один за одним без жодного проміжку — на
// великому bulk-прогоні (441 товар, concurrency=4 → 110 чанків підряд) це
// виглядало для Prom як щільний потік запитів і призвело до частих
// CAPTCHA/спрацювань автопаузи вище (2026-08, dev.price.biz.ua). Randomized,
// той самий патерн, що й per-request пауза.
// Пауза МІЖ пачками парсингу КАРТОК (2026-08-24). Дванадцятьма рядками вище
// описано, як цю саму проблему вже знаходили й лікували — але тільки для
// пошуку конкурентів. У циклі карток нижче пауз не було ЖОДНИХ: пачки по
// PARSER_CONCURRENCY йшли одна за одною без проміжку. На нічному прогоні це
// 1680 посилань / 4 = 420 пачок підряд, годину поспіль, з бойової IP сервера —
// рівно той «щільний потік запитів», який у пошуку призводив до частих CAPTCHA.
//
// Менше за пошукові 4-8 с свідомо: картка товару дешевша за пошуковий запит у
// видачі, і саме видача карається швидше. Рандомізовано — рівний інтервал сам
// по собі є ознакою автомата.
const CARD_BATCH_PAUSE_MIN_MS = parseInt(process.env.PARSER_CARD_BATCH_PAUSE_MIN_MS, 10) || 1500
const CARD_BATCH_PAUSE_MAX_MS = parseInt(process.env.PARSER_CARD_BATCH_PAUSE_MAX_MS, 10) || 3500

// Було 4-8 с; з 24.09 — 2-4 с (власник: «затримки менші вдвічі, щоб шукати
// швидше, і перевірити, чи немає капч»). Разом із паузою перед запитом у
// prom.js (0.6-1.4 с) це й є вся штучна затримка пошуку. Якщо капчі
// повернуться (proxy_runs.captcha_count) — повертати 4000/8000.
// 29.09 — 1,5-3 с (власник: «трішки меншу затримку»). Попередні числа: 2000/4000.
const SEARCH_BATCH_PAUSE_MIN_MS = parseInt(process.env.PARSER_SEARCH_BATCH_PAUSE_MIN_MS, 10) || 1500
const SEARCH_BATCH_PAUSE_MAX_MS = parseInt(process.env.PARSER_SEARCH_BATCH_PAUSE_MAX_MS, 10) || 3000

const CONTEXT_OPTS = {
    userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    locale: 'uk-UA',
}

// Пул реалістичних відбитків браузера — ЛИШЕ для searchCompetitors() нижче
// (звичайний parser() лишається на статичному CONTEXT_OPTS вище — він
// НІКОЛИ не ловив блокувань, змінювати те, що не зламано, зайвий ризик).
// 2026-08: діагностика показала, що саме пошук по видачі (не пряме
// відкриття карток товару) ловить CAPTCHA, попри однакову паузу перед
// запитом — підозра, що ОДНАКОВИЙ "цифровий підпис" (той самий UA/вікно
// щоразу) при щораз новому зверненні до видачі сприяє швидшому
// розпізнаванню як бота. Один випадковий відбиток на весь прогін пошуку
// (не на кожен товар — це вже виглядало б підозріліше, ніж стабільна
// сесія одного "користувача").
const SEARCH_USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
]
const SEARCH_VIEWPORTS = [
    { width: 1920, height: 1080 },
    { width: 1536, height: 864 },
    { width: 1366, height: 768 },
    { width: 1440, height: 900 },
    { width: 1600, height: 900 },
]

function randomSearchContextOpts() {
    const userAgent = SEARCH_USER_AGENTS[Math.floor(Math.random() * SEARCH_USER_AGENTS.length)]
    const viewport = SEARCH_VIEWPORTS[Math.floor(Math.random() * SEARCH_VIEWPORTS.length)]
    return { userAgent, locale: 'uk-UA', viewport }
}

const LAUNCH_ARGS = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-extensions',
    '--disable-blink-features=AutomationControlled',
    '--disable-dev-shm-usage', // /dev/shm малий → рендерер падав; кладемо в /tmp
]

// Гонка проміс vs таймаут. Чистимо таймер, щоб не тримати event-loop.
function withTimeout(promise, ms, label) {
    let t
    const timeout = new Promise((_, reject) => {
        t = setTimeout(() => reject(new Error(`timeout:${label}:${ms}ms`)), ms)
    })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(t))
}

// proxyConfig — необов'язковий { server, username, password } (Playwright-
// формат, App\Models\Proxy::connectionConfig() на PHP-боці). Окрема
// функція — раніше цей самий "merge proxyConfig у
// contextOpts" вираз був написаний ОКРЕМО тут і в профілактичному
// рециклінгу контексту нижче (browser.newContext() між чанками); друге
// місце "забули" додати проксі при копіюванні — контекст після
// рециклінгу мовчки йшов НАПРЯМУ, без проксі. Одна функція — новий
// call-site фізично не може повторити той самий пропуск.
function buildContextOptions(contextOpts, proxyConfig) {
    return proxyConfig ? { ...contextOpts, proxy: proxyConfig } : contextOpts
}

// На рівні контексту, не launch() — не потрібен окремий браузер на проксі.
async function launchBrowser(contextOpts = CONTEXT_OPTS, proxyConfig = null) {
    const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS })
    const context = await browser.newContext(buildContextOptions(contextOpts, proxyConfig))
    return { browser, context }
}

// Скільки часу без сигналу "я живий" App\Models\ProcessRun вважає зависанням
// (App\Models\ProcessRun::STALE_SECONDS = 90с) — героку тримаємо суттєво
// частіше цього порогу, щоб довга НАВМИСНА пауза (CAPTCHA-пауза нижче,
// 15 хв за замовчуванням) не виглядала в «Активність» як "Перервано"
// (2026-08: саме так і трапилось — процес живий, просто мовчав 15 хв).
const PAUSE_HEARTBEAT_INTERVAL_MS = 30000

/**
 * "Спати" duration_ms, але кожні PAUSE_HEARTBEAT_INTERVAL_MS викликати
 * onTick(remainingMs) — щоб виклик міг освіжити прогрес (onProgress) із
 * поясненням "чому тиша" замість того, щоб просто мовчати всю паузу.
 */
async function sleepWithHeartbeat(durationMs, onTick) {
    const deadline = Date.now() + durationMs
    while (Date.now() < deadline) {
        const remaining = deadline - Date.now()
        await new Promise((resolve) => setTimeout(resolve, Math.min(PAUSE_HEARTBEAT_INTERVAL_MS, remaining)))
        const remainingAfter = deadline - Date.now()
        if (remainingAfter > 0 && onTick) {
            await onTick(remainingAfter).catch(() => {})
        }
    }
}

// proxyConfig — необов'язковий { server, username, password } (App\Models\
// Proxy::connectionConfig() на PHP-боці, App\Services\ProxyPool::
// getPrimaryResource('cards')). Раніше цей звичайний цикл перевірки цін
// НІКОЛИ не ловив блокувань і не мав проксі взагалі — тепер проксі-ресурс
// можна відмітити для виду парсингу "Парсинг карток" у таблиці "Ресурси",
// і сюди скопійовано той самий підхід, що вже є в searchCompetitors()
// нижче, скопійований сюди (не спільна функція — різна логіка пауз/recycle
// навколо, ризиковано зливати заради DRY).
// Пряме (БЕЗ проксі) визначення IP сервера — Node fetch(), не через
// Playwright/context (той завжди піде через proxyConfig, якщо він
// заданий). Викликається РАЗ на весь прогін (IP сервера не міняється
// посеред прогону) — підстава для перевірки "чи проксі
// НЕ відвалився на прямий IP" після кожного рециклінгу нижче.
async function fetchServerIp() {
    try {
        const resp = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(10000) })
        const body = await resp.json()
        return body?.ip || null
    } catch (e) {
        return null
    }
}

// Той самий підхід, що searchCompetitors() нижче (captureExternalIp) —
// параметризовано контекстом, бо тут (на відміну від search) контекст
// МІНЯЄТЬСЯ посеред прогону (рециклінг), викликаємо повторно з новим.
async function captureExternalIpVia(context) {
    try {
        const ipPage = await withTimeout(context.newPage(), OP_TIMEOUT, 'ip-newPage')
        const resp = await ipPage.goto('https://api.ipify.org?format=json', { timeout: 10000 }).catch(() => null)
        const body = resp ? await resp.text().catch(() => null) : null
        await ipPage.close().catch(() => {})
        return body ? JSON.parse(body).ip || null : null
    } catch (e) {
        return null
    }
}

export async function parser(data, marketplace, onBatch = null, onProgress = null, onAlert = null, proxyConfig = null, runOptions = {}) {
    let { browser, context } = await launchBrowser(CONTEXT_OPTS, proxyConfig)

    const productsData = []
    const errors = []
    // Знижено 3→2: пік памʼяті Chromium на 3.8GB-боксі впирався в OOM.
    const concurrency = parseInt(process.env.PARSER_CONCURRENCY, 10) || 2
    let processedCount = 0
    let lastRecycle = 0
    let needRelaunch = false
    // Трафік ЗА ВЕСЬ ПРОГІН ("Використано" в моніторингу
    // завжди 0, бо трафік узагалі не мірявся, тому проксі "виглядав
    // незадіяним" — окрема проблема від бага з рециклінгом вище). Той самий
    // CDP-підхід, що вже є в searchCompetitors() нижче: сума
    // encodedDataLength з усіх сторінок, лише коли proxyConfig заданий
    // (оверхед — реєстрація обробників на вже існуючих запитах). На
    // відміну від search, тут НЕМАЄ failover/заміни проксі всередині
    // прогону (parser() не приймає onProxyFailover) — тож один накопичувач
    // на весь прогін, без поняття "сегмент".
    let trafficBytes = 0
    // Зовнішня IP + перевірка "чи проксі не відвалився на прямий IP
    // сервера" (щоб клас бага з рециклінгом вище, якщо
    // колись повернеться іншим шляхом, виявився того ж дня, а не через
    // місяць). serverIp — ОДИН прямий (без проксі) запит на весь прогін,
    // externalIp — останнє відоме значення, оновлюється на старті й
    // після КОЖНОГО рециклінгу контексту (саме там і стався баг).
    let externalIp = null
    const serverIp = proxyConfig ? await fetchServerIp() : null
    const checkIpDrift = async () => {
        if (!proxyConfig) return
        externalIp = await captureExternalIpVia(context)
        if (externalIp && serverIp && externalIp === serverIp) {
            const msg = `⚠️ Проксі відвалився на прямий IP сервера (${serverIp}) — перевірено після рециклінгу контексту`
            console.error(msg)
            if (onAlert) await onAlert(msg).catch(() => {})
        }
    }
    await checkIpDrift()
    let lastProgress = Date.now()

    // Статистика прогону по кожній причині (для підсумку наприкінці й для
    // сплеск-детектора CAPTCHA/429 нижче). Ключі — значення STATUS.*.
    const statusCounts = {}
    const recordStatus = (status) => {
        const key = status || STATUS.OTHER
        statusCounts[key] = (statusCounts[key] || 0) + 1
    }

    // Ескалаційний лічильник CAPTCHA/429 у поточному "епізоді" (див.
    // CAPTCHA_PAUSE_STEPS_MIN/CAPTCHA_RESET_MIN вище) — НЕ ковзне вікно, а
    // послідовність: кожна нова капча (після досить довгої тиші — новий
    // епізод з нуля) бере наступний, довший крок паузи. lastHandledCount
    // окремо від самого лічильника — щоб maybePauseForBlocking() (яку
    // викликають між КОЖНИМ чанком, є нові блокування чи нема) не паузила
    // повторно на той самий інцидент, поки не з'явиться справді НОВА капча.
    let captchaEpisodeCount = 0
    let lastCaptchaAt = 0
    let lastHandledCaptchaCount = 0
    let pausedTotalMs = 0
    const recordBlockEvent = (status) => {
        if (status !== STATUS.CAPTCHA && status !== STATUS.HTTP_429) return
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
        const stepIdx = Math.min(captchaEpisodeCount, CAPTCHA_PAUSE_STEPS_MIN.length) - 1
        const pauseMin = CAPTCHA_PAUSE_STEPS_MIN[stepIdx]
        const msg = `CAPTCHA/429 #${captchaEpisodeCount} у цьому епізоді — пауза на ${pauseMin} хв`
        console.error(`🛑 ${msg}`)
        if (onAlert) await onAlert(msg).catch(() => {})
        const pauseStart = Date.now()
        // Періодичний onProgress під час паузи — інакше тиша виглядає
        // в «Активність» як "Перервано" (App\Models\ProcessRun::STALE_SECONDS).
        await sleepWithHeartbeat(pauseMin * 60000, async (remainingMs) => {
            if (!onProgress) return
            const remainingMin = Math.ceil(remainingMs / 60000)
            await onProgress(processedCount, data.length, `⏸ Пауза через CAPTCHA — ще ~${remainingMin} хв`)
        })
        pausedTotalMs += Date.now() - pauseStart
        // НЕ скидаємо captchaEpisodeCount — наступна капча в тому самому
        // епізоді має ескалювати далі (чи лишитись на стелі), не почати
        // знову з 5 хв. Скидання — лише через тишу довшу за CAPTCHA_RESET_MIN
        // (recordBlockEvent вище).
        lastHandledCaptchaCount = captchaEpisodeCount
        lastProgress = Date.now() // пауза — не stall, скидаємо і цей таймер
        console.log('▶ Пауза завершена, парсинг продовжується')
    }

    // Stall-вартовий: якщо прогрес стоїть понад STALL_MS — виходимо (а не висимо годинами).
    const stallTimer = setInterval(() => {
        if (Date.now() - lastProgress > STALL_MS) {
            console.error(`⏱ Stall: немає прогресу понад ${STALL_MS / 60000} хв — примусовий вихід`)
            process.exit(1)
        }
    }, 30000)
    if (stallTimer.unref) stallTimer.unref()

    const parsers = {
        prom: promParser.parseProm,
        rozetka: rozetkaParser.parserRozetka,
    }

    if (!parsers[marketplace]) {
        clearInterval(stallTimer)
        throw new Error(`Парсер для маркетплейса "${marketplace}" не реализован.`)
    }

    const blockedResources = ['image', 'stylesheet', 'font', 'media']
    // Легкий режим (живий замір — 96% трафіку картки Prom
    // це JS, усі 6 полів, які читає parseProm, приходять у самому HTML,
    // скрипти лише для кошика/галереї/чату) — ЛИШЕ для ручного
    // App\Jobs\ParsingMarketplaceLightJob, ніколи для планового. Прапорець
    // приходить через run.js runOptions (структурований параметр, не
    // позиційний), а не глобальний стан — щоб не міг випадково просочитись
    // між прогонами в одному Node-процесі.
    if (runOptions.lightMode) blockedResources.push('script')

    // Перезапуск браузера після збою/OOM. Викликається лише між чанками (in-flight
    // сторінок немає), тож гонок з активними attempt() немає.
    async function relaunch() {
        try {
            await withTimeout(browser.close(), 10000, 'browser.close').catch(() => {})
        } catch (e) {}
        const fresh = await launchBrowser(CONTEXT_OPTS, proxyConfig)
        browser = fresh.browser
        context = fresh.context
        lastRecycle = processedCount
        needRelaunch = false
        console.log('♻️ Браузер перезапущено після збою')
    }

    async function attempt(item) {
        let page
        try {
            // Найкритичніше місце: на мертвому браузері це і висло. Тепер — з таймаутом.
            page = await withTimeout(context.newPage(), OP_TIMEOUT, 'newPage')
        } catch (e) {
            needRelaunch = true
            return { error_type: 0, status: STATUS.PLAYWRIGHT_ERROR, status_detail: e?.message || null }
        }

        // CDP-лічильник трафіку — той самий підхід, що вже в searchCompetitors()
        // нижче (не спільна функція, той самий компроміс, що й уся ця гілка —
        // різна логіка навколо, ризиковано зливати заради DRY).
        let cdp = null
        if (proxyConfig) {
            try {
                cdp = await page.context().newCDPSession(page)
                await cdp.send('Network.enable')
                cdp.on('Network.loadingFinished', (e) => {
                    trafficBytes += e.encodedDataLength || 0
                })
            } catch (e) {
                cdp = null
            }
        }

        try {
            await setupPage(page, blockedResources)
            const response = await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 45000 })

            // Як і в первісному коді: на "немає відповіді"/поганому HTTP-статусі
            // виходимо ОДРАЗУ, не чекаючи waitForSelector (до 20с даремно на
            // кожній 404/403/429/5xx-сторінці) і не викликаючи marketplace-
            // парсер. Раніше це стосувалось лише 404 — тепер так само швидко
            // для 403/429/5xx, замість того, щоб спершу відсидіти повний
            // waitForSelector-таймаут і лише потім розібратись у причині.
            if (!response || classifyHttpStatus(response.status())) {
                return decideAttemptStatus({
                    hasResponse: !!response,
                    httpStatus: response ? response.status() : null,
                    selectorFound: false,
                    isRemoved: false,
                    finalUrl: null,
                    captchaDetected: false,
                    parsed: null,
                })
            }

            let selectorFound = true
            if (READY_SELECTOR[marketplace]) {
                selectorFound = await page
                    .waitForSelector(READY_SELECTOR[marketplace], { timeout: 20000 })
                    .then(() => true)
                    .catch(() => false)
            }

            const finalUrl = page.url()
            const removedFlag = isRemoved(item.url, finalUrl)

            // Капчу перевіряємо ЛИШЕ на шляху збою (селектор не з'явився), а не
            // на кожному запиті — page.content() серіалізує весь DOM і на
            // звичайному успішному шляху додав би зайву роботу без потреби.
            let captchaDetected = false
            if (!selectorFound && !removedFlag) {
                const bodyText = await page.content().catch(() => '')
                captchaDetected = isCaptchaPage(bodyText)
            }

            // parsers[marketplace]() викликаємо лише коли товар не знятий — та
            // сама умова, що визначала виклик у первісному коді.
            const parsed = !removedFlag ? await parsers[marketplace](page, item) : null

            return decideAttemptStatus({
                hasResponse: true,
                httpStatus: response.status(),
                selectorFound,
                isRemoved: removedFlag,
                finalUrl,
                captchaDetected,
                parsed,
            })
        } catch (e) {
            const status = classifyException(e?.message)
            if (status === STATUS.PLAYWRIGHT_ERROR) {
                // Закрита/мертва сторінка сигналить про збій браузера — та сама
                // умова, що й раніше, лише тепер через спільну класифікацію.
                needRelaunch = true
            }
            return { error_type: 0, status, status_detail: e?.message || null }
        } finally {
            if (cdp) await cdp.detach().catch(() => {})
            await withTimeout(page.close(), 10000, 'page.close').catch(() => {})
        }
    }

    const shouldRetry = (pd) =>
        !pd ||
        pd.error_type === 0 ||
        pd.error_type === 2 ||
        (!pd.error_type && (!pd.price || String(pd.price).trim() === ''))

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

    for (let i = 0; i < data.length; i += concurrency) {
        const slice = data.slice(i, i + concurrency)

        // Опрацьовуємо чанк; якщо браузер помер посеред — перезапуск і ОДНА повторна спроба чанку.
        let results
        for (let tries = 0; tries < 2; tries++) {
            needRelaunch = false
            results = await Promise.all(
                slice.map(async (item) => {
                    let productData = await attempt(item)
                    if (shouldRetry(productData)) {
                        productData = await attempt(item)
                    }
                    return { item, productData }
                }),
            )
            if (needRelaunch && tries === 0) {
                await relaunch()
                continue // повторити чанк на свіжому браузері
            }
            break
        }

        for (const { item, productData } of results) {
            // ВАЖЛИВО: раніше тут стояло `if (productData?.error_type)` — і
            // error_type: 0 (JS-falsy!) НІКОЛИ не проходив цю перевірку,
            // тихо потрапляючи в гілку "нема ціни" нижче. Це і є першопричина
            // того, що будь-яка причина, яка мапиться на error_type=0 (а це
            // якраз більшість нових статусів — CAPTCHA/403/429/5xx/timeout/
            // мережеві/playwright-помилки), раніше маскувалась під "товар
            // відсутній". Bug існував і ДО цих змін (та сама умова була і в
            // первісному коді) — просто раніше під error_type=0 потрапляло
            // менше сценаріїв, тож наслідок був непомітний. Перевірка тепер —
            // по status (він завжди виставлений), а не по правдивості числа.
            if (productData?.status && productData.status !== STATUS.SUCCESS) {
                const status = productData.status
                errors.push({
                    url_id: item.id,
                    error_type: productData.error_type ?? 0,
                    marketplace_id: item.marketplace_id,
                    status,
                    status_detail: productData.status_detail || null,
                })
                recordStatus(status)
                recordBlockEvent(status)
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
            console.log(`📌 Прогресс: ${processedCount}/${data.length} страниц обработано`)
            // 2026-08-12: || processedCount === data.length — раніше прогрес
            // репортився лише кожні 10 елементів, тож фінальний "чесний"
            // рахунок (напр. 1/1 для одиничного посилання, або 156/156, коли
            // total не кратний 10) НІКОЛИ не досягав ProcessRun/UI — останній
            // збережений стан лишався на попередньому кратному 10 (для
            // одиничного парсингу товару — взагалі 0/1, бо 1%10!==0).
            // App\Jobs\ParsingJob (одне посилання) через це завершувався з
            // результатом "Оброблено 0 з 1", хоча товар реально спарсився —
            // той самий клас "невидимої роботи", що вже лагодили для
            // items_total (App\Http\Controllers\Api\ParserController::progress()).
            if (onProgress && (processedCount % 10 === 0 || processedCount === data.length)) {
                onProgress(processedCount, data.length, productData?.name || null).catch(() => {})
            }
        }

        if (productsData.length + errors.length >= BATCH_SIZE) {
            await flush()
        }

        // Профілактичний рециклінг контексту (memory creep) — або перезапуск, якщо помітили збій.
        if (needRelaunch) {
            await relaunch()
            // Новий browser+context (та сама теоретична можливість зміни
            // реальної IP на новому з'єднанні до непривʼязаного (не sticky)
            // проксі, що й нижче на рециклінгу), перевіряємо тим самим
            // способом.
            await checkIpDrift()
        } else if (processedCount - lastRecycle >= RECYCLE_EVERY) {
            await withTimeout(context.close(), 10000, 'context.close').catch(() => {})
            // buildContextOptions(), НЕ голий CONTEXT_OPTS (2026-08-12, критичний
            // баг, знайшла Ада) — без проксі рециклінг мовчки скидав з'єднання на
            // пряме, з бойового IP сервера (сірий список Prom). На нічному прогоні
            // з RECYCLE_EVERY=400 при ~5588 посиланнях це означало, що ПЕРШІ 400
            // йшли через проксі, а РЕШТА ~5188 — напряму.
            context = await withTimeout(browser.newContext(buildContextOptions(CONTEXT_OPTS, proxyConfig)), OP_TIMEOUT, 'newContext')
            lastRecycle = processedCount
            // Перевірка ПІСЛЯ КОЖНОГО рециклінгу — саме тут
            // стався баг вище: якщо колись повернеться (іншим шляхом, у
            // новому місці) — виявиться того ж дня по алерту, не за місяць
            // розслідування задніх дат у логах.
            await checkIpDrift()
        }

        // Перевіряємо сплеск CAPTCHA/429 між чанками (не всередині attempt()) —
        // так само, як needRelaunch/рециклінг: немає активних in-flight сторінок.
        await maybePauseForBlocking()

        // Пауза між пачками — тільки якщо попереду ще є посилання, щоб не
        // тримати прогін на порожньому місці після останньої пачки. Те саме
        // місце й та сама форма, що в searchCompetitors() нижче.
        if (i + concurrency < data.length) {
            const cardPauseMs = CARD_BATCH_PAUSE_MIN_MS + Math.random() * (CARD_BATCH_PAUSE_MAX_MS - CARD_BATCH_PAUSE_MIN_MS)
            await new Promise((resolve) => setTimeout(resolve, cardPauseMs))
        }
    }

    clearInterval(stallTimer)
    await withTimeout(browser.close(), 10000, 'browser.close').catch(() => {})

    console.log('📊 Підсумок за причинами:')
    for (const [status, count] of Object.entries(statusCounts)) {
        console.log(`   ${STATUS_LABELS[status] || status}: ${count}`)
    }

    return { products: productsData, errors, statusCounts, pausedTotalMs, trafficBytes, externalIp }
}

// Пошук конкурентів (Етап 1, 2026-08) — НОВИЙ РЕЖИМ того самого парсера, не окремий
// скрипт: перевикористовує launchBrowser()/withTimeout()/setupPage()/LAUNCH_ARGS
// звідси ж (НЕ статичний CONTEXT_OPTS — див. randomSearchContextOpts() вище). На
// відміну від parser() вище (для кожного URL — ОДИН відомий товар), тут для
// кожного товару — ПОШУКОВИЙ ЗАПИТ, і результат — МАСИВ кандидатів
// (searchers[marketplace](page, item) повертає { product_id, results: [...] }, а не
// один продукт). Свідомо БЕЗ важкої машинерії з parser() (STALL-вартовий, авто-пауза
// при сплеску CAPTCHA/429, профілактичний рециклінг контексту) — вона розрахована на
// довгі нічні прогони по тисячах URL; пошук — короткий, ініційований користувачем
// прогін по щонайбільше кількох десятків товарів за раз.
const searchers = {
    prom: promParser.searchCompetitorsProm,
}

export async function searchCompetitors(items, marketplace, onProduct = null, onProgress = null, onAlert = null, blockedShops = null, rejectedProducts = null, proxyConfig = null, onProxyFailover = null, onSessionRotate = null, onJudge = null) {
    if (!searchers[marketplace]) {
        throw new Error(`Пошук конкурентів для маркетплейса "${marketplace}" не реалізовано.`)
    }

    // Один випадковий "цифровий підпис" (UA+розмір вікна) на весь прогін —
    // не на кожен товар (див. коментар над SEARCH_USER_AGENTS вище). Той
    // самий принцип для proxyConfig (App\Services\ProxyPool, PHP-бік) — одна
    // IP на весь прогін, обирається ДО старту (SearchCompetitorsJob), не
    // змінюється всередині.
    const searchContextOpts = randomSearchContextOpts()
    let { browser, context } = await launchBrowser(searchContextOpts, proxyConfig)

    // Трафік ПОТОЧНОГО проксі-сегмента (App\Models\ProxyRun) — скидається
    // при кожному failover, повертається з функції для останнього сегмента.
    let segmentTrafficBytes = 0

    // Лічильник вішається на КОЖНУ сторінку прогону, включно з розігрівом і
    // перевіркою IP. Раніше він був лише на сторінках видачі, а розігрів —
    // найважча сторінка всього прогону (головна Prom вантажиться повністю,
    // без блокування картинок і скриптів) — не рахувався взагалі.
    //
    // Рахуємо по Network.dataReceived, тобто в міру надходження байтів, а не
    // лише по Network.loadingFinished: сторінка закривається одразу після
    // вилучення результатів, і все, що на той момент ще качалось, раніше
    // зникало з обліку. loadingFinished дає підсумок разом із заголовками —
    // додаємо лише РІЗНИЦЮ, щоб ті самі байти не порахувались двічі.
    //
    // ⚠️ Це все одно оцінка ЗНИЗУ. Браузер не бачить ані рукостискань із
    // сайтами (їх десятки на кожній сторінці видачі — вміст ми блокуємо, а
    // з'єднання все одно коштує), ані байтів, які сам відправляє. Провайдер
    // рахує все, що пройшло тунелем. Заміряно 26.08: наш облік 330 МБ проти
    // 872 МБ у dataimpulse за той самий період. Точний облік можливий лише
    // на виході з сервера, не всередині браузера.
    const attachTrafficCounter = async (page) => {
        if (!proxyConfig) return null

        try {
            const cdp = await page.context().newCDPSession(page)
            await cdp.send('Network.enable')

            const partial = new Map()
            cdp.on('Network.dataReceived', (e) => {
                const add = e.encodedDataLength || 0
                if (!add) return
                partial.set(e.requestId, (partial.get(e.requestId) || 0) + add)
                segmentTrafficBytes += add
            })
            cdp.on('Network.loadingFinished', (e) => {
                const counted = partial.get(e.requestId) || 0
                const total = e.encodedDataLength || 0
                if (total > counted) segmentTrafficBytes += total - counted
                partial.delete(e.requestId)
            })
            cdp.on('Network.loadingFailed', (e) => partial.delete(e.requestId))

            return cdp
        } catch (e) {
            // Лічильник — не привід зривати прогін.
            return null
        }
    }

    // "Розігрів" — один заход на головну Prom ПЕРЕД першим пошуковим
    // запитом, щоб сесія виглядала як реальний користувач, що прийшов на
    // сайт і лише ПОТІМ почав шукати, а не як прямий "холодний" перехід
    // одразу на URL видачі без жодної попередньої історії навігації.
    try {
        const warmupPage = await withTimeout(context.newPage(), OP_TIMEOUT, 'warmup-newPage')
        const warmupCdp = await attachTrafficCounter(warmupPage)
        await warmupPage.goto('https://prom.ua/', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {})
        await warmupPage.waitForTimeout(800 + Math.random() * 700)
        if (warmupCdp) await warmupCdp.detach().catch(() => {})
        await warmupPage.close().catch(() => {})
    } catch (e) {
        // Розігрів — best-effort; збій тут не має зривати сам пошук.
    }

    // Реальна зовнішня IP ТІЄЮ САМОЮ сесією/проксі — лише коли proxyConfig
    // заданий (без проксі це завжди той самий сервер, сенсу немає).
    // Потрібна для статистики прогону (App\Models\ProxyRun.external_ip) —
    // резидентські проксі-провайдери можуть видавати РІЗНУ реальну IP на
    // кожен окремий прогін навіть без ротації (перевірено живим тестом,
    // 2026-08). Викликається тут і повторно після кожного failover-relaunch
    // нижче (нова IP для нового проксі-сегмента).
    async function captureExternalIp() {
        if (!proxyConfig) return null
        try {
            const ipPage = await withTimeout(context.newPage(), OP_TIMEOUT, 'ip-newPage')
            const ipCdp = await attachTrafficCounter(ipPage)
            const resp = await ipPage.goto('https://api.ipify.org?format=json', { timeout: 10000 }).catch(() => null)
            const body = resp ? await resp.text().catch(() => null) : null
            if (ipCdp) await ipCdp.detach().catch(() => {})
            await ipPage.close().catch(() => {})
            return body ? JSON.parse(body).ip || null : null
        } catch (e) {
            // Best-effort — IP не критична для самого пошуку.
            return null
        }
    }

    const concurrency = parseInt(process.env.PARSER_CONCURRENCY, 10) || 2
    // Легкий режим завжди УВІМКНЕНО тут (без прапорця): на відміну від
    // parser() вище, searchCompetitors() має РІВНО ОДНОГО
    // викликача (App\Jobs\SearchCompetitorsJob, лише з ручних кнопок
    // Livewire\Product\Index::searchCompetitorsForProduct()/ForSelected(),
    // немає жодного планового шляху) — тож не bool-параметр, який довелось
    // би пильнувати, щоб не просочився в майбутній плановий виклик, а
    // constant без самої МОЖЛИВОСТІ так просочитись. Той самий живий замір,
    // що для parser(): 96% трафіку — JS, усі поля з HTML.
    const blockedResources = ['image', 'stylesheet', 'font', 'media', 'script']
    let processedCount = 0
    let needRelaunch = false
    const rateLimit = { retryAfterMs: null }

    let segmentExternalIp = await captureExternalIp()

    // Той самий механізм автопаузи, що в основному циклі парсингу (parser()
    // вище) — перевикористано, не написано заново. Пошук — короткий,
    // ініційований користувачем прогін по щонайбільше кільком десяткам
    // товарів, тож кроки/тиша-скидання ті самі env-змінні, що й основний
    // парсер (PARSER_CAPTCHA_*), щоб не заводити окремий набір налаштувань
    // заради того самого сценарію.
    let captchaEpisodeCount = 0
    let lastCaptchaAt = 0
    let lastHandledCaptchaCount = 0
    const recordBlockEvent = (status) => {
        if (status !== STATUS.CAPTCHA && status !== STATUS.HTTP_429) return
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
        const stepIdx = Math.min(captchaEpisodeCount, CAPTCHA_PAUSE_STEPS_MIN.length) - 1
        const configuredMs = (CAPTCHA_PAUSE_STEPS_MIN[stepIdx] ?? 0) * 60000
        const isRateLimited = rateLimit.retryAfterMs !== null
        const pauseMs = Math.max(configuredMs, rateLimit.retryAfterMs ?? 0) || (isRateLimited ? 300000 : 0)
        lastHandledCaptchaCount = captchaEpisodeCount
        if (!pauseMs) return

        const reason = isRateLimited ? 'HTTP 429' : 'CAPTCHA'
        const msg = `Пошук конкурентів: ${reason} #${captchaEpisodeCount} у цьому епізоді — пауза на ${Math.ceil(pauseMs / 1000)} с`
        console.error(`🛑 ${msg}`)
        if (onAlert) await onAlert(msg).catch(() => {})
        // Періодичний onProgress під час паузи — інакше тиша виглядає
        // в «Активність» як "Перервано" (App\Models\ProcessRun::STALE_SECONDS).
        await sleepWithHeartbeat(pauseMs, async (remainingMs) => {
            if (!onProgress) return
            const remainingMin = Math.ceil(remainingMs / 60000)
            await onProgress(processedCount, items.length, `⏸ Пауза через ${reason} — ще ~${remainingMin} хв`)
        })
        console.log('▶ Пауза завершена, пошук конкурентів продовжується')
    }

    // СЕРЦЕБИТТЯ ДОВГОГО ТОВАРУ (пошук за тегами, 01.10.2026). Товар-розвідник
    // іде всіма поєднаннями — це хвилини без жодного звіту прогресу, а сторож
    // прогонів вважає мовчання понад 90 с (ProcessRun::STALE_SECONDS)
    // зависанням. Після кожного кроку-поєднання товару (promQueries.js,
    // runQueries) — звіт прогресу з тим самим числом оброблених товарів, не
    // частіше ніж раз на STEP_HEARTBEAT_MS: товарів тисячі, а кроків у кожного
    // до десятка.
    const STEP_HEARTBEAT_MS = 20000
    let lastStepBeat = Date.now()
    const onStep = (info) => {
        if (!onProgress || Date.now() - lastStepBeat < STEP_HEARTBEAT_MS) return null
        lastStepBeat = Date.now()

        return onProgress(processedCount, items.length, `товар #${info.product_id}: поєднання ${info.done} з ${info.steps}`, { trafficBytes: segmentTrafficBytes })
    }

    async function attempt(item) {
        let page
        try {
            page = await withTimeout(context.newPage(), OP_TIMEOUT, 'newPage')
        } catch (e) {
            needRelaunch = true
            return { product_id: item.product_id, results: [], status: STATUS.PLAYWRIGHT_ERROR, status_detail: e?.message || null }
        }

        const cdp = await attachTrafficCounter(page)

        try {
            await setupPage(page, blockedResources)

            // Відхилення діє в межах ТОГО САМОГО товару — резолвимо Set саме
            // для item.product_id тут, а не передаємо всю мапу в prom.js.
            const rejectedIds = rejectedProducts?.get(item.product_id) || undefined

            return await searchers[marketplace](page, item, blockedShops || undefined, rejectedIds, onJudge, onStep, rateLimit)
        } catch (e) {
            const status = classifyException(e?.message)
            if (status === STATUS.PLAYWRIGHT_ERROR) {
                needRelaunch = true
            }

            return { product_id: item.product_id, results: [], status, status_detail: e?.message || null }
        } finally {
            if (cdp) await cdp.detach().catch(() => {})
            await withTimeout(page.close(), 10000, 'page.close').catch(() => {})
        }
    }

    // Спільний хелпер для ОБОХ причин перезапуску браузера нижче: крах
    // Playwright (той самий proxyConfig, needRelaunch) і заміна проксі
    // (новий/відсутній proxyConfig, onProxyFailover). Той самий відбиток
    // (searchContextOpts) в обох випадках — інакше рециклінг усередині
    // ОДНОГО прогону виглядав би як раптова зміна "користувача" на півдорозі.
    async function relaunch(nextProxyConfig) {
        await withTimeout(browser.close(), 10000, 'browser.close').catch(() => {})
        const fresh = await launchBrowser(searchContextOpts, nextProxyConfig)
        browser = fresh.browser
        context = fresh.context
    }

    // Четвертим аргументом іде статистика сегмента НА ЦЕЙ МОМЕНТ. Раніше
    // трафік надсилався єдиний раз, у фінальному звіті: прогін, зупинений
    // кнопкою або вбитий сторожем, лишався з порожнім traffic_bytes, і все,
    // що він накачав, зникало з обліку. За 26.08 так згоріло сім прогонів.
    if (onProgress) onProgress(0, items.length, null, { trafficBytes: segmentTrafficBytes }).catch(() => {})

    for (let i = 0; i < items.length; i += concurrency) {
        const slice = items.slice(i, i + concurrency)

        needRelaunch = false
        let results = await Promise.all(slice.map((item) => attempt(item)))

        if (needRelaunch) {
            await relaunch(proxyConfig)
        }

        // Помилка проксі — спершу чекаємо й пробуємо ТОЙ САМИЙ проксі
        // (03.10.2026, proxyRetry.js): проксі один, і коротка недоступність
        // раніше зупиняла пошук на годину. Лише якщо він не ожив за всі
        // паузи — заміна або зупинка нижче, як і було.
        if (rateLimit.retryAfterMs === null && onProxyFailover && proxyConfig && results.some((r) => r.status === STATUS.PROXY_ERROR)) {
            results = await retrySameProxy({
                slice,
                results,
                isProxyError: (r) => r.status === STATUS.PROXY_ERROR,
                delaysMs: proxyRetryDelays(),
                sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
                relaunchAndProbe: async () => {
                    await relaunch(proxyConfig)
                    const ip = await captureExternalIp()
                    if (ip) segmentExternalIp = ip

                    return Boolean(ip)
                },
                attempt,
                onHeartbeat: async () => {
                    if (onProgress) await onProgress(processedCount, items.length, null, { trafficBytes: segmentTrafficBytes }).catch(() => {})
                },
                log: (m) => console.warn(m),
            })
            if (needRelaunch) {
                needRelaunch = false
                await relaunch(proxyConfig)
            }
        }

        // Авто-failover (App\Services\ProxyPool) — САМ проксі не встановив
        // з'єднання (STATUS.PROXY_ERROR), не проблема цільового сайту. Одна
        // поява вже достатній сигнал (на відміну від CAPTCHA-порогу вище,
        // який про паттерн у часі) — проксі просто мертвий. Не зупиняє
        // пошук, ЯКЩО є на що замінити: onProxyFailover повертає новий
        // конфіг або null. null тепер означає ЗУПИНКУ, а не продовження
        // напряму — див. коментар нижче.
        if (rateLimit.retryAfterMs === null && onProxyFailover && proxyConfig && results.some((r) => r.status === STATUS.PROXY_ERROR)) {
            console.warn('⚠️ Проксі недоступний під час пошуку — запитую заміну...')
            // Старі накопичені значення передаються ПЕРЕД скиданням — так
            // search.js встигає відправити їх у replace-proxy разом із
            // рештою сегментних лічильників (App\Http\Controllers\Api\
            // ParserController::replaceProxy()).
            const segmentStats = { trafficBytes: segmentTrafficBytes, externalIp: segmentExternalIp }
            const nextProxyConfig = await onProxyFailover('proxy_error', segmentStats).catch((e) => {
                console.error('💥 Не вдалось отримати заміну проксі:', e?.message || e)
                return null
            })
            // ЗУПИНКА, А НЕ ПРОДОВЖЕННЯ БЕЗ ПРОКСІ (2026-08-23, рішення власника:
            // «не має бути резервного шляху, який не визначений налаштуваннями»).
            //
            // Було: при вичерпаних проксі пошук ішов далі НАПРЯМУ, з бойової IP
            // сервера. Це був єдиний у проєкті маршрут, явно закладений як
            // резервний, хоч у «Ресурсах» його ніхто не відмічав — для 'search'
            // відмічено проксі, а не сервер. Порівняння IP у цій гілці немає
            // взагалі (serverIp живе лише в parser(), не в searchCompetitors),
            // тож перехід був ще й невидимим: рядок у лозі й більше нічого.
            //
            // Саме пошук найчутливіший — капча в видачі прилітає найшвидше, і
            // бан бойової IP тут найдорожчий: він забирає з собою і плановий
            // парсинг, який ходить саме з сервера.
            if (!nextProxyConfig) {
                throw new Error(
                    'Пошук зупинено: активних проксі більше немає, а перехід на IP сервера не передбачений налаштуваннями. '
                    + 'Увімкніть або додайте проксі-ресурс у «Ресурсах».',
                )
            }

            proxyConfig = nextProxyConfig
            await relaunch(proxyConfig)
            segmentTrafficBytes = 0
            segmentExternalIp = await captureExternalIp()
            console.log('🔁 Проксі замінено, пошук продовжується')
        }

        // HTTP 429 ставить пошук на паузу. Ротація тут лише для CAPTCHA.
        if (rateLimit.retryAfterMs === null && onSessionRotate && proxyConfig && results.some((r) => r.status === STATUS.CAPTCHA)) {
            const nextProxyConfig = await onSessionRotate('captcha_or_429').catch((e) => {
                console.error('💥 Не вдалось оновити сесію проксі:', e?.message || e)
                return null
            })
            if (nextProxyConfig) {
                proxyConfig = nextProxyConfig
                await relaunch(proxyConfig)
                segmentExternalIp = await captureExternalIp()
                console.log(`🔄 Sticky-сесію оновлено через CAPTCHA, нова IP: ${segmentExternalIp || '—'}`)
            }
        }

        for (const r of results) {
            processedCount++
            console.log(`📌 Пошук конкурентів: ${processedCount}/${items.length} товарів оброблено (знайдено ${r.results.length})`)
            if (onProduct) await onProduct(r).catch((e) => console.error('⚠️ Не вдалось відправити результати пошуку:', e?.message || e))
            if (r.status === STATUS.CAPTCHA) recordBlockEvent(r.status)
        }

        if (onProgress) {
            const lastItem = slice[slice.length - 1]
            onProgress(processedCount, items.length, lastItem?.query || null, { trafficBytes: segmentTrafficBytes }).catch(() => {})
        }

        // Перевіряємо між чанками (не всередині attempt()) — так само, як
        // основний цикл: немає активних in-flight сторінок у цей момент.
        if (rateLimit.retryAfterMs !== null) recordBlockEvent(STATUS.HTTP_429)
        await maybePauseForBlocking()
        rateLimit.retryAfterMs = null

        // Пауза між чанками — лише якщо є ще товари попереду (не тримати
        // прогін довше на порожньому місці після останнього чанка).
        if (i + concurrency < items.length) {
            const batchPauseMs = SEARCH_BATCH_PAUSE_MIN_MS + Math.random() * (SEARCH_BATCH_PAUSE_MAX_MS - SEARCH_BATCH_PAUSE_MIN_MS)
            await new Promise((resolve) => setTimeout(resolve, batchPauseMs))
        }
    }

    await withTimeout(browser.close(), 10000, 'browser.close').catch(() => {})

    // Статистика ОСТАННЬОГО (можливо єдиного) сегмента — search.js додає це
    // у фінальний reportProgress(), той самий принцип, що вже є для
    // segmentCandidatesFound/segmentCaptchaCount.
    return { trafficBytes: segmentTrafficBytes, externalIp: segmentExternalIp }
}
