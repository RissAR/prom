// Єдина система статусів причин невдалого парсингу. Винесено в окремий,
// суто функціональний модуль (без Playwright/мережі всередині) — щоб кожен
// сценарій можна було перевірити юніт-тестом на синтетичних вхідних даних,
// без реального браузера чи мережі (див. parser/tests/classify.test.js).

export const STATUS = {
    SUCCESS: 'success',
    HTTP_403: 'http_403',
    HTTP_404: 'http_404',
    HTTP_429: 'http_429',
    HTTP_5XX: 'http_5xx',
    CAPTCHA: 'captcha',
    TIMEOUT: 'timeout',
    SELECTOR_NOT_FOUND: 'selector_not_found',
    PRODUCT_REMOVED: 'product_removed',
    NO_PRICE: 'no_price',
    PLAYWRIGHT_ERROR: 'playwright_error',
    NETWORK_ERROR: 'network_error',
    // Лише для searchCompetitors() (App\Services\ProxyPool, 2026-08) — сам
    // ПРОКСІ не встановив з'єднання (мертвий/невірні креденшли/провайдер
    // впав), на відміну від NETWORK_ERROR/TIMEOUT, де проблема була на
    // стороні цільового сайту. Єдиний тригер авто-failover
    // (parser.js::searchCompetitors() onProxyFailover) — одна лише поява
    // вже достатній сигнал "цей проксі непрацездатний".
    PROXY_ERROR: 'proxy_error',
    OTHER: 'other',
}

// Людські підписи — для консольного підсумку прогону й (за наявності) UI.
export const STATUS_LABELS = {
    [STATUS.SUCCESS]: 'Успішно',
    [STATUS.HTTP_403]: 'HTTP 403 (заборонено)',
    [STATUS.HTTP_404]: 'HTTP 404 (сторінка не знайдена)',
    [STATUS.HTTP_429]: 'HTTP 429 (забагато запитів)',
    [STATUS.HTTP_5XX]: 'HTTP 5xx (помилка сервера конкурента)',
    [STATUS.CAPTCHA]: 'CAPTCHA / антибот-перевірка',
    [STATUS.TIMEOUT]: 'Таймаут',
    [STATUS.SELECTOR_NOT_FOUND]: 'Не знайдено очікувану структуру сторінки',
    [STATUS.PRODUCT_REMOVED]: 'Товар знятий конкурентом',
    [STATUS.NO_PRICE]: 'Ціна відсутня на сторінці',
    [STATUS.PLAYWRIGHT_ERROR]: 'Помилка браузера (Playwright)',
    [STATUS.NETWORK_ERROR]: 'Мережева помилка',
    [STATUS.PROXY_ERROR]: 'Проксі недоступний',
    [STATUS.OTHER]: 'Інша помилка',
}

// Мапа НОВИЙ статус → СТАРИЙ числовий error_type (0/1/2/3). Це зберігає
// існуючу бізнес-логіку (retry в shouldRetry(), видалення parsed_results,
// лічильник redirect_fail_count, products.cache_last_error_code) БЕЗ ЖОДНИХ
// змін — increase точності статусу не повинно зачіпати рішення, які система
// приймає на основі старого коду. Новий статус — лише додаткове,
// паралельне уточнення причини.
//
// NETWORK_ERROR — єдиний виняток із простого 1:1: у первісному коді
// `!response` йшов в один бакет із 404 (error_type: 1, одним рядком
// `if (!response || status === 404)`), а мережевий виняток у catch
// (ECONNREFUSED тощо) — у загальний бакет 0. Обидва тепер отримують той
// самий, точніший статус NETWORK_ERROR, але error_type — 1 чи 0 залежно
// від того, ЯКИЙ саме з цих двох випадків стався (див. decideAttemptStatus()
// і classifyException() відповідно). Тут — значення для гілки-винятку (0).
export const LEGACY_ERROR_TYPE = {
    [STATUS.SUCCESS]: null,
    [STATUS.HTTP_403]: 0,
    [STATUS.HTTP_404]: 1,
    [STATUS.HTTP_429]: 0,
    [STATUS.HTTP_5XX]: 0,
    [STATUS.CAPTCHA]: 0,
    [STATUS.TIMEOUT]: 0,
    [STATUS.SELECTOR_NOT_FOUND]: 2,
    [STATUS.PRODUCT_REMOVED]: 3,
    [STATUS.NO_PRICE]: 2,
    [STATUS.PLAYWRIGHT_ERROR]: 0,
    [STATUS.NETWORK_ERROR]: 0,
    [STATUS.PROXY_ERROR]: 0,
    [STATUS.OTHER]: 0,
}

const CAPTCHA_MARKERS = [
    /\bcaptcha\b/i,
    // Негативний лукахед — БЕЗ нього /recaptcha/i хибно спрацьовував на
    // Prom.ua практично на КОЖНІЙ сторінці (заблокованій чи ні): сторінка
    // завжди містить "recaptchaToken" у конфізі та фіче-флаги на кшталт
    // "CHAT_385_SHOW_BUYER_RECAPTCHA_DESKTOP" — звичайні службові поля,
    // не ознака challenge-екрана. Через це fetchSalesCount() (parser/
    // modules/marketplaces/prom.js) масово помилково класифікував ЗВИЧАЙНИЙ
    // стан «у товару немає лічильника продажів» як «капча» — 15 хибних
    // спрацьовувань за один день тестування (2026-08), реального
    // блокування при цьому НЕ було (перевірено вручну curl'ом: сторінка
    // повністю робоча, жодного g-recaptcha/challenge-розмітки).
    /recaptcha(?!Token|_)/i,
    /hcaptcha/i,
    /cloudflare/i,
    /are you (a )?human/i,
    /unusual traffic/i,
    /перевірка браузера/i,
    /проверка браузера/i,
    /доступ обмежено/i,
    /доступ ограничен/i,
    /підозріл\S* активність/i,
    /подозрительн\S* активность/i,
    /window\.xIsBot\s*=\s*true\b/i,
]

/** Чи схожий HTML-текст сторінки на антибот-заглушку (CAPTCHA/Cloudflare тощо). */
export function isCaptchaPage(html) {
    if (!html) return false
    return CAPTCHA_MARKERS.some((re) => re.test(html))
}

// Помилки встановлення з'єднання САМЕ через проксі (Chromium net-error коди) —
// НАВМИСНО перевіряється ПЕРШИМ у classifyException() нижче, бо ці рядки
// самі підпадали б під ширший NETWORK_ERROR_PATTERN (net::ERR_...) і губились
// би в загальному "мережева помилка" бакеті, не даючи сигналу для
// авто-failover (App\Services\ProxyPool).
// CONNECT_4xx/5xx — відповідь САМОГО проксі на запит тунелю (407 —
// невірні креденшли, 502/503 — провайдер не зміг вийти назовні). Це той
// самий клас події, що ERR_TUNNEL_CONNECTION_FAILED у Chromium, тож і
// статус має бути той самий: PROXY_ERROR — ЄДИНИЙ тригер авто-заміни
// мертвого проксі, і без цього рядка легкий режим не міг породити його
// фізично (усе падало в «Інша помилка»).
const PROXY_ERROR_PATTERN = /ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_NO_SUPPORTED_PROXIES|ERR_SOCKS_CONNECTION_FAILED|ERR_PROXY_AUTH|Proxy Authentication Required|\bCONNECT_[45]\d\d\b/i
// Коди Node додано поруч зі старими (2026-08-22): HTTP-рушій кидає саме
// їх, і без них «мертва мережа» рахувалась як «Інша помилка», через що
// підсумок прогону та UI показували сірий бакет замість причини.
const NETWORK_ERROR_PATTERN = /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|net::ERR_|socket hang up|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|ECONNABORTED|EPROTO|socket disconnected|secure TLS connection was established/i
// REQ_TIMEOUT/CONNECT_TIMEOUT — власні мітки HTTP-рушія (httpClient.js).
// Перевіряються ПІСЛЯ проксі-патерну і не перетинаються з ним:
// CONNECT_[45]xx це відповідь проксі, CONNECT_TIMEOUT — його мовчання.
const TIMEOUT_PATTERN = /^timeout:|Timeout \d+ms exceeded|Navigation timeout|\b(REQ|CONNECT|TLS_HANDSHAKE)_TIMEOUT\b/i
const PLAYWRIGHT_CRASH_PATTERN = /Target.*closed|browser.*closed|has been closed|crash|Connection closed|Execution context was destroyed|Protocol error/i

/**
 * Класифікує виняток (те, що впіймав catch у attempt()) в один зі статусів.
 * Порядок перевірки важливий: PROXY_ERROR — найспецифічніший сигнал,
 * перевіряється ПЕРШИМ (інакше загубився б у ширшому NETWORK_ERROR_PATTERN).
 * Далі crash-паттерн, бо повідомлення про завислий/мертвий браузер іноді
 * також містить слово "timeout" побічно.
 */
export function classifyException(message) {
    const msg = String(message || '')
    if (PROXY_ERROR_PATTERN.test(msg)) return STATUS.PROXY_ERROR
    if (/\b(ECONNRESET|BoringSSL)\b|curl:\s*\(\d+\)/i.test(msg)) return STATUS.NETWORK_ERROR
    if (PLAYWRIGHT_CRASH_PATTERN.test(msg)) return STATUS.PLAYWRIGHT_ERROR
    if (TIMEOUT_PATTERN.test(msg)) return STATUS.TIMEOUT
    if (NETWORK_ERROR_PATTERN.test(msg)) return STATUS.NETWORK_ERROR
    return STATUS.OTHER
}

/** Класифікує HTTP-статус відповіді сторінки товару. Повертає null, якщо статус "звичайний" (200 тощо) і сам по собі нічого не каже. */
export function classifyHttpStatus(httpStatus) {
    if (httpStatus === 404) return STATUS.HTTP_404
    if (httpStatus === 403) return STATUS.HTTP_403
    if (httpStatus === 429) return STATUS.HTTP_429
    if (typeof httpStatus === 'number' && httpStatus >= 500) return STATUS.HTTP_5XX
    return null
}

/**
 * Чиста версія дерева рішень attempt() з parser.js — БЕЗ жодного виклику
 * Playwright всередині. attempt() лише збирає вхідні дані реальними
 * браузерними викликами (response.status(), waitForSelector, page.url(),
 * page.content(), результат marketplace-парсера) і передає їх сюди.
 * Винесено окремо, щоб кожен сценарій можна було перевірити юніт-тестом
 * на синтетичних вхідних даних — без запуску браузера чи мережі.
 *
 * @param {object} input
 * @param {boolean} input.hasResponse - чи взагалі отримали відповідь на page.goto()
 * @param {number|null} input.httpStatus - response.status()
 * @param {boolean} input.selectorFound - чи дочекались READY_SELECTOR
 * @param {boolean} input.isRemoved - чи фінальний URL вказує на "товар знятий" (редірект)
 * @param {string|null} input.finalUrl
 * @param {boolean} input.captchaDetected - результат isCaptchaPage() (перевіряється лише коли !selectorFound)
 * @param {{error_type?: number, price?: string}|null} input.parsed - результат marketplace-парсера (prom.js/rozetka.js)
 * @returns {{error_type?: number, status: string, status_detail: string|null, price?: string, stock?: number}}
 *   Поля з `parsed` (price/stock/name/...) РОЗГОРТАЮТЬСЯ на верхній рівень
 *   результату (не вкладаються під ключ `parsed`) — так само, як повертав
 *   parsers[marketplace]() у первісному коді, щоб shouldRetry()/зовнішній
 *   цикл/Laravel і далі читали item.price/item.stock без змін.
 */
export function decideAttemptStatus(input) {
    const { hasResponse, httpStatus, selectorFound, isRemoved, finalUrl, captchaDetected, parsed } = input

    if (!hasResponse) {
        // ВАЖЛИВО: у первісному коді `!response` йшло в ТОЙ САМИЙ бакет, що й
        // 404 (error_type: 1) — одним рядком `if (!response || status === 404)`.
        // Статус тут — новий, точніший ("мережева помилка", а не буквально
        // 404), але error_type навмисно лишається 1, щоб жодне наявне рішення
        // (видалення parsed_results, лічильники) не змінилось.
        return { error_type: 1, status: STATUS.NETWORK_ERROR, status_detail: 'no response object' }
    }

    const httpProblem = classifyHttpStatus(httpStatus)
    if (httpProblem === STATUS.HTTP_404) {
        return { error_type: 1, status: STATUS.HTTP_404, status_detail: String(httpStatus) }
    }
    if (httpProblem) {
        return { error_type: 0, status: httpProblem, status_detail: String(httpStatus) }
    }

    if (isRemoved) {
        return { error_type: 3, status: STATUS.PRODUCT_REMOVED, status_detail: finalUrl || null }
    }

    if (!selectorFound && captchaDetected) {
        return { error_type: 0, status: STATUS.CAPTCHA, status_detail: 'captcha markers detected' }
    }

    if (parsed?.error_type === 2) {
        // ...parsed (РОЗГОРТАННЯ, не вкладення!) — url_id/product_id/... з
        // marketplace-парсера мають лишитись на ВЕРХНЬОМУ рівні результату,
        // там, де їх читає і shouldRetry(), і зовнішній цикл, і сам Laravel
        // (item.price, item.stock тощо). Вкладене поле `parsed: {...}` (як
        // було спочатку) ховало price/stock від усього коду, що його читає
        // — знайдено й виправлено під час наскрізного тесту (p107-ok.html).
        // «Товар недоступний» — продавець зняв товар. Ознака їде в Laravel через
        // status_detail (єдине поле помилки, що передається дослівно), де стає
        // «немає в наявності» замість збою читання (31.10.2026).
        if (parsed.unavailable) {
            return { ...parsed, error_type: 2, status: STATUS.NO_PRICE, status_detail: 'product unavailable' }
        }
        return {
            ...parsed,
            error_type: 2,
            status: selectorFound ? STATUS.NO_PRICE : STATUS.SELECTOR_NOT_FOUND,
            status_detail: selectorFound ? 'price attribute empty' : 'expected container/selector missing',
        }
    }

    const priceEmpty = !parsed?.price || String(parsed.price).trim() === ''
    if (priceEmpty && parsed?.unavailable) {
        // Картка є, ціни немає, над нею «товар недоступний» — продавець зняв товар (31.10.2026).
        return { ...parsed, error_type: 2, status: STATUS.NO_PRICE, status_detail: 'product unavailable' }
    }
    if (priceEmpty) {
        // error_type: 2 — той самий бакет, у який первісний код клав "нема
        // ціни, error_type від marketplace-парсера взагалі не виставлений"
        // (там рішення приймав ЗОВНІШНІЙ цикл через окрему гілку, тут —
        // одразу тут, але підсумкове число те саме).
        return { ...parsed, error_type: 2, status: STATUS.NO_PRICE, status_detail: 'price attribute empty' }
    }

    // УСПІХ: error_type навмисно ВІДСУТНІЙ (не 0!) — так само, як у
    // первісному коді (parsers[marketplace]() при успіху ніколи не додавав
    // це поле). КРИТИЧНО: shouldRetry() у parser.js ретраїть саме на
    // `pd.error_type === 0` — якби тут стояло 0, кожен УСПІШНИЙ результат
    // зайво ретраївся б.
    return { ...parsed, status: STATUS.SUCCESS, status_detail: null }
}
