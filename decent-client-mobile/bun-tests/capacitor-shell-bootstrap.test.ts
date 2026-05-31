import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const packageJsonPath = path.resolve(import.meta.dir, '..', 'package.json');
const mainEntryPath = path.resolve(import.meta.dir, '..', 'src', 'main.ts');

type MobilePackageJson = {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
};

describe('Capacitor shell bootstrap contract', () => {
  test('exposes a top-level ios script for the simulator shell workflow', () => {
    const raw = readFileSync(packageJsonPath, 'utf8');
    const pkg = JSON.parse(raw) as MobilePackageJson;

    expect(pkg.scripts?.ios).toBeString();
    expect(pkg.scripts?.ios?.length).toBeGreaterThan(0);
  });

  test('mobile entrypoint imports shared decent-client-core bootstrap logic', () => {
    const mainSource = readFileSync(mainEntryPath, 'utf8');
    expect(mainSource).toContain("from 'decent-client-core'");
  });
});
