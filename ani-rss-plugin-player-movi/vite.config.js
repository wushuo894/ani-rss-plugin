import {defineConfig} from 'vite'
import path from 'path'
import compression from 'vite-plugin-compression'

const dirname = import.meta.dirname

export default defineConfig({
    base: './',
    plugins: [
        compression({
            verbose: true,
            disable: false,
            threshold: 10240,
            algorithm: 'gzip',
            ext: '.gz'
        })
    ],
    build: {
        outDir: 'dist',
        emptyOutDir: true,
        target: 'es2022',
        assetsInlineLimit: 0,
        lib: {
            entry: path.resolve(dirname, 'src/ani-player.js'),
            formats: ['es'],
            fileName: () => 'ani-player.js'
        },
        rollupOptions: {
            output: {
                assetFileNames: 'assets/[name]-[hash][extname]',
                chunkFileNames: 'assets/[name]-[hash].js'
            }
        }
    }
})
