// Локальний HTTP-мок для наскрізного тесту (не юніт): реальний run.js робить
// реальний page.goto() на ЦЕЙ сервер, реальний POST у Laravel API, і ми
// перевіряємо, що в БД (logs.error_code) опинилась правильна причина.
// Запуск: node parser/tests/mock-server.js <port>
import http from 'node:http'

const port = parseInt(process.argv[2], 10) || 8791

const CAPTCHA_HTML = `<html><head><title>Attention Required! | Cloudflare</title></head>
<body><h1>Checking your browser before accessing prom.ua</h1>
<p>This process is automatic. Please wait...</p></body></html>`

const BROKEN_STRUCTURE_HTML = `<html><body><div class="totally-different-layout">
<p>Сторінка існує, але розмітку повністю змінено — жодних data-qaid атрибутів.</p>
</body></html>`

const NO_PRICE_HTML = `<html><body>
<div data-qaid="main_product_info">
  <div data-qaid="product_presence">Товар відсутній</div>
</div>
</body></html>`

const SUCCESS_HTML = (price) => `<html><body>
<div data-qaid="main_product_info">
  <div data-qaid="product_price" data-qaprice="${price}">${price} грн</div>
  <div data-qaid="product_presence">В наявності</div>
</div>
</body></html>`

const routes = {
    '/p101-forbidden.html': () => [403, 'text/html', '<html><body>Forbidden</body></html>'],
    '/p102-toomany.html': () => [429, 'text/html', '<html><body>Too Many Requests</body></html>'],
    '/p103-servererror.html': () => [500, 'text/html', '<html><body>Internal Server Error</body></html>'],
    '/p104-captcha.html': () => [200, 'text/html', CAPTCHA_HTML],
    '/p105-broken.html': () => [200, 'text/html', BROKEN_STRUCTURE_HTML],
    '/p106-nostock.html': () => [200, 'text/html', NO_PRICE_HTML],
    '/p107-ok.html': () => [200, 'text/html', SUCCESS_HTML('1999')],
    '/p108-removed.html': (req, res) => {
        res.writeHead(302, { Location: `http://127.0.0.1:${port}/search?q=item` })
        res.end()
        return null
    },
    // Навмисно НІКОЛИ не відповідає — для перевірки класифікації TIMEOUT.
    '/p109-hangs.html': (req, res) => {
        return null
    },
    '/search': () => [200, 'text/html', '<html><body>Результати пошуку (товар знятий, редірект сюди)</body></html>'],
}

const server = http.createServer((req, res) => {
    const path = req.url.split('?')[0]
    const handler = routes[path]
    if (!handler) {
        res.writeHead(404, { 'Content-Type': 'text/html' })
        res.end('<html><body>Not Found</body></html>')
        return
    }
    const result = handler(req, res)
    if (!result) return // handler уже сам відповів (напр. редірект)
    const [status, contentType, body] = result
    res.writeHead(status, { 'Content-Type': contentType + '; charset=utf-8' })
    res.end(body)
})

server.listen(port, '127.0.0.1', () => {
    console.log(`Mock-сервер запущено на http://127.0.0.1:${port}`)
})
