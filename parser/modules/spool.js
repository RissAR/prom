// ЗАПАС ПРОЧИТАНОГО НА ДИСКУ (збирач, 26.11.2026).
//
// Кожна прочитана порція — окремий файл <час>-<номер пачки>.json у теці запасу. Пишеться у тимчасовий
// файл і перейменовується, тож обірваний запис не лишає половини файлу. Номер пачки (batch_id) їде
// на сервер разом з результатами: якщо відповідь загубилась і пачка відправляється вдруге, сервер
// упізнає її й не записує повторно.
//
//   parked/      — пачки, які сервер кілька разів відкинув як неправильні (не блокують решту);
//   stop.json    — збирач зупинився сам (причина); лежить, доки причину не передано серверу.

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'

const isBatch = (f) => f.endsWith('.json') && f !== 'stop.json'

export function init(dir) {
    fs.mkdirSync(path.join(dir, 'parked'), { recursive: true })
    // Недописані тимчасові файли після обриву живлення — прибрати.
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.tmp')) fs.rmSync(path.join(dir, f), { force: true })
}

/** Покласти порцію в запас; повертає номер пачки. Порожня порція не зберігається. */
export function save(dir, { lease_token, marketplace_id, products = [], errors = [] }) {
    if (products.length === 0 && errors.length === 0) return null
    fs.mkdirSync(dir, { recursive: true })
    const batch_id = crypto.randomUUID()
    const name = `${Date.now()}-${batch_id}.json`
    const tmp = path.join(dir, name + '.tmp')
    const fd = fs.openSync(tmp, 'w')
    fs.writeSync(fd, JSON.stringify({ batch_id, lease_token, marketplace_id, products, errors, tries: 0 }))
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fs.renameSync(tmp, path.join(dir, name))
    return batch_id
}

/** Файли запасу від найстарішого. */
export function list(dir) {
    if (!fs.existsSync(dir)) return []
    return fs.readdirSync(dir).filter(isBatch).sort()
}

export function count(dir) {
    return list(dir).length
}

/** Скільки пачок відкладено вбік (сервер відкинув або файл зіпсований). */
export function parkedCount(dir) {
    const p = path.join(dir, 'parked')
    return fs.existsSync(p) ? fs.readdirSync(p).length : 0
}

export function read(dir, file) {
    try {
        const b = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
        return b && b.batch_id && Array.isArray(b.products) && Array.isArray(b.errors) ? b : null
    } catch {
        return null
    }
}

export function remove(dir, file) {
    fs.rmSync(path.join(dir, file), { force: true })
}

/** Ще одна невдала спроба; повертає, скільки їх уже було. */
export function bump(dir, file) {
    const b = read(dir, file)
    if (b === null) return Infinity
    b.tries = (b.tries || 0) + 1
    const tmp = path.join(dir, file + '.tmp')
    fs.writeFileSync(tmp, JSON.stringify(b))
    fs.renameSync(tmp, path.join(dir, file))
    return b.tries
}

export function park(dir, file) {
    fs.mkdirSync(path.join(dir, 'parked'), { recursive: true })
    fs.renameSync(path.join(dir, file), path.join(dir, 'parked', file))
}

export function setStop(dir, reason, resumeAt = null) {
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'stop.json')
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ reason, resumeAt, at: new Date().toISOString() }), { mode: 0o600 })
    fs.renameSync(tmp, file)
}

export function readStop(dir) {
    try {
        const { reason, resumeAt = null } = JSON.parse(fs.readFileSync(path.join(dir, 'stop.json'), 'utf8'))
        if (typeof reason !== 'string' || !reason || (resumeAt !== null && !Number.isSafeInteger(resumeAt))) {
            throw new Error('Некоректний файл stop.json')
        }
        return { reason, resumeAt }
    } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
    }
}

export function getStop(dir) {
    try {
        return readStop(dir)?.reason ?? null
    } catch {
        return null
    }
}

export function clearStop(dir) {
    fs.rmSync(path.join(dir, 'stop.json'), { force: true })
}
