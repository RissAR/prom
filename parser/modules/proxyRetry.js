/**
 * ПОВТОР ТОГО САМОГО ПРОКСІ ПІСЛЯ ПОМИЛКИ (03.10.2026, рішення власника).
 *
 * ЧОМУ. Проксі в нас один (DataImpulse). Коли він на хвилину-другу перестає
 * відповідати, пошук одразу просив заміну, заміни не було, і пошук
 * зупинявся, а проксі йшов «охолоджуватись» на годину. Так зупинились
 * пошуки №130 (02.10, 13:22) і №139 (03.10, 02:26), хоча за кілька хвилин
 * проксі знову працював (перевірка ProxyChecker 02.10 о 13:30 — «ok»).
 *
 * ЩО РОБИТЬ. Перш ніж просити заміну, чекаємо паузу з delaysMs, перезапускаємо
 * браузер з ТИМ САМИМ проксі й перевіряємо, чи він відповідає (зовнішня IP).
 * Відповідає — повторюємо товари зрізу, що впали на помилці проксі, і пошук
 * іде далі. Ні — наступна пауза. Якщо після всіх пауз помилки лишились,
 * рішення за старим шляхом: заміна проксі або зупинка пошуку.
 *
 * Під час пауз шлемо сигнал життя (onHeartbeat), щоб сторож
 * (parser:watchdog, 10 хв мовчання) не закрив пошук як завислий.
 *
 * Чиста функція без браузера: усе зовнішнє приходить аргументами — її
 * перевіряє parser/tests/proxyRetry.test.js.
 */

/** Паузи перед повторами, мс: 1, 3 і 5 хвилин. */
export const DEFAULT_PROXY_RETRY_DELAYS = '60000,180000,300000'

export function proxyRetryDelays(raw = process.env.PARSER_PROXY_RETRY_DELAYS_MS) {
    return String(raw || DEFAULT_PROXY_RETRY_DELAYS)
        .split(',')
        .map((v) => Number(v.trim()))
        .filter((v) => Number.isFinite(v) && v >= 0)
}

/**
 * results — результати зрізу в тому самому порядку, що slice. Повертає новий
 * масив результатів: ті, що впали на проксі, замінені повтором, якщо він вдався.
 */
export async function retrySameProxy({ slice, results, isProxyError, delaysMs, sleep, relaunchAndProbe, attempt, onHeartbeat = async () => {}, log = () => {} }) {
    let current = results.slice()

    for (const delay of delaysMs) {
        const failed = current.filter(isProxyError).length
        if (failed === 0) break

        log(`⏳ Проксі не відповідає (${failed} товар(ів) зрізу) — чекаю ${Math.round(delay / 1000)} с і пробую той самий проксі знову`)
        await onHeartbeat()
        await sleep(delay)
        await onHeartbeat()

        const ok = await relaunchAndProbe()
        if (!ok) {
            log('⏳ Проксі досі не відповідає')
            continue
        }

        log('✅ Проксі знову відповідає — повторюю товари, що впали на його помилці')
        current = await Promise.all(current.map((r, k) => (isProxyError(r) ? attempt(slice[k]) : r)))
    }

    return current
}
