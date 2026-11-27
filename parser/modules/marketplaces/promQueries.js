/**
 * ПОШУК ЗА ТЕГАМИ: ЧЕРГА ЗАПИТІВ ОДНОГО ТОВАРУ (01.10.2026).
 *
 * PHP (App\Jobs\SearchCompetitorsJob::packItem) кладе в товар пакета
 * queries: [{q, combo}] — запити в порядку відправки з поєднанням тегів,
 * з якого кожен складено («brand+model», «sku»…), stopAfter і explore.
 * Запити одного поєднання (основний, інші написання моделі, артикул без
 * префікса) стоять у черзі підряд — це один КРОК.
 *
 * prom.js іде по запитах і для кожного оголошення пам'ятає, які поєднання
 * його повертали: це found_by (перше) і found_by_all (усі) у результаті
 * товару. Для кожного запиту складається рядок журналу {combo, q, cards,
 * new_cards} — з нього сервер рахує досвід поєднань (ComboStats).
 *
 * ЗУПИНКА: після stopAfter КРОКІВ поспіль, жоден запит яких (з усіма
 * написаннями) не дав нового оголошення, перебір для товару закінчується
 * (рішення власника: «поки є нові знахідки»; рахувати кроки, а не окремі
 * запити — правка 01.10.2026: інакше stopAfter = 2 вичерпувався на
 * написаннях першого ж поєднання). Крок, що почався, іде до кінця.
 * Товар-розвідник (explore) іде всіма запитами без зупинки.
 *
 * Тут лише чисті функції без браузера й мережі — їх перевіряє
 * parser/tests/promQueries.test.js.
 */

// Числовий Prom product ID з URL кандидата — ДВА формати на Prom (перевірено
// на реальних даних, 2026-08): звичайний "/pID-slug.html" і мультитоварний
// "/mHASH-slug.html?p=ID" (агрегована сторінка кількох продавців, ?p=
// вказує на конкретну пропозицію). Той самий регекс, що на PHP-боці
// (ParserController::extractPromProductId) — навмисно продубльовано (JS/PHP
// не діляться кодом), змінювати ОБИДВА місця разом. Перенесено сюди з
// prom.js 01.10.2026, щоб ним користувались і чисті функції нижче.
export function extractPromProductId(url) {
    if (!url) return null
    let m = url.match(/[?&]p=(\d+)/)
    if (m) return m[1]
    m = url.match(/\/p(\d+)(?:[-.]|$)/)
    return m ? m[1] : null
}

/** Ключ оголошення: номер товару Prom, а без нього — адреса. */
export function listingKey(r) {
    return extractPromProductId(r?.url) ?? r?.url ?? JSON.stringify(r)
}

/**
 * Стан перебору запитів одного товару.
 * stopAfter — ціле від 1; не число чи 0 — без зупинки.
 *   step       — поєднання поточного кроку (null — ще жодного);
 *   stepFresh  — скільки нових оголошень дав поточний крок;
 *   emptySteps — скільки ЗАВЕРШЕНИХ кроків поспіль не дали нових оголошень.
 */
export function startQueryRun(item) {
    const n = Number(item?.stopAfter)

    return {
        stopAfter: Number.isFinite(n) && n > 0 ? Math.floor(n) : 0,
        explore: item?.explore === true,
        step: null,
        stepFresh: 0,
        emptySteps: 0,
        found: new Map(),
        log: [],
    }
}

/** Скільки кроків поспіль без нових оголошень, якщо поточний крок уже завершено. */
export function emptyStepsIfClosed(run) {
    if (run.step === null) return run.emptySteps

    return run.stepFresh > 0 ? 0 : run.emptySteps + 1
}

/**
 * Чи зупинити перебір ПЕРЕД запитом поєднання combo. Інше написання того
 * самого поєднання — продовження кроку, перед ним не зупиняємось ніколи.
 * Перед новим кроком — коли stopAfter завершених кроків поспіль не дали
 * нових оголошень. Розвідник і товар без межі не зупиняються.
 */
export function shouldStopBefore(run, combo) {
    if (run.explore || run.stopAfter <= 0 || combo === run.step) return false

    return emptyStepsIfClosed(run) >= run.stopAfter
}

/**
 * Записати результат одного запиту: нові оголошення стають знайденими
 * цим поєднанням, уже знайдені — дописують його до свого переліку. Запит
 * іншого поєднання завершує попередній крок. Повертає, скільки оголошень нових.
 */
export function recordQuery(run, combo, q, results) {
    if (combo !== run.step) {
        run.emptySteps = emptyStepsIfClosed(run)
        run.step = combo
        run.stepFresh = 0
    }

    const list = Array.isArray(results) ? results : []
    let fresh = 0

    for (const r of list) {
        const key = listingKey(r)
        const known = run.found.get(key)
        if (!known) {
            run.found.set(key, { result: r, combos: [combo] })
            fresh++
        } else if (!known.combos.includes(combo)) {
            known.combos.push(combo)
        }
    }

    run.stepFresh += fresh
    run.log.push({ combo, q, cards: list.length, new_cards: fresh })

    return fresh
}

/**
 * Підсумок товару для search-results: оголошення з found_by і found_by_all,
 * журнал запитів. last — результат останнього звернення до Prom: його стан
 * (капча, мережа) лишається в підсумку і тоді, коли попередні запити вже
 * щось знайшли (правка 01.10.2026, знахідка перевіряльника): перебір
 * обірвано, решту поєднань не відправлено. Доти знайдене йшло з status =
 * null — сервер позначав товар шуканим, і ні search:resume, ні наступний
 * пошук його не повторювали, а сесія проксі не оновлювалась. Тепер сервер
 * зберігає знайдене, але товар шуканим не позначає (ParserController::
 * searchResults), а parser.js реагує на капчу так само, як на капчу без
 * знахідок: нова сесія проксі після зрізу, лічильник капч і пауза.
 */
export function finishQueryRun(run, last, productId) {
    const results = [...run.found.values()].map(({ result, combos }) => ({
        ...result,
        found_by: combos[0],
        found_by_all: [...combos],
    }))
    const base = last || { product_id: productId, results: [] }
    const status = base.status || null

    return {
        ...base,
        product_id: productId,
        results,
        status,
        status_detail: status ? (base.status_detail ?? null) : null,
        query_log: run.log,
    }
}

/** Скільки кроків-поєднань у черзі: запити одного поєднання стоять підряд. */
export function countSteps(queries) {
    let n = 0
    let prev = null
    for (const x of Array.isArray(queries) ? queries : []) {
        if (x?.combo && x.combo !== prev) {
            n++
            prev = x.combo
        }
    }

    return n
}

/** Звіт про завершений крок; збій звіту не має зривати пошук. */
function notifyStep(onStep, info) {
    if (typeof onStep !== 'function') return
    try {
        const r = onStep(info)
        if (r && typeof r.catch === 'function') r.catch(() => {})
    } catch {
        // серцебиття — не привід зупиняти перебір
    }
}

/**
 * Увесь перебір черги запитів товару. searchOnce(q) — одне звернення до
 * Prom (у prom.js — searchPromOnce на відкритій сторінці, у тесті —
 * підставна функція); повертає {results, status?}. Капча чи мережева
 * помилка (status) обривають перебір, як у старому шляху, і в журнал такий
 * запит не потрапляє: про поєднання він нічого не сказав. Знайдене до
 * збою йде в підсумку разом із його status (finishQueryRun).
 *
 * onStep({product_id, combo, done, steps}) — після кожного завершеного
 * кроку-поєднання: серцебиття прогону (parser.js), щоб довгий товар-
 * розвідник не виглядав для сторожа зависанням.
 */
export async function runQueries(item, searchOnce, log = () => {}, onStep = null) {
    const run = startQueryRun(item)
    const queries = Array.isArray(item?.queries) ? item.queries : []
    const steps = countSteps(queries)
    let done = 0
    let last = null

    for (let i = 0; i < queries.length; i++) {
        const { q, combo } = queries[i] || {}
        if (!q || !combo) continue

        if (shouldStopBefore(run, combo)) {
            log(`⏹ Товар #${item.product_id}: поєднань поспіль без нових оголошень — ${emptyStepsIfClosed(run)}, перебір зупинено, не відправлено запитів: ${queries.length - i}`)
            break
        }
        if (i > 0) {
            log(`🔁 Товар #${item.product_id}: запит ${i + 1} з ${queries.length} (${combo}) «${q}»`)
        }

        const attempt = await searchOnce(q)
        last = attempt
        if (attempt?.status) {
            break
        }

        recordQuery(run, combo, q, attempt?.results)

        // Крок завершено: наступний запит — іншого поєднання або черга скінчилась.
        if (queries[i + 1]?.combo !== combo) {
            done++
            notifyStep(onStep, { product_id: item.product_id, combo, done, steps })
        }
    }

    return finishQueryRun(run, last, item.product_id)
}
