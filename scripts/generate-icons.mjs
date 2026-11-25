// Builds every icon format the app needs from resources/icon-source.png, the full-bleed
// square icon shared with the mobile app. It is placed on the macOS icon grid: an 824px
// rounded square (radius 185) centred on a transparent 1024px canvas.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Resvg } from '@resvg/resvg-js'
import png2icons from 'png2icons'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(root, 'resources/icon-source.png')).toString('base64')
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <clipPath id="mask"><rect x="100" y="100" width="824" height="824" rx="185"/></clipPath>
  <image href="data:image/png;base64,${source}" x="100" y="100" width="824" height="824" clip-path="url(#mask)"/>
</svg>`
const render = (size) => new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng()
const out = (rel, data) => {
  const p = join(root, rel)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, data)
}

const master = render(1024)
out('resources/icon.png', master)
for (const s of [16, 32, 48, 64, 128, 256, 512, 1024]) out(`resources/icons/${s}.png`, render(s))
out('src/renderer/public/favicon.png', render(64))

const icns = png2icons.createICNS(master, png2icons.BICUBIC, 0)
if (!icns) throw new Error('icns generation failed')
out('resources/icon.icns', icns)
const ico = png2icons.createICO(master, png2icons.BICUBIC, 0, false, true)
if (!ico) throw new Error('ico generation failed')
out('resources/icon.ico', ico)
console.log('icons generated')
