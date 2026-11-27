// СТОРІНКИ-ЗАГЛУШКИ для перевірки збирача без звернень до Prom (26.11.2026).
//
//   node stub-pages.js [порт]     — слухає лише 127.0.0.1 (типово порт 8099)
//
// Віддає картку товару в розмітці, яку розуміє розбір Prom (modules/marketplaces/promHttp.js):
//   /ok<N>.html    — товар з ціною 1000+N і «В наявності»;
//   /429.html      — відповідь 429 (перевірка повної зупинки);
//   /slow.html     — мовчить (перевірка таймаутів);
//   усе інше       — 404.
// Назовні не ходить і нічого не пише.

import http from 'http'

const port = parseInt(process.argv[2], 10) || 8099
const page = (price) => `<html><head><title>Тестовий товар</title></head><body>
<div data-qaid="main_product_info">
  <h1 data-qaid="product_name">Тестовий товар ${price}</h1>
  <div data-qaid="product_price" data-qaprice="${price}">${price} грн</div>
  <div data-qaid="product_presence">В наявності</div>
</div>
</body></html>`

http.createServer((req, res) => {
    const m = /^\/ok(\d+)\.html/.exec(req.url || '')
    if (m) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        return res.end(page(1000 + parseInt(m[1], 10)))
    }
    if ((req.url || '').startsWith('/429')) {
        res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8' })
        return res.end('<html><body>Too Many Requests</body></html>')
    }
    if ((req.url || '').startsWith('/slow')) return
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<html><body>Not found</body></html>')
}).listen(port, '127.0.0.1', () => console.log(`заглушка сторінок: http://127.0.0.1:${port}`))
