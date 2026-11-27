export const setupPage = async (page, blockedResources) => {
    await page.route('**/*', (route) => {
        const resourceType = route.request().resourceType()
        if (blockedResources.includes(resourceType)) {
            route.abort()
        } else {
            route.continue()
        }
    })
}

/**
 * Чи сторінку перекинуло геть зі сторінки товару (товар знятий → редірект на
 * каталог/пошук). Живе тут, а не в parser.js, бо потрібна ОБОМ режимам —
 * браузерному (parser.js) і легкому HTTP (parserHttp.js), а parser.js тягне
 * за собою playwright, якого HTTP-шлях свідомо не імпортує.
 */
export function isRemoved(requestedUrl, finalUrl) {
    try {
        const id = (String(requestedUrl).match(/\/p(\d+)/) || [])[1]
        if (!id) return false
        return !new RegExp('p' + id + '([/?#\\-]|$)').test(String(finalUrl))
    } catch (e) {
        return false
    }
}
