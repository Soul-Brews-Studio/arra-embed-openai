#!/usr/bin/env bun
// CalVer for an arra plugin: v{yy}.{m}.{d}-alpha.{HMM}, HMM = Bangkok wall clock H*100+M (no leading zero).
// Same scheme as arra-oracle-v3 scripts/calver.ts. Canonical copy: arra-plugin-template/scripts/calver.ts,
// copied identically into every plugin repo. Run from the repo root: `just calver` (bump) or `just calver --check` (print only).
// Next version: today's date, or plugin.json's date when that is later. If HMM is not above the highest alpha already
// used on that date (git tags v<base>-alpha.* and plugin.json), the date moves to the next calendar day, as in core.
import { existsSync, readFileSync, writeFileSync } from 'fs';

const args = process.argv.slice(2);
const check = args.includes('--check');
const nowArg = args.find((a) => a.startsWith('--now='))?.slice(6); // test hook: an ISO instant
const fail = (message: string, code = 1): never => { console.error(message); process.exit(code); };
const unknown = args.filter((a) => a !== '--check' && !a.startsWith('--now='));
if (unknown.length) fail(`unknown arg: ${unknown.join(' ')}\nusage: bun scripts/calver.ts [--check]`, 2);

const clock = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok', year: '2-digit', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
  .formatToParts(nowArg ? new Date(nowArg) : new Date()).map((p) => [p.type, Number(p.value)]));
const stamp = clock.hour * 100 + clock.minute;
const today = [clock.year, clock.month, clock.day];
const num = (b: number[]) => b[0] * 10000 + b[1] * 100 + b[2];
const next = (b: number[]) => { const d = new Date(Date.UTC(2000 + b[0], b[1] - 1, b[2] + 1)); return [d.getUTCFullYear() - 2000, d.getUTCMonth() + 1, d.getUTCDate()]; };

const current = String(JSON.parse(readFileSync('plugin.json', 'utf8')).version ?? '');
const own = current.match(/^(\d+)\.(\d+)\.(\d+)-alpha\.(\d+)$/); // a non-CalVer version (0.1.0) has no date to respect
const ownBase = own ? [Number(own[1]), Number(own[2]), Number(own[3])] : null;
const base = ownBase && num(ownBase) > num(today) ? ownBase : today;
const prefix = `${base.join('.')}-alpha.`;
const tags = Bun.spawnSync(['git', 'tag', '--list', `v${prefix}*`]).stdout.toString().split('\n').map((t) => t.trim().slice(1 + prefix.length));
const used = [...tags, ownBase && num(ownBase) === num(base) ? own![4] : ''].filter((s) => /^\d+$/.test(s)).map(Number);
const target = `${(stamp > Math.max(-1, ...used) ? base : next(base)).join('.')}-alpha.${stamp}`;

console.log(`Target: v${target}  (was ${current || 'none'})`);
if (check) { console.log('(check mode, nothing written)'); process.exit(0); }
if (Bun.spawnSync(['git', 'rev-parse', '--verify', '--quiet', `refs/tags/v${target}`]).exitCode === 0) fail(`tag v${target} already exists`);

for (const file of ['plugin.json', 'package.json']) {
  if (!existsSync(file)) continue;
  const text = readFileSync(file, 'utf8');
  if (typeof JSON.parse(text).version !== 'string') continue; // a package.json without a version stays without one
  const out = text.replace(/("version"\s*:\s*)"[^"]*"/, (_m, head) => `${head}"${target}"`);
  if (JSON.parse(out).version !== target) fail(`${file}: the first "version" key is not the top-level one; edit it by hand`);
  writeFileSync(file, out);
  console.log(`${file}: ${JSON.parse(text).version} -> ${target}`);
}
console.log(`\nNext:\n  git commit -am "bump: v${target}" && git tag -a v${target} -m v${target} && git push origin HEAD v${target}`);
