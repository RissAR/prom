import { rozetkaStyles } from '../styles.js'
import { IN_STOCK_KEYWORDS, OUT_OF_STOCK_KEYWORDS } from '../statuses.js'

export async function parserRozetka(page, item) {
    return page.evaluate(
        ({ item, styles, inKw, outKw }) => {
            const isInStock = (text) => {
                const t = (text || '').toLowerCase().replace(/\s+/g, ' ').trim()
                if (!t) return 0
                if (outKw.some((k) => t.includes(k))) return 0
                if (inKw.some((k) => t.includes(k))) return 1
                return 0
            }
            let price = ''
            let companyName = null

            const stockElement = document.querySelector(styles.stockClass)

            const stockText = stockElement?.innerText.trim() || ''

            const priceElement = document.querySelector(styles.priceClass)

            if (priceElement) {
                price = priceElement.innerText.replace(/[^0-9.,]/g, '').trim()
            }

            if (item.competitor_id === null) {
                const rozetkaImage = document.querySelector(styles.supplierRozetkaClass)

                if (rozetkaImage) {
                    const altText = rozetkaImage.getAttribute('alt')
                    companyName = altText ? altText.trim() : 'Rozetka'
                } else {
                    const companyNameElement = document.querySelector(styles.otherSupplierClass)
                    const rawName = companyNameElement?.innerText.trim() || null

                    if (rawName) {
                        // Лише пробіли, жодного символу не викидаємо — решту чистки
                        // робить SellerNameNormalizer на сервері (див. prom.js).
                        companyName = rawName.replace(/\s+/gu, ' ').trim()
                    } else {
                        companyName = 'Добавьте название конкурента'
                    }
                }
            }

            const nameElement = document.querySelector(styles.nameClass)
            const name = nameElement ? nameElement.innerText.trim() : ''

            const skuElement = document.querySelector(styles.skuClass)
            const sku = skuElement ? skuElement.innerText.trim().replace(/Код:\s*/gi, '') : ''

            const result = {
                url_id: item.id,
                product_id: item.product_id,
                competitor_id: item.competitor_id,
                marketplace_id: item.marketplace_id,
                price,
                stock: isInStock(stockText),
                name,
                sku,
            }

            if (companyName) {
                result.company_name = companyName
            }

            return result
        },
        {
            item,
            styles: rozetkaStyles,
            inKw: IN_STOCK_KEYWORDS,
            outKw: OUT_OF_STOCK_KEYWORDS,
        },
    )
}
