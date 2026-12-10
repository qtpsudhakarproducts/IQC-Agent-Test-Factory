#!/usr/bin/env node
// Entry point for "npx atf": runs the TypeScript CLI through tsx.
import { register } from 'tsx/esm/api';
register();
await import('../src/cli.ts');
