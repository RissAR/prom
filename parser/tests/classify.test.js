// Юніт-тести класифікації причин невдалого парсингу — БЕЗ браузера й мережі,
// суто на синтетичних вхідних даних. Запуск: node --test parser/tests/
import test from 'node:test'
import assert from 'node:assert/strict'
import {
    STATUS,
    LEGACY_ERROR_TYPE,
    isCaptchaPage,
    classifyException,
    classifyHttpStatus,
} from '../modules/classify.js'

test('HTTP-статуси: 404/403/429/5xx класифікуються окремо, 200 — ні', () => {
    assert.equal(classifyHttpStatus(404), STATUS.HTTP_404)
    assert.equal(classifyHttpStatus(403), STATUS.HTTP_403)
    assert.equal(classifyHttpStatus(429), STATUS.HTTP_429)
    assert.equal(classifyHttpStatus(500), STATUS.HTTP_5XX)
    assert.equal(classifyHttpStatus(503), STATUS.HTTP_5XX)
    assert.equal(classifyHttpStatus(200), null)
    assert.equal(classifyHttpStatus(301), null)
})

test('CAPTCHA: розпізнає типові антибот-заглушки різними мовами/сервісами', () => {
    assert.equal(isCaptchaPage('<div>Please complete the CAPTCHA to continue</div>'), true)
    assert.equal(isCaptchaPage('<title>Attention Required! | Cloudflare</title>'), true)
    assert.equal(isCaptchaPage('<p>Підтвердіть, що це не робот — перевірка браузера</p>'), true)
    assert.equal(isCaptchaPage('<p>Мы обнаружили подозрительную активность с вашего IP</p>'), true)
    assert.equal(isCaptchaPage('<h1>Are you a human?</h1>'), true)
})

test('CAPTCHA: НЕ спрацьовує хибно на звичайній сторінці товару', () => {
    assert.equal(isCaptchaPage('<div data-qaid="product_price" data-qaprice="1999">1999 грн</div>'), false)
    assert.equal(isCaptchaPage(''), false)
    assert.equal(isCaptchaPage(null), false)
    assert.equal(isCaptchaPage(undefined), false)
})

test('CAPTCHA: розпізнає тихий антибот-маркер Prom.ua (xIsBot) та не реагує на _SSR_SKIPPED', () => {
    assert.equal(isCaptchaPage('<script>window.xIsBot = true;</script>'), true)
    assert.equal(isCaptchaPage('<script>window._SSR_SKIPPED = true;</script>'), false)
    assert.equal(isCaptchaPage('<script>window.xIsBot = false; window._SSR_SKIPPED = false;</script>'), false)
})

test('КЛЮЧОВА ВИМОГА: CAPTCHA НІКОЛИ не повинна класифікуватись як "нема ціни"/no_price', () => {
    // Регресійний тест саме на те, що просив користувач: якщо colisão сторінки
    // з капчею — це НЕ те саме, що NO_PRICE (звичайна відсутність ціни).
    const html = '<html><body>Checking your browser before accessing... Cloudflare</body></html>'
    assert.equal(isCaptchaPage(html), true)
    assert.notEqual(STATUS.CAPTCHA, STATUS.NO_PRICE)
    assert.notEqual(STATUS.CAPTCHA, STATUS.SELECTOR_NOT_FOUND)
})

test('Винятки: playwright-крах (типові реальні повідомлення Playwright)', () => {
    assert.equal(classifyException('Target page, context or browser has been closed'), STATUS.PLAYWRIGHT_ERROR)
    assert.equal(classifyException('Execution context was destroyed, most likely because of a navigation'), STATUS.PLAYWRIGHT_ERROR)
    assert.equal(classifyException('Protocol error (Page.navigate): Target closed'), STATUS.PLAYWRIGHT_ERROR)
})

test('Винятки: таймаут (власний withTimeout() і нативний Playwright)', () => {
    assert.equal(classifyException('timeout:newPage:30000ms'), STATUS.TIMEOUT)
    assert.equal(classifyException('Timeout 45000ms exceeded.'), STATUS.TIMEOUT)
    assert.equal(classifyException('Navigation timeout of 45000 ms exceeded'), STATUS.TIMEOUT)
})

test('Винятки: мережеві помилки', () => {
    assert.equal(classifyException('connect ECONNREFUSED 1.2.3.4:443'), STATUS.NETWORK_ERROR)
    assert.equal(classifyException('getaddrinfo ENOTFOUND prom.ua'), STATUS.NETWORK_ERROR)
    assert.equal(classifyException('net::ERR_CONNECTION_RESET at https://prom.ua'), STATUS.NETWORK_ERROR)
    assert.equal(classifyException('socket hang up'), STATUS.NETWORK_ERROR)
})

test('Винятки: невідома помилка йде в "other", не губиться мовчки', () => {
    assert.equal(classifyException('Something totally unexpected happened'), STATUS.OTHER)
    assert.equal(classifyException(''), STATUS.OTHER)
    assert.equal(classifyException(undefined), STATUS.OTHER)
})

test('Мапа на старий error_type: 404→1, product_removed→3, усі інші помилки→0 або 2, success→null', () => {
    assert.equal(LEGACY_ERROR_TYPE[STATUS.SUCCESS], null)
    assert.equal(LEGACY_ERROR_TYPE[STATUS.HTTP_404], 1)
    assert.equal(LEGACY_ERROR_TYPE[STATUS.PRODUCT_REMOVED], 3)
    assert.equal(LEGACY_ERROR_TYPE[STATUS.NO_PRICE], 2)
    assert.equal(LEGACY_ERROR_TYPE[STATUS.SELECTOR_NOT_FOUND], 2)
    // Усі "транзієнтні" причини — той самий бакет 0, що й раніше (без retry-логіки змін).
    for (const s of [STATUS.HTTP_403, STATUS.HTTP_429, STATUS.HTTP_5XX, STATUS.CAPTCHA, STATUS.TIMEOUT, STATUS.PLAYWRIGHT_ERROR, STATUS.NETWORK_ERROR, STATUS.OTHER]) {
        assert.equal(LEGACY_ERROR_TYPE[s], 0, `${s} має мапитись на error_type=0 (як і раніше)`)
    }
})

test('Кожен статус з переліку користувача присутній і має власний, унікальний код', () => {
    const required = ['CAPTCHA', 'HTTP_403', 'HTTP_404', 'HTTP_429', 'TIMEOUT', 'SELECTOR_NOT_FOUND', 'PRODUCT_REMOVED', 'NO_PRICE', 'PLAYWRIGHT_ERROR', 'NETWORK_ERROR', 'OTHER', 'SUCCESS']
    for (const key of required) {
        assert.ok(STATUS[key], `STATUS.${key} має існувати`)
    }
    const values = Object.values(STATUS)
    assert.equal(new Set(values).size, values.length, 'усі коди статусів мають бути унікальними (жоден не дублюється/не маскує інший)')
})
