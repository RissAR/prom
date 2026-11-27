/**
 * АРТИКУЛ ПРОДАВЦЯ ДЛЯ КАРТОК СТОРІНКИ ВИДАЧІ PROM (21.09.2026).
 *
 * У розмітці картки видачі артикула немає. Він є в стані, який Prom
 * кладе в сторінку для свого клієнтського коду: глобальна змінна
 * window.ApolloCacheState. Там кожен товар видачі — об'єкт виду
 *
 *   {"id":1469203105,"__typename":"Product","name":"Дрель безударна
 *    Procraft PS800Pro","sku":"PS800Pro KT", ...}
 *
 * Перевірено на видачі «Procraft PS800PRO» 21.09: сторінка оголосила
 * «Показано 1 - 29 товарів», у стані знайшлось рівно 29 товарів з полем
 * sku, серед них 1469203105 → «PS800Pro KT», 3130055254 → «KM-70»,
 * 2360100242 → «PS800PRO».
 *
 * Картку з товаром стану зіставляємо за номером товару Prom: той самий
 * номер стоїть у посиланні картки (/p1469203105-drel-...html) і в
 * атрибуті data-product-id. Назву для зіставлення не беремо: у видачі
 * бувають однакові назви різних оголошень.
 */

/**
 * Номер товару Prom → артикул продавця, з усього стану Apollo.
 *
 * Функція САМОДОСТАТНЯ (без зовнішніх змінних і імпортів): prom.js
 * передає її в page.evaluate(), і Playwright виконує її текст у браузері.
 * Без аргументу читає window.ApolloCacheState; з аргументом — розбирає
 * переданий об'єкт (так її викликає тест на збереженому фрагменті).
 *
 * Обхід без рекурсії й з межею 300 000 вузлів: стан видачі займає
 * близько 220 КБ тексту, межа — запобіжник на випадок, якщо Prom
 * покладе туди щось незрівнянно більше.
 *
 * @param {object} [state]
 * @returns {Record<string, string>} напр. {"1469203105": "PS800Pro KT"}
 */
export function skuMapFromApollo(state) {
    const root = state !== undefined && state !== null
        ? state
        : (typeof window !== 'undefined' ? window.ApolloCacheState : null)
    const map = {}
    if (!root || typeof root !== 'object') return map

    const stack = [root]
    const seen = new Set()
    let visited = 0
    while (stack.length && visited < 300000) {
        const node = stack.pop()
        visited++
        if (!node || typeof node !== 'object' || seen.has(node)) continue
        seen.add(node)

        if (node.__typename === 'Product' && node.id !== undefined && node.id !== null && typeof node.sku === 'string') {
            const id = String(node.id)
            const sku = node.sku.trim()
            // Перший знайдений запис товару лишається: той самий товар
            // трапляється в стані кілька разів з однаковим sku.
            if (sku !== '' && !Object.prototype.hasOwnProperty.call(map, id)) {
                map[id] = sku
            }
        }

        for (const key in node) {
            const value = node[key]
            if (value && typeof value === 'object') stack.push(value)
        }
    }
    return map
}

/**
 * Стан Apollo з тексту сторінки — для тесту й ручних перевірок, коли
 * браузера немає. Читає JSON одразу після «window.ApolloCacheState =».
 *
 * @param {string} html
 * @returns {object|null}
 */
export function apolloStateFromHtml(html) {
    const marker = html.indexOf('window.ApolloCacheState')
    if (marker < 0) return null
    const start = html.indexOf('{', marker)
    if (start < 0) return null

    // Кінець об'єкта шукаємо підрахунком дужок поза рядками.
    let depth = 0
    let inString = false
    for (let i = start; i < html.length; i++) {
        const ch = html[i]
        if (inString) {
            if (ch === '\\') i++
            else if (ch === '"') inString = false
            continue
        }
        if (ch === '"') inString = true
        else if (ch === '{') depth++
        else if (ch === '}') {
            depth--
            if (depth === 0) {
                try {
                    return JSON.parse(html.slice(start, i + 1))
                } catch (e) {
                    return null
                }
            }
        }
    }
    return null
}

/**
 * Дописати артикул у кожну картку видачі (поле sku).
 *
 * Номер товару береться з посилання картки: /p1469203105-... → 1469203105
 * (або ?p=1469203105 у посиланні з відстеженням кліку) — те саме правило,
 * що extractPromProductId() у prom.js.
 * Картка, якої немає в стані, отримує sku = null — артикул не вигадується.
 *
 * @param {Array<{url: string}>} cards
 * @param {Record<string, string>} skuMap
 * @returns {number} скільки карток отримали артикул
 */
export function attachSku(cards, skuMap) {
    let found = 0
    for (const card of cards) {
        const id = promIdFromUrl(card.url)
        const sku = id && skuMap && Object.prototype.hasOwnProperty.call(skuMap, id) ? skuMap[id] : null
        card.sku = sku
        if (sku !== null) found++
    }
    return found
}

/** Номер товару Prom із посилання картки або null. */
function promIdFromUrl(url) {
    if (typeof url !== 'string' || url === '') return null
    let m = url.match(/[?&]p=(\d+)/)
    if (m) return m[1]
    m = url.match(/\/p(\d+)(?:[-.]|$)/)
    return m ? m[1] : null
}
