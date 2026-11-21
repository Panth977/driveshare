import { defineConfig, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { deployment } from '../backend/deployment.ts';

// One id per build: the app knows its own (import.meta.env.VITE_BUILD) and /version.json says the
// deployed one, so an open page (the TV app keeps one open for days) can tell it is out of date.
const BUILD = process.env.VITE_BUILD ?? Date.now().toString(36);
process.env.VITE_BUILD = BUILD;
const version = (): Plugin => ({
  name: 'driveshare-version',
  apply: 'build',
  generateBundle() { this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ build: BUILD }) }); },
});

export default defineConfig({
  plugins: [svelte(), version()],
  define: { 'import.meta.env.VITE_BUILD': JSON.stringify(BUILD) },
  server: { port: deployment.devPort, strictPort: true },
  preview: { port: deployment.devPort, strictPort: true },
  build: { target: 'es2022' },
});
