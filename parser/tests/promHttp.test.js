import test from 'node:test'
import assert from 'node:assert/strict'
import { parsePromHtml } from '../modules/marketplaces/promHttp.js'

/**
 * Пастки розбору сирого HTML, на яких падала регулярочна версія promHttp.js.
 * Кожен кейс — мінімальний синтетичний фрагмент розмітки Prom, а очікуване
 * значення — те, що на тому самому HTML дає браузерний parseProm() (DOM).
 * Тести навмисно перевіряють ПОВЕДІНКУ, а не реалізацію: якщо колись
 * повернемось з node-html-parser на щось інше, вони мають лишитись валідними.
 */

const ITEM = { id: 1, product_id: 10, competitor_id: 5, marketplace_id: 1 }
const ITEM_NEW = { ...ITEM, competitor_id: null }

const page = (main, extra = '') => `<!doctype html><html><body>
<div data-qaid="main_product_info">${main}</div>
${extra}
</body></html>`

test('A1: інлайн-скрипт із "</div>" усередині картки не обриває картку', () => {
    const html = page(`
        <div class="chat"><script>var end = "</div>";</script></div>
        <div data-qaid="product_price" data-qaprice="8500">8 500 грн</div>
    `)
    // Регулярочна версія рахувала </div> усередині <script> і закривала картку
    // ДО ціни — ціна знаходилась лише випадково, через фолбек по документу.
    assert.equal(parsePromHtml(html, ITEM).price, '8500')
})

test('A2: ціни немає в картці — беремо NO_PRICE, а не ціну "схожого товару"', () => {
    const html = page(
        '<div data-qaid="product_name">Наш товар</div>',
        '<section id="similar"><div data-qaid="product_price" data-qaprice="99999">99 999 грн</div></section>',
    )
    const res = parsePromHtml(html, ITEM)
    // Порожня ціна далі стає NO_PRICE у decideAttemptStatus(). Раніше сюди
    // потрапляла ціна ЧУЖОГО товару зі статусом «успішно».
    assert.equal(res.price, '')
})

test('A1+A2 разом: скрипт у картці НЕ має призводити до хибного NO_PRICE', () => {
    const html = page(
        `<div class="gallery"><script>if (a < b && c > d) { render("</div>") }</script></div>
         <div data-qaid="product_price" data-qaprice="1234.50">1 234,50 грн</div>`,
        '<section><div data-qaid="product_price" data-qaprice="777">777</div></section>',
    )
    assert.equal(parsePromHtml(html, ITEM).price, '1234.50')
})

test('A4: ">" у значенні атрибута не ховає елемент', () => {
    const html = page('<span data-tip="a > b" data-qaid="product_price" data-qaprice="555">555 грн</span>')
    assert.equal(parsePromHtml(html, ITEM).price, '555')
})

test('A4: ">" в атрибуті самого контейнера картки не «губить» картку', () => {
    const html = `<!doctype html><html><body>
        <div data-tip="ціна > 0" data-qaid="main_product_info">
            <div data-qaid="product_price" data-qaprice="42">42 грн</div>
        </div></body></html>`
    const res = parsePromHtml(html, ITEM)
    assert.equal(res.error_type, undefined)
    assert.equal(res.price, '42')
})

test('A5: HTML-сутності розкодовуються так само, як у браузері', () => {
    const html = page(
        `<div data-qaid="product_price" data-qaprice="10">10</div>
         <div data-qaid="product_name">Ноутбук &laquo;Acer&raquo; 15&deg; &times; 2 &amp; більше&hellip;</div>`,
    )
    assert.equal(parsePromHtml(html, ITEM).name, 'Ноутбук «Acer» 15° × 2 & більше…')
})

test('A5: hex-сутності в назві конкурента (інакше — дублікати конкурентів)', () => {
    const html = page(
        '<div data-qaid="product_price" data-qaprice="10">10</div>',
        '<div data-qaid="company_name">ТОВ &laquo;Ромашка&#x27;s&raquo;</div>',
    )
    // Сутності розкодовані повністю, і жоден символ не викинуто: з 21.09.2026
    // парсер лише згортає пробіли, решту робить SellerNameNormalizer на
    // сервері — однаково з назвою, що приходить через кандидата.
    assert.equal(parsePromHtml(html, ITEM_NEW).company_name, "ТОВ «Ромашка's»")
})

test('A6: інлайнові теги склеюються без пробілу (як innerText)', () => {
    const html = page(
        `<div data-qaid="product_price" data-qaprice="10">10</div>
         <div data-qaid="product_name"><span>Nokia</span><span>3310</span></div>`,
    )
    assert.equal(parsePromHtml(html, ITEM).name, 'Nokia3310')
})

test('A7: порожній presence_data означає stock=0, а не «в наявності» з іншого бейджа', () => {
    const html = page(
        `<div data-qaid="product_price" data-qaprice="10">10</div>
         <span data-qaid="presence_data"><i class="icon-check"></i></span>`,
        '<div data-qaid="product_presence">В наявності</div>',
    )
    // Браузер бере ПЕРШИЙ наявний елемент (querySelector || querySelector) і
    // читає його порожній текст → 0. Стара версія падала на фолбек по тексту.
    assert.equal(parsePromHtml(html, ITEM).stock, 0)
})

test('A7: presence_data з текстом «Немає в наявності» перемагає product_presence', () => {
    const html = page(
        `<div data-qaid="product_price" data-qaprice="10">10</div>
         <span data-qaid="presence_data">Немає в наявності</span>`,
        '<div data-qaid="product_presence">В наявності</div>',
    )
    assert.equal(parsePromHtml(html, ITEM).stock, 0)
})

test('presence_data відсутній — працює запасний product_presence (не регресія)', () => {
    const html = page(
        '<div data-qaid="product_price" data-qaprice="10">10</div>',
        '<div data-qaid="product_presence">В наявності</div>',
    )
    assert.equal(parsePromHtml(html, ITEM).stock, 1)
})

test('немає контейнера картки — error_type 2, як у parseProm', () => {
    const res = parsePromHtml('<html><body><div data-qaid="product_price" data-qaprice="1">1</div></body></html>', ITEM)
    assert.equal(res.error_type, 2)
    assert.equal(res.price, undefined)
})

test('решта полів картки читаються (sku/sells/rating/фото)', () => {
    const html = page(
        `<div data-qaid="product_price" data-qaprice="1500,50">1 500,50 грн</div>`,
        `<div data-qaid="product_name">Товар</div>
         <div data-qaid="product-sku">Код: ABC-1</div>
         <div data-qaid="order_counter">Продано 42 шт</div>
         <div data-qaid="product_rating" data-qarating="4.8" data-qacount="17"></div>
         <div data-qaid="product_gallery"><img src="https://img/1.jpg"></div>`,
    )
    const r = parsePromHtml(html, ITEM)
    assert.equal(r.price, '1500.50')
    assert.equal(r.sku, 'ABC-1')
    assert.equal(r.sells, '42')
    assert.equal(r.rating, '4.8')
    assert.equal(r.reviews_count, '17')
    assert.equal(r.image_url, 'https://img/1.jpg')
})

test('A8: сторінка ~800 КБ розбирається за розумний час', () => {
    const filler = '<div class="x"><span>текст</span></div>'.repeat(20000)
    const html = page(`${filler}<div data-qaid="product_price" data-qaprice="777">777</div>`)
    const t0 = Date.now()
    const r = parsePromHtml(html, ITEM)
    const ms = Date.now() - t0
    assert.equal(r.price, '777')
    assert.ok(ms < 1500, `розбір зайняв ${ms} мс`)
})

test('A1 без маскування A2: скрипт обрізає картку, а перша ціна в документі — чужа', () => {
    // Блок «схожі товари» стоїть ПЕРЕД карткою — саме так стара версія
    // (обрив картки на "</div>" зі скрипта + фолбек по всьому документу)
    // мовчки писала в базу ціну чужого товару зі статусом «успішно».
    const html = `<!doctype html><html><body>
        <section id="similar"><div data-qaid="product_price" data-qaprice="99999">99 999 грн</div></section>
        <div data-qaid="main_product_info">
            <div class="chat"><script>var end = "</div>";</script></div>
            <div data-qaid="product_price" data-qaprice="8500">8 500 грн</div>
        </div></body></html>`
    assert.equal(parsePromHtml(html, ITEM).price, '8500')
})

test('A3: «На жаль, товар недоступний» без картки — ознака unavailable, а не просто «картки немає»', () => {
    const html = `<!doctype html><html><body>
<div data-qaid="result_info_msg"><span>На жаль, товар недоступний. Переглянь товари від інших продавців</span></div>
</body></html>`
    const res = parsePromHtml(html, ITEM)
    assert.equal(res.error_type, 2)
    assert.equal(res.unavailable, true)
    // А без цього повідомлення — звичайний «картки немає», без ознаки.
    const res2 = parsePromHtml('<!doctype html><html><body><div>порожньо</div></body></html>', ITEM)
    assert.equal(res2.error_type, 2)
    assert.equal(res2.unavailable, undefined)
})
test('A4: картка є, ціни немає, над нею «товар недоступний» — ознака unavailable (живий арт. 030332)', () => {
    const html = page(
        '<div data-qaid="product_name">Міні пила акумуляторна Procraft PKA33</div>',
        '<div data-qaid="result_info_msg"><span>На жаль, товар недоступний. Переглянь товари від інших продавців</span></div>',
    )
    const res = parsePromHtml(html, ITEM)
    assert.equal(res.price, '')
    assert.equal(res.unavailable, true)
    // З ціною ознаки немає, навіть якщо повідомлення десь на сторінці є.
    const html2 = page(
        '<div data-qaid="product_price" data-qaprice="1800">1 800 грн</div>',
        '<div data-qaid="result_info_msg"><span>На жаль, товар недоступний</span></div>',
    )
    assert.equal(parsePromHtml(html2, ITEM).unavailable, undefined)
})

test('ApolloCacheState _FAST_CACHE фолбек: коли DOM main_product_info відсутній або порожній', () => {
    const state = {
        _FAST_CACHE: {
            'ProductCardPageQuery{"productId":123}': {
                result: {
                    product: {
                        name: 'Дриль Bosch GSB',
                        price: '4500',
                        discountedPrice: '3990',
                        canShowPrice: true,
                        sku: 'B-123',
                        ordersCount: 17,
                        presence: { presence: 'avail', isAvailable: true },
                        company: { name: 'Магазин Інструмент' },
                        image: 'https://images.prom.ua/1_w640_h640_drill.jpg',
                    },
                },
            },
        },
    }
    const htmlNoDom = `<!doctype html><html><body><script>window.ApolloCacheState = ${JSON.stringify(state)};</script></body></html>`
    const res1 = parsePromHtml(htmlNoDom, ITEM_NEW)
    assert.equal(res1.error_type, undefined)
    assert.equal(res1.price, '3990')
    assert.equal(res1.stock, 1)
    assert.equal(res1.sku, 'B-123')
    assert.equal(res1.sells, '17')
    assert.equal(res1.company_name, 'Магазин Інструмент')

    const htmlEmptyDom = `<!doctype html><html><body>
        <div data-qaid="main_product_info"></div>
        <script>window.ApolloCacheState = ${JSON.stringify(state)};</script>
    </body></html>`
    const res2 = parsePromHtml(htmlEmptyDom, ITEM)
    assert.equal(res2.price, '3990')
    assert.equal(res2.name, 'Дриль Bosch GSB')
})
