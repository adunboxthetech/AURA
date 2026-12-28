import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig, loadEnv} from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, import.meta.dirname, 'VITE_');
  const apiBase = env.VITE_API_BASE_URL?.trim().replace(/\/+$/, '');
  return {
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'preload-public-demo',
        apply: 'build',
        transformIndexHtml() {
          // Start the same anonymous GET the home page always makes. This lets
          // Azure wake up while the initial app bundle downloads.
          if (env.VITE_OFFLINE_DEMO_MODE !== 'false' || !apiBase) return;
          return [{
            tag: 'link',
            attrs: {
              rel: 'preload', as: 'fetch', crossorigin: 'anonymous',
              href: apiBase + '/demo/session',
            },
            injectTo: 'head-prepend' as const,
          }];
        },
      },
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(import.meta.dirname, 'dist');
          const srcAssets = path.resolve(import.meta.dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    worker: { format: 'es' as const },
    build: {
      // Keep fonts out of CSS bundles so browsers only download needed woff2 faces
      // when KaTeX renders, and use Vite's default 4 KiB limit so bulky WebP
      // artworks emit as hashed assets instead of bloating entry JS.
      assetsInlineLimit: (filePath: string) =>
        /\.(woff2?|ttf|otf|eot)(?:$|\?)/i.test(filePath) ? false : undefined,
    },
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    server: {
      allowedHosts: true as const,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
