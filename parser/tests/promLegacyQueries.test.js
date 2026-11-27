/**
 * Старий шлях пошуку конкурентів (товар без черги поєднань тегів): основний
 * запит і запасні по черзі, знайдене зливається (prom.js, runLegacyQueries).
 *
 * ПОЛОМКИ, ЯКІ ЛОВИТЬ ЦЕЙ ТЕСТ:
 *  - капча посеред черги губиться, якщо перші запити щось знайшли: підсумок
 *    іде з status = null, сервер позначає товар шуканим, решту запитів не
 *    відправлено ніколи, сесія проксі не оновлюється;
 *  - після капчі перебір іде далі й поглиблює блокування;
 *  - те саме оголошення з двох запитів потрапляє в підсумок двічі.
 *
 * У мережу й браузер тест не ходить: звернення до Prom підставне. Товар —
 * смарт-масажер LELO Hugo 2 Black, арт. SX0689.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runLegacyQueries } from '../modules/marketplaces/prom.js'

const card = (id) => ({ url: `https://prom.ua/ua/p${id}-lelo-hugo.html`, prom_product_id: String(id), name: `LELO Hugo 2 ${id}`, price: '9500' })

/** Підставний Prom: запит → номери карток або капча. Пам'ятає, що в нього питали. */
function fakeProm(answers) {
    const asked = []
    const searchOnce = async (q) => {
        asked.push(q)
        const a = answers[q]
        if (a === 'captcha') return { product_id: 12549, results: [], status: 'captcha', status_detail: 'Виявлено CAPTCHA на видачі пошуку' }

        return { product_id: 12549, results: (a || []).map(card) }
    }

    return { asked, searchOnce }
}

const tykho = () => {}

/** Арт. SX0689: основний запит і два запасні. */
const item = { product_id: 12549, query: 'LELO Hugo 2 Black', fallback_queries: ['Lelo Hugo 2', 'SX0689'], maxPrice: 9999 }

test('капча посеред черги — знайдене йде разом зі станом капчі, далі перебір не йде', async () => {
    const prom = fakeProm({ 'LELO Hugo 2 Black': [1, 2], 'Lelo Hugo 2': 'captcha', SX0689: [3] })

    const out = await runLegacyQueries(item, prom.searchOnce, tykho)

    assert.deepEqual(prom.asked, ['LELO Hugo 2 Black', 'Lelo Hugo 2'], 'Після капчі артикул не запитується.')
    assert.equal(out.status, 'captcha', 'Товар не вважається обробленим: сервер не поставить позначку «шукано».')
    assert.equal(out.status_detail, 'Виявлено CAPTCHA на видачі пошуку')
    assert.deepEqual(out.results.map((r) => r.prom_product_id), ['1', '2'], 'Знайдене до капчі не губиться.')
    assert.equal(out.product_id, 12549)
})

test('без збою — усі запити, знайдене злито без повторів, status null', async () => {
    const prom = fakeProm({ 'LELO Hugo 2 Black': [1, 2], 'Lelo Hugo 2': [2, 3], SX0689: [3, 4] })

    const out = await runLegacyQueries(item, prom.searchOnce, tykho)

    assert.deepEqual(prom.asked, ['LELO Hugo 2 Black', 'Lelo Hugo 2', 'SX0689'])
    assert.deepEqual(out.results.map((r) => r.prom_product_id), ['1', '2', '3', '4'])
    assert.equal(out.status, null)
    assert.equal(out.status_detail, null)
})

test('капча на першому запиті — порожньо зі станом капчі, як і доти', async () => {
    const prom = fakeProm({ 'LELO Hugo 2 Black': 'captcha' })

    const out = await runLegacyQueries(item, prom.searchOnce, tykho)

    assert.deepEqual(prom.asked, ['LELO Hugo 2 Black'])
    assert.equal(out.status, 'captcha')
    assert.deepEqual(out.results, [])
})

test('старий формат пакета: одна запасна однина fallback_query', async () => {
    const prom = fakeProm({ SX0689: [5] })

    const out = await runLegacyQueries({ product_id: 12549, query: 'LELO Hugo 2 Black', fallback_query: 'SX0689' }, prom.searchOnce, tykho)

    assert.deepEqual(prom.asked, ['LELO Hugo 2 Black', 'SX0689'])
    assert.deepEqual(out.results.map((r) => r.prom_product_id), ['5'])
    assert.equal(out.status, null)
})
