import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyException, STATUS } from '../modules/classify.js'

/**
 * Помилки, які кидає САМЕ HTTP-рушій (modules/httpClient.js). До 2026-08-22
 * усі вони падали в STATUS.OTHER — і не тільки псували підсумок прогону:
 * PROXY_ERROR (єдиний тригер авто-заміни мертвого проксі) у легкому режимі
 * не міг виникнути фізично, тож мертвий проксі не замінювався ніколи.
 */

const cases = [
    ['REQ_TIMEOUT', STATUS.TIMEOUT],
    ['CONNECT_TIMEOUT', STATUS.TIMEOUT],
    ['CONNECT_407', STATUS.PROXY_ERROR],
    ['CONNECT_502', STATUS.PROXY_ERROR],
    ['CONNECT_503', STATUS.PROXY_ERROR],
    ['connect ETIMEDOUT 1.2.3.4:443', STATUS.NETWORK_ERROR],
    ['connect EHOSTUNREACH 1.2.3.4:443', STATUS.NETWORK_ERROR],
    ['write EPIPE', STATUS.NETWORK_ERROR],
    ['Client network socket disconnected before secure TLS connection was established', STATUS.NETWORK_ERROR],
    ['ECONNRESET: Failed to perform, curl: (35) BoringSSL SSL_connect: Connection closed abruptly', STATUS.NETWORK_ERROR],
]

for (const [msg, expected] of cases) {
    test(`classifyException("${msg}") -> ${expected}`, () => {
        assert.equal(classifyException(msg), expected)
    })
}

test('старі браузерні патерни не зачеплені', () => {
    assert.equal(classifyException('net::ERR_PROXY_CONNECTION_FAILED'), STATUS.PROXY_ERROR)
    assert.equal(classifyException('net::ERR_CONNECTION_RESET'), STATUS.NETWORK_ERROR)
    assert.equal(classifyException('Timeout 30000ms exceeded'), STATUS.TIMEOUT)
    assert.equal(classifyException('Target page, context or browser has been closed'), STATUS.PLAYWRIGHT_ERROR)
    assert.equal(classifyException('щось геть інше'), STATUS.OTHER)
})
