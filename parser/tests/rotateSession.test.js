import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { startTargetServer, startIpServer, startFakeProxy, muteConsole } from './rotate-helpers.js'

/**
 * Ротація sticky-сесії проксі в HTTP-рушії (parserHttp.js) на CAPTCHA/429.
 *
 * Перевіряється ПОВЕДІНКА рушія, а не мережа: цільові сторінки, сервіс
 * зовнішньої IP і сам проксі — локальні заглушки, реальний
 * /api/parser/rotate-session не смикається взагалі (він пише в базу).
 */

// Оточення читається модулями на import, тож ставимо ДО динамічного імпорту.
const ip = await startIpServer()
process.env.PARSER_IP_CHECK_URL = ip.url
// 2 посилання на чанк — щоб «чанк із капчею» і «наступний чанк» були різними
// подіями, як у бою при CONCURRENCY=20.
process.env.PARSER_HTTP_CONCURRENCY = '2'
// Порожній список кроків = пауза-backstop фактично вимкнена. Інакше кожен
// тест із капчею чекав би 5 РЕАЛЬНИХ хвилин: кроки задаються лише в
// хвилинах. Предмет цих тестів — ротація; паузу перевіряють не тут.
process.env.PARSER_CAPTCHA_PAUSE_STEPS_MIN = '0'

const { parserHttp } = await import('../modules/parserHttp.js')
const { STATUS } = await import('../modules/classify.js')

const OLD_LOGIN = 'brd-customer-hl_9568__sessid.OLDSESSION'
const NEW_LOGIN = 'brd-customer-hl_9568__sessid.NEWSESSION'

const item = (id, path, target) => ({
    id,
    url: target.url(path),
    product_id: id * 10,
    competitor_id: 5,
    marketplace_id: 1,
})

/** Прогін рушія з приглушеною консоллю (див. muteConsole — інакше падає сам node --test). */
async function runEngine(data, proxyConfig, onSessionRotate) {
    const m = muteConsole()
    try {
        const res = await parserHttp(data, 'prom', null, null, null, proxyConfig, {}, onSessionRotate)
        return { res, lines: m.lines }
    } finally {
        m.restore()
    }
}

/** Стандартний прогін: 2 «поганих» посилання в 1-му чанку, 2 успішних у 2-му. */
async function runWith({ badPath = '/captcha.html', proxyConfig, onSessionRotate }) {
    const target = await startTargetServer()
    const data = [
        item(1, badPath, target),
        item(2, badPath, target),
        item(3, '/ok.html', target),
        item(4, '/ok.html', target),
    ]
    const out = await runEngine(data, proxyConfig, onSessionRotate)
    target.srv.close()
    return out
}

after(() => ip.srv.close())

test('R1: ротація викликається на CAPTCHA — рівно раз, з reason captcha_or_429', async () => {
    const proxy = await startFakeProxy()
    const calls = []
    const { res } = await runWith({
        proxyConfig: { server: proxy.server, username: OLD_LOGIN, password: 'pw' },
        onSessionRotate: async (reason) => {
            calls.push(reason)
            return null
        },
    })
    proxy.srv.close()

    // Один чанк із капчею -> один виклик. Другий чанк чистий -> більше не
    // смикаємо: ротація на ПОДІЮ, а не «раз на N сторінок».
    assert.deepEqual(calls, ['captcha_or_429'])
    assert.equal(res.statusCounts[STATUS.CAPTCHA], 2)
    assert.equal(res.products.length, 2)
})

test('R2: ротація викликається і на HTTP 429', async () => {
    const proxy = await startFakeProxy()
    const calls = []
    const { res } = await runWith({
        badPath: '/429.html',
        proxyConfig: { server: proxy.server, username: OLD_LOGIN, password: 'pw' },
        onSessionRotate: async (reason) => {
            calls.push(reason)
            return null
        },
    })
    proxy.srv.close()

    assert.deepEqual(calls, ['captcha_or_429'])
    assert.equal(res.statusCounts[STATUS.HTTP_429], 2)
})

test('R3: чистий прогін без блокувань ротацію НЕ викликає', async () => {
    const proxy = await startFakeProxy()
    const target = await startTargetServer()
    const calls = []
    await runEngine(
        [item(1, '/ok.html', target), item(2, '/ok.html', target)],
        { server: proxy.server, username: OLD_LOGIN, password: 'pw' },
        async (reason) => { calls.push(reason); return null },
    )
    target.srv.close()
    proxy.srv.close()

    assert.equal(calls.length, 0)
})

test('R4: новий proxyConfig застосовується до ВСІХ наступних запитів, externalIp перезаміряно', async () => {
    const proxy = await startFakeProxy()
    const ipBefore = ip.issued.length

    const { res, lines } = await runWith({
        proxyConfig: { server: proxy.server, username: OLD_LOGIN, password: 'pw' },
        onSessionRotate: async () => ({ server: proxy.server, username: NEW_LOGIN, password: 'pw' }),
    })
    proxy.srv.close()

    // Логіни тунелів — це те, що РЕАЛЬНО пішло в мережу.
    const firstNew = proxy.logins.indexOf(NEW_LOGIN)
    assert.ok(firstNew > 0, `новий логін не з'явився взагалі: ${JSON.stringify(proxy.logins)}`)
    assert.ok(proxy.logins.slice(0, firstNew).every((l) => l === OLD_LOGIN), 'до ротації мав бути лише старий логін')
    assert.ok(proxy.logins.slice(firstNew).every((l) => l === NEW_LOGIN), 'після ротації старий логін не має вигулькувати')

    // Рівно 3 звернення до сервісу IP: IP сервера (прямо), стартовий замір,
    // перезамір після ротації. Заглушка щоразу віддає НОВУ адресу, тож збіг
    // неможливий випадково.
    assert.equal(ip.issued.length - ipBefore, 3)
    assert.equal(res.externalIp, ip.issued[ip.issued.length - 1])
    assert.notEqual(res.externalIp, ip.issued[ipBefore + 1])
    assert.ok(lines.some((l) => l.includes('Sticky-сесію оновлено') && l.includes(res.externalIp)))

    // Прогін при цьому лишився повноцінним.
    assert.equal(res.products.length, 2)
})

test('R5: rotated:false (колбек повернув null) — прогін триває на старому конфігу', async () => {
    const proxy = await startFakeProxy()
    const ipBefore = ip.issued.length

    const { res } = await runWith({
        proxyConfig: { server: proxy.server, username: OLD_LOGIN, password: 'pw' },
        // Саме так поводиться run.js::onSessionRotate, коли сервер відповів
        // {rotated:false} — проксі не sticky, міняти нічого.
        onSessionRotate: async () => null,
    })
    proxy.srv.close()

    assert.ok(proxy.logins.length > 0)
    assert.ok(proxy.logins.every((l) => l === OLD_LOGIN), 'конфіг не мав змінитись')
    // Зайвого перезаміру IP теж не мало бути: змінювати нічого.
    assert.equal(ip.issued.length - ipBefore, 2)
    assert.equal(res.products.length, 2)
    assert.equal(res.statusCounts[STATUS.CAPTCHA], 2)
})

test('R6: без проксі ротація не викликається взагалі', async () => {
    const calls = []
    const { res } = await runWith({
        proxyConfig: null,
        onSessionRotate: async (reason) => { calls.push(reason); return null },
    })

    assert.equal(calls.length, 0, 'сесія існує лише в логіні проксі — ротувати нічого')
    assert.equal(res.products.length, 2)
})

test('R7: колбек не переданий взагалі (старий виклик на 7 аргументів) — рушій працює як раніше', async () => {
    const proxy = await startFakeProxy()
    const { res } = await runWith({
        proxyConfig: { server: proxy.server, username: OLD_LOGIN, password: 'pw' },
        onSessionRotate: undefined,
    })
    proxy.srv.close()

    assert.equal(res.products.length, 2)
    assert.equal(res.statusCounts[STATUS.CAPTCHA], 2)
})

test('R8: збій ендпоінта ротації не валить прогін (reject)', async () => {
    const proxy = await startFakeProxy()
    const { res } = await runWith({
        proxyConfig: { server: proxy.server, username: OLD_LOGIN, password: 'pw' },
        onSessionRotate: async () => { throw new Error('ECONNREFUSED api') },
    })
    proxy.srv.close()

    // Головне: дійшли до кінця й не втратили результати другого чанка.
    assert.equal(res.products.length, 2)
    assert.ok(proxy.logins.every((l) => l === OLD_LOGIN))
})

test('R9: синхронний виняток у колбеку теж не валить прогін', async () => {
    const proxy = await startFakeProxy()
    const { res } = await runWith({
        proxyConfig: { server: proxy.server, username: OLD_LOGIN, password: 'pw' },
        // НЕ async: такий колбек кидає ДО створення промісу, і .catch() на
        // результаті виклику тут не врятував би — саме тому в рушії try/catch.
        onSessionRotate: () => { throw new Error('boom') },
    })
    proxy.srv.close()

    assert.equal(res.products.length, 2)
})

test('R10: сміття замість proxyConfig від ендпоінта ігнорується, а не ламає транспорт', async () => {
    const proxy = await startFakeProxy()
    const { res } = await runWith({
        proxyConfig: { server: proxy.server, username: OLD_LOGIN, password: 'pw' },
        // Відповідь без 'server' (напр. сервер віддав proxy: {}) —
        // parseProxyConfig() дає null, і рушій має лишитись на старому.
        onSessionRotate: async () => ({ username: NEW_LOGIN }),
    })
    proxy.srv.close()

    assert.ok(proxy.logins.every((l) => l === OLD_LOGIN))
    assert.equal(res.products.length, 2)
})
