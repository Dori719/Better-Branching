import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const html = await readFile(new URL('../preview/index.html', import.meta.url), 'utf8');
let fixtureId = 0;

async function fixture(t, { holdRelationships = false, groupId = null } = {}) {
    const dom = new JSDOM(html, { url: 'http://localhost', runScripts: 'outside-only' });
    const { window } = dom;
    const { document } = window;
    window.fetch = () => { throw new Error('Unexpected non-fixture request'); };
    window.eval(document.querySelector('script:not([src])').textContent);
    window.SillyTavern.getContext().groupId = groupId;
    await nextTurn();

    const requests = [];
    const pending = [];
    const fixtureFetch = window.fetch;
    window.fetch = async (url, options) => {
        requests.push({ url, body: JSON.parse(options.body), signal: options.signal });
        if (holdRelationships && url.endsWith('/get')) {
            // Allow a late response even after abort to exercise stale-load protection.
            await new Promise(resolve => pending.push(resolve));
        }
        return fixtureFetch(url, options);
    };
    const release = () => {
        holdRelationships = false;
        pending.splice(0).forEach(resolve => resolve());
    };

    const globals = {
        document, MutationObserver: window.MutationObserver,
        SillyTavern: window.SillyTavern, fetch: (...args) => window.fetch(...args),
    };
    const originals = new Map(Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    Object.assign(globalThis, globals);
    t.after(async () => {
        release();
        await nextTurn();
        window.close();
        for (const [name, descriptor] of originals) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor);
            else delete globalThis[name];
        }
    });
    await import(`../index.js?fixture=${fixtureId++}`);
    await nextTurn();

    const list = document.querySelector('#select_chat_div');
    const input = document.querySelector('#select_chat_search');
    return {
        window, document, list, input, requests, release,
        ids: () => [...list.querySelectorAll('.select_chat_block')].map(row => row.getAttribute('file_name')),
        async search(query) {
            input.value = query;
            await window.nativeList();
            await nextTurn();
        },
    };
}

test('search returns only the matching branch without its parent or newer siblings', async t => {
    const page = await fixture(t);
    assert.equal(page.list.querySelectorAll(':scope > .bb-group').length, 2);
    await page.search('Return');
    assert.deepEqual(page.ids(), ['Return to the inn']);
    assert.equal(page.list.querySelector('.bb-branch-toggle'), null);
    assert.equal(page.list.querySelector('.bb-parent-marker'), null);
});

test('preview search matches native case, whitespace, word order and full-history rules', async t => {
    const page = await fixture(t);
    await page.search('  INN\t RETURN  ');
    assert.deepEqual(page.ids(), ['Return to the inn']);
    await page.search('  LANTERN\t cOpPeR  ');
    assert.deepEqual(page.ids(), ['Follow the stranger']);
    assert.equal(page.list.textContent.includes('copper'), false, 'match is in an earlier message, not the preview');
    await page.search('stranger copper');
    assert.deepEqual(page.ids(), [], 'native search does not combine filename words with message words');
});

test('search preserves native order, row objects, selection, metadata and action listeners', async t => {
    const page = await fixture(t);
    const ids = ['Ask about the letter', 'Take the forest path', 'Return to the inn'];
    const rows = ids.map(id => page.list.querySelector(`.select_chat_block[file_name="${id}"]`).closest('.select_chat_block_wrapper'));
    const selected = rows[1].querySelector('.select_chat_block');
    const action = rows[0].querySelector('.renameChatButton');
    const metadata = rows[0].querySelector('.select_chat_info').textContent;
    let clicks = 0;
    action.addEventListener('click', () => clicks++);
    page.input.value = 'server-side match';
    page.list.replaceChildren(...rows);
    await nextTurn();

    assert.deepEqual(page.ids(), ids);
    assert.deepEqual([...page.list.querySelectorAll('.select_chat_block_wrapper')], rows);
    assert.equal(selected.getAttribute('highlight'), 'true');
    assert.equal(rows[0].querySelector('.select_chat_info').textContent, metadata);
    assert.equal(rows[0].querySelector('.PastChat_cross').getAttribute('file_name'), ids[0]);
    action.click();
    assert.equal(clicks, 1);
    assert.equal(page.list.querySelector('.bb-branches'), null);
});

test('empty results stay empty and clearing restores remembered family expansion', async t => {
    const page = await fixture(t);
    const secondFamily = () => page.list.querySelector(':scope > .bb-group:nth-child(2) > .bb-branch-toggle');
    secondFamily().click();
    assert.equal(secondFamily().getAttribute('aria-expanded'), 'true');
    await page.search('nothing-matches-this');
    assert.deepEqual(page.ids(), []);
    assert.equal(page.list.children.length, 0);
    await page.search('');
    assert.equal(page.ids().length, 8);
    assert.equal(page.list.querySelectorAll(':scope > .bb-group').length, 2);
    assert.equal(secondFamily().getAttribute('aria-expanded'), 'true');
    await page.search(' \t ');
    assert.equal(page.ids().length, 8);
    assert.equal(page.list.querySelectorAll(':scope > .bb-group').length, 2);
});

test('a delayed relationship scan cannot resurrect nonmatches or empty search results', async t => {
    const page = await fixture(t, { holdRelationships: true });
    assert.ok(page.requests.some(request => request.url.endsWith('/get')));
    await page.search('Return');
    assert.deepEqual(page.ids(), ['Return to the inn']);
    await page.search('nothing-matches-this');
    page.release();
    await nextTurn();
    assert.deepEqual(page.ids(), []);
    await page.search('');
    assert.equal(page.ids().length, 8);
    assert.equal(page.list.querySelectorAll(':scope > .bb-group').length, 2);
});

test('background grouping waits for native results before switching into search mode', async t => {
    const page = await fixture(t, { holdRelationships: true });
    page.input.value = 'Return';
    page.release();
    await nextTurn();
    assert.equal(page.ids().length, 8, 'typing alone has not supplied a new native result list');
    assert.equal(page.list.querySelectorAll(':scope > .bb-group').length, 2);
    await page.search('Return');
    assert.deepEqual(page.ids(), ['Return to the inn']);
});

test('preview input debounces typing and restores grouping through the clear input event', async t => {
    const page = await fixture(t);
    const type = value => {
        page.input.value = value;
        page.input.dispatchEvent(new page.window.Event('input', { bubbles: true }));
    };
    type('forest');
    type('Return');
    assert.equal(page.ids().length, 8);
    await delay(350);
    assert.deepEqual(page.ids(), ['Return to the inn']);
    assert.deepEqual(page.requests.filter(request => request.body.query).map(request => request.body.query), ['Return']);
    type('');
    await delay(350);
    assert.equal(page.ids().length, 8);
    assert.equal(page.list.querySelectorAll(':scope > .bb-group').length, 2);
});

test('group chat search uses the same native results and restores its grouped history', async t => {
    const page = await fixture(t, { groupId: 'preview-group' });
    await page.search('copper');
    assert.deepEqual(page.ids(), ['Follow the stranger']);
    const request = page.requests.find(request => request.body.query === 'copper');
    assert.equal(request.body.group_id, 'preview-group');
    assert.equal(request.body.avatar_url, null);
    await page.search('');
    assert.equal(page.ids().length, 8);
    assert.equal(page.list.querySelectorAll(':scope > .bb-group').length, 2);
});
