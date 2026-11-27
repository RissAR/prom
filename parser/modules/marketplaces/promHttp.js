import { parse } from 'node-html-parser'
import { promStyles } from '../styles.js'
import { IN_STOCK_KEYWORDS, OUT_OF_STOCK_KEYWORDS } from '../statuses.js'
import { extractPromPageTexts, PROM_PAGE_TEXT_SELECTORS } from './promPageTexts.js'

/**
 * Той самий розбір картки Prom, що parseProm() у сусідньому prom.js, але по
 * СИРОМУ HTML, без браузера (легкий режим, див. httpClient.js).
 *
 * ЧОМУ ТУТ СПРАВЖНІЙ HTML-ПАРСЕР, А НЕ РЕГУЛЯРКИ (2026-08-22): попередня
 * версія рахувала вкладеність `</div>` вручну і на цьому мовчки програвала
 * реальній розмітці Prom. Кожен із випадків нижче ВІДТВОРЕНО:
 *   • інлайн-скрипт усередині картки (`var end = "</div>"`) обривав картку
 *     на пів-дорозі — лічильник вкладеності виходив у нуль передчасно;
 *   • `>` у значенні атрибута (`data-tip="a > b"`) ховав елемент від
 *     регулярки `[^>]*` — ціна «зникала»;
 *   • сутності поза списком із десяти (`&laquo;`, `&hellip;`, `&#x27;`)
 *     перетворювались на пробіл — назви конкурентів розходились із тими, що
 *     пише нічний (браузерний) прогін, і плодили дублікати;
 *   • теги замінювались пробілом, тож `<span>Nokia</span><span>3310</span>`
 *     давало «Nokia 3310» замість браузерного «Nokia3310».
 * Парсер знімає всі чотири в корені й заразом прибирає квадратичне
 * пересканування хвоста документа на кожному рівні вкладеності.
 *
 * ЩО СПІЛЬНЕ І ЧОМУ ЦЕ ВАЖЛИВО: селектори НЕ продубльовані — беруться з того
 * самого promStyles (styles.js), ключові слова наявності — з тих самих
 * IN_STOCK_KEYWORDS/OUT_OF_STOCK_KEYWORDS (statuses.js). Тобто те, що
 * найчастіше змінюється при змінах на боці Prom, лишається в ОДНОМУ місці на
 * обидва режими. Тепер збігається й механіка: ті самі querySelector у тому
 * самому порядку, що й у parseProm() — розходження між режимами може
 * з'явитись хіба через різницю innerText/structuredText (див. textOf нижче).
 *
 * ⚠️ Міняєш parseProm() у prom.js — перевір і цей файл у тому ж коміті
 * (docs/DEV_GUIDE.md, розділ про parser/modules/marketplaces/): два режими
 * читають ту саму сторінку, розходження між ними — тихий баг, який видно
 * лише як «через проксі ціни інші, ніж уночі».
 */

/**
 * Наближення browser innerText. structuredText (а не .text) — бо вставляє
 * перенос між БЛОКОВИМИ елементами і НЕ вставляє нічого між інлайновими,
 * рівно як innerText у браузері; сутності при цьому вже розкодовані самим
 * парсером, включно з hex-формою.
 */
const textOf = (el) => (el ? el.structuredText.trim() : '')

// Та сама функція, що всередині parseProm (statuses.js — спільне джерело слів).
function isInStock(text) {
    const t = (text || '').toLowerCase().replace(/\s+/g, ' ').trim()
    if (!t) return 0
    if (OUT_OF_STOCK_KEYWORDS.some((k) => t.includes(k))) return 0
    if (IN_STOCK_KEYWORDS.some((k) => t.includes(k))) return 1
    return 0
}

function extractBalancedJson(text, startIdx) {
    let i = startIdx
    while (i < text.length && text[i] !== '{') i++
    if (i >= text.length) return null

    let depth = 0
    let inString = false
    let escape = false
    for (let j = i; j < text.length; j++) {
        const ch = text[j]
        if (inString) {
            if (escape) {
                escape = false
            } else if (ch === '\\') {
                escape = true
            } else if (ch === '"') {
                inString = false
            }
        } else {
            if (ch === '"') {
                inString = true
            } else if (ch === '{') {
                depth++
            } else if (ch === '}') {
                depth--
                if (depth === 0) {
                    try {
                        return JSON.parse(text.slice(i, j + 1))
                    } catch {
                        return null
                    }
                }
            }
        }
    }
    return null
}

function extractFastCacheProduct(html) {
    if (!html) return null
    const marker = 'window.ApolloCacheState'
    const idx = html.indexOf(marker)
    if (idx === -1) return null
    const eqIdx = html.indexOf('=', idx + marker.length)
    if (eqIdx === -1) return null
    const state = extractBalancedJson(html, eqIdx + 1)
    const fc = state?._FAST_CACHE
    if (!fc || typeof fc !== 'object') return null
    for (const [k, v] of Object.entries(fc)) {
        if (k.startsWith('ProductCardPageQuery') && v?.result?.product) {
            return v.result.product
        }
    }
    return null
}

function extractJsonLdProduct(html) {
    if (!html) return null
    const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
    let match
    while ((match = re.exec(html)) !== null) {
        try {
            const parsed = JSON.parse(match[1].trim())
            const list = Array.isArray(parsed) ? parsed : [parsed]
            for (const entry of list) {
                if (entry?.['@type'] === 'Product') return entry
            }
        } catch {
            // ignore malformed JSON-LD
        }
    }
    return null
}

function isStructuredInStock(fcProduct, ldProduct) {
    const pres = fcProduct?.presence
    if (pres && typeof pres === 'object') {
        if (pres.presence === 'avail' || pres.presence === 'order') return 1
        if (pres.isAvailable || pres.isEnding || pres.isOrderable) return 1
        return 0
    }
    const avail = String(ldProduct?.offers?.availability || '')
    if (avail.includes('InStock') || avail.includes('PreOrder')) return 1
    return 0
}

function extractStructuredPrice(fcProduct, ldProduct) {
    if (fcProduct && fcProduct.canShowPrice !== false) {
        const raw = fcProduct.discountedPrice ?? fcProduct.price
        if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
            return String(raw).replace(',', '.').trim()
        }
    }
    const ldPrice = ldProduct?.offers?.price
    if (ldPrice !== undefined && ldPrice !== null && String(ldPrice).trim() !== '') {
        return String(ldPrice).replace(',', '.').trim()
    }
    return ''
}

function extractStructuredPhotos(fcProduct) {
    const imgs = fcProduct?.imagesGallery || fcProduct?.images
    if (!Array.isArray(imgs) || imgs.length === 0) return null
    const photos = []
    for (const entry of imgs) {
        if (photos.length >= 10) break
        const raw = typeof entry === 'string' ? entry : (entry?.url || entry?.image || entry?.src || '')
        if (!/^https?:\/\//iu.test(raw)) continue
        const clean = raw.replace(/_w\d+_h\d+(?=_|\.)/u, '')
        if (!photos.includes(clean)) photos.push(clean)
    }
    return photos.length ? photos : null
}

function extractStructuredSpecs(fcProduct) {
    const groups = fcProduct?.attributes
    if (!Array.isArray(groups) || groups.length === 0) return null
    const specs = []
    for (const grp of groups) {
        const attrs = Array.isArray(grp?.attributes) ? grp.attributes : (grp?.name && grp?.value ? [grp] : [])
        for (const a of attrs) {
            if (specs.length >= 40) break
            const name = String(a?.name || '').trim().slice(0, 80)
            const val = Array.isArray(a?.values)
                ? a.values.map((v) => v?.name ?? v).filter(Boolean).join(', ')
                : String(a?.value ?? '').trim()
            if (name && val) specs.push({ name, value: val.slice(0, 120) })
        }
    }
    return specs.length ? specs : null
}

/**
 * @param {string} html   сира відповідь сторінки товару
 * @param {object} item   той самий item, що й у parseProm (id/product_id/...)
 * @returns {object}      та сама форма, що повертає parseProm()
 */
export function parsePromHtml(html, item) {
    const fcProduct = extractFastCacheProduct(html)
    const ldProduct = fcProduct ? null : extractJsonLdProduct(html)

    const root = parse(html || '', {
        // Вміст цих тегів — НЕ розмітка: без цього `"</div>"` усередині
        // інлайн-скрипта Prom (чат, галерея) закрив би картку товару.
        blockTextElements: { script: true, noscript: true, style: true, pre: true },
    })

    // Браузерний innerText не бачить нерендерений вміст, тож викидаємо його
    // ОДИН раз на документ — інакше текст скрипта потрапив би в назву/бейдж
    // наявності через structuredText.
    root.querySelectorAll('script, style, noscript, template').forEach((n) => n.remove())

    const mainInfo = root.querySelector(promStyles.mainCatalogClass)

    // Немає контейнера картки — той самий сигнал, що й у parseProm:
    // error_type 2, далі рішення приймає decideAttemptStatus().
    if (!mainInfo) {
        // «На жаль, товар недоступний. Переглянь товари від інших продавців» —
        // продавець зняв товар. Картки немає, але це НЕ збій читання, а «немає в
        // наявності»: Laravel за status_detail 'product unavailable' ставить stock=0
        // й оновлює дату перевірки (власник 31.10.2026: такий конкурент нам не
        // конкурент; доти стара ціна «в наявності» висіла місяцями).
        const msg = textOf(root.querySelector('[data-qaid="result_info_msg"]')).toLowerCase()
        if (msg.includes('недоступ')) {
            return {
                url_id: item.id,
                product_id: item.product_id,
                competitor_id: item.competitor_id,
                marketplace_id: item.marketplace_id,
                error_type: 2,
                unavailable: true,
            }
        }

        if (fcProduct || ldProduct) {
            const structPrice = extractStructuredPrice(fcProduct, ldProduct)
            const structPhotos = extractStructuredPhotos(fcProduct)
            const structName = String(fcProduct?.name || ldProduct?.name || '').trim()
            const structImg = fcProduct?.image || structPhotos?.[0] || (Array.isArray(ldProduct?.image) ? ldProduct.image[0] : ldProduct?.image) || null
            const res = {
                url_id: item.id,
                product_id: item.product_id,
                competitor_id: item.competitor_id,
                marketplace_id: item.marketplace_id,
                price: structPrice,
                stock: isStructuredInStock(fcProduct, ldProduct),
                name: structName,
                sku: String(fcProduct?.sku || ldProduct?.sku || '').trim(),
                sells: fcProduct?.ordersCount != null ? String(fcProduct.ordersCount) : '',
                rating: '',
                reviews_count: fcProduct?.productOpinionCounters?.count != null ? String(fcProduct.productOpinionCounters.count) : null,
                image_url: structImg,
                kit: null,
                specs: extractStructuredSpecs(fcProduct),
                description: fcProduct?.descriptionPlain ? String(fcProduct.descriptionPlain).slice(0, 8000) : null,
                photos: structPhotos,
            }
            if (item.competitor_id === null) {
                const rawCompany = fcProduct?.company?.name ? String(fcProduct.company.name).replace(/\s+/gu, ' ').trim() : ''
                res.company_name = rawCompany || 'Добавьте название конкурента'
            }
            return res
        }

        return {
            url_id: item.id,
            product_id: item.product_id,
            competitor_id: item.competitor_id,
            marketplace_id: item.marketplace_id,
            error_type: 2,
        }
    }

    // Вибір бейджа наявності — по ЕЛЕМЕНТУ, не по його тексту. Раніше тут
    // стояло `текст(a) || текст(b)`: порожній бейдж (лише іконка) вважався
    // «нічого не знайшли» і керування переходило на другий селектор, який
    // казав «В наявності». Браузер у тому ж випадку зупиняється на першому
    // елементі й дає stock=0 — тобто HTTP-режим показував наявним товар,
    // якого немає.
    const stockElement =
        root.querySelector(promStyles.stockClass) || root.querySelector(promStyles.stockCatalogClass)
    const stockText = textOf(stockElement)

    let companyName = null

    // Ціна — ЛИШЕ всередині картки (mainInfo.querySelector), як у parseProm.
    // Резервного пошуку по всьому документу тут свідомо НЕМАЄ: на сторінці є
    // блок «схожі товари» з тим самим data-qaid="product_price", і фолбек
    // тихо записував у базу ціну ЧУЖОГО товару зі статусом «успішно».
    // Правильна поведінка при відсутності ціни в картці — NO_PRICE.
    const priceElement = mainInfo.querySelector(promStyles.priceClass)

    // Беремо ціну з атрибута data-qaprice (чисте число, напр. "39030") — він
    // належить САМЕ актуальній ціні [data-qaid="product_price"], тож закреслена
    // стара ціна ([data-qaid="old_price"]) ніколи не потрапить сюди. Текст —
    // лише запасний шлях, якщо атрибута раптом немає.
    let price = ''
    if (priceElement) {
        const attr = (priceElement.getAttribute('data-qaprice') || '').trim()
        price = attr
            ? attr.replace(',', '.')
            : textOf(priceElement)
                .replace(/[^0-9.,]/g, '')
                .replace(',', '.')
                .trim()
    }

    const name = textOf(root.querySelector(promStyles.nameClass))

    if (item.competitor_id === null) {
        const companyNameElement =
            root.querySelector(promStyles.companyNameClass) ||
            root.querySelector(promStyles.companyNameCatalogClass)
        const rawName = textOf(companyNameElement) || null

        if (rawName) {
            // Лише пробіли, жодного символу не викидаємо — решту чистки
            // робить SellerNameNormalizer на сервері (див. prom.js).
            companyName = rawName.replace(/\s+/gu, ' ').trim()
        } else {
            companyName = 'Добавьте название конкурента'
        }
    }

    const sku = textOf(root.querySelector(promStyles.skuClass)).replace(/Код:\s*/gi, '')
    const sells = textOf(root.querySelector(promStyles.sellsClass)).replace(/\D/g, '').trim()

    const ratingElement = root.querySelector(promStyles.ratingClass)
    const rating = ratingElement ? ratingElement.getAttribute('data-qarating') : ''
    // Той самий елемент, що й рейтинг — data-qacount поруч.
    const reviewsCount = ratingElement ? ratingElement.getAttribute('data-qacount') : null

    // Той самий порядок, що й у браузерному парсері: чинний селектор, потім старий.
    const imageElement = root.querySelector(promStyles.catalogGallery + ' img')
        || (promStyles.catalogGalleryFallback
            ? root.querySelector(promStyles.catalogGalleryFallback + ' img')
            : null)
    const imageUrl = imageElement ? imageElement.getAttribute('src') : null

    // Комплектація і характеристики — та сама функція, що й у браузерному
    // режимі (promPageTexts.js), лише текст береться зі structuredText.
    const texts = extractPromPageTexts(root, textOf, PROM_PAGE_TEXT_SELECTORS)

    // Живий приклад (арт. 030332, 31.10.2026): картка Є, назва є, а ціни немає і над
    // нею «На жаль, товар недоступний» — продавець зняв товар. Без цієї ознаки така
    // сторінка йшла як «ціну не знайдено» (збій), і стара ціна висіла місяцями.
    const unavailable = price === ''
        && textOf(root.querySelector('[data-qaid="result_info_msg"]')).toLowerCase().includes('недоступ')

    if (price === '' && !unavailable && fcProduct && fcProduct.canShowPrice !== false) {
        price = extractStructuredPrice(fcProduct, null)
    }

    const finalSku = sku || String(fcProduct?.sku || ldProduct?.sku || '').trim()
    const finalSells = sells || (fcProduct?.ordersCount != null ? String(fcProduct.ordersCount) : '')
    const finalImageUrl = imageUrl || fcProduct?.image || null
    const finalStock = stockElement ? isInStock(stockText) : isStructuredInStock(fcProduct, ldProduct)
    if (item.competitor_id === null && (!companyName || companyName === 'Добавьте название конкурента') && fcProduct?.company?.name) {
        companyName = String(fcProduct.company.name).replace(/\s+/gu, ' ').trim()
    }

    const result = {
        url_id: item.id,
        product_id: item.product_id,
        competitor_id: item.competitor_id,
        marketplace_id: item.marketplace_id,
        price,
        stock: finalStock,
        ...(unavailable ? { unavailable: true } : {}),
        name: name || String(fcProduct?.name || ldProduct?.name || '').trim(),
        sku: finalSku,
        sells: finalSells,
        rating,
        reviews_count: reviewsCount,
        image_url: finalImageUrl,
        kit: texts.kit,
        specs: texts.specs || extractStructuredSpecs(fcProduct),
        description: texts.description || (fcProduct?.descriptionPlain ? String(fcProduct.descriptionPlain).slice(0, 8000) : null),
        photos: texts.photos || extractStructuredPhotos(fcProduct),
    }

    // Ключ додається за тією ж умовою, що в parseProm — інакше форми
    // результатів двох режимів розійшлись би на рівному місці.
    if (companyName) {
        result.company_name = companyName
    }

    return result
}
