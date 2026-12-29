import { expect, it } from 'vitest';

it('keeps primitive constants out of workerd entrypoint exports', async () => {
  const entries = import.meta.glob<Record<string, unknown>>('../workers/*.ts');
  expect(entries).toHaveProperty('../workers/virustotal.ts');
  for (const [file, load] of Object.entries(entries)) {
    const exports = await load();
    for (const [name, value] of Object.entries(exports)) {
      expect(value, `${file}#${name}`).not.toBeNull();
      expect(['function', 'object'], `${file}#${name}`).toContain(typeof value);
    }
  }
});
