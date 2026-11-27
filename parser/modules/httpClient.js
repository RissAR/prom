import http from 'node:http'
import tls from 'node:tls'
import https from 'node:https'
import zlib from 'node:zlib'
import {
    fetchPageCurlCffi,
    isCurlCffiAvailable,
    closeTlsTransport,
    resetCurlCffiSession,
} from './curlCffiClient.js'

/**
 * Транспорт для «легкого» режиму парсингу БЕЗ браузера.
 *
 * Навіщо взагалі: живий замір показав, що всі поля, які читає
 * parseProm (ціна/назва/наявність/код/продавець), приходять у самому HTML
 * картки Prom. Тобто Chromium там витрачався лише на те, щоб отримати
 * розмітку, яка й так є у відповіді. Заміри на 2000 реальних посилань:
 * 0 CAPTCHA, 94.8% успіху (решта — мертві 404 і мережеві обриви, не
 * блокування), 9 стор/сек, load average сервера ~0.2 замість 7-9.
 *
 * ЧОМУ НЕ axios/fetch: HTTPS через HTTP-проксі вимагає тунелю CONNECT.
 * Вбудований у axios параметр `proxy` цього НЕ робить — шле плоский HTTP
 * на 443 порт, і nginx Prom відповідає "400 The plain HTTP request was
 * sent to HTTPS port" (перевірено живцем). Готового https-proxy-agent у
 * залежностях немає, тож тунель піднімаємо на вбудованих модулях Node:
 * CONNECT -> tls.connect поверх отриманого сокета -> звичайний GET.
 */

const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

// Сервіс зовнішньої IP — той самий, що в браузерному режимі. Винесений в
// env заради тестів: інакше будь-яка перевірка ротації тягне живий запит в
// інтернет. Побічно — запасний вихід, якщо ipify колись стане недоступним.
const IP_CHECK_URL = process.env.PARSER_IP_CHECK_URL || 'https://api.ipify.org?format=json'

export const DEFAULT_HEADERS = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'uk-UA,uk;q=0.9,en-US;q=0.8,en;q=0.7',
    'Accept-Encoding': 'gzip, deflate, br',
    'Sec-Ch-Ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
}

function isLoopbackOrMock(hostname, proxy) {
    const h = String(hostname || '').toLowerCase()
    if (h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]' || h.endsWith('.invalid')) {
        return true
    }
    const ph = String(proxy?.host || '').toLowerCase()
    return ph === '127.0.0.1' || ph === 'localhost' || ph === '::1' || ph === '[::1]'
}

/**
 * Розбирає proxyConfig у форматі Playwright ({server, username, password} —
 * той самий об'єкт, що будує run.js::buildProxyConfig) у частини для CONNECT.
 * null означає «без проксі» — тоді ходимо напряму, як і решта коду в
 * fail-open стилі цього проєкту.
 */
export function parseProxyConfig(proxyConfig) {
    if (!proxyConfig?.server) return null
    const u = new URL(proxyConfig.server)
    return {
        host: u.hostname,
        port: Number(u.port) || 80,
        username: proxyConfig.username || null,
        password: proxyConfig.password || null,
    }
}

/**
 * Ротація IP резидентного провайдера керується суфіксом логіна
 * (`__sessid.XXX`). ВАЖЛИВО: цей суфікс уже дописав PHP
 * (App\Models\Proxy::connectionConfig() для sticky-проксі), тож у
 * нормальному режимі Node бере логін ЯК Є — sessionId порожній.
 *
 * Раніше суфікс дописувався ЗАВЖДИ, поверх наявного:
 * `...__sessid.AbCdEfGhIj__sessid.sscu2gu9e6`. Обидва можливі трактування
 * провайдером беззвучно шкідливі: читає перший — уся заявлена ротація
 * фікція, читає останній — sticky_session_id у proxy_runs не відповідає
 * жодному реальному запиту. Якщо sessionId усе ж передають, старий суфікс
 * ЗАМІНЮЄТЬСЯ, а не доклеюється.
 *
 * Сьогодні parserHttp() sessionId не передає взагалі: нову сесію при
 * блокуванні видає сервер (ParserController::rotateSession()) і присилає
 * вже готовий логін. Параметр лишено як можливість транспорту, а не як
 * штатний шлях.
 */
export function withSession(username, sessionId) {
    if (!username || !sessionId) return username
    return `${username.replace(/__sessid\.[^_]*$/, '')}__sessid.${sessionId}`
}

export function randomSessionId() {
    return Math.random().toString(36).slice(2, 12)
}

/**
 * CONNECT-тунель до цільового host:port. Порт береться з URL, а не
 * хардкодиться 443 — редірект на нестандартний порт інакше пішов би в
 * тунель до 443 і мовчки читав не ту сторінку.
 *
 * `useTls` false для http:// цілей: тунель тоді віддає сирий сокет, поверх
 * якого говорить звичайний http.request.
 */
function connectTunnel(proxy, hostname, port, useTls, timeoutMs) {
    return new Promise((resolve, reject) => {
        const target = `${hostname}:${port}`
        const headers = { Host: target }
        if (proxy.username) {
            headers['Proxy-Authorization'] =
                'Basic ' + Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64')
        }
        const req = http.request({
            host: proxy.host,
            port: proxy.port,
            method: 'CONNECT',
            path: target,
            headers,
            timeout: timeoutMs,
        })
        req.once('connect', (res, socket) => {
            if (res.statusCode !== 200) {
                socket.destroy()
                return reject(new Error(`CONNECT_${res.statusCode}`))
            }
            if (!useTls) return resolve(socket)

            // Сокет тунелю вже наш — якщо TLS-рукостискання впаде, закрити
            // його маємо ТУТ. У викликача (fetchPage) змінна ще null, тож
            // його finally не закрив би нічого (підтверджено, D6).
            //
            // Гірше за протікання: рукостискання може НЕ впасти й НЕ
            // завершитись зовсім. Відтворено локально (проксі відповідає
            // «200 Connection established», а далі шле не-TLS байти):
            // tls.connect не дає ні secureConnect, ні error — запит висить
            // вічно, бо timeout із http.request діяв лише до CONNECT, а
            // REQ_TIMEOUT ще не існує. Власний таймер на фазу рукостискання
            // закриває цю дірку.
            const tlsSocket = tls.connect({ socket, servername: hostname })
            const fail = (err) => {
                clearTimeout(handshakeTimer)
                try { tlsSocket.destroy() } catch (e) {}
                try { socket.destroy() } catch (e) {}
                reject(err)
            }
            const handshakeTimer = setTimeout(() => fail(new Error('TLS_HANDSHAKE_TIMEOUT')), timeoutMs)
            tlsSocket.once('secureConnect', () => {
                clearTimeout(handshakeTimer)
                resolve(tlsSocket)
            })
            tlsSocket.once('error', fail)
        })
        req.once('error', reject)
        req.once('timeout', () => req.destroy(new Error('CONNECT_TIMEOUT')))
        req.end()
    })
}

function requestOver(u, socket, timeoutMs, headers, stopOnRestriction) {
    return new Promise((resolve, reject) => {
        // Схема цілі, а не завжди https: після редіректу на http:// запит
        // через https.request пішов би мовчки не туди.
        const isHttps = u.protocol === 'https:'
        const mod = isHttps ? https : http
        const opts = {
            host: u.hostname,
            port: u.port || (isHttps ? 443 : 80),
            path: u.pathname + u.search,
            method: 'GET',
            timeout: timeoutMs,
            headers: { Host: u.host, ...headers },
        }
        // socket=null -> прямий запит без проксі (агент за замовчуванням).
        //
        // ⚠️ НЕ ставити тут agent: false. У Node це означає НЕ "без агента", а
        // "новий агент без пулу" — this.agent лишається truthy, і гілка, яка
        // використовує options.createConnection, НЕ виконується взагалі. Запит
        // тоді тихо йде НАПРЯМУ, повз піднятий тунель: помилки немає, сторінка
        // приходить, але з IP сервера. Спіймано живцем 22.08 — api.ipify.org
        // через "проксі" повертав IP сервера. agent треба саме не задавати:
        // лише тоді ClientRequest бере options.createConnection.
        if (socket) {
            opts.createConnection = () => socket
        } else if (process.env.PARSER_LOCAL_ADDRESS) {
            // Сервер із кількома адресами (24.11.2026): кожен робітник читає зі СВОЄЇ адреси,
            // щоб блокування однієї адреси не зупиняло решту. Без змінної — основна адреса сервера.
            opts.localAddress = process.env.PARSER_LOCAL_ADDRESS
            opts.family = 4
        }
        const req = mod.request(opts, (res) => {
            if (stopOnRestriction && ([403, 429].includes(res.statusCode) || res.headers['cf-mitigated'] === 'challenge')) {
                resolve({ status: res.statusCode, headers: res.headers, body: '', bytes: 0 })
                res.destroy()
                return
            }
            const enc = String(res.headers['content-encoding'] || 'identity').toLowerCase()

            // unzip розпізнає і gzip, і deflate сам — окремі гілки для них не
            // потрібні. Кодування, якого немає в цьому переліку, ми не
            // просили і прочитати не можемо: краще зрозуміла помилка, ніж
            // мовчки розібраний як текст двійковий потік.
            const decode = { gzip: zlib.unzip, deflate: zlib.unzip, br: zlib.brotliDecompress }[enc]
            if (!decode && enc !== 'identity') {
                res.destroy()

                return reject(new Error(`UNSUPPORTED_CONTENT_ENCODING:${enc}`))
            }

            const chunks = []
            let bytes = 0
            res.on('data', (chunk) => {
                chunks.push(chunk)
                // bytes — байти НА ДРОТІ, тобто вже стиснені. Саме їх рахує
                // провайдер, і саме вони мають потрапляти в облік трафіку.
                bytes += chunk.length
            })
            res.on('error', reject)
            res.on('end', () => {
                const raw = Buffer.concat(chunks)

                if (!decode) {
                    return resolve({ status: res.statusCode, headers: res.headers, body: raw.toString('utf8'), bytes })
                }

                decode(raw, (err, out) => {
                    if (err) {
                        // Обірваний або зіпсований потік — теж зрозуміла
                        // помилка, а не сторінка без потрібних полів.
                        return reject(new Error(`BROKEN_CONTENT_ENCODING:${enc}`))
                    }

                    resolve({ status: res.statusCode, headers: res.headers, body: out.toString('utf8'), bytes })
                })
            })
        })
        req.once('error', reject)
        req.once('timeout', () => req.destroy(new Error('REQ_TIMEOUT')))
        req.end()
    })
}

/**
 * Один GET із підтримкою редіректів. Редірект Prom з /p123.html на
 * канонічну адресу — звичайна справа, і саме по фінальному URL зовнішній
 * код визначає «товар знятий» (helpers.js::isRemoved), тож фінальну адресу
 * повертаємо обов'язково.
 *
 * ⚠️ bytes — сума байтів ТІЛА відповідей. Браузерний режим міряє
 * encodedDataLength через CDP (тіло + заголовки + усі підресурси сторінки),
 * тож traffic_bytes двох режимів у моніторингу НЕ співставні між собою —
 * порівнювати можна лише прогони одного режиму.
 *
 * @returns {{status:number, body:string, headers:object, bytes:number, finalUrl:string}}
 */
export async function fetchPage(rawUrl, { proxy = null, sessionId = null, timeoutMs = 30000, maxRedirects = 3, headers = DEFAULT_HEADERS, stopOnRestriction = false, rotating = process.env.PARSER_PROXY_ROTATING === '1' } = {}) {
    let u = new URL(rawUrl)
    const mode = (process.env.PARSER_HTTP_TRANSPORT || 'auto').toLowerCase()
    const useCurlCffi = mode === 'curl_cffi'
        || (mode === 'auto' && !isLoopbackOrMock(u.hostname, proxy) && isCurlCffiAvailable())
    if (useCurlCffi) {
        return fetchPageCurlCffi(rawUrl, {
            proxy,
            sessionId,
            timeoutMs,
            maxRedirects,
            headers,
            stopOnRestriction,
            localAddress: process.env.PARSER_LOCAL_ADDRESS || null,
            impersonate: process.env.PARSER_TLS_IMPERSONATE || 'chrome131',
            rotating: Boolean(rotating),
        })
    }
    let bytes = 0
    let hops = 0
    const proxyForRun = proxy
        ? { ...proxy, username: withSession(proxy.username, sessionId) }
        : null

    for (;;) {
        let socket = null
        try {
            const isHttps = u.protocol === 'https:'
            const port = Number(u.port) || (isHttps ? 443 : 80)
            if (proxyForRun) socket = await connectTunnel(proxyForRun, u.hostname, port, isHttps, timeoutMs)
            const res = await requestOver(u, socket, timeoutMs, headers, stopOnRestriction)
            bytes += res.bytes

            const redirect = [301, 302, 303, 307, 308].includes(res.status) && res.headers.location
            if (redirect) {
                const next = new URL(res.headers.location, u)
                if (hops++ < maxRedirects) {
                    u = next
                    continue
                }
                // Ліміт вичерпано — повертаємо ЦІЛЬ останнього редіректу, а не
                // адресу сторінки, що його віддала. Інакше isRemoved() бачив би
                // адресу товару й не спрацьовував: «товар знятий» (error_type 3)
                // підмінявся б на 2 і посилання йшло на зайві повтори.
                return { status: res.status, body: res.body, headers: res.headers, bytes, finalUrl: next.toString() }
            }
            return { status: res.status, body: res.body, headers: res.headers, bytes, finalUrl: u.toString() }
        } finally {
            try { socket?.destroy() } catch (e) {}
        }
    }
}

/**
 * Зовнішня IP цього прогону — той самий сервіс, що й у браузерному режимі.
 * sessionId передається ТОЙ САМИЙ, що й у робочих запитах (за замовчуванням
 * — жодного, тобто логін від PHP як є), інакше заміряна IP належала б
 * окремій сесії провайдера й не описувала б жодного реального запиту.
 */
export async function captureExternalIp(proxy, sessionId = null) {
    try {
        const r = await fetchPage(IP_CHECK_URL, { proxy, sessionId, timeoutMs: 10000 })
        return JSON.parse(r.body)?.ip || null
    } catch (e) {
        return null
    }
}

/**
 * IP самого сервера — ПРЯМИМ запитом, свідомо повз проксі. Основа для
 * checkIpDrift() у parserHttp.js: збіг зовнішньої IP із цією означає, що
 * проксі мовчки не застосувався (клас бага, через який 2450 запитів пішли
 * з бойового IP).
 */
export { closeTlsTransport, resetCurlCffiSession }

export async function fetchServerIp() {
    try {
        const resp = await fetch(IP_CHECK_URL, { signal: AbortSignal.timeout(10000) })
        const body = await resp.json()
        return body?.ip || null
    } catch (e) {
        return null
    }
}
