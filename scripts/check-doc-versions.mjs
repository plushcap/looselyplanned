#!/usr/bin/env node
// Fails when a document states another version than the one in use, or the places that set a
// version disagree. Add a line to IN_USE to have one more checked. No dependencies.
import { readFileSync } from 'node:fs';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const major = (text) => /\d+/.exec(text)?.[0];
const all = (file, pattern) => [...read(file).matchAll(pattern)].map((m) => [file, m[1]]);
const dependency = (pkg, name) => {
  const { dependencies, devDependencies } = JSON.parse(read(`${pkg}/package.json`));
  return [`${pkg}/package.json`, major({ ...dependencies, ...devDependencies }[name] ?? '')];
};

/** The name a document uses, and every place that sets its major version. */
const IN_USE = {
  Node: [
    ['.nvmrc', major(read('.nvmrc'))],
    ...all('Dockerfile', /^FROM (?:--platform=\S+ )?node:(\d+)/gm),
    ...['shared', 'server', 'web'].map((p) => [
      `${p}/package.json`,
      major(JSON.parse(read(`${p}/package.json`)).engines.node),
    ]),
  ],
  PostgreSQL: [
    ...all('docker-compose.yml', /image: postgres:(\d+)/g),
    ...all('Dockerfile', /postgresql(\d+)-client/g),
    ...all('scripts/test-db.sh', /postgres:(\d+)/g),
  ],
  Express: [dependency('server', 'express')],
  React: [dependency('web', 'react'), dependency('web', 'react-dom')],
  Vite: [dependency('web', 'vite')],
};
const DOCS = ['README.md', 'CLAUDE.md', 'SECURITY.md', 'docs/backups.md'];

const problems = [];
let stated = 0;
for (const [name, places] of Object.entries(IN_USE)) {
  const versions = new Set(places.map(([, v]) => v));
  if (versions.size !== 1 || versions.has(undefined)) {
    problems.push(`${name}'s version differs: ${places.map(([file, v]) => `${file} has ${v}`).join(', ')}`);
    continue;
  }
  const [version] = versions;
  for (const doc of DOCS)
    read(doc)
      .split('\n')
      .forEach((line, i) => {
        for (const m of line.matchAll(new RegExp(`\\b${name}(?:\\.js)? (\\d+)`, 'g'))) {
          stated += 1;
          if (m[1] !== version) problems.push(`${doc}:${i + 1} says ${m[0]}, and ${version} is in use`);
        }
      });
}
if (!stated) problems.push('no document states a version: has the wording changed?');
for (const p of problems) console.log(process.env.GITHUB_ACTIONS ? `::error::${p}` : p);
if (problems.length) process.exit(1);
console.log(`The ${stated} versions the documents state are the ones in use.`);
