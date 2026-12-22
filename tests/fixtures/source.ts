/**
 * @fileoverview Runs the server's modules from source in a thread or process of their own, on
 * either runtime. Import it by URL: Node runs these files as they are, and would not find `source.js`.
 * @module tests/fixtures/source
 */

const source = new URL('../../src/', import.meta.url).href;

/** Node runs TypeScript as it is, but knows neither the `@/` alias nor that `.js` names a `.ts` here. */
if (!process.versions.bun) {
  process.getBuiltinModule('node:module').registerHooks({
    resolve(specifier, context, next) {
      if (!/^(?:@\/|\.)/.test(specifier) || !context.parentURL?.startsWith(source)) {
        return next(specifier, context);
      }
      const target = specifier.replace(/^@\//, source).replace(/\.js$/, '.ts');
      return next(new URL(target, context.parentURL).href, context);
    },
  });
}

/** Imports a module of the server, named by its path below `src/`. */
export function importSource<Module>(path: string): Promise<Module> {
  return import(new URL(path, source).href) as Promise<Module>;
}
