// The cases check-issue-refs.mjs must flag and must leave. Run: node --test scripts/check-issue-refs.test.mjs
// (CI runs it before the check itself, repository-checks.yml). No dependencies.
//
// The check reads this file too, so a reference here is written apart: H is the `#`, D the
// hyphen before a code's number, and a link is split before its host, so the file carries none
// itself.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CODE_FAMILIES, findReferences, isBinary, isScanned } from './check-issue-refs.mjs';

const H = '#';
const D = '-';
const GITHUB = 'github' + '.com';
const ISSUES = 'issues' + '/';
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'check-issue-refs.mjs');
const flagged = (text) => findReferences(text).map((r) => r.text);

describe('check-issue-refs: what is a reference', () => {
  const REFERENCES = [
    // [text, what it flags]
    [`// Money math is integer cents (${H}312)`, [`${H}312`]],
    [`${H}123 item 4`, [`${H}123`]],
    [`as ${H}123's review found`, [`${H}123`]],
    [`fixed in issue ${H}123 and PR ${H}124.`, [`${H}123`, `${H}124`]],
    [`bundle 4 (${H}321)`, [`${H}321`]],
    [`the upgrade in ${H}341/${H}342`, [`${H}341`, `${H}342`]],
    [`(${H}370, ${H}371)`, [`${H}370`, `${H}371`]],
    [`${H}351 at the start of a line`, [`${H}351`]],
    [`# Fails when (${H}351) in a shell or YAML comment`, [`${H}351`]],
    [`**${H}123**`, [`${H}123`]],
    [`describe('${H}356 drop of the retired schema', () => {`, [`${H}356`]],
    [`RAISE EXCEPTION '${H}335: expected 0'`, [`${H}335`]],
    [`expect(msg).toMatch(/levels 0 to 5 \\(${H}357\\)/)`, [`${H}357`]],
    // In quotes, but not a grey: a number, or a colour that isn't one digit three times.
    [`cases under "${H}338" are the gaps`, [`${H}338`]],
    [`'${H}123'`, [`${H}123`]],
    [`['${H}12', '${H}12345']`, [`${H}12`, `${H}12345`]],
    [`'${H}0000'`, [`${H}0000`]],
    // A grey's digits after a quote, but not a quoted grey: the quote doesn't close on it.
    [`it('${H}444 keeps the lock', () => {`, [`${H}444`]],
    [`"${H}333'`, [`${H}333`]],
    // A grey's digits, but not in quotes.
    [`(${H}555)`, [`${H}555`]],
    [`color: ${H}333;`, [`${H}333`]],
    // Two digits and five: the oldest issues, and the newest this check allows for.
    [`(${H}64)`, [`${H}64`]],
    [`(${H}99999)`, [`${H}99999`]],
    // React's error codes are "error" and the number, lower case, with one space.
    [`Error ${H}185`, [`${H}185`]],
    [`an error, ${H}185`, [`${H}185`]],
    [`fails with error ${H}312`, [`${H}312`]],
    [`see [the issue](${H}312)`, [`${H}312`]],
    [`fixed in (${H}7)`, [`(${H}7`]],
    [`issue ${H}7 and PR ${H}5, pull request ${H}9`, [`issue ${H}7`, `PR ${H}5`, `pull request ${H}9`]],
    [`Issues ${H}4`, [`Issues ${H}4`]],
    [`see ../../${ISSUES}12`, [`../../${ISSUES}12`]],
    [`${GITHUB}/plushcap/looselyplanned/discussions/12`, [`${GITHUB}/plushcap/looselyplanned/discussions/12`]],
    [`${GITHUB}/plushcap/looselyplanned/pulls/12`, [`${GITHUB}/plushcap/looselyplanned/pulls/12`]],
    [`${GITHUB}/plushcap/looselyplanned/commit/abc123f`, [`${GITHUB}/plushcap/looselyplanned/commit/abc123f`]],
    [`api.${GITHUB}/repos/plushcap/looselyplanned/issues/12`, [`${GITHUB}/repos/plushcap/looselyplanned/issues/12`]],
    [`terror ${H}185`, [`${H}185`]],
    // Another repository's form, and links.
    [`see plushcap/looselyplanned${H}123`, [`looselyplanned${H}123`]],
    [`https://${GITHUB}/plushcap/looselyplanned/issues/123`, [`${GITHUB}/plushcap/looselyplanned/issues/123`]],
    [
      `<https://${GITHUB}/someone-else/looselyplanned/pull/45/files>`,
      [`${GITHUB}/someone-else/looselyplanned/pull/45`],
    ],
    [
      `[${H}123](https://${GITHUB}/plushcap/looselyplanned/issues/123)`,
      [`${H}123`, `${GITHUB}/plushcap/looselyplanned/issues/123`],
    ],
  ];
  for (const [text, expected] of REFERENCES) {
    it(`flags ${JSON.stringify(text)}`, () => assert.deepEqual(flagged(text), expected));
  }

  const NOT_REFERENCES = [
    // Colours: a grey in quotes, six or eight digits, hex letters.
    `probe.fillStyle = '#000';`,
    `<path fill="#999" />`,
    "theme === 'dark' ? `#000` : '#fff'",
    `{ text: { fill: '#333' } }`,
    `--gray-a1: #00000000;`,
    `background-color: #111827;`,
    `2025-06-30,cart,#336699,active`,
    `color: '#123456'`,
    `#1a2b3c and #fff`,
    // HTML entities, URL fragments, anchors.
    `it&#39;s &#123;`,
    `ARCHITECTURE.md#36-budget-periods`,
    `https://example.com/page#123`,
    `see [the model](#8-shared-household-model) and [periods](#36-budget-periods)`,
    `file.ts#L42 and #section`,
    // Shebangs, headings, shell, Postgres, printf, regexes.
    `#!/usr/bin/env node`,
    `## 3.6 Budget periods`,
    `# Title`,
    `[ $# -eq 0 ] && echo "\${#arr[@]}"`,
    `data #>> '{a,b}', data #- '{a}'`,
    `printf '%#x %#08x'`,
    `/#\\d+/ and [#0-9] and [^#0-9]`,
    // A position in a list, or a numbered thing: one digit.
    `finding #3, step #2`,
    `**Organization #1** and **Tenant #1** (in Org #1)`,
    `the #1 recurring bug`,
    // React's error codes.
    `an effect that sets state from it loops (React error #185).`,
    `until React gives up (React error #185, "Maximum update depth exceeded")`,
    // An identifier, a word run on.
    `C#7, #123abc, #12_x`,
    // The name as a word, and a link that isn't an issue's or a pull request's.
    `looselyplanned #1 and looselyplanned#x`,
    `https://${GITHUB}/plushcap/looselyplanned/issues and /releases/tag/v3.0.0`,
  ];
  for (const text of NOT_REFERENCES) {
    it(`leaves ${JSON.stringify(text)}`, () => assert.deepEqual(flagged(text), []));
  }

  it('gives each reference its line and column', () => {
    assert.deepEqual(findReferences(`one\ntwo (${H}12) and ${H}34\r\nthree ${H}56`), [
      { line: 2, column: 6, text: `${H}12` },
      { line: 2, column: 15, text: `${H}34` },
      { line: 3, column: 7, text: `${H}56` },
    ]);
  });
});

describe('check-issue-refs: what is a requirement code', () => {
  it('reads each family with a number after it, and never its name alone', () => {
    for (const family of CODE_FAMILIES) {
      assert.deepEqual(flagged(`// lists never show more (${family}${D}12): so`), [`${family}${D}12`], family);
      assert.deepEqual(flagged(`${family}${D}based, (${family})`), [], family);
    }
  });
  const NOT_CODES = [
    `UTF-8, SHA-256, AES-256-GCM, ISO-8601, ML-DSA-65, ML-KEM-768, P-256, CVE-2025-8714`,
    `TXN-42, X-DOC-1, MYDOC-1, DOC-15a, doc-15`,
    `'DOC-' + '1'`,
  ];
  for (const text of NOT_CODES) {
    it(`leaves ${JSON.stringify(text)}`, () => assert.deepEqual(flagged(text), []));
  }
});

describe('check-issue-refs: the files it reads', () => {
  it('skips every package-lock.json, and nothing else', () => {
    for (const file of ['package-lock.json', 'frontend/static-server/package-lock.json']) {
      assert.equal(isScanned(file), false, file);
    }
    for (const file of [
      'CHANGELOG.md',
      'docs/history/2026-bundles.md',
      'README.md',
      'package.json',
      'package-lock.json.bak',
      'scripts/check-issue-refs.mjs',
    ]) {
      assert.equal(isScanned(file), true, file);
    }
  });

  it('takes a NUL in the first 8000 bytes for binary', () => {
    assert.equal(isBinary(Buffer.from(`PNG\0 ${H}123`)), true);
    assert.equal(isBinary(Buffer.from(`text ${H}123`)), false);
    assert.equal(isBinary(Buffer.concat([Buffer.alloc(8000, 'a'), Buffer.from('\0')])), false);
  });
});

describe('check-issue-refs: run on a checkout', () => {
  let repo;
  // A git of its own: no user or system settings reach it.
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: tmpdir(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const write = (file, text) => {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  };
  const git = (...args) => {
    const run = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  };
  const check = () => spawnSync(process.execPath, [SCRIPT, repo], { env, encoding: 'utf8' });

  before(() => {
    repo = mkdtempSync(join(tmpdir(), 'issue-refs-'));
    git('init', '-q');
    write('README.md', `# Loosely Planned\n\nA colour '#000', a list's finding #3.\n`);
    write('src/a.ts', `const x = 1;\n// cents (${H}312)\n`);
    write('src/b.ts', `// The settings registry (UI${D}20)\nconst utf = 'UTF-8';\n`);
    write('package-lock.json', `{ "x": "${H}123" }\n`);
    write('sub/package-lock.json', `{ "x": "${H}123" }\n`);
    write('logo.png', `PNG\0 ${H}123\n`);
    git('add', '.');
    write('untracked.md', `(${H}700)\n`);
  });

  after(() => rmSync(repo, { recursive: true, force: true }));

  it('fails on the tracked text files, naming the file and line', () => {
    const run = check();
    assert.equal(run.status, 1, run.stdout + run.stderr);
    const lines = run.stdout.split('\n').filter((l) => l.includes(': cites '));
    assert.deepEqual(
      lines.map((l) => l.replace(/^::error [^:]*::/, '')),
      [`src/a.ts:2:11: cites ${H}312`, `src/b.ts:1:27: cites UI${D}20`],
    );
    assert.match(run.stdout, /2 issue or pull request number\(s\) or requirement code\(s\) in 2 file\(s\)/);
  });

  it('passes once the reference and the code are gone', () => {
    write('src/a.ts', `const x = 1;\n// Money math is integer cents\n`);
    write('src/b.ts', `// The settings registry\nconst utf = 'UTF-8';\n`);
    const run = check();
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /No issue or pull request numbers or requirement codes in the 3 tracked files read/);
  });

  it('refuses a directory that is not a checkout', () => {
    const empty = mkdtempSync(join(tmpdir(), 'issue-refs-none-'));
    try {
      const run = spawnSync(process.execPath, [SCRIPT, empty], {
        env: { ...env, GIT_CEILING_DIRECTORIES: tmpdir() },
        encoding: 'utf8',
      });
      assert.equal(run.status, 2, run.stdout + run.stderr);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
