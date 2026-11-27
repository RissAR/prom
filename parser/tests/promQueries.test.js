/**
 * Пошук за тегами (01.10.2026): перебір черги запитів одного товару.
 *
 * ПОЛОМКИ, ЯКІ ЛОВИТЬ ЦЕЙ ТЕСТ:
 *  - оголошення, знайдене кількома запитами, губить поєднання, що його
 *    знайшло першим (found_by), або не дописує наступні (found_by_all) —
 *    тоді досвід поєднань (App\Services\CompetitorSearch\ComboStats)
 *    рахується з неправдивих даних;
 *  - лічильник зупинки рахує окремі запити, а не кроки-поєднання: тоді
 *    stopAfter = 2 вичерпується на написаннях першого ж поєднання
 *    («POB1700», «POB-1700», «POB 1700») і до артикула перебір не доходить;
 *  - перебір не зупиняється після stopAfter кроків поспіль без нових
 *    оголошень (зайві звернення до Prom) або зупиняється на розвіднику;
 *  - капча посеред черги не обриває перебір чи потрапляє в журнал запитів;
 *  - капча посеред черги губиться, якщо перші запити щось знайшли: товар
 *    позначається шуканим, решту поєднань не відправлено ніколи.
 *
 * У мережу й браузер тест не ходить: звернення до Prom підставне.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    extractPromProductId, listingKey, startQueryRun, recordQuery, shouldStopBefore, emptyStepsIfClosed, finishQueryRun, runQueries, countSteps,
} from '../modules/marketplaces/promQueries.js'

const card = (id) => ({ url: `https://prom.ua/ua/p${id}-tovar.html`, name: `Товар ${id}`, price: '100' })

/** Підставний Prom: запит → номери карток або капча. Пам'ятає, що в нього питали. */
function fakeProm(answers) {
    const asked = []
    const searchOnce = async (q) => {
        asked.push(q)
        const a = answers[q]
        if (a === 'captcha') return { product_id: 1, results: [], status: 'captcha', status_detail: 'Виявлено CAPTCHA на видачі пошуку' }
        return { product_id: 1, results: (a || []).map(card) }
    }

    return { asked, searchOnce }
}

/** Черга арт. 017003 так, як її будує SearchCombos: написання моделі й артикул без префікса — підряд. */
const CHERHA_017003 = [
    { q: 'Procraft POB1700 1200 Вт', combo: 'brand+model+power' },
    { q: 'Procraft POB-1700 1200 Вт', combo: 'brand+model+power' },
    { q: 'Procraft POB 1700 1200 Вт', combo: 'brand+model+power' },
    { q: 'Procraft POB1700', combo: 'brand+model' },
    { q: 'Procraft POB-1700', combo: 'brand+model' },
    { q: 'Procraft POB 1700', combo: 'brand+model' },
    { q: '017003', combo: 'sku' },
    { q: '17003', combo: 'sku' },
    { q: 'Procraft Фрезер', combo: 'brand+type' },
    { q: 'Фрезер Procraft POB1700 1200 Вт 16000-30000 об/мин цанга 6-8 мм', combo: 'full' },
    { q: 'POB1700', combo: 'model' },
]

test('номер товару Prom з посилання: звичайне й мультитоварне', () => {
    assert.equal(extractPromProductId('https://prom.ua/ua/p1469203105-drel.html'), '1469203105')
    assert.equal(extractPromProductId('https://prom.ua/ua/m9a8b-drel.html?p=2360100242'), '2360100242')
    assert.equal(extractPromProductId(null), null)
    assert.equal(listingKey({ url: 'https://prom.ua/ua/p77-x.html' }), '77')
    assert.equal(listingKey({ url: 'https://example.com/tovar' }), 'https://example.com/tovar')
})

test('оголошення пам’ятає всі поєднання, першим — те, що знайшло його першим', () => {
    const run = startQueryRun({ stopAfter: 2 })
    assert.equal(recordQuery(run, 'brand+model', 'Lelo Hugo 2', [card(1), card(2)]), 2)
    assert.equal(recordQuery(run, 'sku', 'SX0689', [card(2), card(3)]), 1)
    assert.equal(recordQuery(run, 'sku', 'SX0689', [card(2)]), 0)

    const out = finishQueryRun(run, { product_id: 12549, results: [] }, 12549)
    const byId = Object.fromEntries(out.results.map((r) => [listingKey(r), r]))
    assert.equal(byId['1'].found_by, 'brand+model')
    assert.deepEqual(byId['1'].found_by_all, ['brand+model'])
    assert.equal(byId['2'].found_by, 'brand+model')
    assert.deepEqual(byId['2'].found_by_all, ['brand+model', 'sku'])
    assert.deepEqual(byId['3'].found_by_all, ['sku'])
    assert.equal(out.status, null)
    // Журнал — по запиту, як і раніше.
    assert.deepEqual(out.query_log, [
        { combo: 'brand+model', q: 'Lelo Hugo 2', cards: 2, new_cards: 2 },
        { combo: 'sku', q: 'SX0689', cards: 2, new_cards: 1 },
        { combo: 'sku', q: 'SX0689', cards: 1, new_cards: 0 },
    ])
})

test('лічильник зупинки рахує кроки-поєднання, а не окремі запити', () => {
    const run = startQueryRun({ stopAfter: 2 })

    // Крок 1: перший запит дав нове, два інші написання — ні. Крок не порожній.
    recordQuery(run, 'brand+model', 'a', [card(1)])
    assert.equal(shouldStopBefore(run, 'brand+model'), false, 'Усередині кроку не зупиняємось.')
    recordQuery(run, 'brand+model', 'a2', [card(1)])
    recordQuery(run, 'brand+model', 'a3', [])
    assert.equal(emptyStepsIfClosed(run), 0)
    assert.equal(shouldStopBefore(run, 'model'), false)

    // Крок 2 порожній, але це один крок, хоч у ньому два запити.
    recordQuery(run, 'model', 'b', [card(1)])
    recordQuery(run, 'model', 'b2', [])
    assert.equal(emptyStepsIfClosed(run), 1)
    assert.equal(shouldStopBefore(run, 'sku'), false)

    // Крок 3: основний запит порожній, нове дав артикул без префікса — крок не порожній.
    recordQuery(run, 'sku', 'c', [])
    recordQuery(run, 'sku', 'c2', [card(2)])
    assert.equal(emptyStepsIfClosed(run), 0)

    // Кроки 4 і 5 порожні — перед шостим зупинка.
    recordQuery(run, 'brand+type', 'd', [card(2)])
    assert.equal(shouldStopBefore(run, 'full'), false)
    recordQuery(run, 'full', 'e', [])
    assert.equal(shouldStopBefore(run, 'full'), false, 'Інше написання того самого кроку йде завжди.')
    assert.equal(shouldStopBefore(run, 'model+power'), true)

    // Розвідник і товар без межі не зупиняються.
    const explore = startQueryRun({ stopAfter: 1, explore: true })
    recordQuery(explore, 'sku', 'a', [])
    assert.equal(shouldStopBefore(explore, 'full'), false)
    assert.equal(startQueryRun({ stopAfter: 'x' }).stopAfter, 0)
    assert.equal(startQueryRun({}).stopAfter, 0)
})

test('увесь перебір: арт. 017003 — написання не вичерпують межу, зупинка після двох порожніх поєднань', async () => {
    const prom = fakeProm({
        'Procraft POB1700 1200 Вт': [11, 12],
        'Procraft POB-1700 1200 Вт': [11],
        'Procraft POB 1700 1200 Вт': [12],
        'Procraft POB1700': [11],
        '17003': [14],
    })
    const item = { product_id: 650, stopAfter: 2, queries: CHERHA_017003 }

    const out = await runQueries(item, prom.searchOnce)

    // Бренд + модель + потужність — нове; бренд + модель — порожнє (1);
    // артикул — нове з «17003» (лічильник з нуля); тип — порожнє (1); повна
    // назва — порожнє (2). Модель без бренду вже не відправляється.
    assert.deepEqual(prom.asked, CHERHA_017003.slice(0, 10).map((x) => x.q))
    assert.equal(out.product_id, 650)
    assert.deepEqual(out.results.map((r) => listingKey(r)).sort(), ['11', '12', '14'])
    const byId = Object.fromEntries(out.results.map((r) => [listingKey(r), r]))
    assert.equal(byId['14'].found_by, 'sku')
    assert.deepEqual(byId['11'].found_by_all, ['brand+model+power', 'brand+model'])
    assert.equal(out.query_log.length, 10, 'Журнал — рядок на кожен відправлений запит.')
    assert.deepEqual(out.query_log.map((z) => z.new_cards), [2, 0, 0, 0, 0, 0, 0, 1, 0, 0])

    // З межею 1 перебір зупиняється після першого порожнього поєднання,
    // але всі три написання першого поєднання йдуть.
    const odyn = fakeProm({ 'Procraft POB1700 1200 Вт': [11] })
    await runQueries({ ...item, stopAfter: 1 }, odyn.searchOnce)
    assert.deepEqual(odyn.asked, CHERHA_017003.slice(0, 6).map((x) => x.q))

    // Той самий товар розвідником — усі одинадцять запитів.
    const explorer = fakeProm({ POB1700: [13] })
    const all = await runQueries({ ...item, explore: true }, explorer.searchOnce)
    assert.equal(explorer.asked.length, 11)
    assert.equal(all.results[0].found_by, 'model')
})

test('звіт після кожного завершеного кроку — серцебиття для довгого розвідника', async () => {
    assert.equal(countSteps(CHERHA_017003), 6)

    const kroky = []
    const prom = fakeProm({ 'Procraft POB1700 1200 Вт': [11] })
    await runQueries({ product_id: 650, explore: true, queries: CHERHA_017003 }, prom.searchOnce, () => {}, (info) => kroky.push(info))

    assert.deepEqual(kroky.map((k) => `${k.done}/${k.steps} ${k.combo}`), [
        '1/6 brand+model+power', '2/6 brand+model', '3/6 sku', '4/6 brand+type', '5/6 full', '6/6 model',
    ])
    assert.equal(kroky[0].product_id, 650)

    // Збій звіту не зриває перебір.
    const zlamanyi = fakeProm({})
    const out = await runQueries({ product_id: 650, explore: true, queries: CHERHA_017003 }, zlamanyi.searchOnce, () => {}, () => { throw new Error('звіт не дійшов') })
    assert.equal(zlamanyi.asked.length, 11)
    assert.equal(out.query_log.length, 11)
})

test('капча обриває перебір і в журнал не йде; її стан лишається і зі знахідками, і без', async () => {
    const prom = fakeProm({ 'Lelo Hugo 2 Black': [1], 'Lelo Hugo 2': 'captcha', SX0689: [2] })
    const item = {
        product_id: 12549,
        stopAfter: 2,
        queries: [
            { q: 'Lelo Hugo 2 Black', combo: 'brand+model+color' },
            { q: 'Lelo Hugo 2', combo: 'brand+model' },
            { q: 'SX0689', combo: 'sku' },
        ],
    }

    const out = await runQueries(item, prom.searchOnce)
    assert.deepEqual(prom.asked, ['Lelo Hugo 2 Black', 'Lelo Hugo 2'])
    assert.equal(out.status, 'captcha', 'Знайдене до капчі йде разом із нею: товар не вважається обробленим.')
    assert.equal(out.status_detail, 'Виявлено CAPTCHA на видачі пошуку')
    assert.equal(out.results.length, 1)
    assert.deepEqual(out.query_log.map((z) => z.combo), ['brand+model+color'])

    const odrazu = fakeProm({ 'Lelo Hugo 2 Black': 'captcha' })
    const nichoho = await runQueries(item, odrazu.searchOnce)
    assert.equal(nichoho.status, 'captcha')
    assert.deepEqual(nichoho.results, [])
    assert.deepEqual(nichoho.query_log, [])
})

test('розвідник: капча на другому з шести поєднань — знайдене йде зі станом капчі', async () => {
    // Сценарій перевіряльника (01.10.2026): товар-розвідник підбору, арт. 017003,
    // перший запит знайшов два оголошення, другий — капча. Доти підсумок ішов
    // з status = null, і товар позначався шуканим після двох запитів із шести.
    const prom = fakeProm({ 'Procraft POB1700 1200 Вт': [1, 2], 'Procraft POB1700': 'captcha' })
    const item = {
        product_id: 650,
        explore: true,
        stopAfter: 5,
        queries: [
            { q: 'Procraft POB1700 1200 Вт', combo: 'brand+model+power' },
            { q: 'Procraft POB1700', combo: 'brand+model' },
            { q: 'POB1700 1200 Вт', combo: 'model+power' },
            { q: 'POB1700', combo: 'model' },
            { q: 'Procraft Фрезер', combo: 'brand+type' },
            { q: '017003', combo: 'sku' },
        ],
    }

    const out = await runQueries(item, prom.searchOnce)

    assert.equal(prom.asked.length, 2, 'Після капчі решта поєднань не відправляється.')
    assert.equal(out.status, 'captcha')
    assert.equal(out.results.length, 2, 'Знайдене до капчі не губиться.')
    assert.deepEqual(out.query_log.map((z) => z.combo), ['brand+model+power'])
    assert.equal(out.product_id, 650)

    // Без збою — status null, як і раніше.
    const bezZboiu = await runQueries(item, fakeProm({ 'Procraft POB1700 1200 Вт': [1, 2] }).searchOnce)
    assert.equal(bezZboiu.status, null)
    assert.equal(bezZboiu.status_detail, null)
})
