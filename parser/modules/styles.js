export const promStyles = {
    mainCatalogClass: '[data-qaid="main_product_info"]',
    // ГАЛЕРЕЯ ФОТО. Перевірено живою сторінкою 14.09.2026
    // (prom.ua/ua/p1964740528-bezudarnaya-drel-procraft.html, справжній браузер,
    // після гідратації): [data-qaid="product_gallery"] на сторінці НЕМАЄ ЖОДНОГО,
    // а [data-qaid="image_block"] img дає 8 елементів, перший — головне фото.
    // Prom змінив розмітку, і фото перестало зберігатись: із 8 183 результатів
    // парсингу за 14.09 фото мали лише 808 (10%), за 12.09 — жодного з 1 729.
    // Старий селектор лишається ЗАПАСНИМ: частина сторінок ще віддає його.
    catalogGallery: '[data-qaid="image_block"]',
    catalogGalleryFallback: '[data-qaid="product_gallery"]',
    companyNameCatalogClass: '[data-qaid="company_name"]',
    priceClass: '[data-qaid="product_price"]',
    stockClass: '[data-qaid="presence_data"]',
    stockCatalogClass: '[data-qaid="product_presence"]',
    companyNameClass: '[data-qaid="company_name"]',
    nameClass: '[data-qaid="product_name"]',
    skuClass: '[data-qaid="product-sku"]',
    sellsClass: '[data-qaid="order_counter"]',
    ratingClass: '[data-qaid="product_rating"]',
    // Опис і характеристики (28.09.2026) — для комплектації та пар
    // «назва/значення», див. marketplaces/promPageTexts.js. Перевірено
    // curl-ом на живій сторінці: обидва блоки є в HTML без JS.
    descriptionsClass: '[data-qaid="descriptions"]',
    attributesClass: '[data-qaid="attributes"]',
}

// Селектори картки товару у ВИДАЧІ ПОШУКУ (search results grid) — інша розмітка,
// ніж сторінка окремого товару вище. Перевірено емпірично (live Prom.ua,
// 2026-08): картка = [data-qaid="product_block"], рейтинг+к-сть відгуків —
// ОДИН елемент з двома атрибутами (data-qarating/data-qacount), присутній лише
// коли в товару є хоч один відгук. Лічильника продажів (order_counter) у видачі
// пошуку немає взагалі — він є лише на сторінці конкретного товару.
export const promSearchStyles = {
    cardClass: '[data-qaid="product_block"]',
    linkClass: '[data-qaid="product_link"]',
    nameClass: '[data-qaid="product_name"]',
    priceClass: '[data-qaid="product_price"]',
    sellerClass: '[data-qaid="company_name"]',
    ratingClass: '[data-qaid="product_rating"]',
    stockClass: '[data-qaid="product_presence"]',
    imageClass: '[data-qaid="image_link"]',
}

export const rozetkaStyles = {
    priceClass: '.product-price__big',
    supplierRozetkaClass: '.seller-logo',
    otherSupplierClass: '.seller-market-link > a > span',
    stockClass: '.status-label',
    nameClass: '.title__font',
    skuClass:
        'div.product-about__right > div > rz-product-main-info > div > div.bg-white.rounded-2.py-6.px-4.d-flex.flex-col.gap-4.empty-none > rz-title-block > div > div.rating.text-base > span',
}

// Селектор, поява якого означає, що контент товару відрендерився (SPA).
// Живе тут разом з рештою селекторів, бо потрібен ОБОМ режимам: браузерний
// (parser.js) чекає на нього waitForSelector, легкий HTTP (parserHttp.js)
// просто перевіряє наявність тих самих data-qaid у сирому HTML.
export const READY_SELECTOR = {
    prom: '[data-qaid="product_price"], [data-qaid="main_product_info"], [data-qaid="product_presence"]',
    rozetka: '.product-price__big, .status-label, .title__font',
}
