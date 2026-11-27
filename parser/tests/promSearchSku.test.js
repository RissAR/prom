/**
 * Артикул продавця з картки видачі Prom (21.09.2026).
 *
 * ПОЛОМКА, ЯКУ ЛОВИТЬ ЦЕЙ ТЕСТ: картка видачі йшла в search-results без
 * ключа sku, тому правила «артикул продавця = наш» і «= наш інший товар»
 * (App\Services\CompetitorMatcher) для щойно знайдених кандидатів мовчали.
 *
 * Фрагмент tests/fixtures/prom-search-apollo.html — справжня видача
 * «Procraft PS800PRO» від 21.09: картки й об'єкти товарів зі стану
 * window.ApolloCacheState, обрізані до потрібних полів. У мережу тест не
 * ходить.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apolloStateFromHtml, skuMapFromApollo, attachSku } from '../modules/marketplaces/promSearchSku.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const html = fs.readFileSync(path.join(here, 'fixtures', 'prom-search-apollo.html'), 'utf8')

/** Посилання карток фрагмента — так, як їх читає prom.js. */
function cardsFromFragment(text) {
    return [...text.matchAll(/data-qaid="product_block" data-product-id="(\d+)"><a data-qaid="product_link" href="([^"]+)"/g)]
        .map((m) => ({ attrId: m[1], url: 'https://prom.ua' + m[2] }))
}

test('стан Apollo читається з тексту сторінки, ключі з лапками всередині не ламають розбір', () => {
    const state = apolloStateFromHtml(html)
    assert.ok(state && state._FAST_CACHE, 'window.ApolloCacheState не розібрано')
})

test('номер товару → артикул продавця: 5 справжніх товарів видачі', () => {
    const map = skuMapFromApollo(apolloStateFromHtml(html))
    assert.deepEqual(map, {
        2539328666: '000010180',
        3130055254: 'KM-70',
        1469203105: 'PS800Pro KT',
        2523548292: '000010180-PS800PRO',
        2360100242: 'PS800PRO',
    })
})

test('артикул дістається своїй картці: зіставлення за номером у посиланні', () => {
    const cards = cardsFromFragment(html)
    assert.equal(cards.length, 5)
    const found = attachSku(cards, skuMapFromApollo(apolloStateFromHtml(html)))
    assert.equal(found, 5)
    const byId = Object.fromEntries(cards.map((c) => [c.attrId, c.sku]))
    assert.equal(byId['1469203105'], 'PS800Pro KT')
    assert.equal(byId['2360100242'], 'PS800PRO')
})

test('картка, якої немає в стані, і сторінка без стану — sku = null, без вигадок', () => {
    const cards = [{ url: 'https://prom.ua/ua/p999-nema.html' }, { url: 'https://prom.ua/click?p=1469203105&t=1' }]
    const found = attachSku(cards, skuMapFromApollo(apolloStateFromHtml(html)))
    assert.equal(found, 1)
    assert.equal(cards[0].sku, null)
    assert.equal(cards[1].sku, 'PS800Pro KT')
    assert.equal(apolloStateFromHtml('<html>без стану</html>'), null)
    assert.deepEqual(skuMapFromApollo(null), {})
})

test('prom.js передає артикул у результат пошуку', () => {
    const src = fs.readFileSync(path.join(here, '..', 'modules', 'marketplaces', 'prom.js'), 'utf8')
    assert.match(src, /import \{ skuMapFromApollo, attachSku \} from '\.\/promSearchSku\.js'/)
    assert.match(src, /page\.evaluate\(skuMapFromApollo\)/)
    assert.match(src, /attachSku\(results,/)
})
