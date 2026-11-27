import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startTargetServer, startIpServer, startFakeProxy, startStubApi } from './rotate-helpers.js'

/**
 * Наскрізна перевірка ПРОВОДКИ в run.js: що колбек ротації взагалі
 * побудований, переданий рушію, б'є в правильний маршрут із правильним тілом
 * і що новий конфіг долітає до реальних запитів.
 *
 * Запускається справжній `node run.js`, але ВЕСЬ зовнішній світ — заглушки:
 * Laravel-API, проксі, «маркетплейс», сервіс IP. Реальний
 * /api/parser/rotate-session не смикається принципово: він робить
 * increment('session_rotations') і update sticky_session_id, тобто пише в
 * бойову базу.
 */

const RUN_JS = fileURLToPath(new URL('../run.js', import.meta.url))
const OLD_LOGIN = 'stub-customer__sessid.OLDSESSION'
const NEW_LOGIN = 'stub-customer__sessid.NEWSESSION'
const PROXY_RUN_ID = 4242

const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf-8').toString('base64')

function runParser(env) {
    return new Promise((resolve) => {
        execFile(
            process.execPath,
            [RUN_JS, 'prom', '', '', '0', env.__proxyB64, b64({ lightMode: true })],
            {
                env: {
                    ...process.env,
                    ...env,
                    // Токен НАВМИСНО фальшивий: заглушка його не перевіряє, а
                    // бойовий у логи тесту потрапляти не має.
                    PARSER_TOKEN: 'stub-token',
                    PARSER_HTTP_CONCURRENCY: '2',
                    PARSER_CAPTCHA_PAUSE_STEPS_MIN: '0',
                    PARSER_MAX_MINUTES: '2',
                    PARSER_SHARDS: '1',
                },
                timeout: 60000,
                maxBuffer: 8 * 1024 * 1024,
            },
            (err, stdout, stderr) => resolve({ err, stdout: String(stdout), stderr: String(stderr) }),
        )
    })
}

async function scaffold(rotateResponse) {
    const ip = await startIpServer()
    const target = await startTargetServer()
    const proxy = await startFakeProxy()
    const links = [
        { id: 1, url: target.url('/captcha.html'), product_id: 10, competitor_id: 5, marketplace_id: 1 },
        { id: 2, url: target.url('/captcha.html'), product_id: 20, competitor_id: 5, marketplace_id: 1 },
        { id: 3, url: target.url('/ok.html'), product_id: 30, competitor_id: 5, marketplace_id: 1 },
    ]
    const api = await startStubApi({ links, rotateResponse })
    const env = {
        PARSER_API_URL: api.url,
        PARSER_IP_CHECK_URL: ip.url,
        __proxyB64: b64({
            proxy_run_id: PROXY_RUN_ID,
            server: proxy.server,
            username: OLD_LOGIN,
            password: 'pw',
            name: 'stub-proxy',
        }),
    }
    const close = () => [ip, target, proxy, api].forEach((s) => s.srv.close())
    return { ip, target, proxy, api, env, close }
}

test('E1: run.js будує колбек, б\'є в /api/parser/rotate-session і застосовує новий конфіг', async () => {
    // Адреса проксі відома лише після підняття заглушок, а відповідь
    // ендпоінта описується до них — тримаємо її в комірці, яку заповнюємо
    // одразу після scaffold(). Колбек виконається вже після цього.
    let proxyServer = null
    const s = await scaffold(() => ({
        rotated: true,
        proxy: { id: 7, name: 'stub-proxy', server: proxyServer, username: NEW_LOGIN, password: 'pw' },
    }))
    proxyServer = s.proxy.server

    const out = await runParser(s.env)
    s.close()

    assert.equal(s.api.calls.rotate.length, 1, `очікували 1 виклик ротації, stderr: ${out.stderr.slice(-500)}`)
    const call = s.api.calls.rotate[0]
    assert.equal(call.body.proxy_run_id, PROXY_RUN_ID)
    assert.equal(call.body.reason, 'captcha_or_429')
    assert.equal(call.auth, 'Bearer stub-token')

    // Новий логін реально пішов у мережу на наступному чанку.
    const firstNew = s.proxy.logins.indexOf(NEW_LOGIN)
    assert.ok(firstNew > 0, `новий логін не використано: ${JSON.stringify(s.proxy.logins)}`)
    assert.ok(s.proxy.logins.slice(0, firstNew).every((l) => l === OLD_LOGIN))

    // Прогін завершився штатно: фінальний POST з часом і proxy_run_id.
    const final = s.api.calls.results.find((r) => r && r.time)
    assert.ok(final, 'фінальний POST результатів не надіслано')
    assert.equal(final.proxy_run_id, PROXY_RUN_ID)
    assert.equal(final.external_ip, s.ip.issued[s.ip.issued.length - 1])
})

test('E2: 500 від /api/parser/rotate-session не валить прогін', async () => {
    const s = await scaffold(() => ({ status: 500, body: { message: 'boom' } }))

    const out = await runParser(s.env)
    s.close()

    assert.equal(s.api.calls.rotate.length, 1)
    // Прогін дійшов до фінального POST попри помилку ротації.
    const final = s.api.calls.results.find((r) => r && r.time)
    assert.ok(final, `фінального POST немає, stderr: ${out.stderr.slice(-500)}`)
    assert.equal(final.products.length + final.errors.length > 0, true)
    // І лишився на старому конфігу.
    assert.ok(s.proxy.logins.every((l) => l === OLD_LOGIN))
})

test('E3: {rotated:false} (проксі не sticky) — прогін продовжується без змін', async () => {
    const s = await scaffold(() => ({ rotated: false }))

    await runParser(s.env)
    s.close()

    assert.equal(s.api.calls.rotate.length, 1)
    assert.ok(s.proxy.logins.every((l) => l === OLD_LOGIN))
    assert.ok(s.api.calls.results.find((r) => r && r.time), 'фінальний POST мав бути')
})
