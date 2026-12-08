// Run with: node --test web/attachments_test.cjs
//
// Exercises the attachment routing of the shipped app.js (paste and page
// drop -> planFiles -> rows, with the replace chip) in a minimal fake DOM
// that carries only the selectors and element surface app.js reads. Layout,
// native clipboard behavior and real uploads remain manual browser checks.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

// --- Minimal selector engine ---------------------------------------------
// Supports the app.js selector shapes: tag, .class, #id, [attr], [attr$="x"],
// joined by descendant (whitespace) combinators.

function matchAttr(el, body) {
    const m = /^([\w-]+)(?:([~^$*|])=["']?(.*?)["']?)?$/.exec(body);
    if (!m) return false;
    const [, name, op, value] = m;
    let actual;
    if (name === 'name') actual = el.name;
    else if (name === 'type') actual = el.type;
    else if (name.startsWith('data-')) actual = el.dataset[name.slice(5)];
    else if (name in el.dataset) actual = el.dataset[name];
    else actual = el.getAttribute(name);
    if (op === undefined) return actual !== '' && actual != null;
    if (op === '$') return typeof actual === 'string' && actual.endsWith(value);
    return actual === value;
}

function matchSel(el, sel) {
    if (sel[0] === '.') return el.classes.has(sel.slice(1));
    if (sel[0] === '[') return matchAttr(el, sel.slice(1, -1));
    if (sel[0] === '#') return el.id === sel.slice(1);
    return el.tag === sel;
}

function select(root, sel) {
    const parts = sel.split(/\s+/);
    const all = [];
    (function walk(node) {
        node.children.forEach(function (child) { all.push(child); walk(child); });
    })(root);
    const found = [];
    for (const el of all) {
        if (!matchSel(el, parts[parts.length - 1])) continue;
        let i = parts.length - 2;
        let ancestor = el.parent;
        while (i >= 0 && ancestor) {
            if (matchSel(ancestor, parts[i])) i--;
            ancestor = ancestor.parent;
        }
        if (i < 0) found.push(el);
    }
    return found;
}

// --- Fake element: just enough for app.js --------------------------------

class El extends EventTarget {
    constructor(tag = 'div') {
        super();
        this.tag = tag;
        this.tagName = tag.toUpperCase();
        this.children = [];
        this.parent = null;
        this.attrs = {};
        this.dataset = {};
        this.classes = new Set();
        this.value = '';
        this.name = '';
        this.id = '';
        this.type = '';
        this.textContent = '';
        this.disabled = false;
    }
    get className() { return [...this.classes].join(' '); }
    set className(v) { this.classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
    get classList() {
        const c = this.classes;
        return {
            add: n => c.add(n),
            remove: n => c.delete(n),
            toggle: (n, force) => (force === undefined ? (c.has(n) ? c.delete(n) : c.add(n)) : (force ? c.add(n) : c.delete(n))),
            contains: n => c.has(n),
        };
    }
    setAttribute(n, v) { this.attrs[n] = String(v); if (n === 'id') this.id = String(v); }
    getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; }
    removeAttribute(n) { delete this.attrs[n]; }
    appendChild(child) { child.parent = this; this.children.push(child); return child; }
    insertBefore(child, ref) {
        child.parent = this;
        const i = ref ? this.children.indexOf(ref) : -1;
        if (i === -1) this.children.push(child);
        else this.children.splice(i, 0, child);
        return child;
    }
    before(node) { if (this.parent) this.parent.insertBefore(node, this); }
    remove() {
        if (!this.parent) return;
        const i = this.parent.children.indexOf(this);
        if (i >= 0) this.parent.children.splice(i, 1);
        this.parent = null;
    }
    querySelectorAll(sel) { return select(this, sel); }
    querySelector(sel) { return select(this, sel)[0] || null; }
    closest(sel) {
        for (let el = this; el; el = el.parent) if (matchSel(el, sel)) return el;
        return null;
    }
    dispatchEvent(event) {
        const ok = super.dispatchEvent(event);
        if (El.documentFire) El.documentFire(event.type, event); // document-level listeners
        return ok;
    }
}

// --- Harness --------------------------------------------------------------

function attachmentHarness() {
    const handlers = {};
    function fire(type, event) {
        for (const handler of handlers[type] || []) handler(event);
    }
    El.documentFire = fire;

    const filesWrap = new El('div');
    filesWrap.id = 'files';
    const form = new El('form');
    form.id = 'gistForm';
    const submit = new El('button');
    submit.type = 'submit';
    const created = [];
    let entrySeq = 0;

    function makeEntry(name = '', content = '') {
        const entry = new El('div');
        entry.classes.add('file-entry');
        const head = new El('div');
        head.classes.add('file-entry-head');
        const nameInput = new El('input');
        nameInput.name = 'file' + entrySeq + '_name';
        nameInput.value = name;
        const editor = new El('div');
        editor.classes.add('editor');
        const ta = new El('textarea');
        ta.name = 'file' + entrySeq + '_content';
        ta.value = content;
        entrySeq++;
        editor.appendChild(ta);
        head.appendChild(nameInput);
        entry.appendChild(head);
        entry.appendChild(editor);
        return entry;
    }
    function chips() {
        return created.filter(el => el.classes.has('replace-chip') && el.parent);
    }
    function entries() { return filesWrap.children; }

    const document = {
        body: new El('body'),
        addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
        createElement(tag) { const el = new El(tag); created.push(el); return el; },
        getElementById(id) {
            if (id === 'files') return filesWrap;
            if (id === 'gistForm') return form;
            return null;
        },
        querySelector(sel) {
            if (sel === '#gistForm [type=submit]') return submit;
            if (sel === '.replace-chip') return chips()[0] || null;
            return null;
        },
        querySelectorAll(sel) {
            if (sel === '#gistForm [name$="_name"]')
                return entries().map(e => e.querySelector('[name$="_name"]')).filter(Boolean);
            if (sel === '.replace-chip') return chips();
            return [];
        },
    };

    const window = {
        gistAddEntry() {
            const entry = makeEntry();
            filesWrap.appendChild(entry);
            return entry;
        },
    };

    vm.runInNewContext(readFileSync(`${__dirname}/assets/app.js`, 'utf8'), {
        document,
        window,
        Event,
        TextEncoder,
        File,
        URLSearchParams,
        navigator: {},
        location: { hash: '' },
        history: { pushState() {}, replaceState() {} },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {},
        setTimeout,
        clearTimeout,
    });

    function entry(name = '', content = '') {
        const e = makeEntry(name, content);
        filesWrap.appendChild(e);
        return e;
    }
    function file(name, content) {
        return new File([content], name, { type: 'text/plain' });
    }
    function paste(files, targetTa) {
        const ta = targetTa || (entries()[0] && entries()[0].querySelector('textarea'));
        const event = {
            type: 'paste',
            target: ta,
            clipboardData: { files },
            preventDefault() {},
        };
        fire('paste', event);
    }
    function drop(files) {
        fire('drop', {
            type: 'drop',
            target: filesWrap,
            dataTransfer: { files },
            preventDefault() {},
        });
    }
    function clickChip(row, action) {
        const chip = row.querySelector('.replace-chip');
        const btn = chip && chip.children.find(b => b.dataset.chip === action);
        if (!btn) throw new Error('no ' + action + ' chip button');
        fire('click', { target: btn });
    }
    const settle = () => new Promise(resolve => setTimeout(resolve, 10));

    return { entry, entries, file, paste, drop, clickChip, settle, chips, save: submit };
}

// --- Tests ----------------------------------------------------------------

test('a multi-file paste matching one row keeps every file in the replace chip', async () => {
    const h = attachmentHarness();
    const row = h.entry('report.txt', 'v1 content');
    h.paste([h.file('report.txt', 'v2 content'), h.file('report.txt', 'v3 content')]);

    assert.equal(h.chips().length, 1, 'one chip for the row, not one per file');
    assert.equal(row._pendingFiles.length, 2, 'both pasted files stay pending');
    assert.equal(row._pendingFiles[0].name, 'report.txt');
    assert.equal(row._pendingFiles[1].name, 'report.txt');
    const chip = row.querySelector('.replace-chip');
    assert.equal(chip.children[0].textContent, 'report.txt + 1 more:');
    assert.equal(h.save.disabled, true, 'saving is blocked while the chip is pending');

    h.clickChip(row, 'replace');
    await h.settle();
    assert.equal(row.querySelector('textarea').value, 'v2 content', 'the row takes the first pasted file');
    assert.equal(h.entries().length, 2, 'the second file becomes a new row');
    assert.equal(h.entries()[1].querySelector('textarea').value, 'v3 content');
    assert.equal(h.chips().length, 0);
    assert.equal(h.save.disabled, false);
});

test('a page drop matching one row keeps every file in the replace chip', async () => {
    const h = attachmentHarness();
    const row = h.entry('report.txt', 'v1 content');
    h.drop([h.file('report.txt', 'v2 content'), h.file('report.txt', 'v3 content')]);

    assert.equal(h.chips().length, 1, 'one chip for the row, not one per file');
    assert.equal(row._pendingFiles.length, 2, 'both dropped files stay pending');

    h.clickChip(row, 'cancel');
    assert.equal(h.chips().length, 0);
    assert.equal(row.querySelector('textarea').value, 'v1 content', 'cancelling keeps the row');
    assert.equal(h.entries().length, 1, 'cancelling adds nothing');
});

test('a mixed multi-file paste chips only the matching row and still adds the rest', async () => {
    const h = attachmentHarness();
    const row = h.entry('a.txt', 'a content');
    h.paste([h.file('a.txt', 'a v2'), h.file('b.txt', 'b content')]);

    assert.equal(h.chips().length, 1);
    assert.equal(row._pendingFiles.length, 1, 'only the same-name file is a question');
    assert.equal(h.entries().length, 2, 'the other file already has its own row');
    await h.settle();
    assert.equal(h.entries()[1].querySelector('textarea').value, 'b content');
    assert.equal(h.entries()[1].querySelector('[name$="_name"]').value, 'b.txt');

    h.clickChip(row, 'cancel');
    assert.equal(h.chips().length, 0);
    assert.equal(h.save.disabled, false);
});

test('a multi-file paste on an empty page fills rows and adds new ones', async () => {
    const h = attachmentHarness();
    h.entry();
    h.paste([h.file('x.txt', 'x content'), h.file('y.txt', 'y content'), h.file('z.txt', 'z content')]);

    assert.equal(h.chips().length, 0, 'no question for empty and new rows');
    await h.settle();
    const rows = h.entries();
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map(r => r.querySelector('textarea').value),
        ['x content', 'y content', 'z content']);
    assert.equal(h.save.disabled, false);
});

test('a single same-name paste arms one chip, as before', async () => {
    const h = attachmentHarness();
    const row = h.entry('a.txt', 'a content');
    h.paste([h.file('a.txt', 'a v2')]);

    assert.equal(h.chips().length, 1);
    assert.equal(row._pendingFiles.length, 1);
    assert.equal(h.save.disabled, true);

    h.clickChip(row, 'add');
    await h.settle();
    assert.equal(h.entries().length, 2);
    assert.equal(row.querySelector('textarea').value, 'a content', 'add as new leaves the row');
    assert.equal(h.entries()[1].querySelector('textarea').value, 'a v2');
});
