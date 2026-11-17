// Rasterises resources/icon.svg into every icon format the app needs.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Resvg } from '@resvg/resvg-js'
import png2icons from 'png2icons'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const svg = readFileSync(join(root, 'resources/icon.svg'))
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
