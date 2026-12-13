import { withPayload } from '@payloadcms/next/withPayload'
import { fileURLToPath } from 'url'
import path from 'path'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Next 16 otherwise writes an AGENTS.md into dev/ on every `next dev` start.
  agentRules: false,
  // Only used when Next runs with `--webpack`: resolves the plugin source's
  // `./x.js` import specifiers to their `.ts` files. Turbopack, the default
  // bundler, does the same on its own because dev/tsconfig.json uses NodeNext
  // module resolution.
  webpack: (webpackConfig) => {
    webpackConfig.resolve.extensionAlias = {
      '.cjs': ['.cts', '.cjs'],
      '.js': ['.ts', '.tsx', '.js', '.jsx'],
      '.mjs': ['.mts', '.mjs'],
    }

    return webpackConfig
  },
}

export default withPayload(nextConfig, { devBundleServerPackages: false })
