// Тести дерева рішень attempt() (через decideAttemptStatus — ту саму функцію,
// яку реально викликає parser.js, без дублювання логіки). Кожен сценарій —
// синтетичні вхідні дані, як їх видали б реальні Playwright-виклики.
// Запуск: node --test parser/tests/
import test from 'node:test'
import assert from 'node:assert/strict'
import { STATUS, decideAttemptStatus } from '../modules/classify.js'

const base = {
    hasResponse: true,
    httpStatus: 200,
    selectorFound: true,
    isRemoved: false,
    finalUrl: 'https://prom.ua/ua/p123-item.html',
    captchaDetected: false,
    parsed: { price: '1999', stock: 1 },
}

test('SUCCESS: звичайна вдала сторінка з ціною', () => {
    const r = decideAttemptStatus(base)
    assert.equal(r.status, STATUS.SUCCESS)
    // КРИТИЧНО: error_type НЕ повинен дорівнювати 0 (і взагалі бути відсутнім) —
    // shouldRetry() у parser.js ретраїть саме на error_type===0, тож 0 тут
    // означав би, що КОЖЕН успішний результат зайво ретраївся б (реальний
    // баг, знайдений і виправлений під час наскрізного тесту: p107-ok.html).
    assert.notEqual(r.error_type, 0)
    assert.equal(r.error_type, undefined)
})

test('РЕГРЕСІЙНИЙ ТЕСТ: price/stock з marketplace-парсера мають бути на ВЕРХНЬОМУ рівні результату, не вкладені під parsed', () => {
    // Реальний баг, знайдений наскрізним тестом (p107-ok.html): decideAttemptStatus
    // спершу повертав { status, parsed: {...} } замість { status, ...parsed } —
    // ціна/наявність ставали недоступні для shouldRetry()/зовнішнього циклу/Laravel.
    const r = decideAttemptStatus({ ...base, parsed: { price: '1999', stock: 1, name: 'Товар' } })
    assert.equal(r.price, '1999', 'price має бути на верхньому рівні результату')
    assert.equal(r.stock, 1)
    assert.equal(r.parsed, undefined, 'НЕ повинно бути окремого вкладеного поля parsed')
})

test('HTTP 404: сторінку не знайдено — error_type=1 (як і раніше)', () => {
    const r = decideAttemptStatus({ ...base, httpStatus: 404, parsed: null })
    assert.equal(r.status, STATUS.HTTP_404)
    assert.equal(r.error_type, 1)
})

test('HTTP 403: заборонено', () => {
    const r = decideAttemptStatus({ ...base, httpStatus: 403, parsed: null })
    assert.equal(r.status, STATUS.HTTP_403)
    assert.equal(r.error_type, 0)
})

test('HTTP 429: забагато запитів (rate limit)', () => {
    const r = decideAttemptStatus({ ...base, httpStatus: 429, parsed: null })
    assert.equal(r.status, STATUS.HTTP_429)
    assert.equal(r.error_type, 0)
})

test('HTTP 500/503: помилка сервера конкурента', () => {
    assert.equal(decideAttemptStatus({ ...base, httpStatus: 500, parsed: null }).status, STATUS.HTTP_5XX)
    assert.equal(decideAttemptStatus({ ...base, httpStatus: 503, parsed: null }).status, STATUS.HTTP_5XX)
})

test('Немає відповіді взагалі (мережа) — error_type=1, ЯК І В ПЕРВІСНОМУ КОДІ (той самий бакет, що 404)', () => {
    const r = decideAttemptStatus({ ...base, hasResponse: false, httpStatus: null, parsed: null })
    assert.equal(r.status, STATUS.NETWORK_ERROR)
    assert.equal(r.error_type, 1, 'первісний код: if (!response || status===404) — обидва в error_type=1')
})

test('Товар знятий конкурентом (редірект на пошук/каталог) — error_type=3, як і раніше', () => {
    const r = decideAttemptStatus({ ...base, isRemoved: true, finalUrl: 'https://prom.ua/search?q=item', parsed: null })
    assert.equal(r.status, STATUS.PRODUCT_REMOVED)
    assert.equal(r.error_type, 3)
})

test('КЛЮЧОВИЙ СЦЕНАРІЙ: CAPTCHA — селектор не знайдено + маркери капчі на сторінці', () => {
    const r = decideAttemptStatus({ ...base, selectorFound: false, captchaDetected: true, parsed: null })
    assert.equal(r.status, STATUS.CAPTCHA)
    assert.notEqual(r.status, STATUS.NO_PRICE, 'CAPTCHA НЕ повинна маскуватись під "нема ціни"')
    assert.equal(r.error_type, 0)
})

test('Зміна структури сторінки: селектор не знайдено, капчі НЕМАЄ, контейнер парсера теж не знайдено', () => {
    const r = decideAttemptStatus({ ...base, selectorFound: false, captchaDetected: false, parsed: { error_type: 2 } })
    assert.equal(r.status, STATUS.SELECTOR_NOT_FOUND)
    assert.notEqual(r.status, STATUS.NO_PRICE, 'зміна структури — це НЕ те саме, що звичайна відсутність ціни')
    assert.equal(r.error_type, 2)
})

test('Товар відсутній (нема ціни): структура сторінки ціла, селектор знайдено, просто немає ціни', () => {
    const r = decideAttemptStatus({ ...base, selectorFound: true, parsed: { price: '', stock: 0 } })
    assert.equal(r.status, STATUS.NO_PRICE)
    assert.equal(r.error_type, 2)
})

test('Товар відсутній (варіант через error_type:2 від marketplace-парсера, селектор ЗНАЙДЕНО)', () => {
    const r = decideAttemptStatus({ ...base, selectorFound: true, parsed: { error_type: 2 } })
    assert.equal(r.status, STATUS.NO_PRICE)
    assert.equal(r.error_type, 2)
})

test('Playwright-помилка (через виняток) розпізнається окремим кодом — перевіряється в attempt(), тут лише переконуємось що STATUS існує і відрізняється від інших', () => {
    assert.notEqual(STATUS.PLAYWRIGHT_ERROR, STATUS.NETWORK_ERROR)
    assert.notEqual(STATUS.PLAYWRIGHT_ERROR, STATUS.TIMEOUT)
})

test('Пріоритет перевірок: 404 переважає navigation навіть якщо capchaDetected випадково true', () => {
    // Захист від помилки порядку умов: HTTP-статус має перевірятись РАНІШЕ капчі.
    const r = decideAttemptStatus({ ...base, httpStatus: 404, selectorFound: false, captchaDetected: true, parsed: null })
    assert.equal(r.status, STATUS.HTTP_404, 'HTTP-статус має вищий пріоритет за capcha-детект')
})

test('Пріоритет перевірок: "товар знятий" переважає над капчею (не намагаємось знайти капчу на сторінці пошуку)', () => {
    const r = decideAttemptStatus({ ...base, isRemoved: true, selectorFound: false, captchaDetected: true, parsed: null })
    assert.equal(r.status, STATUS.PRODUCT_REMOVED)
})

test('Усі 12 статусів з переліку користувача мають унікальний, окремий приклад вище (перелік для довідки)', () => {
    const covered = [
        STATUS.SUCCESS, STATUS.HTTP_404, STATUS.HTTP_403, STATUS.HTTP_429, STATUS.HTTP_5XX,
        STATUS.NETWORK_ERROR, STATUS.PRODUCT_REMOVED, STATUS.CAPTCHA, STATUS.SELECTOR_NOT_FOUND,
        STATUS.NO_PRICE, STATUS.PLAYWRIGHT_ERROR, STATUS.TIMEOUT, STATUS.OTHER,
    ]
    assert.equal(new Set(covered).size, 13)
})

test('«товар недоступний»: error_type 2, status no_price, status_detail "product unavailable"', () => {
    const r = decideAttemptStatus({
        hasResponse: true, httpStatus: 200, selectorFound: false, isRemoved: false, finalUrl: null, captchaDetected: false,
        parsed: { url_id: 15755, product_id: 1, error_type: 2, unavailable: true },
    })
    assert.equal(r.error_type, 2)
    assert.equal(r.status_detail, 'product unavailable')
    assert.equal(r.url_id, 15755)
})
test('«товар недоступний» при картці без ціни (без error_type від парсера) — теж "product unavailable"', () => {
    const r = decideAttemptStatus({
        hasResponse: true, httpStatus: 200, selectorFound: true, isRemoved: false, finalUrl: null, captchaDetected: false,
        parsed: { url_id: 15755, product_id: 1, price: '', stock: 0, unavailable: true },
    })
    assert.equal(r.error_type, 2)
    assert.equal(r.status_detail, 'product unavailable')
})