import { promStyles, promSearchStyles } from '../styles.js'
import { IN_STOCK_KEYWORDS, OUT_OF_STOCK_KEYWORDS } from '../statuses.js'
import { STATUS, isCaptchaPage, classifyException } from '../classify.js'
import { skuMapFromApollo, attachSku } from './promSearchSku.js'
import { PROM_PAGE_TEXTS_EXPRESSION } from './promPageTexts.js'
import { runQueries } from './promQueries.js'
import { createSearchCache, searchOnceCached, filterForItem } from './promSearchCache.js'

export async function parseProm(page, item) {
    const result = await parsePromCard(page, item)

    // Немає картки товару (error_type) — далі читати нема чого.
    if (result.error_type !== undefined) {
        return result
    }

    // Комплектація і характеристики з тієї самої, уже відкритої сторінки
    // (28.09.2026, для зіставлення товарів Jev). Окремий page.evaluate
    // над тим самим DOM — без нового запиту до Prom; рядковий вираз, бо
    // функція живе в promPageTexts.js і ділиться з HTTP-режимом. Збій
    // тут не має коштувати ціни: тоді обидва поля null, решта як була.
    // Шлемо щоразу, навіть якщо текст не змінився, — порівняння за хешем
    // робить PHP (ParserController::storeResults).
    try {
        const texts = await page.evaluate(PROM_PAGE_TEXTS_EXPRESSION)
        result.kit = texts?.kit ?? null
        result.specs = texts?.specs ?? null
        result.description = texts?.description ?? null
        result.photos = texts?.photos ?? null
    } catch (e) {
        console.log(`⚠️ Комплектація/характеристики не прочитались для url_id ${item.id}: ${e?.message || e}`)
        result.kit = null
        result.specs = null
        result.description = null
        result.photos = null
    }

    return result
}

// Картка товару: ціна, назва, артикул, наявність, продавець, рейтинг, фото.
async function parsePromCard(page, item) {
    return page.evaluate(
        ({ item, styles, inKw, outKw }) => {
            const isInStock = (text) => {
                const t = (text || '').toLowerCase().replace(/\s+/g, ' ').trim()
                if (!t) return 0
                if (outKw.some((k) => t.includes(k))) return 0
                if (inKw.some((k) => t.includes(k))) return 1
                return 0
            }
            const mainInfo = document.querySelector(styles.mainCatalogClass)

            if (!mainInfo) {
                // «Товар недоступний» (продавець зняв) — те саме, що в promHttp.js:
                // ознака unavailable → Laravel ставить «немає в наявності».
                const msg = (document.querySelector('[data-qaid="result_info_msg"]')?.innerText || '').toLowerCase()
                return {
                    url_id: item.id,
                    product_id: item.product_id,
                    competitor_id: item.competitor_id,
                    marketplace_id: item.marketplace_id,
                    error_type: 2,
                    ...(msg.includes('недоступ') ? { unavailable: true } : {}),
                }
            }

            const stockElement =
                document.querySelector(styles.stockClass) || document.querySelector(styles.stockCatalogClass)
            const stockText = stockElement?.innerText.trim() || ''

            let companyName = null

            const priceElement = mainInfo
                ? mainInfo.querySelector(styles.priceClass)
                : document.querySelector(styles.priceClass)

            // Беремо ціну з атрибута data-qaprice (чисте число, напр. "39030") — він
            // належить САМЕ актуальній ціні [data-qaid="product_price"], тож закреслена
            // стара ціна ([data-qaid="old_price"]) ніколи не потрапить сюди. Текст —
            // лише запасний шлях, якщо атрибута раптом немає.
            let price = ''
            if (priceElement) {
                const attr = (priceElement.getAttribute('data-qaprice') || '').trim()
                price = attr
                    ? attr.replace(',', '.')
                    : priceElement.innerText
                        .replace(/[^0-9.,]/g, '')
                        .replace(',', '.')
                        .trim()
            }

            const nameElement = document.querySelector(styles.nameClass)
            const name = nameElement ? nameElement.innerText.trim() : ''

            if (item.competitor_id === null) {
                const companyNameElement =
                    document.querySelector(styles.companyNameClass) ||
                    document.querySelector(styles.companyNameCatalogClass)
                let rawName = companyNameElement?.innerText.trim() || null

                if (rawName) {
                    // Лише пробіли: обрізати краї, згорнути повтори й переноси рядків.
                    // Жодного символу з назви не викидаємо (21.09.2026, рішення
                    // власника): емодзі й розділові знаки — частина назви, а службові
                    // слова й HTML-сутності знімає App\Services\SellerNameNormalizer
                    // на сервері — той самий, що й для назви з кандидата. Доти тут
                    // стояла власна чистка, і той самий продавець діставав дві назви:
                    // «KraftDele» звідси й «Kraft&Dele🛠» з кандидата — 47 пар дублів.
                    // Ще раніше вона ж з'їдала і/ї/є/ґ (діапазон а-я) — тест
                    // parser/tests/sellerName.test.js стереже обидві помилки.
                    companyName = rawName.replace(/\s+/gu, ' ').trim()
                } else {
                    companyName = 'Добавьте название конкурента'
                }
            }

            const skuElement = document.querySelector(styles.skuClass)
            const sku = skuElement ? skuElement.innerText.trim().replace(/Код:\s*/gi, '') : ''

            const sellsElement = document.querySelector(styles.sellsClass)
            const sells = sellsElement ? sellsElement.innerText.replace(/\D/g, '').trim() : ''

            const ratingElement = document.querySelector(styles.ratingClass)
            const rating = ratingElement ? ratingElement.getAttribute('data-qarating') : ''
            // Той самий елемент, що й рейтинг — data-qacount поруч, без нового
            // запиту (2026-08, для уніфікованих модалок «Додані конкуренти»/
            // «Конкуренти з помилками»).
            const reviewsCount = ratingElement ? ratingElement.getAttribute('data-qacount') : null

            // Перше фото товару в галереї — раніше цей селектор був оголошений,
            // але ніде не використовувався. null, якщо елемента нема (та сама
            // толерантність до відсутніх даних, що й скрізь у цьому парсері).
            // Спершу чинний селектор, потім старий: Prom змінив розмітку
            // галереї, але частина сторінок ще віддає попередню.
            const imageElement = document.querySelector(styles.catalogGallery + ' img')
                || (styles.catalogGalleryFallback
                    ? document.querySelector(styles.catalogGalleryFallback + ' img')
                    : null)
            const imageUrl = imageElement ? imageElement.getAttribute('src') : null

            const result = {
                url_id: item.id,
                product_id: item.product_id,
                competitor_id: item.competitor_id,
                marketplace_id: item.marketplace_id,
                price,
                stock: isInStock(stockText),
                // «Товар недоступний» при картці без ціни — як у promHttp.js (31.10.2026).
                ...(price === '' && (document.querySelector('[data-qaid="result_info_msg"]')?.innerText || '').toLowerCase().includes('недоступ') ? { unavailable: true } : {}),
                name,
                sku,
                sells,
                rating,
                reviews_count: reviewsCount,
                image_url: imageUrl,
            }

            if (companyName) {
                result.company_name = companyName
            }

            return result
        },
        {
            item,
            styles: promStyles,
            inKw: IN_STOCK_KEYWORDS,
            outKw: OUT_OF_STOCK_KEYWORDS,
        },
    )
}

// Формуємо URL видачі пошуку одразу з фільтром «ціна не більше нашої».
// price_local__lte/price_local__gte — реальні query-параметри фільтра ціни
// на Prom.ua (перевірено емпірично, 2026-08: URL-параметр `price_to` НЕ працює
// і мовчки ігнорується, навіть після повної JS-гідратації сторінки; форма
// фільтра в бічній панелі при відправці сама формує саме такий URL —
// price_local__lte=<макс>&price_local__gte=0 — і застосовує фільтр коректно,
// підтверджено звіркою: усі ціни в результатах ≤ заданого максимуму).
//
// НИЖНЯ МЕЖА (minPrice) З'ЯВИЛАСЬ 21.09.2026. Доти в price_local__gte
// завжди стояв жорсткий '0'. Тепер її задає перемикач «не шукати дешевше за
// нашу закупку» у вікні пошуку: PHP кладе в кожен елемент пакета поле
// minPrice, рівне собівартості товару. Нового походу в Prom для цього не
// робили — параметр той самий price_local__gte, який форма фільтра в бічній
// панелі й так надсилає (перевірено емпірично 2026-08, див. вище).
//
// Третій аргумент НЕОБОВ'ЯЗКОВИЙ, і це не дрібниця: цю функцію годують
// пакетами, у яких поля minPrice немає взагалі — старі файли
// storage/app/search_items_*.json, залишені попереднім прогоном, і перевірка
// проксі (parser/test_proxy.js, App\Services\ProxyTester::buildItems(), де
// елемент складається лише з product_id/query/maxPrice). Для них нижня межа
// лишається 0, тобто поведінка не змінюється. Так само трактуються null,
// undefined, NaN і від'ємні числа.
export function buildSearchUrl(query, maxPrice, minPrice = 0) {
    const lowerBound = Number(minPrice)
    const params = new URLSearchParams({
        search_term: query,
        price_local__lte: String(maxPrice),
        price_local__gte: String(Number.isFinite(lowerBound) && lowerBound > 0 ? lowerBound : 0),
    })

    return `https://prom.ua/ua/search?${params.toString()}`
}

// isBlockedShop() — чи заблокований магазин — з 01.10.2026 живе в
// promSearchCache.js разом із рештою відсіву (filterForItem): відсів
// робиться і для видачі, взятої з пам'яті пошуку.

// extractPromProductId() — номер товару Prom з посилання кандидата —
// з 01.10.2026 живе в promQueries.js (імпорт угорі): ним користуються і
// чисті функції пошуку за тегами. Регекс той самий, що на PHP-боці.

// Пошук конкурентів для товару: формує пошуковий запит + фільтр «не дорожче
// нашої ціни», відкриває видачу пошуку (НЕ сторінку конкретного товару, на
// відміну від parseProm() вище) і збирає ВСІ картки з першої сторінки видачі.
// item: { product_id, query, fallback_queries[], maxPrice, minPrice? }.
// minPrice — нижня межа ціни у фільтрі видачі (наша закупка); поля може не
// бути, тоді нижня межа 0. blockedShops:
// { companyIds: Set, names: Set } — забирається ОДИН РАЗ на старті прогону
// (search.js), не на кожен виклик. rejectedIds: Set(prom_product_id) — те
// саме, але вже відхилені (skip) РАНІШЕ ДЛЯ ЦЬОГО САМОГО item.product_id.
//
// Запасні запити: якщо ОСНОВНИЙ дав 0 карток і це «чиста» порожня видача
// (НЕ captcha/http_error/timeout/proxy — ті стани повторювати безглуздо, а
// капчу шкідливо), пробуємо запасні по черзі й зупиняємось на першому, що
// дав картки. Список приходить з PHP (CompetitorSearchQuery): бренд+очищена
// назва, повна назва товару, артикул — від найточнішого до найширшого.
//
// Кожна спроба — це ще одне звернення до Prom, тому порожній результат
// коштує до чотирьох запитів на товар замість двох. Спроби припиняються
// одразу, щойно видача перестала бути «чисто порожньою»: якщо прилетіла
// капча або мережева помилка, далі йти нема сенсу.
//
// Пауза 1.2-2.8 с перед кожним повторним goto — усередині searchPromOnce().
export async function searchCompetitorsProm(page, item, blockedShops = { companyIds: new Set(), names: new Set() }, rejectedIds = new Set(), judge = null, onStep = null, rateLimit = { retryAfterMs: null }) {
    // ПОШУК ЗА ТЕГАМИ (01.10.2026): товар приніс готову чергу запитів з
    // поєднаннями тегів. Без неї — старий шлях нижче, без змін.
    if (Array.isArray(item.queries) && item.queries.length > 0) {
        return searchByCombos(page, item, blockedShops, rejectedIds, onStep, rateLimit)
    }

    return runLegacyQueries(item, (q) => searchPromOnce(page, q, item, blockedShops, rejectedIds, rateLimit))
}

// Перебір старого шляху (товар без черги поєднань тегів): основний запит і
// запасні по черзі, знайдене зливається за номером товару Prom.
// searchOnce(q) — одне звернення до Prom (у searchCompetitorsProm —
// searchPromOnce на відкритій сторінці, у тесті — підставна функція); log —
// рядок журналу. Винесено з searchCompetitorsProm 01.10.2026, щоб перебір
// перевіряв тест без браузера (parser/tests/promLegacyQueries.test.js).
export async function runLegacyQueries(item, searchOnce, log = (line) => console.log(line)) {
    // Сумісність зі старим форматом: якщо список не прийшов, беремо однину.
    const fallbacks = Array.isArray(item.fallback_queries) && item.fallback_queries.length
        ? item.fallback_queries
        : (item.fallback_query ? [item.fallback_query] : [])

    const queries = [item.query, ...fallbacks]

    // Знайдене НЕ відкидається між спробами: мета — не втратити жодного
    // конкурента, тож картки з усіх спроб зливаються в один набір за
    // prom_product_id. Інакше вдалий другий запит стирав би те, що знайшов
    // перший.
    const seen = new Set()
    const merged = []
    let last = null

    for (let i = 0; i < queries.length; i++) {
        const q = queries[i]

        if (i > 0) {
            log(`🔁 Товар #${item.product_id}: спроба ${i + 1} із «${q}»`)
        }

        const attempt = await searchOnce(q)
        last = attempt

        for (const r of attempt?.results ?? []) {
            const key = r.prom_product_id ?? r.url ?? JSON.stringify(r)
            if (seen.has(key)) continue
            seen.add(key)
            merged.push(r)
        }

        // Капча чи мережева помилка — далі йти безглуздо й шкідливо:
        // повторні звернення в такому стані лише поглиблюють блокування.
        if (attempt?.status) {
            break
        }

        // ДОСТРОКОВОЇ ЗУПИНКИ БІЛЬШЕ НЕМАЄ (13.09, рішення власника).
        //
        // Доти перебір обривався, щойно серверна оцінка казала «досить»
        // (найкращий бал >= порога). Заміряно на останньому пошуку: з 3 586
        // товарів 1 973 (55%) зупинялись після ПЕРШОГО ж запиту.
        //
        // Питання було поставлене неправильно: поріг відповідав на «чи ми
        // впізнали товар», а мета — «зібрати ВСІХ продавців цього товару».
        // Знайшли одного доброго — і запит за артикулом, який дав би ще
        // кількох продавців того самого товару, не виконувався. Для
        // моніторингу цін це означало бачити не найдешевшого на ринку, а
        // першого знайденого.
        //
        // Тепер виконуються всі запити з переліку. Дорожче втричі, але
        // повнота важливіша. Обриває перебір лише капча чи мережа (вище).
    }

    // Знайдене до збою йде разом із його status (правка 01.10.2026, так само,
    // як у пошуку за тегами — promQueries.js, finishQueryRun): капча чи
    // мережева помилка посеред черги обриває перебір, решту запитів не
    // відправлено. Доти знайдене йшло з status = null — сервер позначав товар
    // шуканим, ні search:resume, ні наступний пошук його не повторювали, а
    // parser.js не оновлював сесію проксі й не рахував капчу.
    if (merged.length > 0) {
        const status = last?.status || null

        return { ...last, results: merged, status, status_detail: status ? (last.status_detail ?? null) : null }
    }

    return last
}

// Перебір черги запитів пошуку за тегами. Для кожного оголошення
// запам'ятовується, яке поєднання його знайшло першим і які ще повертали
// (found_by, found_by_all); для кожного виконаного запиту — рядок журналу
// {combo, q, cards, new_cards}. Зупинка — після item.stopAfter поєднань
// поспіль без нових оголошень (поєднання — з усіма його написаннями), крім
// товару-розвідника (item.explore). Капча
// чи мережева помилка обривають перебір так само, як у старому шляху, і в
// журнал такий запит не потрапляє: він нічого не сказав про поєднання.
// Сам перебір, зупинка й злиття — у promQueries.js (runQueries), там їх
// перевіряє тест без браузера; тут лише одне звернення до Prom. onStep —
// звіт після кожного кроку-поєднання (серцебиття прогону, parser.js).
async function searchByCombos(page, item, blockedShops, rejectedIds, onStep, rateLimit) {
    return runQueries(
        item,
        (q) => searchPromOnce(page, q, item, blockedShops, rejectedIds, rateLimit),
        (line) => console.log(line),
        onStep,
    )
}

// Рядок 📄 друкується для КОЖНОГО запиту, зокрема для тих, що завершились
// достроково: помилка навігації, http_error, капча, порожня видача. Доти
// він стояв лише в кінці функції, ПІСЛЯ чотирьох дострокових return, тому
// запити з нулем карток — саме ті, заради яких лог і читають — у ньому не
// з'являлись узагалі. Для дострокових випадків числа нульові, а причина
// названа в полі «стан».
function logSearchPage(query, inContainer, usable, kept, scrolls, state) {
    console.log(
        `📄 Картки видачі: ${inContainer} у контейнері, ${usable} придатних, ${kept} після відсіву, прокручувань ${scrolls}, стан: ${state}, запит: ${query}`,
    )
}

// ПАМ'ЯТЬ ЗАПИТІВ ОДНОГО ПОШУКУ (01.10.2026, рішення власника): однакова
// адреса видачі (текст і межі ціни) вдруге до Prom не йде — береться з
// пам'яті, без паузи перед запитом. Якщо ту саму адресу саме зараз запитує
// інший товар зрізу (PARSER_CONCURRENCY товарів ідуть одночасно), другого
// звернення теж немає: товар чекає першого й бере копію його видачі; збій
// першого — звертається сам. Один процес search.js — один пошук, тож
// пам'ять живе рівно стільки, скільки цей пошук, і для пошуку за тегами, і
// для старого шляху (кнопка пошуку одного товару, нічний пошук). Подробиці
// й вибір розміру — promSearchCache.js.
const searchCache = createSearchCache()

async function searchPromOnce(page, query, item, blockedShops, rejectedIds, rateLimit) {
    const url = buildSearchUrl(query, item.maxPrice, item.minPrice)

    const vydacha = await searchOnceCached(
        searchCache,
        url,
        () => fetchSearchPage(page, url, query, item, rateLimit),
        () => console.log(`♻️ Запит «${query}» уже був у цьому пошуку — видача з пам'яті`),
        () => console.log(`♻️ Запит «${query}» уже йде до Prom для іншого товару — видача спільна з паралельним запитом`),
    )

    if (vydacha.status) {
        return { product_id: item.product_id, results: [], status: vydacha.status, status_detail: vydacha.status_detail ?? null }
    }

    // Заблоковані магазини (blacklist) і раніше ВІДХИЛЕНІ (skip) для цього ж
    // товару кандидати відсіюємо тут — не потрапляють у результат: ні
    // "мертвого" pending-запису (blacklist), ні повторної появи вже
    // відхиленого товару. Щоразу заново, і для видачі з пам'яті теж:
    // відхилене для одного товару може бути придатним для іншого.
    const { results, blocked, rejected } = filterForItem(vydacha.raw, blockedShops, rejectedIds)
    if (blocked || rejected) {
        console.log(`🚫 Відсіяно ${blocked + rejected} з ${vydacha.raw.length} кандидатів (blacklist: ${blocked}, раніше відхилені: ${rejected})`)
    }

    // Кількість продажів кандидата НЕ читаємо — вона недоступна на видачі
    // пошуку (перевірено емпірично, 2026-08), а відкриття сторінки КОЖНОГО
    // кандидата заради цього одного поля саме й було головним джерелом
    // ризику CAPTCHA під час пошуку. Для ПІДТВЕРДЖЕНИХ конкурентів кількість
    // продажів надходить окремо — parseProm() у звичайному циклі парсингу.
    //
    // Рядок 📄 — безумовно, з кількістю після відсіву саме для цього товару.
    // «У контейнері» — кількість карток у контейнері видачі після
    // прокручування, а не в усьому документі.
    const s = vydacha.stats || {}
    logSearchPage(query, s.cardsSeen ?? 0, s.usable ?? vydacha.raw.length, results.length, s.scrolls ?? 0, s.state ?? 'зібрано')

    return { product_id: item.product_id, results }
}

// Одне справжнє звернення до видачі Prom: сира видача ДО відсіву, що
// залежить від товару, — {raw, stats}; збій — {status, status_detail}.
const SEARCH_RATE_LIMITED = { status: STATUS.HTTP_429, status_detail: '429' }

async function fetchSearchPage(page, url, query, item, rateLimit) {
    // Рандомна пауза ПЕРЕД самим зверненням до Prom (page.goto) — той самий
    // принцип, що раніше стояв перед
    // переходами на картки кандидатів. З concurrency (кілька товарів
    // одночасно, search.js) кожен виклик чекає свою паузу незалежно —
    // це природно розсіює РЕАЛЬНІ моменти запиту до Prom у межах хвилі,
    // а не б'є по видачі точно в одну мить для всіх items у batch.
    // НЕ стосується збирання даних зі сторінки, що вже завантажилась
    // (page.evaluate() нижче) — лише самого запиту.
    // Діапазон був 1.2-2.8с; з 24.09 — 0.6-1.4с (власник: «затримки менші
    // вдвічі, щоб шукати швидше, і перевірити, чи немає капч»). Якщо капчі
    // з'являться (proxy_runs.captcha_count) — повертати 1200 + 1600.
    await page.waitForTimeout(600 + Math.random() * 800)

    // Інший товар у цьому зрізі вже отримав 429. Нові навігації чекають паузи.
    if (rateLimit.retryAfterMs !== null) {
        logSearchPage(query, 0, 0, 0, 0, 'запит відкладено через HTTP 429')
        return SEARCH_RATE_LIMITED
    }

    let response
    try {
        // referer — сторінка виглядає як перехід ІЗ самого Prom (наприклад,
        // із головної, куди search.js уже заходив на старті прогону —
        // parser.js::searchCompetitors()), а не "холодний" прямий запит на
        // URL видачі без жодної навігаційної історії.
        response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000, referer: 'https://prom.ua/' })
    } catch (e) {
        // РАНІШЕ тут завжди хардкодився status:'timeout' — і для реального
        // таймауту, і для помилки проксі (ERR_PROXY_CONNECTION_FAILED тощо),
        // і для будь-якого іншого збою навігації. Через це авто-failover
        // проксі (parser.js::searchCompetitors() onProxyFailover) НІКОЛИ не
        // спрацьовував для search-флоу — status ніколи не ставав
        // STATUS.PROXY_ERROR, хоч сам виняток його й містив (перевірено
        // живим тестом, 2026-08: net::ERR_PROXY_CONNECTION_FAILED
        // класифікувався як 'timeout'). Перевикористовуємо ту саму
        // classifyException(), що вже working для основного parser().
        const navStatus = classifyException(e?.message)
        logSearchPage(query, 0, 0, 0, 0, `помилка навігації (${navStatus})`)
        return { product_id: item.product_id, results: [], status: navStatus, status_detail: e?.message || null }
    }

    if (response?.status() === 429) {
        rateLimit.retryAfterMs ??= 0
        const retryAfter = (await response.headerValue('retry-after').catch(() => null))?.trim()
        if (retryAfter) {
            const waitMs = /^\d+$/.test(retryAfter)
                ? Number(retryAfter) * 1000
                : Date.parse(retryAfter) - Date.now()
            if (Number.isSafeInteger(waitMs)) {
                rateLimit.retryAfterMs = Math.max(rateLimit.retryAfterMs, waitMs)
            }
        }
        logSearchPage(query, 0, 0, 0, 0, 'http_429')

        return SEARCH_RATE_LIMITED
    }

    if (!response || response.status() >= 400) {
        const httpDetail = response ? String(response.status()) : 'no_response'
        logSearchPage(query, 0, 0, 0, 0, `http_error ${httpDetail}`)
        return {
            product_id: item.product_id,
            results: [],
            status: 'http_error',
            status_detail: httpDetail,
        }
    }

    // Відсутність картки за розумний час — або 0 результатів пошуку (валідний
    // стан, товар просто не має дешевших/рівних аналогів), або сторінка не
    // домалювалась (капча/збій). Розрізняємо по капчі нижче — так само, як
    // у звичайному циклі парсингу (parser.js).
    const hasResults = await page
        .waitForSelector(promSearchStyles.cardClass, { timeout: 15000 })
        .then(() => true)
        .catch(() => false)

    if (!hasResults) {
        // На відміну від звичайного циклу парсингу (parser.js), тут раніше
        // НЕ було перевірки на капчу взагалі — «немає карток» мовчки
        // трактувалось як «0 релевантних результатів», хоча могло означати
        // реальне блокування. Перевикористовуємо ТУ САМУ функцію, що вже
        // працює в основному парсері, а не пишемо нову.
        const bodyText = await page.content().catch(() => '')
        if (isCaptchaPage(bodyText)) {
            logSearchPage(query, 0, 0, 0, 0, 'captcha')
            return { product_id: item.product_id, results: [], status: 'captcha', status_detail: 'Виявлено CAPTCHA на видачі пошуку' }
        }

        // Порожня видача в пам'ять пошуку не йде (promSearchCache.js): «0
        // карток» тут і тоді, коли картки не з'явились за 15 с, бо Prom
        // повільно віддав сторінку. Товарам, що чекали цієї самої адреси в
        // польоті, вона віддається як спільна відповідь.
        return { raw: [], stats: { cardsSeen: 0, usable: 0, scrolls: 0, state: 'порожня видача' } }
    }

    // КОРІННА ПРИЧИНА бага «знаходить набагато менше кандидатів, ніж видно
    // вручну на Prom.ua» (2026-08): картки на видачі домальовуються
    // ПОСТУПОВО (React-гідратація) — перша з'являється в DOM ще до того, як
    // довантажиться повний набір. waitForSelector() вище ловить лише МОМЕНТ
    // ПЕРШОЇ появи, а не завершення рендеру. Той самий запит і сторінка
    // емпірично давали то 2, то 10 карток залежно від того, наскільки рано
    // зчитали DOM — особливо під реальним CPU-навантаженням сервера
    // (одночасно працює основний парсер на dev + власна конкуренція
    // кількох Chromium-процесів тут), коли рендер сторінки Prom.ua сам
    // займає довше. Перший варіант фіксу (дедлайн 6с, 2 стабільні
    // перевірки поспіль) виявився недостатнім саме під таким реальним
    // навантаженням (перевірено: під load average ~9 стабільно давав лише
    // 2 картки, хоча за секунди до того ізольований прогін на тому самому
    // сервері давав повні 10). Дедлайн і поріг стабільності збільшено.
    let stableChecks = 0
    let lastCount = -1
    const stabilizeDeadline = Date.now() + 12000
    while (Date.now() < stabilizeDeadline) {
        const count = await page.evaluate((sel) => document.querySelectorAll(sel).length, promSearchStyles.cardClass)
        if (count === lastCount && count > 0) {
            stableChecks++
            if (stableChecks >= 3) break
        } else {
            stableChecks = 0
        }
        lastCount = count
        await page.waitForTimeout(250)
    }

    // ПОРЯДОК ЗМІНЕНО (13.09). Цикл прокручування стояв ПЕРЕД циклом
    // стабілізації і стартував одразу після waitForSelector, який спрацьовує
    // на появі ПЕРШОЇ картки. На початку кількість карток росте сама собою,
    // через React-гідратацію, без стосунку до колеса миші, і кожен такий
    // приріст обнуляв лічильник «два прокручування без приросту». Через це
    // всі 6 прокручувань витрачались завжди, навіть коли користі не було.
    // Тепер спершу відпрацьовує цикл стабілізації вище (набір карток
    // перестав змінюватись сам), і лише потім крутимо: увесь приріст після
    // цього моменту — наслідок саме прокручування.
    //
    // КОНТЕЙНЕР ВИДАЧІ. Доти картки рахувались і читались по ВСЬОМУ
    // документу. Шість прокручувань по 1400-2000 px — це до 12000 px, тоді
    // як сітка видачі коротша, тож сторінка гарантовано опиняється нижче
    // результатів, у блоках рекомендацій і «схожих товарів». Якщо Prom
    // позначає їх тим самим data-qaid="product_block", вони ставали
    // кандидатами на конкурента. Тому ДО прокручування позначаємо контейнер
    // самої видачі й далі рахуємо та читаємо картки лише в ньому.
    //
    // Контейнер не вгадуємо за назвою класу (розмітка Prom змінюється, а
    // селектори у styles.js спільні з ціновим парсером — їх не чіпаємо), а
    // обчислюємо в браузері: від кожної картки піднімаємось угору до першого
    // предка, що містить щонайменше дві картки, і беремо того предка, до
    // якого прийшло найбільше карток. Для сітки видачі це сама сітка (усі
    // картки — сусіди), для каруселі рекомендацій це карусель, і вона
    // програє сітці за кількістю. Якщо позначку поставити не вдалося
    // (розмітка змінилась, картка одна), читання лишається по всьому
    // документу — як було, під жорсткою стелею нижче.
    // Скільки карток Prom САМ оголосив на цій сторінці — напис
    // «Показано 1 - 29 товарів з N». Беремо кінець діапазону (29), а не
    // загальне N: N рахує всі сторінки видачі й межею для однієї бути не може.
    //
    // Контейнер видачі НЕ вгадуємо. Спроба обчислити його як предка, що
    // містить найбільше карток, зроблена й відкинута 13.09: вибір робиться
    // ДО прокручування, коли в сітці видачі ще мало гідратованих карток, і
    // карусель «схожі товари» виграє за кількістю. Для запиту за артикулом,
    // де результатів усього 5, це означало б прочитати ЛИШЕ карусель і не
    // побачити жодного справжнього конкурента — гірше за проблему, яку
    // здогадка мала вирішити.
    //
    // Замість здогадки працюють дві межі, і обидві перевірні:
    // прокручування спиняється, щойно карток стало стільки, скільки
    // оголосила сама сторінка, а читання обрізається стелею SEARCH_MAX_CARDS.
    // Картки сітки стоять у DOM ПЕРЕД блоками рекомендацій, тому перші
    // N карток документа — це і є видача.
    const declaredOnPage = await page
        .evaluate(() => {
            const text = (document.body.innerText || '').replace(/ /g, ' ')
            const m = text.match(/Показано\s*\d+\s*[-–—]\s*(\d+)/i)
            return m ? parseInt(m[1], 10) : null
        })
        .catch(() => null)

    // Читаємо по всьому документу, як і до 13.09 — див. пояснення вище.
    const gridScope = null

    // Стеля знижена з 60 до 30. Причина: сторінка видачі віддає близько 29
    // позицій, а 60 мало б сенс лише якби прокручування підтягувало НАСТУПНУ
    // сторінку видачі — цього ми не просимо. При стелі 60 один товар з
    // вісьмома запитами (максимум, що трапився у великому прогоні 13.09) міг
    // дати до 8x60=480 сирих кандидатів.
    //
    // ВИМІРЯНО по storage/parser_search_prom.log, великий прогін 13.09
    // (рядки 12139-14356): 401 товар, 988 звернень до Prom — 401 основне і
    // 587 повторних спроб; рядків «🚫 Відсіяно» — 824, і в жодному з них не
    // значиться більше 10 карток на запит (720 рядків — рівно «з 10»). Рядок
    // 🚫 друкується ЛИШЕ коли щось відсіялось, тому це замір по запитах, де
    // був відсів, а не по всіх 988: кількість рядків логу не є кількістю
    // запитів. Сама ж сторінка видачі пише «Показано 1 - 29 товарів» — решта
    // карток домальовується лише при прокручуванні, тому цикл нижче й
    // потрібен.
    //
    // Межі циклу: не більше 6 прокручувань, зупинка після двох прокручувань
    // поспіль без приросту, власний дедлайн 12000 мс, оголошена самою
    // сторінкою кількість карток (напис «Показано 1 - 29») як природна межа,
    // і жорстка стеля 30 карток, якщо напису немає.
    const SEARCH_MAX_CARDS = 30
    const SEARCH_MAX_SCROLLS = 6
    const scrollTarget = declaredOnPage ? Math.min(SEARCH_MAX_CARDS, declaredOnPage) : SEARCH_MAX_CARDS
    const scrollDeadline = Date.now() + 12000

    // Рахуємо картки лише в контейнері видачі; якщо позначку загубив
    // перерендер React — по всьому документу, як було доти.
    const countSearchCards = () =>
        page.evaluate(
            ({ cardSel, gridSel }) => {
                const scope = (gridSel && document.querySelector(gridSel)) || document
                return scope.querySelectorAll(cardSel).length
            },
            { cardSel: promSearchStyles.cardClass, gridSel: gridScope },
        )

    let cardsSeen = await countSearchCards()
    let scrollsDone = 0
    let noGrowth = 0
    while (scrollsDone < SEARCH_MAX_SCROLLS && cardsSeen < scrollTarget && Date.now() < scrollDeadline) {
        try {
            // Рух миші перед колесом: без нього курсор лишається в точці
            // (0,0). Так само зроблено нижче, в імітації «погляду» на видачу.
            await page.mouse.move(200 + Math.random() * 400, 200 + Math.random() * 300)
            await page.mouse.wheel(0, 1400 + Math.random() * 600)
        } catch (e) {
            // Best-effort — збій прокручування не має зривати збір даних:
            // нижче однаково відпрацює читання DOM.
            break
        }
        scrollsDone++
        await page.waitForTimeout(100 + Math.random() * 150)
        let after = await countSearchCards()
        if (after <= cardsSeen) {
            // Друге зчитування тією ж випадковою паузою. Причина та сама, що
            // описана вище для циклу стабілізації: під реальним навантаженням
            // сервера партія карток домальовується повільніше за одну паузу,
            // і без другої спроби «не зросло» спрацьовувало б на ще не
            // домальованій партії.
            await page.waitForTimeout(100 + Math.random() * 150)
            after = await countSearchCards()
        }
        noGrowth = after > cardsSeen ? 0 : noGrowth + 1
        cardsSeen = after
        if (noGrowth >= 2) break
    }

    // Легка імітація "погляду" на видачу ПІСЛЯ стабілізації карток (не під
    // час — не чіпаємо тонко налаштований таймінг вище): невеликий скрол +
    // рух миші, перш ніж зчитувати дані. НЕ впливає на сам набір
    // результатів (page.evaluate() нижче й далі читає повний DOM, а не
    // лише видиму область).
    try {
        await page.mouse.move(200 + Math.random() * 400, 200 + Math.random() * 300)
        await page.mouse.wheel(0, 300 + Math.random() * 400)
        await page.waitForTimeout(100 + Math.random() * 150)
    } catch (e) {
        // Best-effort — збій імітації не має зривати сам збір даних.
    }

    const results = await page.evaluate(
        ({ styles, inKw, outKw, maxCards, gridSel }) => {
            const isInStock = (text) => {
                const t = (text || '').toLowerCase().replace(/\s+/g, ' ').trim()
                if (!t) return 0
                if (outKw.some((k) => t.includes(k))) return 0
                if (inKw.some((k) => t.includes(k))) return 1
                return 0
            }

            // Читаємо картки лише з контейнера видачі — його позначено
            // вище, ДО прокручування, тому блоки рекомендацій і «схожих
            // товарів», що домальовуються під час прокручування, сюди не
            // потрапляють, навіть якщо мають той самий data-qaid. Якщо
            // позначки немає (розмітка змінилась) — читаємо весь документ,
            // як було доти.
            //
            // Стеля maxCards застосовується саме тут, при читанні DOM: це
            // єдине місце, де зламаний або надто широкий селектор реально
            // перетворився б на пів-каталогу кандидатів у черзі.
            const scope = (gridSel && document.querySelector(gridSel)) || document
            const cards = [...scope.querySelectorAll(styles.cardClass)].slice(0, maxCards)

            return cards
                .map((card) => {
                    const linkEl = card.querySelector(styles.linkClass)
                    const nameEl = card.querySelector(styles.nameClass)
                    const priceEl = card.querySelector(styles.priceClass)
                    const sellerEl = card.querySelector(styles.sellerClass)
                    const ratingEl = card.querySelector(styles.ratingClass)
                    const stockEl = card.querySelector(styles.stockClass)
                    const imageEl = card.querySelector(styles.imageClass)

                    const href = linkEl ? linkEl.getAttribute('href') : null
                    const url = href ? new URL(href, location.origin).href : null

                    const price = priceEl
                        ? (priceEl.getAttribute('data-qaprice') || '').replace(',', '.').trim()
                        : ''

                    return {
                        url,
                        name: nameEl ? nameEl.innerText.trim() : '',
                        price,
                        seller_name: sellerEl ? sellerEl.innerText.trim() : null,
                        // Стабільний числовий ID магазину — присутній прямо на кореневому
                        // елементі картки, ДО переходу на сторінку товару (перевірено
                        // емпірично на живих картках Prom.ua, 2026-08). Основа для
                        // blacklist-фільтрації нижче.
                        company_id: card.getAttribute('data-company-id') || null,
                        // rating/reviews_count відсутні на картках без жодного відгуку —
                        // елемент просто не рендериться, лишаємо null (не 0 — 0 виглядав
                        // би як «є відгуки, середня оцінка нуль», що неправда).
                        rating: ratingEl ? ratingEl.getAttribute('data-qarating') : null,
                        reviews_count: ratingEl ? ratingEl.getAttribute('data-qacount') : null,
                        image_url: imageEl ? imageEl.getAttribute('src') : null,
                        in_stock: stockEl ? isInStock(stockEl.innerText) : 0,
                    }
                })
                .filter((r) => r.url && r.name && r.price !== '')
        },
        { styles: promSearchStyles, inKw: IN_STOCK_KEYWORDS, outKw: OUT_OF_STOCK_KEYWORDS, maxCards: SEARCH_MAX_CARDS, gridSel: gridScope },
    )

    // АРТИКУЛ ПРОДАВЦЯ (21.09.2026). У розмітці картки видачі його немає,
    // але він є в стані сторінки window.ApolloCacheState: товар видачі там
    // записаний як {"id":1469203105,"__typename":"Product","sku":"PS800Pro KT"}.
    // Зіставляємо з карткою за номером товару з посилання (/p1469203105-...).
    // Навіщо: артикул продавця, що точно дорівнює нашому, — сильний доказ
    // тотожності, а рівний артикулу іншого нашого товару — відмова
    // (App\Services\CompetitorMatcher::evaluate). Без стану (Prom змінив
    // сторінку) картки йдуть із sku = null, як і доти, — пошук не зривається.
    // Артикул продавця — зі стану тієї самої сторінки, від нашого товару не
    // залежить, тож входить у видачу, яку пам'ятаємо.
    const skuMap = await page.evaluate(skuMapFromApollo).catch(() => ({}))
    const skuFound = attachSku(results, skuMap || {})
    console.log(`🔖 Артикул продавця: ${skuFound} з ${results.length} карток (у стані сторінки ${Object.keys(skuMap || {}).length})`)

    return {
        raw: results,
        stats: {
            cardsSeen,
            usable: results.length,
            scrolls: scrollsDone,
            state: declaredOnPage ? `зібрано (сторінка оголосила ${declaredOnPage})` : 'зібрано (напис про кількість не знайдено)',
        },
    }
}
