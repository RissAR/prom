import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '../.env') });

import fs from 'fs'
import https from 'https'
// Звернення до нашого API — з повтором, якщо вебсервер на мить не відповів
// (parser/modules/apiClient.js, 01.10.2026).
import axios from './modules/apiClient.js'
// Рушій підвантажується динамічно нижче (легкий режим -> parserHttp.js без
// браузера), щоб швидкий прогін не тягнув у пам'ять playwright без потреби.

// PID-файл переписує САМ парсер, а не PHP (задача #56). PHP бачить лише `$!`
// від `setsid flock ... &` — тобто PID обгортки flock, який до того ж не
// пересилає сигнали дитині. Через це «Скасувати» вбивало обгортку, рапортувало
// успіх і лишало парсер працювати. process.pid збрехати не може.
if (process.env.PARSER_PID_FILE) {
    try {
        fs.writeFileSync(process.env.PARSER_PID_FILE, String(process.pid))
    } catch (e) {
        console.error('⚠ Не вдалось записати PID-файл:', e.message)
    }
}
import { MARKETPLACES } from './modules/marketplaces/marketplaces.js'

import { startProxyMeter } from './modules/proxyMeter.js'

// PARSER_API_URL дозволяє парсеру ходити в API локально (напр. http://),
// бо публічний https на DEV дає self-redirect 301 при запиті із сервера.
const API_URL = process.env.PARSER_API_URL || process.env.APP_URL
const token = process.env.PARSER_TOKEN

// Playwright: proxy.username/password мають бути РЯДКОМ або взагалі відсутні
// в об'єкті (той самий прийом, що search.js::buildProxyConfig() — навмисно
// продубльовано, не спільна функція заради однієї короткої функції).
function buildProxyConfig(decoded, meter = null) {
    // Адреса лічильника замість адреси провайдера. Ім'я і пароль лишаються
    // ті самі — лічильник переливає їх байт у байт, не читаючи.
    //
    // Через цю ж функцію проходять ОБИДВА рушії: браузерний (Playwright бере
    // cfg.server напряму) і швидкий HTTP (httpClient::parseProxyConfig()
    // розбирає той самий cfg.server на host/port для CONNECT-тунелю). Тому
    // лічильник прив'язаний не до виду збору, а до самого факту «взяли
    // проксі» — байдуже, що саме призначено ресурсом у «Ресурсах».
    const cfg = { server: meter ? meter.pointAt(decoded.server) : decoded.server }
    if (decoded.username) {
        cfg.username = decoded.username
        cfg.password = decoded.password
    }
    return cfg
}

async function run(marketplaceKey, singleLinkBase64 = null, productIdsCsv = null, ignorePriority = false, proxyBase64 = null, runOptionsBase64 = null) {
    const startTime = new Date().toISOString();

    // Структурований, а не позиційний, параметр (позиційних
    // аргументів уже й так багато, черговий bool 7-м по рахунку виглядав би
    // крихко) — єдине поле поки що lightMode (App\Jobs\ParsingMarketplaceLightJob,
    // "легкий" ручний прогін, blockedResources += 'script'), нові прапорці
    // майбутнього додаються сюди ж, без чергового позиційного аргументу.
    let runOptions = {}
    if (runOptionsBase64) {
        try {
            runOptions = JSON.parse(Buffer.from(runOptionsBase64, 'base64').toString('utf-8'))
        } catch (e) {
            console.error('⚠️ Не вдалось розібрати runOptions, продовжуємо зі стандартними:', e.message)
        }
    }

    // Проксі — необов'язковий (App\Services\ProxyPool::getPrimaryResource
    // ('cards'), PHP-бік) — перше підключення проксі до цього процесу
    // (раніше звичайна перевірка цін завжди йшла напряму). Порожній
    // аргумент/відсутність — fail-open, як і скрізь у цьому проєкті:
    // парсинг просто йде без проксі.
    let proxyConfig = null
    let proxyRunId = null

    // ЛІЧИЛЬНИК ТРАФІКУ (modules/proxyMeter.js). Той самий, що в пошуку
    // конкурентів: браузер і швидкий рушій ходять до провайдера через нього,
    // і в облік потрапляє кожен байт, що пройшов тунелем, — а не лише те, що
    // встиг побачити всередині сторінки той чи інший рушій. Піднімається
    // ЗАВЖДИ, коли є конфіг проксі; якщо ресурсом призначено сервер
    // (decoded.server відсутній), лічильник просто не використовується.
    let meter = null
    let liveTrafficBytes = null

    if (proxyBase64) {
        try {
            const decoded = JSON.parse(Buffer.from(proxyBase64, 'base64').toString('utf-8'))
            proxyRunId = decoded.proxy_run_id ?? null

            // Сервер (resource_type=server, PHP-бік) не шле поле 'server' —
            // не проксі-провайдер, лишаємо proxyConfig=null (без proxy), але
            // proxyRunId все одно є для фіналізації ProxyRun. Лічильник у
            // цьому випадку теж не потрібен: власний канал сервера ніхто не
            // тарифікує.
            if (decoded.server) {
                try {
                    meter = await startProxyMeter()
                } catch (e) {
                    console.error('⚠️ Не вдалось підняти лічильник трафіку, облік буде занижений:', e?.message || e)
                }

                proxyConfig = buildProxyConfig(decoded, meter)
                console.log(`🌐 Парсинг через проксі: ${decoded.server}${meter ? ' (через лічильник трафіку)' : ''}`)
            } else {
                console.log(`🖥️ Парсинг напряму через сервер: ${decoded.name || '—'}`)
            }
        } catch (e) {
            console.error('⚠️ Не вдалось розібрати проксі-конфіг, продовжуємо без проксі:', e.message)
        }
    }

    if (!MARKETPLACES[marketplaceKey]) {
        console.error('Маркетплейс не найден:', marketplaceKey)
        process.exit(1)
    }

    const { id: MARKETPLACE_ID } = MARKETPLACES[marketplaceKey]

    // Відправка результатів в API. Викликається і для проміжних батчів (time=null),
    // і для фінального залишку (з time). Контролер ідемпотентний (updateOrCreate по url_id),
    // тож багаторазові виклики безпечні.
    const postResults = async (products, errors, time, stats, trafficBytes, externalIp) => {
        await axios.post(
            `${API_URL}/api/parser/results`,
            {
                marketplace_id: MARKETPLACE_ID,
                products,
                errors,
                // run_token — щоб PHP знав, ЯКОМУ з двох одночасних прогонів належить цей POST.
                ...(runOptions.runToken ? { run_token: runOptions.runToken } : {}),
                ...(time ? { time } : {}),
                ...(stats ? { stats } : {}),
                // proxy_run_id — лише на фінальному POST (є 'time'), той самий
                // сигнал завершення, що вже фіналізує ParserRunHistory/
                // ProcessTracker нижче в ParserController::storeResults().
                ...(time && proxyRunId ? { proxy_run_id: proxyRunId } : {}),
                // traffic_bytes — той самий момент, що proxy_run_id вище (лише
                // фінальний POST): парсер накопичує лічильник за ВЕСЬ прогін
                // (parser.js::parser(), CDP Network.loadingFinished), сенс
                // відправляти лише коли прогін завершився. 2026-08-12, Ада:
                // "Використано" в моніторингу завжди 0, бо трафік узагалі не
                // мірявся.
                ...(time && trafficBytes !== null && trafficBytes !== undefined ? { traffic_bytes: trafficBytes } : {}),
                // external_ip — останнє відоме значення за прогін (не історія),
                // те саме обмеження, що traffic_bytes: лише фінальний POST.
                // 2026-08-12, Ада: разом із serverIp-порівнянням у parser.js —
                // сигнал "проксі відвалився на прямий IP", не просто дані.
                ...(time && externalIp ? { external_ip: externalIp } : {}),
            },
            {
                headers: {
                    Authorization: `Bearer ${token}`,
                },
                httpsAgent: new https.Agent({
                    rejectUnauthorized: false,
                }),
            },
        )
    }

    // Сповіщення про сплеск CAPTCHA/429 (автопауза в parser.js) — окремий,
    // легкий ендпоінт, а не через postResults, щоб не чекати накопичення
    // батчу товарів для доставки саме цього повідомлення.
    const sendAlert = async (message) => {
        try {
            await axios.post(
                `${API_URL}/api/parser/alert`,
                { marketplace: marketplaceKey, message },
                {
                    headers: { Authorization: `Bearer ${token}` },
                    httpsAgent: new https.Agent({ rejectUnauthorized: false }),
                },
            )
        } catch (e) {}
    }

    // Оновлення sticky-сесії ВСЕРЕДИНІ того самого проксі (App\Http\
    // Controllers\Api\ParserController::rotateSession()) — дзеркало вже
    // працюючого search.js::onSessionRotate(): той самий контракт, та сама
    // fail-open поведінка. Свідомо копія, а не спільний модуль — search.js і
    // run.js два самостійні входи, які з тієї ж причини вже дублюють
    // buildProxyConfig().
    //
    // ЧОМУ взагалі: сплеск CAPTCHA/429 у резидентському пулі лікується новою
    // реальною IP за секунди — це дешевше й швидше за 5-30-хвилинну паузу,
    // яку інакше витримує рушій.
    //
    // Правдивість бази тримає сервер: він сам робить increment
    // ('session_rotations') і update(['sticky_session_id' => ...]), тож із
    // боку Node дописувати в базу нічого не треба.
    const onSessionRotate = async (reason) => {
        // Без ProxyRun серверу нічого ротувати (прогін без проксі або
        // resource_type=server), без proxyConfig ротація безпредметна —
        // запити й так ідуть напряму з сервера. Не смикаємо ендпоінт даремно.
        if (!proxyRunId || !proxyConfig) return null

        try {
            const { data } = await axios.post(
                `${API_URL}/api/parser/rotate-session`,
                { proxy_run_id: proxyRunId, reason },
                {
                    headers: { Authorization: `Bearer ${token}` },
                    httpsAgent: new https.Agent({ rejectUnauthorized: false }),
                },
            )

            if (data?.rotated && data?.proxy) {
                console.log(`🔄 Sticky-сесію проксі ${data.proxy.name || '—'} оновлено (${reason})`)

                return buildProxyConfig(data.proxy, meter)
            }

            // rotated:false — штатна відповідь для НЕ sticky проксі: сервер
            // нічого не змінив, рушій має просто працювати далі як є.
            return null
        } catch (e) {
            // Ротація — оптимізація, а не умова роботи: ендпоінт лежить,
            // 500, таймаут → null і прогін триває на старому проксі.
            console.error('💥 Не вдалось оновити сесію проксі:', e?.message || e)

            return null
        }
    }

    try {
        let links = []

        if (singleLinkBase64) {
            const singleLinkJson = Buffer.from(singleLinkBase64, 'base64').toString('utf-8')
            const singleLink = JSON.parse(singleLinkJson)
            console.log('▶ Парсинг одной ссылки с данными:', singleLink)
            links = [singleLink]
        } else {
            const urlsBase = `${API_URL}/api/parser/urls?marketplace_id=${MARKETPLACE_ID}`
                + (ignorePriority ? '&ignore_priority=1' : '')
            if (ignorePriority) {
                // «Парсити всі посилання» — ігнорує адаптивний пріоритет
                // (App\Services\PriorityCalculator) на боці API, повертає повний
                // список активних посилань, як і до впровадження пріоритету.
                console.log('▶ Ігнорування пріоритету — повний список посилань')
            }

            const urlsRequest = {
                headers: {
                    Authorization: `Bearer ${token}`,
                },
                httpsAgent: new https.Agent({
                    rejectUnauthorized: false,
                }),
            }

            if (productIdsCsv) {
                // Список товарів йшов в АДРЕСІ запиту, а вона обмежена ~8 КБ на
                // боці nginx. 1648 товарів дали ~11 400 символів, сервер відповів 414,
                // і парсинг навіть не стартував (07.09.2026). Тому питаємо
                // посилання порціями й склеюємо.
                //
                // Набір від цього НЕ змінюється: коли передано product_ids,
                // ParserController::getUrls() вимикає відбір за пріоритетом
                // (`|| ! empty($productIds)`) і віддає ВСІ посилання цих товарів.
                // Сума порцій = те саме, що прийшло б одним запитом, якби він проліз.
                const ids = productIdsCsv.split(',').filter((v) => v !== '')
                const CHUNK = 400 // ~3,6 КБ адреси — із запасом до ліміту
                console.log(`▶ Частичный парсинг, товаров: ${ids.length}`)

                for (let i = 0; i < ids.length; i += CHUNK) {
                    const part = ids.slice(i, i + CHUNK)
                    const { data } = await axios.get(
                        `${urlsBase}&product_ids=${encodeURIComponent(part.join(','))}`,
                        urlsRequest,
                    )
                    const got = Array.isArray(data) ? data : []
                    links.push(...got)
                    console.log(`   порція ${Math.floor(i / CHUNK) + 1}: товаров ${part.length}, ссылок ${got.length}`)
                }
            } else {
                console.log('▶ Получение всех ссылок с API')
                const response = await axios.get(urlsBase, urlsRequest)
                links = Array.isArray(response.data) ? response.data : []
            }

            if (!Array.isArray(links) || links.length === 0) {
                console.log('❗ Нет ссылок для парсинга')
                return
            }
        }

        // Шардинг: ділимо посилання між кількома прогонами (env PARSER_SHARDS / PARSER_SHARD),
        // щоб кожен прогін тримав ~1/N памʼяті й не впирався в heap-OOM. Шард рахуємо по id
        // посилання — стабільно між запусками (товар завжди в тому ж шарді).
        const shards = parseInt(process.env.PARSER_SHARDS, 10) || 1
        const shard = parseInt(process.env.PARSER_SHARD, 10) || 0
        if (shards > 1 && !singleLinkBase64) {
            const before = links.length
            links = links.filter((l) => Number(l.id) % shards === shard)
            console.log(`▶ Шард ${shard + 1}/${shards}: ${links.length} з ${before} посилань`)
        }

        // Проміжні батчі зберігаються одразу — дані в UI оновлюються поступово,
        // а обрив прогону не втрачає вже опрацьоване.
        const reportProgress = async (processed, total, currentItem = null) => {
            try {
                if (meter) liveTrafficBytes = meter.bytes()

                await axios.post(`${API_URL}/api/parser/progress`, {
                    marketplace: marketplaceKey, processed, total, started_at: startTime,
                    current_item: currentItem,
                    // Трафік НА ЦЕЙ МОМЕНТ, а не лише у фінальному звіті: прогін,
                    // зупинений кнопкою або вбитий сторожем, до фінального POST
                    // не доходить, і все, що він накачав, раніше зникало з обліку.
                    live_proxy_run_id: proxyRunId,
                    live_traffic_bytes: liveTrafficBytes,
                    // run_token — щоб PHP знав, ЯКОМУ з двох одночасних прогонів належить цей POST.
                    ...(runOptions.runToken ? { run_token: runOptions.runToken } : {}),
                }, {
                    headers: { Authorization: `Bearer ${token}` },
                    httpsAgent: new https.Agent({ rejectUnauthorized: false }),
                })
            } catch (e) {}
        }

        // Легкий режим ("Швидко оновити (проксі)", App\Jobs\
        // ParsingMarketplaceLightJob) за замовчуванням іде БЕЗ браузера:
        // живий замір 22.08 на 2000 посилань — 0 CAPTCHA, ті самі ціни, що
        // й у браузері, ~8x швидше, load average сервера 0.2 замість 7-9.
        // PARSER_LIGHT_ENGINE=browser повертає старий шлях без правки коду.
        // Плановий прогін і "Парсити зараз" сюди НЕ потрапляють — вони не
        // ставлять lightMode (гарантія на боці PHP: окремий клас задачі).
        const useHttpEngine = !!runOptions.lightMode && (process.env.PARSER_LIGHT_ENGINE || 'http') !== 'browser'
        const engine = useHttpEngine
            ? (await import('./modules/parserHttp.js')).parserHttp
            : (await import('./modules/parser.js')).parser

        const onBatch = async (batch) => {
            await postResults(batch.products, batch.errors, null)
            console.log(`📤 Відправлено батч: товарів ${batch.products.length}, помилок ${batch.errors.length}`)
        }

        // onSessionRotate передається ЛИШЕ HTTP-рушію. Браузерний parser()
        // такого параметра не приймає взагалі, і додати його там — це не один
        // аргумент, а relaunch(proxyConfig) + повторний captureExternalIp()
        // усередині життєвого циклу контексту Chromium, тобто ширша зміна з
        // більшим ризиком у шляху, який (за коментарем у самому parser.js)
        // блокувань практично не ловить. У HTTP-рушії ротація коштує одну
        // змінну, бо з'єднання створюється на кожен запит.
        const parsedResults = useHttpEngine
            ? await engine(links, marketplaceKey, onBatch, reportProgress, sendAlert, proxyConfig, runOptions, onSessionRotate)
            : await engine(links, marketplaceKey, onBatch, reportProgress, sendAlert, proxyConfig, runOptions)

        const endTime = new Date().toISOString();

        // Фінальний POST: залишок + час прогону (для логів «Время начала/окончания») +
        // статистика прогону по кожній причині (лише на фінальному POST, не на кожному батчі).
        await postResults(
            parsedResults.products,
            parsedResults.errors,
            { start_at: startTime, end_at: endTime },
            parsedResults.statusCounts,
            // Трафік — з лічильника на виході з сервера; цифра рушія
            // (parsedResults) лишається запасною на випадок, коли лічильник
            // не піднявся або прогін ішов без проксі.
            meter ? meter.bytes() : parsedResults.trafficBytes,
            parsedResults.externalIp,
        )
        console.log(`✅ Парсинг завершено. Залишок: товарів ${parsedResults.products.length}, помилок ${parsedResults.errors.length}`)
    } catch (error) {
        console.error('💥 Ошибка при парсинге:', error.message)
    }
}

const marketplaceKey = process.argv[2]
const singleLinkBase64 = process.argv[3] || null
const productIdsCsv = process.argv[4] || null
const ignorePriority = process.argv[5] === '1'
const proxyBase64 = process.argv[6] || null
const runOptionsBase64 = process.argv[7] || null

if (!marketplaceKey) {
    console.error('Укажите маркетплейс: prom или rozetka')
    process.exit(1)
}

// Жорсткий ліміт часу: повний прогін не має тривати годинами. Якщо процес
// завис (зависла сторінка/браузер) — примусово виходимо, щоб не накопичувати
// «вічні» процеси й не лишати індикатор «Парсер працює» назавжди.
// Завдяки інкрементним батчам watchdog більше НЕ втрачає весь прогін — лише останній батч.
const MAX_RUNTIME_MS = (parseInt(process.env.PARSER_MAX_MINUTES, 10) || 360) * 60 * 1000
const watchdog = setTimeout(() => {
    console.error(`⏱ Watchdog: парсер перевищив ${MAX_RUNTIME_MS / 60000} хв — примусовий вихід`)
    process.exit(1)
}, MAX_RUNTIME_MS)

run(marketplaceKey, singleLinkBase64, productIdsCsv, ignorePriority, proxyBase64, runOptionsBase64)
    .catch((e) => console.error('💥 Необроблена помилка парсера:', e?.message || e))
    .finally(() => {
        clearTimeout(watchdog)
        process.exit(0)
    })
