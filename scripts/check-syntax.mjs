import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

for (const [directory, extension] of [['src', '.js'], ['scripts', '.mjs'], ['web', '.js']]) {
  const url = new URL(`../${directory}/`, import.meta.url)
  for (const file of readdirSync(url)) {
    if (file.endsWith(extension)) {
      execFileSync(process.execPath, ['--check', fileURLToPath(new URL(file, url))], { stdio: 'inherit' })
    }
  }
}
