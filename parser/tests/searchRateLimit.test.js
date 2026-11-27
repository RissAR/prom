import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

test('пошук: HTTP 429 зупиняє запити зрізу й відкладає наступний зріз на Retry-After', async (t) => {
    const oldEnv = { ...process.env }
    Object.assign(process.env, {
        PARSER_CONCURRENCY: '2',
        PARSER_CAPTCHA_PAUSE_STEPS_MIN: '0',
        PARSER_SEARCH_BATCH_PAUSE_MIN_MS: '1',
        PARSER_SEARCH_BATCH_PAUSE_MAX_MS: '1',
    })
    t.after(() => {
        for (const key of ['PARSER_CONCURRENCY', 'PARSER_CAPTCHA_PAUSE_STEPS_MIN', 'PARSER_SEARCH_BATCH_PAUSE_MIN_MS', 'PARSER_SEARCH_BATCH_PAUSE_MAX_MS']) {
            if (key in oldEnv) process.env[key] = oldEnv[key]
            else delete process.env[key]
        }
    })
    const { searchCompetitors } = await import('../modules/parser.js')

    const searches = []
    const results = []
    const alerts = []
    let received429At
    let failovers = 0
    let rotations = 0
    let openedPages = 0
    let closed = false
    const received429 = Promise.withResolvers()

    t.mock.method(chromium, 'launch', async () => ({
        close: async () => { closed = true },
        newContext: async () => ({
            newPage: async () => {
                const pageNumber = ++openedPages
                return {
                    route: async () => {},
                    close: async () => {},
                    waitForTimeout: async () => {
                        if (pageNumber === 4) await received429.promise
                    },
                    goto: async (url) => {
                        const path = new URL(url)
                        if (path.hostname === 'api.ipify.org') {
                            return { text: async () => '{"ip":"192.0.2.1"}' }
                        }
                        if (path.pathname === '/') return null
                        searches.push({ term: path.searchParams.get('search_term'), time: Date.now() })
                        if (searches.length === 1) {
                            received429At = Date.now()
                            return {
                                status: () => 429,
                                headerValue: async (header) => {
                                    assert.equal(header, 'retry-after')
                                    received429.resolve()
                                    return '1'
                                },
                            }
                        }

                        return { status: () => 404 }
                    },
                }
            },
        }),
    }))

    const items = [
        { product_id: 1, query: 'first', fallback_query: 'fallback' },
        { product_id: 2, queries: [{ combo: 'tags', q: 'parallel' }, { combo: 'tags', q: 'variant' }] },
        { product_id: 3, query: 'after-pause' },
    ]
    await searchCompetitors(
        items, 'prom',
        async (result) => { results.push(result) },
        null, async (message) => { alerts.push(message) },
        null, null, { server: 'http://127.0.0.1:1' },
        async () => { failovers++; return null },
        async () => { rotations++; return null },
    )

    assert.deepEqual(searches.map(({ term }) => term), ['first', 'after-pause'])
    assert.ok(searches[1].time - received429At >= 1000, 'наступний зріз зачекав Retry-After')
    assert.deepEqual(results.map(({ product_id, status, status_detail }) => [product_id, status, status_detail]), [
        [1, 'http_429', '429'],
        [2, 'http_429', '429'],
        [3, 'http_error', '404'],
    ])
    assert.equal(alerts.length, 1)
    assert.match(alerts[0], /HTTP 429.*1 с/)
    assert.equal(failovers, 0)
    assert.equal(rotations, 0)
    assert.equal(closed, true)
})
