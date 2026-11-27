import test from 'node:test'
import assert from 'node:assert/strict'
import { retrySameProxy, proxyRetryDelays } from '../modules/proxyRetry.js'

const ERR = 'proxy_error'
const isProxyError = (r) => r.status === ERR
const slice = [{ product_id: 1 }, { product_id: 2 }, { product_id: 3 }]

test('проксі ожив на другій паузі — товари з помилкою повторено, решта не чіпається', async () => {
    const slept = []
    let probes = 0
    const attempted = []
    const out = await retrySameProxy({
        slice,
        results: [{ product_id: 1, status: ERR }, { product_id: 2, status: null, results: ['x'] }, { product_id: 3, status: ERR }],
        isProxyError,
        delaysMs: [10, 20, 30],
        sleep: async (ms) => { slept.push(ms) },
        relaunchAndProbe: async () => ++probes >= 2,
        attempt: async (item) => { attempted.push(item.product_id); return { product_id: item.product_id, status: null } },
    })

    assert.deepEqual(slept, [10, 20], 'третьої паузи не треба')
    assert.deepEqual(attempted, [1, 3])
    assert.deepEqual(out.map((r) => r.status), [null, null, null])
    assert.deepEqual(out[1].results, ['x'], 'успішний товар лишився як був')
})

test('проксі так і не ожив — усі паузи пройдено, помилки лишаються для старого шляху', async () => {
    const slept = []
    const out = await retrySameProxy({
        slice,
        results: [{ product_id: 1, status: ERR }, { product_id: 2, status: null }, { product_id: 3, status: null }],
        isProxyError,
        delaysMs: [10, 20, 30],
        sleep: async (ms) => { slept.push(ms) },
        relaunchAndProbe: async () => false,
        attempt: async () => { throw new Error('не мало викликатись') },
    })

    assert.deepEqual(slept, [10, 20, 30])
    assert.equal(out.filter(isProxyError).length, 1)
})

test('без помилок проксі нічого не чекаємо', async () => {
    let slept = 0
    await retrySameProxy({
        slice,
        results: slice.map((s) => ({ ...s, status: null })),
        isProxyError,
        delaysMs: [10],
        sleep: async () => { slept++ },
        relaunchAndProbe: async () => true,
        attempt: async () => ({}),
    })
    assert.equal(slept, 0)
})

test('сигнал життя йде до і після кожної паузи', async () => {
    let beats = 0
    await retrySameProxy({
        slice: [{ product_id: 1 }],
        results: [{ product_id: 1, status: ERR }],
        isProxyError,
        delaysMs: [1, 1],
        sleep: async () => {},
        relaunchAndProbe: async () => false,
        attempt: async () => ({}),
        onHeartbeat: async () => { beats++ },
    })
    assert.equal(beats, 4)
})

test('паузи за замовчуванням — 1, 3 і 5 хвилин; змінюються оточенням', () => {
    assert.deepEqual(proxyRetryDelays(''), [60000, 180000, 300000])
    assert.deepEqual(proxyRetryDelays('5, 7'), [5, 7])
})
