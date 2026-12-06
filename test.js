const assert = require('node:assert');
const tree = require('./tree');

const p = id => ({ pane: id });
let root = p('a');
root = tree.replace(root, 'a', n => ({ dir: 'row', ratio: 0.5, a: n, b: p('b') }));
root = tree.replace(root, 'b', n => ({ dir: 'col', ratio: 0.5, a: n, b: p('c') }));
assert.deepStrictEqual(tree.ids(root), ['a', 'b', 'c']);
assert.strictEqual(tree.find(root, 'c').pane, 'c');
assert.strictEqual(tree.first(root).pane, 'a');

// move: a | (b / c)  ->  swap a,c  ->  c | (b / a)
let m = tree.move(root, 'a', 'c', 'center');
assert.deepStrictEqual(tree.ids(m), ['c', 'b', 'a']);
// move c to the left of a: (b / (c | a))
m = tree.move(m, 'c', 'a', 'left');
assert.deepStrictEqual(tree.ids(m), ['b', 'c', 'a']);
assert.strictEqual(m.dir, 'col');
assert.strictEqual(m.b.dir, 'row');
// move b below a: c | (a / b)
m = tree.move(m, 'b', 'a', 'bottom');
assert.deepStrictEqual(tree.ids(m), ['c', 'a', 'b']);
assert.strictEqual(m.b.dir, 'col');
assert.strictEqual(tree.move(m, 'a', 'a', 'left'), m); // onto itself: no-op
assert.deepStrictEqual(tree.ids(root), ['a', 'b', 'c']); // original untouched

root = tree.remove(root, 'b'); // col split collapses into its sibling
assert.deepStrictEqual(tree.ids(root), ['a', 'c']);
assert.strictEqual(root.b.pane, 'c');
root = tree.remove(root, 'a');
assert.deepStrictEqual(root, p('c'));
assert.strictEqual(tree.remove(root, 'c'), null);
console.log('ok');
