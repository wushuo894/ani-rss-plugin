import fs from 'node:fs'
import path from 'node:path'

const FONT_NAME = 'NotoSansCJKsc-Medium.otf'
const FONT_URL =
    'https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/OTF/SimplifiedChinese/NotoSansCJKsc-Medium.otf'

const fontDir = path.resolve(import.meta.dirname, '../public/fonts')
const targetFile = path.join(fontDir, FONT_NAME)

if (fs.existsSync(targetFile) && fs.statSync(targetFile).size > 1024 * 1024) {
    console.log(`[ani-rss-player-movi] 已存在内置字体: ${targetFile}`)
    process.exit(0)
}

fs.mkdirSync(fontDir, {recursive: true})
console.log(`[ani-rss-player-movi] 正在下载内置字幕字体 ${FONT_NAME} ...`)

const res = await fetch(FONT_URL)
if (!res.ok) {
    throw new Error(`下载字体失败: HTTP ${res.status}`)
}
const buf = Buffer.from(await res.arrayBuffer())
if (buf.byteLength < 1024 * 1024) {
    throw new Error(`下载字体异常（体积仅 ${buf.byteLength} bytes）`)
}
fs.writeFileSync(targetFile, buf)
console.log(`[ani-rss-player-movi] 内置字幕字体已就绪 (${(buf.byteLength / 1024 / 1024).toFixed(2)} MiB)`)
