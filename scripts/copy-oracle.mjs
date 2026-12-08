#!/usr/bin/env node
import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const destination = path.join(root, 'dist', 'oracle');
mkdirSync(destination, { recursive: true });
copyFileSync(path.join(root, 'tests', 'fixtures', 'reference.json'), path.join(destination, 'reference.json'));
