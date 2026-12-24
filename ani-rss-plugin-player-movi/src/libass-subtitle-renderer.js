import JASSUB from 'jassub'
import workerUrl from 'jassub/dist/worker/worker.js?worker&url'
import wasmUrl from 'jassub/dist/wasm/jassub-worker.wasm?url'
import modernWasmUrl from 'jassub/dist/wasm/jassub-worker-modern.wasm?url'
import wasmWorkerUrl from 'jassub/dist/wasm/jassub-worker.js?url'
import modernWasmWorkerUrl from 'jassub/dist/wasm/jassub-worker-modern.js?url'

const DEFAULT_FALLBACK_FONT = 'Noto Sans CJK SC'
const BUNDLED_FONT_PATH = './fonts/NotoSansCJKsc-Medium.otf'

const FALLBACK_ASS_HEADER = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,sans-serif,64,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3,1.5,2,40,40,36,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`

const textDecoder = new TextDecoder('utf-8')
let bundledFontPromise = null

/**
 * 从 TTF / OTF / TTC 字节流解析 SFNT name 表获取真实 Font Family Name，
 * 确保 libass 的 defaultFont 与字体内部声明的家族名完全一致。
 */
const parseFontFamilyName = bytes => {
    try {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        if (bytes.byteLength < 12) return ''
        let sfntOffset = 0
        const tag0 = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
        if (tag0 === 'ttcf' && bytes.byteLength >= 16) {
            sfntOffset = view.getUint32(12)
        }
        const numTables = view.getUint16(sfntOffset + 4)
        let nameTableOffset = 0
        for (let i = 0; i < numTables; i++) {
            const entry = sfntOffset + 12 + i * 16
            if (entry + 16 > bytes.byteLength) break
            const tag = String.fromCharCode(bytes[entry], bytes[entry + 1], bytes[entry + 2], bytes[entry + 3])
            if (tag === 'name') {
                nameTableOffset = view.getUint32(entry + 8)
                break
            }
        }
        if (!nameTableOffset) return ''
        const count = view.getUint16(nameTableOffset + 2)
        const stringOffset = nameTableOffset + view.getUint16(nameTableOffset + 4)
        let fallbackName = ''
        for (let i = 0; i < count; i++) {
            const rec = nameTableOffset + 6 + i * 12
            if (rec + 12 > bytes.byteLength) break
            const platformId = view.getUint16(rec)
            const langId = view.getUint16(rec + 4)
            const nameId = view.getUint16(rec + 6)
            const len = view.getUint16(rec + 8)
            const strStart = stringOffset + view.getUint16(rec + 10)
            if (nameId !== 1 || strStart + len > bytes.byteLength) continue
            if (platformId === 3) {
                const decoded = new TextDecoder('utf-16be').decode(bytes.subarray(strStart, strStart + len)).trim()
                if (langId === 0x0409 && decoded) return decoded
                if (!fallbackName && decoded) fallbackName = decoded
            } else if (platformId === 1 && !fallbackName) {
                fallbackName = new TextDecoder('latin1').decode(bytes.subarray(strStart, strStart + len)).trim()
            }
        }
        return fallbackName
    } catch {
        return ''
    }
}

const loadBundledFont = () => {
    if (!bundledFontPromise) {
        const fontUrl = new URL(BUNDLED_FONT_PATH, import.meta.url).href
        bundledFontPromise = fetch(fontUrl)
            .then(res => res.ok ? res.arrayBuffer() : null)
            .then(buf => {
                if (!buf) return null
                const bytes = new Uint8Array(buf)
                return {
                    bytes,
                    family: parseFontFamilyName(bytes) || DEFAULT_FALLBACK_FONT
                }
            })
            .catch(() => null)
    }
    return bundledFontPromise
}

/**
 * 基于 jassub (libass WASM) 的 movi-player 自定义字幕渲染器
 * 完整支持 ASS/SSA 双语字幕、多条重叠 Dialogue、定位样式与特效渲染
 */
export class LibassSubtitleRenderer {
    hostEl = null
    container = null
    canvas = null
    jassub = null
    trackReady = false
    destroyed = false
    isAssTrack = true
    delaySec = 0
    readOrder = 0
    pendingPackets = []
    seenPacketKeys = new Set()
    configureSeq = 0
    lastRenderTime = -1
    lastVideoWidth = 0
    lastVideoHeight = 0

    constructor(hostEl = null) {
        this.hostEl = hostEl
        this.container = hostEl?.shadowRoot || null
    }

    mount(overlay) {
        const parent = overlay?.parentNode || this.hostEl?.shadowRoot || overlay
        if (!parent || this.container === parent) {
            return
        }
        this.container = parent
        if (this.canvas && this.canvas.parentNode !== parent) {
            parent.appendChild(this.canvas)
        }
    }

    async configure(track, extradata, fonts) {
        if (this.destroyed || !track) {
            return
        }
        const seq = ++this.configureSeq
        this.trackReady = false
        this.pendingPackets = []
        this.seenPacketKeys.clear()
        this.readOrder = 0
        this.lastRenderTime = -1

        // 位图字幕（PGS/DVD 等）不走 libass
        if (track.subtitleType === 'image') {
            this.setCanvasVisible(false)
            return
        }

        const codec = String(track.codec || '').toLowerCase()
        this.isAssTrack = codec.includes('ass') || codec.includes('ssa')

        const headerText = extradata?.length
            ? textDecoder.decode(extradata)
            : FALLBACK_ASS_HEADER
        const subContent = this.isAssTrack && headerText.includes('[Events]')
            ? headerText
            : FALLBACK_ASS_HEADER

        this.ensureCanvas()
        this.setCanvasVisible(true)

        if (!this.jassub) {
            const bundledFont = await loadBundledFont()
            if (this.destroyed || seq !== this.configureSeq) {
                return
            }
            const fontList = [...(fonts || [])]
            const options = {
                canvas: this.canvas,
                subContent,
                workerUrl,
                wasmUrl,
                modernWasmUrl,
                wasmWorkerUrl,
                modernWasmWorkerUrl,
                fonts: fontList,
                queryFonts: false,
                timeOffset: -this.delaySec
            }
            if (bundledFont) {
                fontList.push(bundledFont.bytes.slice())
                options.defaultFont = bundledFont.family
            }
            this.jassub = new JASSUB(options)
            await this.jassub.ready
            if (this.destroyed || seq !== this.configureSeq) {
                return
            }
        } else {
            await this.jassub.ready
            if (this.destroyed || seq !== this.configureSeq) {
                return
            }
            await this.jassub.renderer.setTrack(subContent)
            if (fonts?.length) {
                await this.jassub.renderer.addFonts(fonts)
            }
        }

        this.trackReady = true
        this.flushPendingPackets()
    }

    pushPacket(packet) {
        if (this.destroyed || !packet?.data?.length) {
            return
        }
        if (!this.trackReady || !this.jassub?.renderer) {
            this.pendingPackets.push(packet)
            return
        }
        this.feedPacket(packet)
    }

    render(mediaTime, videoWidth, videoHeight) {
        if (this.destroyed || !this.trackReady || !this.jassub) {
            return
        }
        const w = videoWidth || this.lastVideoWidth || 1920
        const h = videoHeight || this.lastVideoHeight || 1080
        this.syncCanvasLayout(w, h)

        if (Math.abs(mediaTime - this.lastRenderTime) < 0.001 && w === this.lastVideoWidth && h === this.lastVideoHeight) {
            return
        }
        this.lastRenderTime = mediaTime
        this.lastVideoWidth = w
        this.lastVideoHeight = h

        void this.jassub.manualRender({
            expectedDisplayTime: performance.now(),
            width: w,
            height: h,
            mediaTime
        })
    }

    setDelay(seconds) {
        this.delaySec = Number.isFinite(seconds) ? seconds : 0
        if (this.jassub) {
            this.jassub.timeOffset = -this.delaySec
            this.lastRenderTime = -1
        }
    }

    clear() {
        this.pendingPackets = []
        this.seenPacketKeys.clear()
        this.lastRenderTime = -1
        if (this.jassub?.renderer && this.trackReady) {
            void this.jassub.renderer.removeAllEvents().catch(() => {})
        }
    }

    async destroy() {
        if (this.destroyed) {
            return
        }
        this.destroyed = true
        this.trackReady = false
        this.pendingPackets = []
        this.seenPacketKeys.clear()
        const instance = this.jassub
        this.jassub = null
        if (instance) {
            try {
                await instance.destroy()
            } catch {
            }
        }
        this.canvas?.remove()
        this.canvas = null
        this.container = null
    }

    ensureCanvas() {
        if (!this.container && this.hostEl?.shadowRoot) {
            this.container = this.hostEl.shadowRoot
        }
        if (!this.canvas) {
            const canvas = document.createElement('canvas')
            canvas.className = 'movi-libass-canvas'
            canvas.style.position = 'absolute'
            canvas.style.pointerEvents = 'none'
            canvas.style.zIndex = '6'
            canvas.style.left = '0'
            canvas.style.top = '0'
            canvas.style.width = '100%'
            canvas.style.height = '100%'
            this.canvas = canvas
        }
        if (this.container && this.canvas.parentNode !== this.container) {
            this.container.appendChild(this.canvas)
        }
    }

    setCanvasVisible(visible) {
        if (this.canvas) {
            this.canvas.style.display = visible ? 'block' : 'none'
        }
    }

    syncCanvasLayout(videoWidth, videoHeight) {
        if (!this.canvas || !this.container) {
            return
        }
        const host = this.container instanceof ShadowRoot ? this.container.host : this.container
        const cw = host?.clientWidth || 0
        const ch = host?.clientHeight || 0
        if (!cw || !ch || !videoWidth || !videoHeight) {
            return
        }
        const videoRatio = videoWidth / videoHeight
        const hostRatio = cw / ch
        let drawW = cw
        let drawH = ch
        if (hostRatio > videoRatio) {
            drawW = ch * videoRatio
        } else {
            drawH = cw / videoRatio
        }
        const left = (cw - drawW) / 2
        const top = (ch - drawH) / 2
        this.canvas.style.left = `${left}px`
        this.canvas.style.top = `${top}px`
        this.canvas.style.width = `${drawW}px`
        this.canvas.style.height = `${drawH}px`
    }

    flushPendingPackets() {
        if (!this.pendingPackets.length) {
            return
        }
        const list = this.pendingPackets
        this.pendingPackets = []
        for (const packet of list) {
            this.feedPacket(packet)
        }
        this.lastRenderTime = -1
    }

    feedPacket(packet) {
        const raw = textDecoder.decode(packet.data).trim()
        if (!raw) {
            return
        }
        const startMs = Math.max(0, Math.round((packet.timestamp || 0) * 1000))
        const durationMs = Math.max(100, Math.round((packet.duration > 0 ? packet.duration : 5) * 1000))

        const dedupKey = `${startMs}|${durationMs}|${raw}`
        if (this.seenPacketKeys.has(dedupKey)) {
            return
        }
        this.seenPacketKeys.add(dedupKey)

        let chunk = raw
        if (!this.isAssTrack) {
            const escaped = raw.replace(/\r?\n/g, '\\N')
            chunk = `${this.readOrder++},0,Default,,0,0,0,,${escaped}`
        } else if (chunk.startsWith('Dialogue:')) {
            void this.jassub.renderer.processData(`${chunk}\n`).catch(() => {})
            return
        }

        void this.jassub.renderer.processChunk(chunk, startMs, durationMs).catch(() => {})
    }
}
