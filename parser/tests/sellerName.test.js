import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Регресійний запобіжник на очищення НАЗВИ ПРОДАВЦЯ.
 *
 * До 2026-07-31 у всіх трьох парсерах стояло
 *     rawName.replace(/[^a-zA-Zа-яА-Я0-9\s\-.]/g, '')
 * Діапазон а-я (U+0430…U+044F) не містить українських і, ї, є, ґ — вони мають
 * інші код-пойнти й мовчки випадали з назви. Так у competitors з'явилось 117
 * записів на кшталт «нтернет-магазин Лдер», «Продавець ЛДЕР НСТРУМЕНТУ»,
 * «БЕНЗОДОМ садова технка». Ніде не падало, помилку видно лише очима.
 * Виправлено комітом da71841e — тоді скрізь /[^\p{L}0-9\s\-.]/gu.
 *
 * 21.09.2026 — друге рішення: парсер більше НЕ викидає з назви жодного
 * символу. Та чистка зрізала емодзі й розділові знаки («Kraft&Dele🛠» →
 * «KraftDele»), а назва того самого продавця з кандидата приходила без неї —
 * 47 пар дублів у competitors. Власник вирішив: емодзі й пунктуація лишаються,
 * уся чистка — в App\Services\SellerNameNormalizer на сервері. Тут лишилось
 * тільки згорнути пробіли.
 *
 * Суть тесту та сама: українська назва ніколи не втрачає літер, і рядок
 * очищення не може змінитись непомітно. Тест фіксує його ТОЧНО — будь-яка
 * правка (повернути «сміттєву» регулярку, додати діапазон) валить тест і
 * змушує подумати, чи не розійдеться назва з тією, що приходить з кандидата.
 *
 * Чому тест читає ВИХІДНИЙ КОД, а не імпортує функцію: у prom.js і rozetka.js
 * очищення живе всередині page.evaluate(), тіло якого серіалізується і
 * виконується у браузері — воно не може посилатись на імпорт з helpers.js.
 * Виносити його туди означало б переписувати спосіб передачі коду в браузер —
 * великий рефактор заради тесту. Тому тест дістає з файлу сам рядок очищення,
 * звіряє його з очікуваним і реально ганяє ним назви.
 */

const here = path.dirname(fileURLToPath(import.meta.url))
const FILES = [
    'modules/marketplaces/prom.js',
    'modules/marketplaces/promHttp.js',
    'modules/marketplaces/rozetka.js',
]

// Рядок очищення назви продавця: companyName = rawName.replace(/…/…, '…').trim()
const CLEANUP_LINE =
    /companyName\s*=\s*rawName\s*\.replace\(\s*\/(.+?)\/([a-z]*)\s*,\s*(['"])(.*?)\3\s*\)\s*\.trim\(\)/

// Єдине дозволене очищення: будь-який пробіл (зокрема перенос рядка й
// нерозривний пробіл) → один звичайний пробіл, потім trim().
const EXPECTED = { source: '\\s+', flags: 'gu', replacement: ' ' }

// Діапазон із кириличних літер у класі символів — «а-я», «А-Я», «а-яА-Я».
// Саме він і був першою помилкою: прапорець u його не рятує.
const CYRILLIC_RANGE = /[Ѐ-ӿ]\s*-\s*[Ѐ-ӿ]/

function cleanupOf(relPath) {
    const src = fs.readFileSync(path.join(here, '..', relPath), 'utf8')
    const all = src.match(new RegExp(CLEANUP_LINE.source, 'g')) || []
    assert.equal(
        all.length,
        1,
        `У ${relPath} очікувався рівно один рядок очищення назви продавця ` +
            `(companyName = rawName.replace(/…/…, '…').trim()), знайдено ${all.length}. ` +
            `Якщо його свідомо перейменували чи прибрали — онови цей тест, а не видаляй його.`,
    )
    const m = src.match(CLEANUP_LINE)
    return { source: m[1], flags: m[2], replacement: m[4], relPath }
}

function cleanerOf(relPath) {
    const { source, flags, replacement } = cleanupOf(relPath)
    return (raw) => raw.replace(new RegExp(source, flags), replacement).trim()
}

for (const relPath of FILES) {
    test(`${relPath}: очищення назви продавця лише згортає пробіли`, () => {
        const { source, flags, replacement } = cleanupOf(relPath)

        assert.ok(
            !CYRILLIC_RANGE.test(source),
            `У ${relPath} очищення назви продавця містить діапазон кириличних літер ` +
                `(/${source}/${flags}). Діапазон а-я не містить українських і, ї, є, ґ — ` +
                `вони випадуть з назви мовчки.`,
        )

        assert.deepEqual(
            { source, flags, replacement },
            EXPECTED,
            `У ${relPath} рядок очищення назви продавця змінився: /${source}/${flags} → '${replacement}'. ` +
                `Парсер не викидає з назви жодного символу (рішення власника 21.09.2026) — ` +
                `уся чистка в App\\Services\\SellerNameNormalizer, однакова для парсера й кандидата. ` +
                `Будь-яка чистка тут знову дасть двох «різних» продавців з однієї назви.`,
        )
    })

    test(`${relPath}: українські літери лишаються в назві продавця`, () => {
        const clean = cleanerOf(relPath)

        // Саме ті написання, що зіпсувались у базі до першого фіксу.
        assert.equal(clean('Інтернет-магазин Лідер'), 'Інтернет-магазин Лідер')
        assert.equal(clean('ЛІДЕР ІНСТРУМЕНТУ'), 'ЛІДЕР ІНСТРУМЕНТУ')
        assert.equal(clean('БЕНЗОДОМ садова техніка'), 'БЕНЗОДОМ садова техніка')
        // Решта літер, яких немає в діапазоні а-я: ґ/Ґ, є/Є, ї/Ї.
        assert.equal(clean('Ґалаґан Єдність Їжак'), 'Ґалаґан Єдність Їжак')
        assert.equal(clean('ТОВ Альфа-Сервіс 24.7'), 'ТОВ Альфа-Сервіс 24.7')
    })

    test(`${relPath}: емодзі й розділові знаки лишаються, пробіли згортаються`, () => {
        const clean = cleanerOf(relPath)

        // Реальні назви, які стара чистка калічила: апостроф, амперсанд,
        // лапки, емодзі, стрілка-розділювач.
        assert.equal(clean('Kraft&Dele🛠'), 'Kraft&Dele🛠')
        assert.equal(clean("Все для здоров'я"), "Все для здоров'я")
        assert.equal(clean('"ЦЕПОК"'), '"ЦЕПОК"')
        assert.equal(clean('✅ Інтернет магазин ➤ BOX TOOLS'), '✅ Інтернет магазин ➤ BOX TOOLS')
        assert.equal(clean('«Лідер», ТМ — 100%'), '«Лідер», ТМ — 100%')
        // innerText дає переноси рядків і нерозривні пробіли між блоками.
        assert.equal(clean('  Продавець\n\tBOX  TOOLS  '), 'Продавець BOX TOOLS')
    })
}
