import { defineConfig } from 'vite'

export default defineConfig({
  build: {
    // Small font subsets must remain same-origin under the dashboard's CSP.
    assetsInlineLimit: 0,
    license: { fileName: 'assets/licenses.txt' },
  },
})
