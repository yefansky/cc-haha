
'use strict';
const chat = document.getElementById('chat');
const scroller = document.getElementById('chat-scroll');
const transcript = document.getElementById('messages');
const artifactPage = document.getElementById('artifact');
const artifactScroller = document.getElementById('artifact-scroll');
const artifactBody = document.getElementById('artifact-body');
const lastArtifact = document.getElementById('last-artifact');
let generation;
let initialPosition;
let initialVisualPosition;
let previousPosition;
let scrollTimer;
let artifactTimer;
let lastMotion = 0;
let touching = false;
let rows = [];
let artifact;

function send(type, value) {
  window.ccHahaOffline?.postMessage(JSON.stringify({ type, generation, ...value }));
}

function normalizedPath(path) {
  try { return decodeURIComponent(path).replaceAll('\\', '/').replace(/[?#].*$/, ''); }
  catch { return path; }
}

function link(label, target) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.addEventListener('click', () => {
    const destination = normalizedPath(target).replace(/^\.\//, '');
    const cached = artifact ? normalizedPath(artifact.path) : '';
    if (cached && destination && (cached === destination || cached.endsWith('/' + destination))) {
      openArtifact();
    } else {
      send('link');
    }
  });
  return button;
}

function appendText(container, text) {
  const links = /\[([^\]\n]+)\]\(([^\s)]+)\)|(?:https?:\/\/|file:\/\/\/)[^\s<>\x60]+/g;
  let start = 0;
  for (const match of text.matchAll(links)) {
    container.append(text.slice(start, match.index), link(match[1] || match[0], match[2] || match[0]));
    start = match.index + match[0].length;
  }
  container.append(text.slice(start));
}

function showReading(serialized) {
  const page = JSON.parse(serialized);
  generation = page.generation;
  clearTimeout(scrollTimer);
  clearTimeout(artifactTimer);
  lastMotion = 0;
  touching = false;
  artifact = page.artifact;
  artifactPage.hidden = true;
  chat.hidden = false;
  lastArtifact.hidden = !artifact;
  lastArtifact.textContent = !artifact?.content ? '上次产物' : '查看上次产物';
  document.getElementById('title').textContent = page.title;
  document.getElementById('machine').textContent = page.machine;
  document.getElementById('note').hidden = !page.content.clipped;
  rows = [];
  const fragment = document.createDocumentFragment();
  for (const row of page.content.rows) {
    if (!row || typeof row.key !== 'string' || typeof row.text !== 'string') continue;
    const article = document.createElement('article');
    article.dataset.key = row.key;
    article.dataset.role = row.role === 'user' ? 'user' : 'assistant';
    const text = document.createElement('div');
    text.className = 'text';
    appendText(text, row.text);
    article.append(text);
    if (Array.isArray(row.files) && row.files.length) {
      const files = document.createElement('div');
      files.className = 'files';
      for (const file of row.files) files.append(link(String(file), String(file)));
      article.append(files);
    }
    rows.push(article);
    fragment.append(article);
  }
  if (rows.length === 0) fragment.append('这次访问尚无消息。');
  transcript.replaceChildren(fragment);
  const { key, fraction, progress, bottom } = page.position;
  const row = rows.find(item => item.dataset.key === key);
  const limit = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  scroller.scrollTop = row
    ? scroller.scrollTop + row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + fraction * row.offsetHeight + 1
    : (bottom ? limit : progress * limit);
  initialPosition = page.position;
  initialVisualPosition = currentReadingPosition();
  previousPosition = initialVisualPosition;
  if (page.artifactOpen && artifact) openArtifact(false);
}

function currentReadingPosition() {
  if (chat.hidden) return previousPosition;
  const top = scroller.getBoundingClientRect().top;
  const row = rows.find(item => item.getBoundingClientRect().bottom > top);
  const rect = row?.getBoundingClientRect();
  const limit = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  return {
    key: row?.dataset.key || '',
    fraction: rect ? Math.min(1, Math.max(0, (top - rect.top) / Math.max(1, rect.height))) : 0,
    progress: limit ? Math.min(1, scroller.scrollTop / limit) : 0,
    bottom: limit > 0 && limit - scroller.scrollTop < 24,
  };
}

function readingPositionForRestore() {
  if (!initialPosition || (!chat.hidden &&
      (touching || performance.now() - lastMotion < 170 || getSelection()?.isCollapsed === false))) {
    return null;
  }
  const visual = currentReadingPosition();
  const position = JSON.stringify(visual) === JSON.stringify(initialVisualPosition) ? initialPosition : visual;
  const anchor = rows.findIndex(row => row.dataset.key === position.key);
  const neighbors = [];
  for (let distance = 1; distance < rows.length; distance++) {
    if (anchor >= distance) neighbors.push(rows[anchor - distance].dataset.key);
    if (anchor + distance < rows.length) neighbors.push(rows[anchor + distance].dataset.key);
  }
  return { ...position, neighbors };
}

function saveReadingPosition() {
  if (chat.hidden) { saveArtifactPosition(); return; }
  const position = currentReadingPosition();
  if (JSON.stringify(position) === JSON.stringify(previousPosition)) return;
  previousPosition = position;
  send('position', { position });
}

const safeHtmlTags = new Set(['p','div','span','section','article','header','footer','h1','h2','h3','h4','h5','h6',
  'pre','code','blockquote','br','hr','ul','ol','li','dl','dt','dd','table','thead','tbody','tr','th','td',
  'strong','b','em','i','s','sup','sub','figure','figcaption','details','summary']);
const omitHtmlTags = new Set(['script','style','template','noscript','iframe','object','embed','svg','canvas']);

function addStaticHtml(parent, source) {
  for (const node of source.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      parent.append(node.textContent);
      continue;
    }
    if (!(node instanceof Element)) continue;
    const tag = node.localName;
    if (omitHtmlTags.has(tag)) continue;
    if (tag === 'a') {
      parent.append(link(node.textContent || node.getAttribute('href') || '链接', node.getAttribute('href') || ''));
      continue;
    }
    if (tag === 'img') {
      const image = safeImage(node.getAttribute('src'), node.getAttribute('alt') || '');
      if (image) parent.append(image);
      else if (node.getAttribute('alt')) parent.append(node.getAttribute('alt'));
      continue;
    }
    const wrapper = safeHtmlTags.has(tag) ? document.createElement(tag) : parent;
    addStaticHtml(wrapper, node);
    if (wrapper !== parent) parent.append(wrapper);
  }
}

function safeImage(value, alt) {
  if (typeof value !== 'string' || !/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(value)) return null;
  const image = document.createElement('img');
  image.src = value;
  image.alt = alt;
  return image;
}

function openArtifact(report = true) {
  if (!artifact || !artifactPage.hidden) return;
  saveReadingPosition();
  chat.hidden = true;
  artifactPage.hidden = false;
  document.getElementById('artifact-title').textContent = normalizedPath(artifact.path).split('/').pop();
  artifactBody.replaceChildren();
  if (!artifact.content) {
    artifactBody.append('这个产物没有可用的本地副本。返回实时会话后可从原链接打开。');
  } else if (artifact.format === 'html') {
    // Parse inertly and copy only allowed elements. This preview never loads a remote resource.
    const template = document.createElement('template');
    template.innerHTML = artifact.content;
    addStaticHtml(artifactBody, template.content);
  } else if (artifact.format === 'image') {
    const image = safeImage(artifact.content, artifact.path);
    if (image) artifactBody.append(image);
    else artifactBody.append('此图片未保留可用的本地副本。');
  } else {
    const pre = document.createElement('pre');
    appendText(pre, artifact.content);
    artifactBody.append(pre);
  }
  artifactScroller.scrollTop = (artifact.progress || 0) *
    Math.max(0, artifactScroller.scrollHeight - artifactScroller.clientHeight);
  if (report) send('artifact-open');
}

function saveArtifactPosition() {
  if (artifactPage.hidden || !artifact) return;
  artifact.progress = artifactScroller.scrollTop / Math.max(1, artifactScroller.scrollHeight - artifactScroller.clientHeight);
  send('artifact-position', { progress: artifact.progress });
}

function closeArtifact() {
  if (artifactPage.hidden) return;
  saveArtifactPosition();
  artifactPage.hidden = true;
  chat.hidden = false;
  send('artifact-close');
}

lastArtifact.addEventListener('click', () => openArtifact());
document.getElementById('back').addEventListener('click', closeArtifact);
scroller.addEventListener('pointerdown', () => { touching = true; });
for (const event of ['pointerup', 'pointercancel']) {
  window.addEventListener(event, () => { touching = false; });
}
scroller.addEventListener('scroll', () => {
  lastMotion = performance.now();
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(saveReadingPosition, 90);
}, { passive: true });
artifactScroller.addEventListener('scroll', () => {
  clearTimeout(artifactTimer);
  artifactTimer = setTimeout(saveArtifactPosition, 90);
}, { passive: true });
