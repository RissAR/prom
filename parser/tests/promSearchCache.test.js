/**
 * Пам'ять запитів одного пошуку (01.10.2026): однаковий запит в одному
 * пошуку не йде до Prom удруге.
 *
 * ПОЛОМКИ, ЯКІ ЛОВИТЬ ЦЕЙ ТЕСТ:
 *  - ключ лише за текстом: розмір сукні з іншою ціною дістав би чужу видачу
 *    (межа ціни в адресі Prom інша — видача інша);
 *  - у пам'ять потрапляє вже відсіяна видача: оголошення, відхилене для
 *    одного розміру, зникло б і для іншого, або навпаки — повернулося б;
 *  - у пам'ять потрапляє капча чи помилка мережі: усі наступні товари з тим
 *    самим запитом отримали б «капчу» без жодного звернення до Prom;
 *  - у пам'ять потрапляє порожня видача: «0 карток» буває й тоді, коли
 *    картки не з'явились за 15 с, і всі розміри з тією самою адресою
 *    отримали б 0 на 30 хв без повторного запиту;
 *  - пам'ять росте без меж: LRU не витісняє найстаріший запис;
 *  - товари одного зрізу (PARSER_CONCURRENCY ідуть одночасно) з однаковою
 *    адресою звертаються до Prom кожен сам, бо першої видачі в пам'яті ще
 *    немає (на №120 так пропадало дві третини повторів);
 *  - капча чи виняток першого звернення передається тим, хто його чекав;
 *  - запис «у польоті» не прибирається, і адреса чекає вічно;
 *  - різні адреси чекають одна одну.
 *
 * У мережу й браузер тест не ходить: звернення до Prom підставне. Справжні
 * товари — сукня Noir Handmade F348 (арт. SX2089–SX2097, 9 розмірів).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSearchCache, searchOnceCached, filterForItem, SEARCH_CACHE_MAX, SEARCH_CACHE_TTL_MS } from '../modules/marketplaces/promSearchCache.js'
import { buildSearchUrl } from '../modules/marketplaces/prom.js'
import { runQueries } from '../modules/marketplaces/promQueries.js'

const card = (id, extra = {}) => ({ url: `https://prom.ua/ua/p${id}-plattia.html`, name: `Сукня F348 ${id}`, price: '3100', company_id: String(1000 + id), seller_name: `Магазин ${id}`, ...extra })

/** Підставний Prom: рахує справжні звернення за адресою. */
function fakeProm(answer) {
    const calls = []
    const fetchFresh = (url) => async () => {
        calls.push(url)
        return answer(url, calls.length)
    }

    return { calls, fetchFresh }
}

const nichoho = { companyIds: new Set(), names: new Set() }

/** Відповідь Prom, яку тест віддає вручну, коли треба: звернення «в польоті». */
function deferred() {
    let resolve
    let reject
    const promise = new Promise((res, rej) => {
        resolve = res
        reject = rej
    })

    return { promise, resolve, reject }
}

test('той самий запит для двох товарів — до Prom один раз, другий бере з пам’яті', async () => {
    const cache = createSearchCache()
    const prom = fakeProm(() => ({ raw: [card(1), card(2)], stats: { cardsSeen: 2, usable: 2, scrolls: 0, state: 'зібрано' } }))
    // Два розміри з однаковою ціною й закупкою — однакова адреса.
    const url = buildSearchUrl('F348', 3144, 2100)
    const zPamyati = []

    const pershyi = await searchOnceCached(cache, url, prom.fetchFresh(url), () => zPamyati.push('арт. SX2089'))
    const druhyi = await searchOnceCached(cache, url, prom.fetchFresh(url), () => zPamyati.push('арт. SX2090'))

    assert.equal(prom.calls.length, 1, 'До Prom — один раз.')
    assert.equal(pershyi.fromCache, false)
    assert.equal(druhyi.fromCache, true)
    assert.deepEqual(zPamyati, ['арт. SX2090'], 'Рядок «♻️ … видача з пам’яті» — лише для другого.')
    assert.deepEqual(druhyi.raw.map((c) => c.url), pershyi.raw.map((c) => c.url))
    assert.notEqual(druhyi.raw[0], pershyi.raw[0], 'Картки з пам’яті — копії, товари не ділять один об’єкт.')
})

test('інша межа ціни — інша адреса, до Prom двічі', async () => {
    const cache = createSearchCache()
    const prom = fakeProm(() => ({ raw: [card(1)], stats: null }))
    const s = buildSearchUrl('F348', 3144, 2100)
    const m = buildSearchUrl('F348', 3289, 2100)
    const zakupka = buildSearchUrl('F348', 3144, 2200)

    await searchOnceCached(cache, s, prom.fetchFresh(s))
    await searchOnceCached(cache, m, prom.fetchFresh(m))
    await searchOnceCached(cache, zakupka, prom.fetchFresh(zakupka))
    await searchOnceCached(cache, s, prom.fetchFresh(s))

    assert.deepEqual(prom.calls, [s, m, zakupka], 'Кожна межа ціни — окреме звернення; повтор першої — з пам’яті.')
})

test('капча, помилки й порожня видача не запам’ятовуються', async () => {
    const cache = createSearchCache()
    const url = buildSearchUrl('F348', 3144, 0)
    const prom = fakeProm((u, n) => (n === 1
        ? { status: 'captcha', status_detail: 'Виявлено CAPTCHA на видачі пошуку' }
        : { raw: [card(1)], stats: null }))

    const kapcha = await searchOnceCached(cache, url, prom.fetchFresh(url))
    assert.equal(kapcha.status, 'captcha')
    assert.equal(cache.has(url), false)

    const pislia = await searchOnceCached(cache, url, prom.fetchFresh(url))
    assert.equal(prom.calls.length, 2, 'Після капчі — нове звернення до Prom.')
    assert.equal(pislia.raw.length, 1)

    // Порожня видача: у SX2089 картки не з'явились за 15 с (Prom повільно
    // віддав сторінку). SX2090 з тією самою адресою звертається до Prom сам.
    const porozhnia = buildSearchUrl('F348', 3144, 2100)
    const prom2 = fakeProm((u, n) => (n === 1
        ? { raw: [], stats: { cardsSeen: 0, usable: 0, scrolls: 0, state: 'порожня видача' } }
        : { raw: [card(1), card(2)], stats: null }))
    const sx2089 = await searchOnceCached(cache, porozhnia, prom2.fetchFresh(porozhnia))
    assert.deepEqual(sx2089.raw, [])
    assert.equal(cache.has(porozhnia), false, 'Порожня видача в пам’ять не йде.')

    const sx2090 = await searchOnceCached(cache, porozhnia, prom2.fetchFresh(porozhnia))
    assert.equal(prom2.calls.length, 2, 'Наступний розмір звертається до Prom сам.')
    assert.equal(sx2090.fromCache, false)
    assert.equal(sx2090.raw.length, 2, 'І цього разу Prom віддав картки.')
    assert.equal(cache.has(porozhnia), true, 'Видача з картками — у пам’яті.')
})

test('порожня видача в польоті ділиться з тими, хто чекав, але в пам’ять не йде', async () => {
    const cache = createSearchCache()
    const url = buildSearchUrl('F348', 3144, 2100)
    const vidpovid = deferred()
    let zvernen = 0
    const fetchFresh = () => {
        zvernen++

        return vidpovid.promise
    }

    // SX2089 і SX2090 в одному зрізі: той самий момент — та сама відповідь.
    const a = searchOnceCached(cache, url, fetchFresh)
    const b = searchOnceCached(cache, url, fetchFresh)
    vidpovid.resolve({ raw: [], stats: { cardsSeen: 0, usable: 0, scrolls: 0, state: 'порожня видача' } })
    const [ra, rb] = await Promise.all([a, b])

    assert.equal(zvernen, 1, 'Одночасні товари ділять одне звернення.')
    assert.deepEqual(ra.raw, [])
    assert.equal(rb.shared, true)
    assert.deepEqual(rb.raw, [])
    assert.equal(cache.has(url), false, 'У пам’ять порожня видача не пішла.')
    assert.equal(cache.pending.size, 0)

    // SX2091 — уже після: звертається до Prom сам.
    const c = await searchOnceCached(cache, url, async () => {
        zvernen++

        return { raw: [card(3)], stats: null }
    })
    assert.equal(zvernen, 2)
    assert.equal(c.fromCache, false)
    assert.deepEqual(c.raw.map((x) => x.url), [card(3).url])
})

test('відсів «відхилені для цього товару» — щоразу заново, і для видачі з пам’яті', async () => {
    const cache = createSearchCache()
    const url = buildSearchUrl('F348', 3144, 2100)
    const prom = fakeProm(() => ({ raw: [card(1), card(2), card(3, { company_id: '777' })], stats: null }))
    const zablokovani = { companyIds: new Set(['777']), names: new Set() }

    // Для арт. SX2089 оголошення p1 раніше відхилили, для SX2090 — p2.
    const a = await searchOnceCached(cache, url, prom.fetchFresh(url))
    const dlyaA = filterForItem(a.raw, zablokovani, new Set(['1']))
    const b = await searchOnceCached(cache, url, prom.fetchFresh(url))
    const dlyaB = filterForItem(b.raw, zablokovani, new Set(['2']))

    assert.equal(prom.calls.length, 1)
    assert.deepEqual(dlyaA.results.map((c) => c.url), [card(2).url])
    assert.deepEqual({ blocked: dlyaA.blocked, rejected: dlyaA.rejected }, { blocked: 1, rejected: 1 })
    assert.deepEqual(dlyaB.results.map((c) => c.url), [card(1).url], 'Відхилене для одного розміру лишається придатним для іншого.')
    assert.equal(b.raw.length, 3, 'У пам’яті — сира видача до відсіву.')
})

test('LRU витісняє найстаріший, термін — 30 хвилин', () => {
    let zaraz = 0
    const cache = createSearchCache({ max: 2, now: () => zaraz })
    cache.set('a', { raw: [] })
    cache.set('b', { raw: [] })
    assert.ok(cache.get('a'), 'a щойно використали — він тепер найсвіжіший.')
    cache.set('c', { raw: [] })
    assert.equal(cache.has('b'), false, 'Витіснено найдавніше використаний — b.')
    assert.equal(cache.has('a'), true)
    assert.equal(cache.size, 2)

    zaraz = SEARCH_CACHE_TTL_MS + 1
    assert.equal(cache.get('a'), undefined, 'Через 30 хвилин видача застаріла.')
    assert.equal(cache.has('a'), false)

    assert.equal(SEARCH_CACHE_MAX, 200)
    assert.equal(SEARCH_CACHE_TTL_MS, 30 * 60 * 1000)
})

test('журнал і зупинка рахують запит з пам’яті як звичайний', async () => {
    const cache = createSearchCache()
    const prom = fakeProm(() => ({ raw: [card(1), card(2)], stats: null }))
    const item = (id, price) => ({
        product_id: id,
        maxPrice: price,
        minPrice: 2100,
        stopAfter: 1,
        queries: [{ q: 'Noir Handmade F348', combo: 'brand+model' }, { q: 'F348', combo: 'model' }],
    })
    const searchOnce = (it) => async (q) => {
        const url = buildSearchUrl(q, it.maxPrice, it.minPrice)
        const v = await searchOnceCached(cache, url, prom.fetchFresh(url))
        return { product_id: it.product_id, results: filterForItem(v.raw, nichoho, new Set()).results }
    }

    const sx2089 = item(11301, 3144)
    const sx2090 = item(11302, 3144)
    const a = await runQueries(sx2089, searchOnce(sx2089))
    const b = await runQueries(sx2090, searchOnce(sx2090))

    assert.equal(prom.calls.length, 2, 'Два різні запити першого розміру; другий розмір — увесь з пам’яті.')
    assert.deepEqual(b.query_log, a.query_log, 'Журнал другого товару — такий самий, як після справжніх звернень.')
    assert.deepEqual(b.query_log.map((z) => z.new_cards), [2, 0])
    assert.equal(b.results.length, 2)
})

test('два товари зрізу одночасно з однаковою адресою — до Prom один раз, обидва з картками', async () => {
    const cache = createSearchCache()
    const url = buildSearchUrl('F348', 3144, 2100)
    const prom = deferred()
    let zvernen = 0
    const fetchFresh = () => {
        zvernen++

        return prom.promise
    }
    const spilni = []

    // Арт. SX2089 і SX2090 (id 11301, 11302) — один зріз, однакові ціна й закупка.
    const a = searchOnceCached(cache, url, fetchFresh, () => {}, () => spilni.push('арт. SX2089'))
    const b = searchOnceCached(cache, url, fetchFresh, () => {}, () => spilni.push('арт. SX2090'))
    assert.equal(cache.pending.size, 1, 'У польоті — одне звернення.')

    prom.resolve({ raw: [card(1), card(2)], stats: { cardsSeen: 2, usable: 2, scrolls: 2, state: 'зібрано' } })
    const [ra, rb] = await Promise.all([a, b])

    assert.equal(zvernen, 1, 'До Prom — один раз.')
    assert.equal(ra.fromCache, false)
    assert.equal(rb.shared, true)
    assert.deepEqual(spilni, ['арт. SX2090'], 'Рядок «♻️ … спільна з паралельним запитом» — лише для того, хто чекав.')
    assert.deepEqual(rb.raw.map((c) => c.url), [card(1).url, card(2).url])
    assert.notEqual(rb.raw[0], ra.raw[0], 'Картки — копії, товари не ділять один об’єкт.')
    assert.deepEqual(rb.stats, ra.stats)
    assert.equal(cache.pending.size, 0, 'Після звернення запис у польоті прибрано.')
    assert.equal(cache.has(url), true, 'Видача — у пам’яті для наступних зрізів.')
})

test('капча першого — той, хто чекав, звертається до Prom сам, а третій чекає вже його', async () => {
    const cache = createSearchCache()
    const url = buildSearchUrl('F348', 3144, 2100)
    const persha = deferred()
    const zvernennia = []
    const svoie = (art) => async () => {
        zvernennia.push(art)

        return { raw: [card(1)], stats: null }
    }

    const a = searchOnceCached(cache, url, () => {
        zvernennia.push('арт. SX2089')

        return persha.promise
    })
    const b = searchOnceCached(cache, url, svoie('арт. SX2090'))
    const c = searchOnceCached(cache, url, svoie('арт. SX2091'))

    persha.resolve({ status: 'captcha', status_detail: 'Виявлено CAPTCHA на видачі пошуку' })
    const [ra, rb, rc] = await Promise.all([a, b, c])

    assert.equal(ra.status, 'captcha')
    assert.deepEqual(zvernennia, ['арт. SX2089', 'арт. SX2090'], 'Капча не передається: другий звертається сам, третій бере його видачу.')
    assert.equal(rb.status, undefined)
    assert.equal(rb.fromCache, false)
    assert.deepEqual(rb.raw.map((x) => x.url), [card(1).url])
    assert.equal(rc.shared, true)
    assert.deepEqual(rc.raw.map((x) => x.url), [card(1).url])
    assert.equal(cache.pending.size, 0)
    assert.equal(cache.has(url), true, 'У пам’яті — видача другого, капчі там немає.')
})

test('виняток першого — у нього виняток, як і доти; той, хто чекав, звертається сам', async () => {
    const cache = createSearchCache()
    const url = buildSearchUrl('F348', 3144, 2100)
    const persha = deferred()
    let druhyi = 0

    const a = searchOnceCached(cache, url, () => persha.promise)
    const b = searchOnceCached(cache, url, async () => {
        druhyi++

        return { raw: [card(2)], stats: null }
    })

    persha.reject(new Error('page.goto: Timeout 30000ms exceeded'))
    await assert.rejects(a, /Timeout/)
    const rb = await b

    assert.equal(druhyi, 1)
    assert.deepEqual(rb.raw.map((x) => x.url), [card(2).url])
    assert.equal(cache.pending.size, 0, 'Запис у польоті прибрано і після винятку.')
})

test('різні адреси — паралельно, без чекання одна одної', async () => {
    const cache = createSearchCache()
    const s = buildSearchUrl('F348', 3144, 2100)
    const m = buildSearchUrl('F348', 3289, 2100)
    const vidpovidS = deferred()
    const vidpovidM = deferred()
    const pishly = []

    const a = searchOnceCached(cache, s, () => {
        pishly.push('S')

        return vidpovidS.promise
    })
    const b = searchOnceCached(cache, m, () => {
        pishly.push('M')

        return vidpovidM.promise
    })
    assert.deepEqual(pishly, ['S', 'M'], 'Обидва звернення пішли одразу.')
    assert.equal(cache.pending.size, 2)

    vidpovidM.resolve({ raw: [card(2)], stats: null })
    const rb = await b
    assert.deepEqual(rb.raw.map((x) => x.url), [card(2).url], 'Друга адреса не чекає першої.')
    assert.equal(cache.pending.size, 1)

    vidpovidS.resolve({ raw: [card(1)], stats: null })
    await a
    assert.equal(cache.pending.size, 0)
})
