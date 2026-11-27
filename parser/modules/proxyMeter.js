import net from 'net'

/**
 * ЛІЧИЛЬНИК ТРАФІКУ НА ВИХОДІ З СЕРВЕРА.
 *
 * Навіщо. Досі трафік рахував браузер: сумував розміри відповідей, які
 * встиг побачити всередині сторінки. Провайдер рахує зовсім інше — усі
 * байти, що пройшли тунелем до нього й назад: рукостискання з кожним
 * сайтом (їх десятки на сторінці видачі — вміст ми блокуємо, а саме
 * з'єднання вже оплачене), заголовки, те, що відправляємо ми самі, і
 * службовий обмін із самим проксі. Браузер цього не бачить і побачити не
 * може. Заміряно 26.08: наш облік за два тижні — 330 МБ, dataimpulse за
 * той самий період — 872 МБ.
 *
 * Як працює. Піднімає слухача на 127.0.0.1 (порт вибирає система) і
 * прописує браузеру ЙОГО замість адреси провайдера. Кожне з'єднання
 * переливається до провайдера байт у байт — заголовки, автентифікація,
 * усе; лічильник нічого не читає й не змінює, лише додає довжину кожної
 * порції в обидва боки. Тобто рахує рівно те, за що виставляють рахунок.
 *
 * Живе стільки ж, скільки прогін: піднімається на старті, вмирає разом із
 * процесом. Ні окремої служби, ні фіксованого порту, ні змішування
 * прогонів між собою.
 */
export async function startProxyMeter() {
    let upstream = null
    let total = 0
    let connectionCount = 0

    const server = net.createServer((client) => {
        if (!upstream) {
            client.destroy()

            return
        }

        connectionCount++
        const target = net.connect(upstream.port, upstream.host)

        client.on('data', (chunk) => { total += chunk.length })
        target.on('data', (chunk) => { total += chunk.length })

        client.pipe(target)
        target.pipe(client)

        // Обрив з одного боку закриває інший — інакше половинки з'єднань
        // накопичувались би до кінця прогону.
        client.on('error', () => target.destroy())
        target.on('error', () => client.destroy())
        client.on('close', () => target.destroy())
        target.on('close', () => client.destroy())
    })

    server.on('error', (e) => {
        console.error('⚠️ Лічильник трафіку: помилка слухача:', e?.message || e)
    })

    await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
    })

    const localUrl = `http://127.0.0.1:${server.address().port}`

    return {
        /**
         * Перенаправити лічильник на іншого провайдера і віддати адресу,
         * яку слід прописати браузеру. Викликається і на старті, і при
         * заміні проксі, і при оновленні сесії — тобто скрізь, де
         * будується Playwright-конфіг.
         *
         * Лічильник НЕ скидається: скидає його take() у момент, коли
         * закривається проксі-сегмент. Оновлення sticky-сесії сегмента не
         * закриває, тож там скидати нічого не треба.
         */
        pointAt(server_) {
            const raw = String(server_ || '')
            const u = new URL(raw.includes('://') ? raw : `http://${raw}`)
            upstream = { host: u.hostname, port: parseInt(u.port, 10) || 80 }

            return localUrl
        },

        /** Скільки байтів пройшло від початку поточного сегмента. */
        bytes() {
            return total
        },

        /** Підсумок сегмента: віддати накопичене й почати рахунок наново. */
        take() {
            const out = total
            total = 0
            connectionCount = 0

            return out
        },

        connections() {
            return connectionCount
        },

        close() {
            try {
                server.close()
            } catch (e) { /* прогін уже завершується */ }
        },
    }
}
