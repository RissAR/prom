import { promStyles } from '../styles.js'

/**
 * Комплектація і характеристики конкурента з тієї самої сторінки товару
 * Prom, яку парсер і так відкриває заради ціни (28.09.2026). Жодного
 * додаткового запиту до сайту: обидва блоки вже є в HTML, який прийшов.
 *
 * РОЗМІТКА (перевірено curl-ом на живій сторінці
 * prom.ua/ua/p2526685990-akkumulyatornyj-frezer-procraft.html, 254 КБ):
 *  • характеристики — кілька <section data-qaid="attributes"> (по одній на
 *    групу: «Основні», «Комплектація», «Додаткові функції»), у кожній
 *    <table> з рядками <tr><th>назва</th><td data-qaid="назва">значення</td>;
 *  • опис — <div data-qaid="descriptions"> з довільним HTML продавця;
 *    розділ комплектації там — це або короткий заголовок («Комплектація»,
 *    <span style="font-size…">, <strong>, <h3>), після якого йдуть таблиця,
 *    список чи абзаци, або один абзац «Комплектація: дриль, кейс…».
 *
 * ЧОМУ ЦЕ ОКРЕМА ФУНКЦІЯ БЕЗ ЗАМИКАНЬ. Вона працює у двох місцях:
 *  • у браузері — prom.js шле її текст (toString()) у page.evaluate, тому
 *    всередині не можна посилатись ні на імпорти, ні на змінні модуля;
 *    усе потрібне приходить аргументами;
 *  • у легкому HTTP-режимі — promHttp.js викликає її на дереві
 *    node-html-parser.
 * Спільний підмножинний API обох дерев: querySelector, querySelectorAll,
 * children, nextElementSibling, tagName, getAttribute; текст елемента дає
 * переданий textOf (innerText у браузері, structuredText у node-html-parser).
 *
 * ПОВНИЙ ОПИС І ФОТО (20.10.2026, розведення карток наших магазинів по моделях Prom):
 * з того самого блоку опису береться і весь його текст (description, до 8 000 символів,
 * абзаци збережені), а з галереї — адреси фото (photos, до 10, без розмірного суфікса
 * «_w640_h640» — тобто оригінал). Це сировина для текстів, які пише ШІ окремо для
 * кожного нашого магазину; читається без жодного зайвого запиту до Prom.
 *
 * @param {object} root      document або корінь node-html-parser
 * @param {(el: object) => string} textOf
 * @param {{descriptions: string, attributes: string, gallery?: string, galleryFallback?: string}} sel  селектори
 * @returns {{kit: string|null, specs: Array<{name: string, value: string}>|null, description: string|null, photos: string[]|null}}
 */
export function extractPromPageTexts(root, textOf, sel) {
    const KIT_MAX = 600
    const SPECS_MAX = 40
    const VALUE_MAX = 120
    const NAME_MAX = 80
    const DESC_MAX = 8000
    const PHOTOS_MAX = 10
    // Коротким вважаємо заголовок розділу: «Комплектація», «Комплект
    // поставки:», «В комплекті». Довший текст — уже абзац із переліком.
    const HEADING_MAX = 80
    const KEYWORD = /^[^\p{L}\p{N}]*(комплектац|в комплект|комплект поставки)/iu

    const norm = (s) => (s || '').replace(/\s+/gu, ' ').trim()
    const text = (el) => norm(textOf(el))
    const tag = (el) => String(el.tagName || '').toUpperCase()
    const all = (el, q) => Array.prototype.slice.call(el.querySelectorAll(q))
    const kids = (el) => Array.prototype.slice.call(el.children || [])
    const startsWithKeyword = (el) => KEYWORD.test(text(el))
    const isHeadingTag = (el) => /^H[1-6]$/.test(tag(el)) || tag(el) === 'STRONG' || tag(el) === 'B'
    // Текст заголовка розділу: короткий і без переліку після двокрапки
    // («Комплектація:» — заголовок, «Комплектація: дриль, кейс» — уже перелік).
    const isHeadingText = (t) => !!t && t.length <= HEADING_MAX && !/:\s*\S/.test(t)
    // Елемент виглядає як заголовок наступного розділу: короткий текст і
    // або тег заголовка/жирний, або жирна позначка на початку («<b>Гарантія:</b>
    // 12 міс»), або власний стиль шрифту (так Prom оформлює заголовки у
    // своєму редакторі), або двокрапка в кінці.
    const looksLikeHeading = (el) => {
        const t = text(el)
        if (!t || t.length > HEADING_MAX) return false
        if (isHeadingTag(el)) return true
        const first = kids(el)[0]
        if (first && isHeadingTag(first)) {
            const ft = text(first)
            if (ft === t || (/:$/.test(ft) && t.startsWith(ft))) return true
        }
        const style = String(el.getAttribute('style') || '')
        if (/font-size|font-weight/i.test(style)) return isHeadingText(t)
        return /:$/.test(t)
    }
    // Роздільник розділів: <hr>, заголовок або контейнер, що містить їх.
    const isSectionBreak = (el) =>
        tag(el) === 'HR' || /^H[1-6]$/.test(tag(el)) || !!el.querySelector('hr, h1, h2, h3, h4, h5, h6')

    // Текст одного блоку комплектації: таблиця — «назва: значення» рядками,
    // список — пункти рядками, решта — суцільний текст.
    const blockLines = (el) => {
        const t = tag(el)
        if (t === 'TABLE') {
            return all(el, 'tr')
                .map((tr) => all(tr, 'th, td').map(text).filter(Boolean).join(': '))
                .filter(Boolean)
        }
        if (t === 'UL' || t === 'OL') {
            return all(el, 'li').map(text).filter(Boolean)
        }
        const inner = all(el, 'table, ul, ol')
        if (inner.length) {
            // Обгортка з таблицею/списком усередині — розбираємо їх, а не
            // склеюємо в один рядок.
            return inner.flatMap(blockLines)
        }
        const s = text(el)
        return s ? [s] : []
    }

    const cut = (s) => (s.length > KIT_MAX ? s.slice(0, KIT_MAX) : s)

    let kit = null
    let description = null
    const desc = root.querySelector(sel.descriptions)
    if (desc) {
        // Весь текст опису: пробіли й табуляції — в один пробіл, кожен абзац —
        // з нового рядка, без порожніх рядків між ними (innerText у браузері
        // ставить між <p> порожній рядок, structuredText — ні; так обидва режими
        // дають той самий текст і той самий хеш).
        const full = (textOf(desc) || '')
            .replace(/\r/gu, '')
            .replace(/[ \t\u00a0]+/gu, ' ')
            .replace(/ *\n */gu, '\n')
            .replace(/\n{2,}/gu, '\n')
            .trim()
        description = full ? (full.length > DESC_MAX ? full.slice(0, DESC_MAX) : full) : null
        const candidates = all(desc, '*').filter(startsWithKeyword)
        // Спершу заголовки (короткий текст), бо після них іде сам перелік;
        // абзац, що починається зі слова «Комплектація», — запасний варіант.
        const headings = candidates.filter((el) => isHeadingText(text(el)))
        for (const el of headings) {
            // Блок заголовка — найвищий предок, що складається лише з нього
            // (<p><strong>Комплектація:</strong></p> → <p>).
            let block = el
            while (block.parentNode && block.parentNode !== desc && text(block.parentNode) === text(block)) {
                block = block.parentNode
            }
            const lines = []
            let sib = block.nextElementSibling
            while (sib) {
                if (isSectionBreak(sib) || looksLikeHeading(sib)) break
                lines.push(...blockLines(sib))
                if (lines.join('\n').length >= KIT_MAX) break
                sib = sib.nextElementSibling
            }
            if (lines.length) {
                kit = cut(lines.join('\n'))
                break
            }
            // Перелік у тому самому елементі, що й заголовок:
            // <p><b>Комплект поставки:</b> дриль, кейс</p>.
            const parent = block.parentNode
            if (parent && parent !== desc && text(parent).length > text(block).length) {
                kit = cut(text(parent))
                break
            }
        }
        if (kit === null) {
            // Найглибший абзац, що починається з ключового слова, — без
            // обгорток, які лише містять його.
            const paragraph = candidates.find((el) => !isHeadingText(text(el)) && !kids(el).some(startsWithKeyword))
            if (paragraph) {
                kit = cut(text(paragraph))
            }
        }
    }

    const specs = []
    for (const section of all(root, sel.attributes)) {
        for (const tr of all(section, 'tr')) {
            if (specs.length >= SPECS_MAX) break
            const cells = all(tr, 'th, td')
            if (cells.length < 2) continue
            const name = text(cells[0]).slice(0, NAME_MAX)
            const value = text(cells[cells.length - 1]).slice(0, VALUE_MAX)
            if (!name || !value) continue
            specs.push({ name, value })
        }
    }

    // Фото з галереї: чинний селектор, потім старий (так само, як головне фото
    // в parsePromCard). Розмірний суфікс Prom «_w80_h80» прибираємо — лишається
    // адреса оригіналу; дублікати після цього зникають самі.
    const photos = []
    const galleries = [sel.gallery, sel.galleryFallback].filter(Boolean)
    for (const q of galleries) {
        for (const img of all(root, q + ' img')) {
            if (photos.length >= PHOTOS_MAX) break
            const raw = img.getAttribute('src') || img.getAttribute('data-src') || ''
            if (!/^https?:\/\//iu.test(raw)) continue
            const url = raw.replace(/_w\d+_h\d+(?=_|\.)/u, '')
            if (!photos.includes(url)) photos.push(url)
        }
        if (photos.length) break
    }

    return { kit, specs: specs.length ? specs : null, description, photos: photos.length ? photos : null }
}

// Селектори обох блоків — з того самого styles.js, що й решта селекторів
// Prom, аби зміна розмітки правилась в одному місці.
export const PROM_PAGE_TEXT_SELECTORS = {
    descriptions: promStyles.descriptionsClass,
    attributes: promStyles.attributesClass,
    gallery: promStyles.catalogGallery,
    galleryFallback: promStyles.catalogGalleryFallback,
}

/**
 * Вираз для page.evaluate(): та сама функція, виконана в браузері над
 * document з innerText. Рядок, а не функція — Playwright виконує його через
 * протокол, тож Content-Security-Policy сторінки на нього не діє (на
 * відміну від new Function усередині сторінки).
 */
export const PROM_PAGE_TEXTS_EXPRESSION = `(${extractPromPageTexts.toString()})(document, (el) => el.innerText, ${JSON.stringify(PROM_PAGE_TEXT_SELECTORS)})`
