// Split tree: a node is either {pane, shell, cwd} or {dir: 'row'|'col', ratio, a, b}.
const tree = {
  ids: (n, out = []) => (n.pane ? out.push(n.pane) : (tree.ids(n.a, out), tree.ids(n.b, out)), out),
  first: n => (n.pane ? n : tree.first(n.a)),
  find: (n, id) => (n.pane ? (n.pane === id ? n : null) : tree.find(n.a, id) || tree.find(n.b, id)),
  map: (n, fn) => (n.pane ? fn(n) : { ...n, a: tree.map(n.a, fn), b: tree.map(n.b, fn) }),
  replace: (n, id, fn) => tree.map(n, x => (x.pane === id ? fn(x) : x)),
  // Move pane src next to pane dst; side: left|right|top|bottom, or center = swap the two.
  move: (root, src, dst, side) => {
    const s = tree.find(root, src), d = tree.find(root, dst);
    if (!s || !d || s === d) return root;
    if (side === 'center') return tree.map(root, n => (n === s ? d : n === d ? s : n));
    const dir = side === 'left' || side === 'right' ? 'row' : 'col';
    const first = side === 'left' || side === 'top';
    return tree.replace(tree.remove(root, src), dst, n => ({ dir, ratio: 0.5, a: first ? s : n, b: first ? n : s }));
  },
  remove: (n, id) => {
    if (n.pane) return n.pane === id ? null : n;
    const a = tree.remove(n.a, id), b = tree.remove(n.b, id);
    return a && b ? { ...n, a, b } : a || b;
  },
};
if (typeof module === 'object') module.exports = tree;
