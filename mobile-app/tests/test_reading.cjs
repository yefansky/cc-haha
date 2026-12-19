const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { JSDOM } = require('../../desktop/node_modules/jsdom');
const assets = path.join(__dirname, '../app/src/main/assets');
const dom = new JSDOM(fs.readFileSync(path.join(assets, 'reading.html'), 'utf8'), { runScripts: 'outside-only', url: 'https://cached.invalid/' });
const events = [];
dom.window.ccHahaOffline = { postMessage: value => events.push(JSON.parse(value)) };
dom.window.eval(fs.readFileSync(path.join(assets, 'reading.js'), 'utf8') + ';window.showReading=showReading;');
const page = {
  generation: 1, title: '标题', machine: '电脑', position: { key: 'a', fraction: 0, progress: 0 },
  content: { view: { html: '<main id="content-area"><div data-reading-scroll><article data-key="a">当前画面</article></div></main>', css: 'main{}', scrollTop: 0 },
    rows: [{ key: 'a', text: '当前画面', files: [] }, { key: 'b', text: '此前的文字 [报告](/report.md)', files: [] }, { key: 'thought', text: '离线思考内容', files: [], disclosure: '思考过程' }] },
  previews: [{ path: '/report.md' }], artifactOpen: true,
};
const doc = dom.window.document;
dom.window.showReading(JSON.stringify(page));
assert.equal(doc.querySelector('#root').hidden, false);
assert.equal(doc.querySelector('#artifact').hidden, true);
doc.querySelector('#reading-mode').click();
assert.equal(doc.querySelector('#root').hidden, true);
assert.match(doc.querySelector('#legacy-messages').textContent, /此前的文字/);
const details = doc.querySelector('#legacy-messages details');
assert.equal(details.open, false);
details.querySelector('summary').click();
assert.equal(details.open, true);
assert.match(details.textContent, /离线思考内容/);
doc.querySelector('#legacy-messages button').click();
assert(events.some(event => event.type === 'artifact-open' && event.path === '/report.md'));
doc.querySelector('#reading-mode').click();
assert.equal(doc.querySelector('#root').hidden, false);
assert.equal(doc.querySelector('#legacy-messages').hidden, true);
dom.window.showReading(JSON.stringify({ ...page, content: { rows: page.content.rows } }));
assert.equal(doc.querySelector('#legacy-messages').hidden, false);
assert.match(doc.querySelector('#legacy-messages').textContent, /此前的文字/);
console.log('Cached visual/text switching, links and legacy auto-open passed');
