import axios from 'axios'

// HTTP-клієнт парсера і пошуку для звернень до НАШОГО API — з повтором (01.10.2026).
//
// ЧОМУ. З 01.10.2026 01:20 вебсервер щогодини з :20:05 до :20:16 відповідає
// «404 Not Found … was not found on this server» (сторінка Apache, 376 байтів,
// до Laravel запит не доходить) на ВСІ запити. Повтору не було, тож результати,
// відправлені в ці 11 секунд, губились: лише о 10:20 відкинуто 6 пачок
// результатів пошуку і 5 пачок цін. Причина на рівні сервера ще не знайдена;
// повтор захищає дані, хоч би яка вона була.
//
// ЩО ПОВТОРЮЄМО: обрив мережі чи таймаут (відповіді немає), 408, 425, 429, 502,
// 503, 504 і 404 ЛИШЕ зі сторінкою вебсервера («not found on this server»).
// 404 від самого Laravel (JSON або його сторінка) і 500 НЕ повторюємо: це
// справжня помилка коду, і повтор лише затримав би прогін на 50 секунд,
// сховавши її.
//
// ЧОМУ ПОВТОР БЕЗПЕЧНИЙ: запит, відбитий вебсервером, до Laravel не дійшов.
// А якщо відповідь загубилась після обробки, приймачі даних не дублюють:
// storeResults — updateOrCreate за url_id; searchResults — кандидат за
// товаром і адресою, журнал запитів пошуку за тегами — insertOrIgnore за
// унікальним рядком (прогін, товар, поєднання, запит). Не ідемпотентний лише
// лічильник «скільки разів шукали товар» (products.competitor_search_runs):
// повтор після обробки додає йому одиницю.
//
// Затримки — 5, 15 і 30 секунд (рішення власника 01.10.2026). Для тестів
// змінюються через PARSER_API_RETRY_DELAYS_MS («10,10,10»).

const DEFAULT_DELAYS = '5000,15000,30000'

function parseDelays(raw) {
    return String(raw || DEFAULT_DELAYS)
        .split(',')
        .map((v) => Number(v.trim()))
        .filter((v) => Number.isFinite(v) && v >= 0)
}

const RETRY_STATUSES = [408, 425, 429, 502, 503, 504]

/** Чи повторювати запит, що завершився цією помилкою axios. */
export function shouldRetry(error) {
    if (!error || !error.config) return false

    // Відповіді немає зовсім: обрив з'єднання, таймаут, DNS.
    if (!error.response) return true

    const status = error.response.status
    if (RETRY_STATUSES.includes(status)) return true

    if (status === 404) {
        const body = error.response.data
        return typeof body === 'string' && /not found on this server/i.test(body)
    }

    return false
}

/** Короткий опис запиту для журналу: метод і шлях без домену. */
function describe(config) {
    const method = String(config.method || 'get').toUpperCase()
    const path = String(config.url || '').replace(/^https?:\/\/[^/]+/, '')

    return `${method} ${path}`
}

/** Клієнт axios, що повторює запит після затримок із переліку. */
// ОБМЕЖЕННЯ ЧАСУ (05.10.2026). Без нього запит, чиє з'єднання обірвалось
// без відповіді, чекав, доки здасться сама мережа, — близько 18 хвилин.
// Пошук №150 двічі так завмирав (13:19 і 13:52): процес живий, результати не
// йдуть, наглядач за 11 хвилин тиші закриває пошук як завислий. Тепер запит
// без відповіді за хвилину обривається і йде на повтор (він у shouldRetry).
// Запит із власним timeout лишається зі своїм.
export const DEFAULT_API_TIMEOUT_MS = 60000

export function apiTimeout(raw = process.env.PARSER_API_TIMEOUT_MS) {
    const v = Number(raw)

    return Number.isFinite(v) && v > 0 ? v : DEFAULT_API_TIMEOUT_MS
}

export function createApiClient(delays = parseDelays(process.env.PARSER_API_RETRY_DELAYS_MS), timeoutMs = apiTimeout()) {
    const client = axios.create({ timeout: timeoutMs })

    client.interceptors.response.use(undefined, async (error) => {
        if (!shouldRetry(error)) throw error

        const config = error.config
        const attempt = config.__apiRetry || 0
        if (attempt >= delays.length) throw error

        config.__apiRetry = attempt + 1
        const reason = error.response ? error.response.status : (error.code || 'немає відповіді')
        console.log(`⏳ Сервер не прийняв ${describe(config)} (${reason}), повтор через ${Math.round(delays[attempt] / 1000)} с (${attempt + 1} з ${delays.length})`)

        await new Promise((resolve) => setTimeout(resolve, delays[attempt]))

        return client(config)
    })

    return client
}

export default createApiClient()
