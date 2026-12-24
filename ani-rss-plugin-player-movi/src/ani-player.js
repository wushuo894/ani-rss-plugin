import 'movi-player'
import {LibassSubtitleRenderer} from './libass-subtitle-renderer.js'

const pickPreferredSubtitleTrack = tracks => {
    if (!tracks?.length) return null
    const score = track => {
        const label = `${track.language || ''} ${track.title || ''}`.toLowerCase()
        let s = 0
        if (/(zh|chi|chs|cht|cmn|简|繁|中文|双语)/.test(label)) s += 10
        if (/(双语|简日|繁日|chs.*jp|jp.*chs|sc.*jp)/.test(label)) s += 5
        if (/(chs|sc|简)/.test(label)) s += 3
        if (track.isDefault) s += 2
        return s
    }
    return [...tracks].sort((a, b) => score(b) - score(a))[0]
}

/**
 * ANI-RSS 标准网页播放器 Web Component (<ani-player>)
 * 对宿主 WebUI 统一暴露 src / poster 属性，内部集成 movi-player + libass + 内置中文字体
 */
class AniPlayerElement extends HTMLElement {
    static observedAttributes = ['src', 'poster']

    moviEl = null
    subtitleRenderer = null
    boundAutoSelectSubtitle = null

    constructor() {
        super()
        const root = this.attachShadow({mode: 'open'})
        root.innerHTML = `
            <style>
                :host {
                    display: block;
                    position: relative;
                    width: 100%;
                    height: 100%;
                }
                movi-player {
                    position: absolute;
                    inset: 0;
                    display: block;
                    width: 100%;
                    height: 100%;
                }
            </style>
            <movi-player controls></movi-player>
        `
        this.moviEl = root.querySelector('movi-player')
        this.boundAutoSelectSubtitle = () => this.autoSelectSubtitle()
    }

    connectedCallback() {
        if (!this.moviEl) return
        this.moviEl.addEventListener('loadedmetadata', this.boundAutoSelectSubtitle)
        if (this.moviEl.setSubtitleRenderer && !this.subtitleRenderer) {
            this.subtitleRenderer = new LibassSubtitleRenderer(this.moviEl)
            this.moviEl.setSubtitleRenderer(this.subtitleRenderer)
        }
        this.syncAttributes()
    }

    disconnectedCallback() {
        if (this.moviEl) {
            this.moviEl.removeEventListener('loadedmetadata', this.boundAutoSelectSubtitle)
            if (this.moviEl.setSubtitleRenderer) {
                this.moviEl.setSubtitleRenderer(null)
            }
        }
        void this.subtitleRenderer?.destroy()
        this.subtitleRenderer = null
    }

    attributeChangedCallback() {
        this.syncAttributes()
    }

    syncAttributes() {
        if (!this.moviEl) return
        const src = this.getAttribute('src')
        const poster = this.getAttribute('poster')
        if (src) {
            if (this.moviEl.getAttribute('src') !== src) {
                this.moviEl.setAttribute('src', src)
            }
        } else {
            this.moviEl.removeAttribute('src')
        }
        if (poster) {
            if (this.moviEl.getAttribute('poster') !== poster) {
                this.moviEl.setAttribute('poster', poster)
            }
        } else {
            this.moviEl.removeAttribute('poster')
        }
    }

    autoSelectSubtitle() {
        const player = this.moviEl?.player
        if (!player) return
        if (player.trackManager?.getActiveSubtitleTrack?.()) return
        const tracks = player.getSubtitleTracks?.() || []
        const preferred = pickPreferredSubtitleTrack(tracks)
        if (preferred) {
            void player.selectSubtitleTrack(preferred.id)
        }
    }
}

if (!customElements.get('ani-player')) {
    customElements.define('ani-player', AniPlayerElement)
}

export {AniPlayerElement}
