import { defineConfig } from 'vitest/config';
// Mutation testing runs the unit tests only: the browser crawl is too slow to repeat for every mutant.
export default defineConfig({ test: { include: ['tests/unit/**/*.test.ts'], environment: 'node' } });
