/**
 * ПАМ'ЯТЬ ЗАПИТІВ ОДНОГО ПОШУКУ (рішення власника 01.10.2026).
 *
 * Однаковий запит в одному пошуку не йде до Prom удруге. Заміряно на
 * пошуку №120 (process_runs 7624): 258 товарів, 2 359 запитів, з них 779
 * (33 %) — точні повтори адреси. Причина — білизна й сукні за розмірами:
 * сукня Noir Handmade F348 — 9 наших товарів, арт. SX2089–SX2097, і запит
 * «F348» ішов 9 разів.
 *
 * СПІЛЬНИЙ ЗАПИТ У ПОЛЬОТІ. Пошук іде зрізами: PARSER_CONCURRENCY товарів
 * (на №120 — 6) одночасно, і розміри однієї моделі стоять у пакеті поруч
 * (SX2089–SX2097 — id 11301–11309). Тож однакова адреса часто йде з
 * кількох товарів зрізу майже одночасно, коли першої видачі в пам'яті ще
 * немає. Тому, поки звернення до Prom за адресою триває (pending), інший
 * товар з тією самою адресою не звертається сам, а чекає його й бере копію
 * видачі. Збій першого — капча, помилка, виняток — тим, хто чекав, не
 * передається: вони звертаються самі, як без пам'яті.
 *
 * КЛЮЧ — повна адреса видачі Prom (buildSearchUrl у prom.js): текст і обидві
 * межі ціни. Розміри однієї сукні мають різні ціни (3 144 / 3 289 / 3 433),
 * тож однаковий текст із різною межею ціни — різні видачі, і з пам'яті
 * береться лише точний збіг адреси.
 *
 * ЩО ЗБЕРІГАЄТЬСЯ — сира видача сторінки: картки з артикулом продавця (він
 * зі стану тієї самої сторінки, від товару не залежить) ДО будь-якого
 * відсіву. Відсів — заблоковані магазини і раніше відхилені для ЦЬОГО
 * товару оголошення — робиться щоразу заново (filterForItem): відхилене для
 * одного розміру може бути цілком придатним для іншого.
 *
 * ЩО НЕ ЗБЕРІГАЄТЬСЯ — збої (капча, http-помилка, помилка проксі чи
 * навігації, таймаут — усе, що має status) і порожня видача (правка
 * 01.10.2026 за перевіркою). «0 карток» fetchSearchPage повертає і тоді,
 * коли картки не з'явились за 15 с, бо Prom повільно віддав сторінку.
 * Запам'ятована на 30 хв, така видача дала б 0 усім розмірам з тією самою
 * адресою (9 товарів F348, арт. SX2089–SX2097) без жодного повторного
 * запиту, а без пам'яті кожен питав сам. Спільний запит у польоті ділить і
 * порожню видачу: той самий момент — та сама відповідь.
 *
 * МЕЖІ — LRU на SEARCH_CACHE_MAX записів і термін SEARCH_CACHE_TTL_MS від
 * моменту, коли видачу взято з Prom. Моделювання на №120
 * (storage/parser_search_prom.log після рядка 180184, ціни товарів з бази;
 * усередині зрізу товари йдуть одночасно, зрізи — один за одним, звернення
 * до Prom ≈ 20 с). Перші 258 товарів (43 зрізи по 6, підряд розміри
 * білизни й суконь): лише пам'ять — 11,8 % запитів не йде до Prom, бо
 * розміри зрізу шлють однакову адресу одночасно й промахуються; пам'ять і
 * спільний запит у польоті — 33,0 %, стільки ж, скільки всіх повторів.
 * 606 товарів (101 зріз, 4 401 запит, з них 975 — порожня видача): 6,9 % і
 * 20,0 % без запам'ятованої порожньої видачі (з нею було б 20,2 %). Стеля
 * — уже з N=50 (зріз — близько 55 запитів), N=200 дає те саме, що й N без
 * меж: повтори близькі, розміри однієї моделі йдуть поруч. 200 — з
 * запасом. Запис — у середньому 8 карток видачі; виміряно в node: 200
 * записів по 8 карток — 1,4 МБ, у найгіршому разі (30 карток) — 3,6 МБ.
 *
 * Тут лише чисті функції без браузера й мережі — їх перевіряє
 * parser/tests/promSearchCache.test.js.
 */

import { extractPromProductId } from './promQueries.js'

/** Скільки видач тримати в пам'яті одного пошуку. */
export const SEARCH_CACHE_MAX = 200

/** Скільки видача лишається придатною, мс: ціни й наявність у продавців міняються. */
export const SEARCH_CACHE_TTL_MS = 30 * 60 * 1000

/**
 * Пам'ять видач: get(url) / set(url, entry). Порядок Map — порядок давності
 * використання: get переносить запис у кінець, set витісняє найстаріший.
 * pending — звернення до Prom, що тривають зараз: адреса → Promise видачі
 * (знімок карток при успіху, null при збої чи винятку).
 */
export function createSearchCache({ max = SEARCH_CACHE_MAX, ttlMs = SEARCH_CACHE_TTL_MS, now = () => Date.now() } = {}) {
    const map = new Map()
    const pending = new Map()

    return {
        pending,
        get(url) {
            const entry = map.get(url)
            if (!entry) return undefined
            if (now() - entry.at > ttlMs) {
                map.delete(url)
                return undefined
            }
            map.delete(url)
            map.set(url, entry)

            return entry
        },
        set(url, entry) {
            map.delete(url)
            map.set(url, { ...entry, at: now() })
            while (map.size > max) {
                map.delete(map.keys().next().value)
            }
        },
        has(url) {
            return map.has(url)
        },
        get size() {
            return map.size
        },
    }
}

const copyCards = (raw) => (Array.isArray(raw) ? raw : []).map((c) => ({ ...c }))

/**
 * Одне звернення до видачі — з пам'яті, спільне з паралельним або з Prom.
 * fetchFresh() повертає {raw, stats} або {status, status_detail} при збої;
 * у пам'ять іде лише видача з картками — збій і порожня видача ні.
 *
 * Якщо цю адресу саме зараз запитує інший товар (cache.pending), чекаємо
 * його: успіх — копія його видачі й onShared(), без власного звернення й
 * паузи перед ним; збій або виняток першого — перевіряємо знову (пам'ять,
 * чуже звернення, що вже почалось) і, якщо нічого, звертаємось самі.
 * Запис у pending прибирається після звернення за будь-якого результату.
 *
 * onHit() — рядок у журналі про видачу з пам'яті, onShared() — про спільну
 * з паралельним запитом. Картки — копії: товари одного пошуку не ділять між
 * собою одні й ті самі об'єкти.
 */
export async function searchOnceCached(cache, url, fetchFresh, onHit = () => {}, onShared = onHit) {
    for (;;) {
        const hit = cache.get(url)
        if (hit) {
            onHit()

            return { raw: copyCards(hit.raw), stats: hit.stats, fromCache: true }
        }

        const inFlight = cache.pending.get(url)
        if (!inFlight) {
            break
        }

        const first = await inFlight
        if (first) {
            onShared()

            return { raw: copyCards(first.raw), stats: first.stats, fromCache: true, shared: true }
        }
        // Збій першого: його запис прибирає він сам, але не чекаємо цього.
        if (cache.pending.get(url) === inFlight) {
            cache.pending.delete(url)
        }
    }

    const own = (async () => fetchFresh())()
    const shared = own.then(
        (fresh) => (fresh && !fresh.status ? { raw: copyCards(fresh.raw), stats: fresh.stats ?? null } : null),
        () => null,
    )
    cache.pending.set(url, shared)

    try {
        const fresh = await own
        // Порожню видачу — ні: «0 карток» буває й тоді, коли картки не
        // з'явились за 15 с (див. вище). Тим, хто чекав у польоті, вона
        // віддається через shared.
        if (!fresh?.status && Array.isArray(fresh?.raw) && fresh.raw.length > 0) {
            cache.set(url, { raw: copyCards(fresh.raw), stats: fresh.stats ?? null })
        }

        return { ...fresh, fromCache: false }
    } finally {
        if (cache.pending.get(url) === shared) {
            cache.pending.delete(url)
        }
    }
}

/**
 * Чи заблокований магазин (blacklist, App\Models\BlockedShop) — company_id
 * (data-company-id на картці, стабільний числовий ID) основний критерій,
 * назва (case-insensitive) — резервний для записів без company_id.
 * Перенесено сюди з prom.js 01.10.2026: відсів робиться і для видачі з пам'яті.
 */
export function isBlockedShop(candidate, blockedShops) {
    if (candidate.company_id && blockedShops?.companyIds?.has(String(candidate.company_id))) {
        return true
    }
    if (candidate.seller_name && blockedShops?.names?.has(candidate.seller_name.trim().toLowerCase())) {
        return true
    }

    return false
}

/**
 * Відсів видачі для конкретного товару: заблоковані магазини й раніше
 * відхилені для ЦЬОГО товару оголошення (rejectedIds — номери товарів Prom).
 * Повертає придатні картки й скільки відсіяно кожною причиною.
 */
export function filterForItem(raw, blockedShops, rejectedIds) {
    let blocked = 0
    let rejected = 0
    const results = (Array.isArray(raw) ? raw : []).filter((r) => {
        if (isBlockedShop(r, blockedShops)) {
            blocked++
            return false
        }
        const promProductId = extractPromProductId(r.url)
        if (promProductId && rejectedIds?.has(promProductId)) {
            rejected++
            return false
        }
        return true
    })

    return { results, blocked, rejected }
}
