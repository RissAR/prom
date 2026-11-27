import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { parsePromHtml } from '../modules/marketplaces/promHttp.js'
import { parseProm } from '../modules/marketplaces/prom.js'

/**
 * Комплектація (kit) і характеристики (specs) зі сторінки товару Prom
 * (28.09.2026). Фікстура fixtures/prom-product-page.html — обрізана копія
 * живої сторінки prom.ua/ua/p2526685990-akkumulyatornyj-frezer-procraft.html
 * (картка товару + блок «Характеристики та опис», без картинок, скриптів і
 * відео), тож розмітка в тесті — справжня, не вигадана.
 *
 * Обидва режими парсера читають ту саму сторінку однією функцією
 * (promPageTexts.js): HTTP-режим — по сирому HTML, браузерний — через
 * page.evaluate у справжньому Chromium (той самий, яким працює парсер).
 * Очікування нижче однакові для обох, і це навмисно: розходження між
 * режимами — тихий баг.
 */

const here = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = fs.readFileSync(path.join(here, 'fixtures', 'prom-product-page.html'), 'utf8')
const ITEM = { id: 7, product_id: 10, competitor_id: 5, marketplace_id: 1 }

// Сторінка з карткою товару, але без опису й характеристик.
const BARE_PAGE = `<!doctype html><html><body>
<div data-qaid="main_product_info">
  <h1 data-qaid="product_name">Товар</h1>
  <div data-qaid="product_price" data-qaprice="100">100 ₴</div>
</div>
<p>Комплектація тут не в описі, а в довільному тексті сторінки — не рахується.</p>
</body></html>`

function perevirytyFixture(res) {
    // Комплектація — таблиця після заголовка <span>Комплектація</span> в описі,
    // рядок «назва: значення» на кожну позицію. Абзац «Комплектація містить
    // три бази…» перед заголовком НЕ має перемогти (він довгий, це не заголовок).
    assert.ok(res.kit, 'kit має бути прочитаний')
    assert.ok(res.kit.startsWith('Акумулятор: 1 шт - 4А·год'), res.kit)
    assert.ok(res.kit.includes('Переносна сумка: Є'), res.kit)
    assert.ok(res.kit.includes('Обвідний ролик: 1 шт'), res.kit)
    // Наступний розділ (<hr> + маркетинг «Вибір справжніх професіоналів») — поза.
    assert.ok(!res.kit.includes('Вибір справжніх'), res.kit)
    assert.ok(res.kit.length <= 600)

    // Характеристики — три секції (Основні / Комплектація / Додаткові функції),
    // 11 + 3 + 3 = 17 пар.
    assert.ok(Array.isArray(res.specs))
    assert.equal(res.specs.length, 17)
    assert.deepEqual(res.specs[0], { name: 'Виробник', value: 'Procraft' })
    assert.ok(res.specs.some((s) => s.name === 'Гарантійний термін' && s.value === '36 міс'))
    assert.ok(res.specs.some((s) => s.name === 'Додатковий акумулятор' && s.value === 'Так'))
    for (const s of res.specs) {
        assert.ok(s.name && s.value)
        assert.ok(s.value.length <= 120)
    }

    // Повний опис (20.10.2026): увесь текст блоку опису від першого до
    // останнього абзацу. Довжина не фіксується числом: innerText у браузері й
    // structuredText у node-html-parser трохи по-різному рахують пробіли.
    assert.equal(typeof res.description, 'string')
    assert.ok(res.description.startsWith('Акумуляторний фрезер Procraft POB24'), res.description.slice(0, 80))
    assert.ok(res.description.includes('першокласне обслуговування!'), res.description.slice(-120))
    assert.ok(res.description.length > 2000 && res.description.length <= 8000, String(res.description.length))
    // Фото з галереї — одне (у фікстурі лишили один <img>), оригінального розміру
    // (без _w80_h80). Фікстуру тут дописано: її тег <img> був обірваний, і браузер
    // з node-html-parser читали його по-різному.
    assert.deepEqual(res.photos, ['https://images.prom.ua/6529342430_akkumulyatornyj-frezer-procraft.jpg'])
}

test('HTTP-режим: kit і specs з фікстури живої сторінки', () => {
    const res = parsePromHtml(FIXTURE, ITEM)
    // Решта полів картки не постраждала.
    assert.equal(res.price, '6450')
    perevirytyFixture(res)
})

test('HTTP-режим: без опису й характеристик — null, не порожні значення', () => {
    const res = parsePromHtml(BARE_PAGE, ITEM)
    assert.equal(res.price, '100')
    assert.equal(res.kit, null)
    assert.equal(res.specs, null)
    assert.equal(res.description, null)
    assert.equal(res.photos, null)
})

test('HTTP-режим: опис з абзацами й до 8 000 символів, фото з галереї без розмірного суфікса, до 10', () => {
    const page = (desc, gallery = '') => `<!doctype html><html><body>
<div data-qaid="main_product_info"><div data-qaid="product_price" data-qaprice="1">1</div></div>
${gallery}
<div data-qaid="descriptions">${desc}</div></body></html>`

    // Абзаци лишаються абзацами, зайві пробіли — ні.
    let res = parsePromHtml(page('<p>Абзац   один.</p><p>Абзац два.</p>'), ITEM)
    assert.equal(res.description, 'Абзац один.\nАбзац два.')

    // Довгий опис ріжеться до 8 000 символів.
    res = parsePromHtml(page('<p>' + 'слово '.repeat(3000) + '</p>'), ITEM)
    assert.equal(res.description.length, 8000)

    // Фото: суфікс _w80_h80 / _w640_h640 знімається, тому те саме фото у двох
    // розмірах — одна адреса; відносні адреси пропускаються; не більше 10.
    let imgs = ''
    for (let i = 1; i <= 12; i++) {
        imgs += `<img src="https://images.prom.ua/${i}_w80_h80_foto.jpg">`
    }
    res = parsePromHtml(
        page(
            '<p>Опис</p>',
            '<div data-qaid="image_block"><img src="https://images.prom.ua/1_w640_h640_foto.jpg"><img src="/local.png">' + imgs + '</div>',
        ),
        ITEM,
    )
    assert.equal(res.photos.length, 10)
    assert.equal(res.photos[0], 'https://images.prom.ua/1_foto.jpg')
    assert.equal(res.photos[9], 'https://images.prom.ua/10_foto.jpg')
    assert.ok(!res.photos.some((u) => u.includes('_w')))

    // Старий селектор галереї — запасний.
    res = parsePromHtml(page('<p>Опис</p>', '<div data-qaid="product_gallery"><img src="https://images.prom.ua/9_w80_h80_x.webp"></div>'), ITEM)
    assert.deepEqual(res.photos, ['https://images.prom.ua/9_x.webp'])
})

test('HTTP-режим: комплектація абзацом і жирним заголовком, обмеження 600 символів і 40 пар', () => {
    const page = (desc, attrs = '') => `<!doctype html><html><body>
<div data-qaid="main_product_info"><div data-qaid="product_price" data-qaprice="1">1</div></div>
<div data-qaid="descriptions">${desc}</div>${attrs}</body></html>`

    // Абзац «Комплектація: …» без заголовка.
    let res = parsePromHtml(
        page('<p>Опис.</p><p>Комплектація: дриль, акумулятор 2 шт, кейс.</p><p>Гарантія 12 міс.</p>'),
        ITEM,
    )
    assert.equal(res.kit, 'Комплектація: дриль, акумулятор 2 шт, кейс.')

    // Жирний заголовок у <p>, далі список, наступний жирний заголовок зупиняє.
    res = parsePromHtml(
        page(
            '<p><strong>В комплекті:</strong></p><ul><li>дриль</li><li>кейс</li></ul><p><strong>Гарантія:</strong></p><p>12 міс</p>',
        ),
        ITEM,
    )
    assert.equal(res.kit, 'дриль\nкейс')

    // Заголовок і перелік в одному абзаці.
    res = parsePromHtml(page('<p><b>Комплект поставки:</b> дриль, кейс</p>'), ITEM)
    assert.equal(res.kit, 'Комплект поставки: дриль, кейс')

    // Російською теж.
    res = parsePromHtml(page('<h3>Комплектация</h3><p>дрель, кейс</p>'), ITEM)
    assert.equal(res.kit, 'дрель, кейс')

    // Слово всередині речення — не розділ.
    res = parsePromHtml(page('<p>Вага в комплектації 5 кг.</p>'), ITEM)
    assert.equal(res.kit, null)

    // Довгий перелік ріжеться до 600 символів.
    const long = '<h3>Комплектація</h3><p>' + 'позиція, '.repeat(200) + '</p>'
    res = parsePromHtml(page(long), ITEM)
    assert.equal(res.kit.length, 600)

    // Понад 40 пар — лишаються перші 40; значення ріжеться до 120 символів.
    let rows = ''
    for (let i = 1; i <= 45; i++) {
        rows += `<tr><th>Параметр ${i}</th><td>${'x'.repeat(i === 1 ? 200 : 3)}</td></tr>`
    }
    res = parsePromHtml(page('<p>Опис</p>', `<section data-qaid="attributes"><table>${rows}</table></section>`), ITEM)
    assert.equal(res.specs.length, 40)
    assert.equal(res.specs[0].name, 'Параметр 1')
    assert.equal(res.specs[0].value.length, 120)
    assert.equal(res.specs[39].name, 'Параметр 40')
})

test('Браузерний режим (Chromium): parseProm дає ті самі kit і specs', async () => {
    const browser = await chromium.launch()
    try {
        const page = await browser.newPage()
        await page.setContent(FIXTURE)
        const res = await parseProm(page, ITEM)
        assert.equal(res.price, '6450')
        perevirytyFixture(res)

        await page.setContent(BARE_PAGE)
        const bare = await parseProm(page, ITEM)
        assert.equal(bare.price, '100')
        assert.equal(bare.kit, null)
        assert.equal(bare.specs, null)
        assert.equal(bare.description, null)
        assert.equal(bare.photos, null)

        // Фото й абзаци — те саме, що в HTTP-режимі.
        await page.setContent(`<!doctype html><html><body>
<div data-qaid="main_product_info"><div data-qaid="product_price" data-qaprice="1">1</div></div>
<div data-qaid="image_block"><img src="https://images.prom.ua/1_w640_h640_foto.jpg"><img src="https://images.prom.ua/1_w80_h80_foto.jpg"><img src="https://images.prom.ua/2_w80_h80_b.webp"></div>
<div data-qaid="descriptions"><p>Абзац   один.</p><p>Абзац два.</p></div></body></html>`)
        const foto = await parseProm(page, ITEM)
        assert.equal(foto.description, 'Абзац один.\nАбзац два.')
        assert.deepEqual(foto.photos, ['https://images.prom.ua/1_foto.jpg', 'https://images.prom.ua/2_b.webp'])
    } finally {
        await browser.close()
    }
})
