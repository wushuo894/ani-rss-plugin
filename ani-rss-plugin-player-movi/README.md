# ani-rss-player-movi

ANI-RSS 官方网页播放器插件，基于 `movi-player` 与 `jassub (libass WASM)`，内置开源思源黑体 CJK Medium 字体，支持 MKV / HEVC / ASS 双语与特效字幕离线直接渲染。

## 本地构建

```bash
pnpm install
mvn clean package
```

构建产物：`target/ani-rss-player-movi.jar`，放入 `config/plugins/` 目录重启 ANI-RSS 即可生效。
