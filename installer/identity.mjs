// @ts-check
import { readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { readPackageFile } from '../src/store.mjs';
import { hash, check } from '../src/value.mjs';
import { config } from '../src/core.mjs';

// Portable across a checkout and its normal package installation. The package
// allowlist excludes lockfiles. Declared dependencies are covered
// by package.json; lockfile and archive hashes remain separate bench dimensions.
/** @param {string} source */
export function productBuildHash(source) {
  /** @type {[string, string][]} */
  const entries = [];
  /**
   * @param {string} path
   * @param {string} name
   */
  function walk(path, name) {
    // The installed package's own files: a package manager may hard-link them (pnpm on Linux); symbolic links are refused.
    const stat = lstatSync(path);
    check(!stat.isSymbolicLink(), 'path', `The product build contains a link (${path}).`);
    if (stat.isDirectory()) for (const child of readdirSync(path).sort()) walk(join(path, child), `${name}/${child}`);
    else {
      check(stat.isFile(), 'build', 'The product build contains a special file.');
      const raw = readPackageFile(path);
      // pnpm pack reformats/reorders package.json and removes packageManager.
      // Compare its remaining semantic contents, not publication whitespace.
      /** @type {string | Record<string, unknown>} */
      let content = raw;
      if (name === 'package.json') {
        content = /** @type {Record<string, unknown>} */ (JSON.parse(raw));
        delete content.packageManager;
      }
      entries.push([name, hash(content)]);
    }
    check(entries.length <= 10000, 'build', 'The product build exceeds its supported file count.');
  }
  for (const name of ['src', 'integrations', 'installer', 'bin', 'skills', 'bench', 'package.json']) walk(join(source, name), name);
  return hash(entries);
}
/** @param {{host: string, scope: string, activation: string, mcp?: boolean, runtimeConfig?: object, priceAs?: string, pricingMap?: object}} options */
export function productConfigHash(options) {
  return hash({
    host: options.host,
    scope: options.scope,
    activation: options.activation,
    ...(options.mcp ? { mcp: true } : {}),
    priceAs: options.priceAs,
    pricingMap: options.pricingMap,
    runtime: config(options.runtimeConfig)
  });
}
