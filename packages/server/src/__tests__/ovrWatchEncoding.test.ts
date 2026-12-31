import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isWindows, spawnScript } from './helpers/platform.js';

const WATCH = path.resolve(__dirname, '../../../../bin/ovr-watch');
// PowerShell 5.1 takes some misread letters for quotes: a here-string keeps them text.
const TEXT = 'Trwają testy przeglądarkowe: ąćęłńóśźż ĄĆĘŁŃÓŚŹŻ';
// Without a BOM PowerShell loses the capitals Ć Ę Ł Ń Ó for good.
const NO_BOM_TEXT = 'Trwają testy przeglądarkowe: ąćęłńóśźż ĄŚŹŻ';
const script = (text: string) => `Write-Output @'\r\n${text}\r\n'@\r\n`;

let dir: string;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-watch-enc-')); });
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function watch(check: string[]): Promise<{ out: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const p = spawnScript(WATCH, ['--plain', '--no-push', '--label', 'Pełny zestaw', '--max', '1', '--every', '0',
      '--until', 'Trwają', '--', ...check], { HOME: dir });
    const chunks: Buffer[] = [];
    p.stdout.on('data', c => chunks.push(c));
    p.on('error', reject);
    p.on('close', code => resolve({ out: Buffer.concat(chunks).toString('utf8'), code }));
  });
}

describe('ovr-watch: Polish letters in the check output', () => {
  it('passes UTF-8 through', async () => {
    const f = path.join(dir, 'a.txt');
    fs.writeFileSync(f, TEXT + '\n');
    const r = await watch(['cat', f.replace(/\\/g, '/')]);
    expect(r.out).toContain(`label="Pełny zestaw" step=1/1 state=running done:: ${TEXT}`);
    expect(r.code).toBe(0);
  }, 30_000);

  // The repair undoes the Polish code pages (cp1250, cp852) through the system ones.
  for (const [name, bom, text] of [['with a BOM', '\ufeff', TEXT], ['without a BOM', '', NO_BOM_TEXT]] as const) {
    it.runIf(isWindows)(`repairs a PowerShell script ${name}`, async () => {
      const f = path.join(dir, `${bom ? 'bom' : 'nobom'}.ps1`);
      fs.writeFileSync(f, bom + script(text));
      const r = await watch(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', f]);
      expect(r.out).toContain(`done:: ${text}`);
      expect(r.code).toBe(0);
    }, 30_000);
  }
});
