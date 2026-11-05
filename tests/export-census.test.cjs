'use strict';

/**
 * Export census (src/export-census.cts) — the exports a change adds and the names a plan's
 * `## Artifacts this phase produces` section never declared. Pure: strings in, lists out.
 *
 * The cases are the ones that decide whether the metric is noise: a re-export is not a new type,
 * a rename is, a test file and a declaration file never count, an unread language is "not read"
 * rather than "clean", and the same name added in two files is the copy signature.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const {
  exportLangOf,
  isCensusPath,
  exportedSymbols,
  addedExports,
  declaredArtifacts,
  undeclaredExports,
} = require('../gsd-core/bin/lib/export-census.cjs');

const names = (list) => list.map((s) => s.name).sort();

describe('which files the census reads', () => {
  test('TS, JS and Rust sources are read; other languages are not', () => {
    assert.equal(exportLangOf('src/a.ts'), 'ts');
    assert.equal(exportLangOf('src/a.tsx'), 'ts');
    assert.equal(exportLangOf('lib/a.cjs'), 'ts');
    assert.equal(exportLangOf('crates/core/src/lib.rs'), 'rust');
    assert.equal(exportLangOf('app/main.py'), null);
    assert.equal(exportLangOf('README.md'), null);
  });

  test('tests, fixtures, declaration files and build output are not census material', () => {
    for (const file of [
      'src/a.spec.ts', 'src/a.test.tsx', 'src/__tests__/a.ts', 'tests/helpers/a.cjs', 'libs/x/tests/a.ts',
      'src/types.d.ts', 'src/types.d.mts', 'dist/a.js', 'node_modules/p/a.js', 'target/debug/a.rs',
      'src/a_test.rs', 'src/test_a.rs', 'tests/it.rs', '.planning/phases/x/a.ts', 'e2e/a.ts',
    ]) {
      assert.equal(isCensusPath(file), false, file);
    }
    for (const file of ['src/a.ts', 'src/spec.ts', 'src/tests.ts', 'libs/ports/src/index.ts', 'crates/a/src/lib.rs']) {
      assert.equal(isCensusPath(file), true, file);
    }
  });

  test('a backslash path is judged like a slash path', () => {
    assert.equal(isCensusPath('src\\__tests__\\a.ts'), false);
    assert.equal(isCensusPath('src\\a.ts'), true);
  });
});

describe('TS and JS exports', () => {
  test('declarations of every kind are exported names, with types told from values', () => {
    const text = [
      'export interface Order { id: string }',
      'export type OrderId = string;',
      'export enum Side { Buy }',
      'export class Book {}',
      'export abstract class Base {}',
      'export const MAX = 3;',
      'export function place() {}',
      'export async function placeAsync() {}',
    ].join('\n');
    const symbols = exportedSymbols('src/a.ts', text);
    assert.deepEqual(names(symbols), ['Base', 'Book', 'MAX', 'Order', 'OrderId', 'Side', 'place', 'placeAsync']);
    const kind = Object.fromEntries(symbols.map((s) => [s.name, s.kind]));
    assert.deepEqual(
      [kind.Order, kind.OrderId, kind.Side, kind.Book, kind.Base, kind.MAX, kind.place],
      ['type', 'type', 'type', 'type', 'type', 'value', 'value'],
    );
  });

  test('a re-export names a type that exists: `export { X } from` and `export * from` add nothing', () => {
    const text = [
      "export { Order } from './order';",
      "export type { OrderId } from './order';",
      "export * from './all';",
      "export * as ns from './ns';",
      'export {',
      '  Multi,',
      "} from './multi';",
    ].join('\n');
    assert.deepEqual(exportedSymbols('src/index.ts', text), []);
  });

  test('a local `export { a as b }` list exports the alias, and `export default` has no name to declare', () => {
    const text = 'const a = 1;\nexport { a as renamed };\nexport default function () {}\n';
    assert.deepEqual(names(exportedSymbols('src/a.ts', text)), ['renamed']);
  });

  test('exports inside comments and strings are not exports', () => {
    const text = [
      '// export interface Commented {}',
      '/* export class Block {} */',
      'const s = "export type InString = 1";',
      'const t = `export const InTemplate = 1`;',
    ].join('\n');
    assert.deepEqual(exportedSymbols('src/a.ts', text), []);
  });

  test('CommonJS exports count: exports.x = and an object module.exports', () => {
    const text = 'exports.alpha = 1;\nmodule.exports.beta = 2;\n';
    assert.deepEqual(names(exportedSymbols('lib/a.cjs', text)), ['alpha', 'beta']);
    assert.deepEqual(names(exportedSymbols('lib/b.cjs', 'module.exports = { gamma, delta: 1 };')), ['delta', 'gamma']);
  });
});

describe('Rust exports', () => {
  const text = [
    'pub struct Order { pub id: u64 }',
    'pub enum Side { Buy, Sell }',
    'pub trait Venue { fn name(&self) -> String; }',
    'pub type OrderId = u64;',
    'pub union Bits { a: u32 }',
    'pub fn place() {}',
    'pub async fn place_async() {}',
    'pub const fn zero() -> u32 { 0 }',
    'pub(crate) struct Hidden;',
    'struct Private;',
    'fn private_fn() {}',
    'impl Order {',
    '    pub fn new() -> Self { todo!() }',
    '}',
    'pub use other::Reexported;',
    '// pub struct InComment;',
    'const S: &str = "pub struct InString;";',
  ].join('\n');

  test('pub struct, enum, trait, union, type and a top-level pub fn are exports', () => {
    const symbols = exportedSymbols('crates/a/src/lib.rs', text);
    assert.deepEqual(names(symbols), ['Bits', 'Order', 'OrderId', 'Side', 'Venue', 'place', 'place_async', 'zero']);
    const kind = Object.fromEntries(symbols.map((s) => [s.name, s.kind]));
    assert.deepEqual([kind.Order, kind.Venue, kind.OrderId, kind.place], ['type', 'type', 'type', 'value']);
  });

  test('pub(crate), private items, an impl method, a `pub use` and commented or quoted items are not exports', () => {
    const found = names(exportedSymbols('crates/a/src/lib.rs', text));
    for (const absent of ['Hidden', 'Private', 'private_fn', 'new', 'Reexported', 'InComment', 'InString']) {
      assert.equal(found.includes(absent), false, absent);
    }
  });
});

describe('what a change added', () => {
  test('a new file adds every export; an unchanged export is not new', () => {
    const tip = 'export interface A {}\nexport interface B {}\n';
    assert.deepEqual(names(addedExports('src/a.ts', null, tip)), ['A', 'B']);
    assert.deepEqual(names(addedExports('src/a.ts', 'export interface A {}\n', tip)), ['B']);
  });

  test('an export that only moved within the file is not new', () => {
    const base = 'export interface A {}\nexport interface B {}\n';
    const tip = 'export interface B {}\nexport interface A {}\n';
    assert.deepEqual(addedExports('src/a.ts', base, tip), []);
  });

  test('a renamed export is a new name', () => {
    const added = addedExports('src/a.ts', 'export interface Order {}\n', 'export interface Trade {}\n');
    assert.deepEqual(added.map((a) => [a.file, a.name]), [['src/a.ts', 'Trade']]);
  });

  test('an export that became a re-export adds nothing; one that left the file adds nothing', () => {
    assert.deepEqual(addedExports('src/a.ts', null, "export { Order } from './order';\n"), []);
    assert.deepEqual(addedExports('src/a.ts', 'export interface A {}\n', ''), []);
  });

  test('a test file, a declaration file and an unread language add nothing', () => {
    const tip = 'export interface A {}\n';
    assert.deepEqual(addedExports('src/a.spec.ts', null, tip), []);
    assert.deepEqual(addedExports('src/a.d.ts', null, tip), []);
    assert.deepEqual(addedExports('app/a.py', null, 'class A: pass\n'), []);
  });

  test('Rust: a new pub struct is added, an existing one is not', () => {
    const added = addedExports('crates/a/src/lib.rs', 'pub struct Order;\n', 'pub struct Order;\npub struct Fill;\n');
    assert.deepEqual(added.map((a) => a.name), ['Fill']);
  });
});

describe('the declared set', () => {
  const section = [
    '',
    '- `OrderBook` in `libs/book/src/order-book.ts` (new)',
    '  - `OrderBook.place` method',
    '- file `crates/core/src/fill.rs` and `Fill`',
    '| Symbol | Where |',
    '| `Quote` | src/quote.ts |',
    '',
  ].join('\n');

  test('names and paths come from bullets, nested bullets and tables alike', () => {
    const declared = declaredArtifacts(section);
    for (const id of ['OrderBook', 'place', 'Fill', 'Quote']) assert.equal(declared.identifiers.has(id), true, id);
    for (const p of ['libs/book/src/order-book.ts', 'crates/core/src/fill.rs', 'src/quote.ts']) {
      assert.equal(declared.paths.includes(p), true, p);
    }
  });

  test('an empty section declares nothing', () => {
    const declared = declaredArtifacts('\n');
    assert.equal(declared.identifiers.size, 0);
    assert.deepEqual(declared.paths, []);
  });

  test('a declared name is not reported; an undeclared one is, whatever file it is in', () => {
    const declared = declaredArtifacts(section);
    const added = [
      { file: 'libs/book/src/order-book.ts', name: 'OrderBook', kind: 'type' },
      { file: 'libs/book/src/order-book.ts', name: 'BookRow', kind: 'type' },
    ];
    const found = undeclaredExports(added, declared);
    assert.deepEqual(found.map((f) => f.name), ['BookRow']);
    // The file is declared as a new file, the name is not: both facts are carried.
    assert.equal(found[0].fileDeclared, true);
  });

  test('a path declaration is exact on a path boundary, not a substring', () => {
    const declared = declaredArtifacts('- `src/quote.ts`\n');
    const found = undeclaredExports(
      [{ file: 'src/quote.ts', name: 'A', kind: 'type' }, { file: 'src/subquote.ts', name: 'B', kind: 'type' }, { file: 'pkg/src/quote.ts', name: 'C', kind: 'type' }],
      declared,
    );
    assert.deepEqual(found.map((f) => [f.name, f.fileDeclared]), [['A', true], ['B', false], ['C', true]]);
  });

  test('the same name added in two files names the other file (the copy signature)', () => {
    const found = undeclaredExports(
      [{ file: 'a/x.ts', name: 'Money', kind: 'type' }, { file: 'b/y.ts', name: 'Money', kind: 'type' }, { file: 'c/z.ts', name: 'Solo', kind: 'type' }],
      declaredArtifacts(''),
    );
    assert.deepEqual(found.map((f) => [f.file, f.duplicateIn]), [['a/x.ts', ['b/y.ts']], ['b/y.ts', ['a/x.ts']], ['c/z.ts', []]]);
  });
});
