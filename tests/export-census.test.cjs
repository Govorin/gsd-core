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
const { extractArtifactsSection } = require('../gsd-core/bin/lib/verify-command-grounding.cjs');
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

  test('CommonJS: exports.x = counts; the keys of a module.exports object are not declarations (WR-05)', () => {
    const text = 'exports.alpha = 1;\nmodule.exports.beta = 2;\n';
    assert.deepEqual(names(exportedSymbols('lib/a.cjs', text)), ['alpha', 'beta']);
    assert.deepEqual(exportedSymbols('lib/b.cjs', 'module.exports = { gamma, delta: 1 };'), []);
    assert.deepEqual(exportedSymbols('src/c.ts', 'const Foo = 1;\nexport = Foo;\n'), []);
  });

  test('WR-07: const enum, export type { } and several declarators in one statement', () => {
    const kinds = (text) => Object.fromEntries(exportedSymbols('src/a.ts', text).map((s) => [s.name, s.kind]));
    assert.deepEqual(kinds('export const enum Side { Buy }\nexport declare const enum Dir { Up }\n'), { Side: 'type', Dir: 'type' });
    assert.deepEqual(kinds('interface Local {}\nexport type { Local };\nexport type { Local as Alias };\n'), { Local: 'type', Alias: 'type' });
    assert.deepEqual(kinds('export let a = 1, b = 2;\nexport const c: Map<string, number> = new Map(), d = [1, 2];\n'), { a: 'value', b: 'value', c: 'value', d: 'value' });
    assert.deepEqual(
      kinds('export const e = {\n  x: 1,\n  y: 2,\n},\n  f = 3;\n'),
      { e: 'value', f: 'value' },
    );
  });

  test('overloads are one name; declare module exports are read; destructuring is a documented boundary', () => {
    const over = 'export function f(a: string): void;\nexport function f(a: number): void;\nexport function f(a: any): void {}\n';
    assert.deepEqual(names(exportedSymbols('src/a.ts', over)), ['f']);
    assert.deepEqual(names(exportedSymbols('src/b.ts', 'declare module "x" {\n  export interface Inner {}\n}\n')), ['Inner']);
    assert.deepEqual(exportedSymbols('src/c.ts', 'export const { a, b } = obj;\n'), []);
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

  test('WR-02: nothing inside mod tests, #[cfg(test)], an impl, a fn body or a private mod is an export; a pub mod is', () => {
    const rust = [
      '#[cfg(test)]',
      'mod tests { pub struct Fixture; pub fn helper() {} }',
      '#[cfg(test)]',
      'pub mod gated { pub struct Gated; }',
      '#[cfg(test)] pub struct OneGated;',
      'mod private { pub struct InPrivate; }',
      'pub mod api { pub struct InApi; pub fn api_fn() {} mod inner { pub struct Deep; } }',
      'pub fn outer() { struct Local; let _ = |x: u32| { x }; }',
      'pub struct After;',
    ].join('\n');
    assert.deepEqual(names(exportedSymbols('crates/a/src/lib.rs', rust)), ['After', 'InApi', 'api_fn', 'outer']);
    assert.deepEqual(exportedSymbols('crates/a/src/lib.rs', 'mod tests { pub struct Fixture; pub fn helper(){} }'), []);
  });

  test('WR-03: a quote char literal, nested comments, raw strings and r#ident do not break the scan', () => {
    const rust = [
      "let c = '\"'; pub struct AfterQuote; let d = \"x\";",
      '/* outer /* inner */ pub struct Hidden; */',
      'pub struct r#type;',
      'const R: &str = r#"pub struct InRaw;"#;',
      "fn lifetimes<'a>(x: &'a str) {}",
      "pub struct AfterLifetime;",
    ].join('\n');
    assert.deepEqual(names(exportedSymbols('crates/a/src/lib.rs', rust)), ['AfterLifetime', 'AfterQuote', 'type']);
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

  test('WR-04: prose does not declare; a reuse line declares nothing and is carried as reuse', () => {
    const declared = declaredArtifacts([
      '- Do NOT redefine `Money`; reuse the existing type',
      '- The Config and Result of the run, as a type of its own',
      '- `Order`',
    ].join('\n'));
    assert.equal(declared.identifiers.has('Money'), false);
    assert.equal(declared.reuse.has('Money'), true);
    for (const word of ['Config', 'Result', 'type', 'Do', 'NOT', 'existing']) assert.equal(declared.identifiers.has(word), false, word);
    assert.equal(declared.identifiers.has('Order'), true);
    const found = undeclaredExports([{ file: 'a.ts', name: 'Money', kind: 'type' }, { file: 'a.ts', name: 'Config', kind: 'type' }], declared);
    assert.deepEqual(found.map((f) => [f.name, f.plannedReuse]), [['Money', true], ['Config', false]]);
  });

  test('a plain bullet declares by its first word, a table by its first column', () => {
    const declared = declaredArtifacts('- OrderBook (class holding the rows)\n| Name | Where |\n|---|---|\n| Quote | src/q.ts |\n');
    assert.equal(declared.identifiers.has('OrderBook'), true);
    assert.equal(declared.identifiers.has('Quote'), true);
    assert.equal(declared.identifiers.has('holding'), false);
    assert.equal(declared.identifiers.has('Where'), false);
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

describe('WR-08: where the Artifacts section ends', () => {
  const plan = [
    '# Plan', '', '## Artifacts this phase produces', '', '- `Inside`', '', '## Next', '', '- `Stray` belongs to the next section', '',
  ].join('\n');

  test('the section stops at the next heading; a name after it is not declared', () => {
    const declared = declaredArtifacts(extractArtifactsSection(plan));
    assert.equal(declared.identifiers.has('Inside'), true);
    assert.equal(declared.identifiers.has('Stray'), false);
  });

  test('the last section runs to the end of the file; no heading is null', () => {
    assert.match(extractArtifactsSection('## Artifacts this phase produces\n- `Tail`\n'), /Tail/);
    assert.equal(extractArtifactsSection('# Plan\n\n## Other\n- `X`\n'), null);
  });
});

describe('WR-A / WR-C: a marker speaks about the name it stands next to', () => {
  const declares = (line, name) => declaredArtifacts(line).identifiers.has(name);
  const reuses = (line, name) => declaredArtifacts(line).reuse.has(name);

  test('a creation with a remark, a "new" type, a table row or a name like Existing still declares', () => {
    assert.equal(declares('- Create `Money` (do not duplicate in billing)', 'Money'), true);
    assert.equal(declares('- `Order` — new type (not exported by the old module)', 'Order'), true);
    assert.equal(declares('| `Quote` | new; does not exist yet |', 'Quote'), true);
    assert.equal(declares('- `Existing` interface', 'Existing'), true);
    for (const line of ['- Create `Money` (do not duplicate in billing)', '- `Existing` interface']) {
      assert.equal(declaredArtifacts(line).reuse.size, 0, line);
    }
  });

  test('a marker before the name still makes it a reuse note, not a declaration', () => {
    const line = 'Do NOT redefine `Money`; reuse the existing type';
    assert.deepEqual([declares(line, 'Money'), reuses(line, 'Money')], [false, true]);
    for (const text of ['- reuse `Money`', '- import `Money` from the core', '- instead of `Money`, keep `Cash`']) {
      assert.equal(declares(text, 'Money'), false, text);
    }
    assert.deepEqual([declares('| `Money` | reuse | core |', 'Money'), reuses('| `Money` | reuse | core |', 'Money')], [false, true]);
  });

  test('Russian plans: reuse and creation are told apart', () => {
    const reuse = [
      '- Не переопределять `Money`, переиспользовать существующий тип',
      '- `Money` уже существует, использовать его',
      '- Не дублировать `Money`',
      '- Использовать `Money`',
      '- Вместо `Money` взять `Cash`',
    ];
    for (const line of reuse) assert.deepEqual([line, declares(line, 'Money'), reuses(line, 'Money')], [line, false, true]);
    const create = [
      '- `Order` — новый тип (не экспортируется старым модулем)',
      '- Order — новый',
      '- **Order** — новый тип',
      'Order | новый | src/o.ts',
      '| Заказ | новый |',
    ];
    for (const line of create) {
      const id = line.includes('Заказ') ? 'Заказ' : 'Order';
      assert.equal(declares(line, id), true, line);
    }
  });
});

describe('IN-A: the declarator scan is linear', () => {
  const { declaratorNames } = require('../gsd-core/bin/lib/export-census.cjs');
  const stepsFor = (code) => {
    const budget = { steps: 100 * code.length };
    declaratorNames(code, budget);
    return 100 * code.length - budget.steps;
  };

  test('thousands of unclosed declarations and a very long multi-line expression stay within a linear step budget', () => {
    const unclosed = 'export const a = (\n'.repeat(20000);
    const long = `export const big = [\n${'  1,\n'.repeat(50000)}];\nexport const after = 1, second = 2;\n`;
    for (const code of [unclosed, long]) assert.ok(stepsFor(code) <= 2 * code.length, `steps ${stepsFor(code)} for ${code.length} chars`);
    assert.deepEqual(declaratorNames(long).sort(), ['after', 'big', 'second']);
  });

  test('an exhausted budget stops the scan and keeps what it found', () => {
    const code = 'export const a = 1, b = 2;\nexport const c = 3, d = 4;\n';
    assert.deepEqual(declaratorNames(code, { steps: 0 }), []);
    assert.deepEqual(declaratorNames(code).sort(), ['a', 'b', 'c', 'd']);
  });
});

describe('WR-1: a reuse marker covers the whole enumeration it opens', () => {
  const run = (line) => declaredArtifacts(line);

  test('English: a colon, a list of nouns, "from …" and a comma list all stay reuse', () => {
    const cases = [
      ['- Reuse: `Money`', ['Money']],
      ['- Reuse existing types `Money` and `Fill`', ['Money', 'Fill']],
      ['- reuse `Cash`, `Money`', ['Cash', 'Money']],
      ['- Reuse from core (no new type): `Money`', ['Money']],
    ];
    for (const [line, names] of cases) {
      const d = run(line);
      for (const n of names) assert.deepEqual([line, n, d.identifiers.has(n), d.reuse.has(n)], [line, n, false, true]);
    }
  });

  test('Russian: переиспользовать, переиспользуем with a list, использовать', () => {
    const cases = [
      ['- Переиспользовать `Money`', ['Money']],
      ['- Переиспользуем `Cash`, `Money` и `Fill`', ['Cash', 'Money', 'Fill']],
      ['- Использовать `Money` из ядра', ['Money']],
    ];
    for (const [line, names] of cases) {
      const d = run(line);
      for (const n of names) assert.deepEqual([line, n, d.identifiers.has(n), d.reuse.has(n)], [line, n, false, true]);
    }
  });

  test('a creation marker or a sentence end closes the run: "Create `Money`; reuse `Cash`"', () => {
    const d = run('- Create `Money`; reuse `Cash`');
    assert.deepEqual([d.identifiers.has('Money'), d.reuse.has('Money'), d.identifiers.has('Cash'), d.reuse.has('Cash')], [true, false, false, true]);
    const e = run('- Reuse `Cash`. Create `Money`');
    assert.deepEqual([e.reuse.has('Cash'), e.identifiers.has('Money')], [true, true]);
    const f = run('- Reuse `Cash` and create `Money`');
    assert.deepEqual([f.reuse.has('Cash'), f.identifiers.has('Money')], [true, true]);
  });

  test('a new export of a name the plan said to reuse carries plannedReuse', () => {
    const declared = run('- Переиспользуем `Cash`, `Money` и `Fill`');
    const found = undeclaredExports([{ file: 'a.ts', name: 'Money', kind: 'type' }], declared);
    assert.deepEqual(found.map((f) => [f.name, f.plannedReuse]), [['Money', true]]);
  });
});

describe('IN-2: the declared-set parse is linear', () => {
  test('a line of 50 000 unclosed parentheses stays within a linear step budget', () => {
    const line = `- \`Money\` ${'('.repeat(50000)}\n- \`Order\`\n`;
    const budget = { steps: 100 * line.length };
    const declared = declaredArtifacts(line, budget);
    const used = 100 * line.length - budget.steps;
    assert.ok(used > 0 && used <= 4 * line.length, `steps ${used} for ${line.length} chars`);
    assert.equal(declared.identifiers.has('Order'), true);
  });
});

describe('IN-A/B/C: where a reuse run ends and how it carries', () => {
  const d = (text) => declaredArtifacts(text);

  test('IN-A: a creation word right after a name declares it, whatever run it stands in', () => {
    for (const line of ['- Reuse `Money`, `Order` (new)', '- Reuse `Money` — `Order` is new', '- Reuse `Money`, `Order` — новый', '- Reuse `Money`, `Order` создаётся']) {
      const x = d(line);
      assert.deepEqual([line, x.reuse.has('Money'), x.identifiers.has('Order'), x.reuse.has('Order')], [line, true, true, false]);
    }
  });

  test('IN-B: "A uses B" and "A использует B" both reuse B and still declare A', () => {
    for (const line of ['- `Order` uses `Money`', '- `Order` imports `Money`', '- `Order` использует `Money`']) {
      const x = d(line);
      assert.deepEqual([line, x.identifiers.has('Order'), x.reuse.has('Money'), x.identifiers.has('Money')], [line, true, true, false]);
    }
  });

  test('IN-C: a list nested under "Reuse:" is reuse; the marker word is no name; a sibling item ends the run', () => {
    const x = d('- Reuse:\n  - `Money`\n  - `Cash`\n- `Order`\n');
    assert.deepEqual([x.reuse.has('Money'), x.reuse.has('Cash'), x.identifiers.has('Money'), x.identifiers.has('Reuse'), x.identifiers.has('Order')], [true, true, false, false, true]);
    const y = d('- reuse `Cash`,\n  `Money`\n- `Order`\n');
    assert.deepEqual([y.reuse.has('Money'), y.identifiers.has('Order')], [true, true]);
    const z = d('- Reuse:\n  - Create `Fill`\n');
    assert.deepEqual([z.identifiers.has('Fill'), z.reuse.has('Fill')], [true, false]);
  });
});
