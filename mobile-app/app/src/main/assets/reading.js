
'use strict';
const chat = document.getElementById('cache-chat');
const shell = document.getElementById('root');
const cacheStyles = document.createElement('style');
document.head.append(cacheStyles);
let scroller = null;
let bottomClipped = false;
const artifactPage = document.getElementById('artifact');
const artifactScroller = document.getElementById('artifact-scroll');
const artifactBody = document.getElementById('artifact-body');
const lastArtifact = document.getElementById('last-artifact');
const legacy = document.getElementById('legacy-messages');
const showLegacy = document.getElementById('show-legacy');
const readingMode = document.getElementById('reading-mode');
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
let previews = [];
let artifactFrame = null;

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
  button.addEventListener('click', () => followCachedLink(target));
  return button;
}

function followCachedLink(target) {
  if (!target) { send('link'); return; }
  if (target.startsWith('#') && artifact && !artifactPage.hidden) {
    const root = artifactFrame?.contentDocument || artifactBody;
    const heading = Array.from(root.querySelectorAll('[id]')).find(node => node.id === target.slice(1));
    if (heading) { heading.scrollIntoView(); return; }
  }
  const destination = normalizedPath(target).replace(/^file:\/\/+/, '').replace(/^\.\//, '');
  const current = artifactPage.hidden ? '' : normalizedPath(artifact?.path || '');
  let relative = '';
  if (current && !/^(?:[a-z]+:|\/)/i.test(destination)) {
    const folder = current.slice(0, current.lastIndexOf('/') + 1);
    try { relative = new URL(destination, 'https://cached.invalid/' + folder.replace(/^\//, '')).pathname.slice(1); }
    catch { /* The literal path is still considered below. */ }
  }
  const exact = previews.find(item => normalizedPath(item.path) === (relative || destination));
  const matching = previews.filter(item => normalizedPath(item.path).endsWith('/' + (relative || destination)));
  const fallback = matching.length === 1 ? matching[0] : null;
  const selected = exact || fallback;
  if (selected) { saveArtifactPosition(); send('artifact-open', { path: selected.path }); }
  else if (artifact && normalizedPath(artifact.path) === destination) { openArtifact(false); }
  else { send('link'); }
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

function passiveView(html, keepStyles = false) {
  const template = document.createElement('template');
  template.innerHTML = html;
  sanitizeView(template.content, keepStyles);
  return template.content;
}

function sanitizeView(root, keepStyles) {
  const omitted = 'script,iframe,object,embed,link,meta,base,template,animate,animateMotion,animateTransform,set,discard';
  root.querySelectorAll(omitted).forEach(node => node.remove());
  if (!keepStyles) {
    root.querySelectorAll('style').forEach(node => {
      if (!node.closest('svg')) node.remove();
    });
  }
  for (const node of root.querySelectorAll('*')) {
    if (node.localName === 'a') {
      node.dataset.readingTarget = node.getAttribute('data-file-path') || node.getAttribute('href') || '';
    }
    for (const attribute of Array.from(node.attributes)) {
      const { name, value } = attribute;
      if (name.startsWith('on') || /^(?:autofocus|srcset|srcdoc|action|formaction|poster|ping|download|target|xlink:href)$/i.test(name)) {
        node.removeAttribute(name);
      } else if (name === 'href') {
        if (node.localName === 'a') node.setAttribute('href', '#');
        else if (node.localName !== 'use' || !value.startsWith('#')) node.removeAttribute(name);
      } else if (name === 'src' && !(node.localName === 'img' && /^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(value))) {
        node.removeAttribute(name);
      }
    }
  }
}

function showReading(serialized) {
  const page = JSON.parse(serialized);
  generation = page.generation;
  clearTimeout(scrollTimer);
  clearTimeout(artifactTimer);
  lastMotion = 0;
  touching = false;
  artifact = page.artifact;
  previews = Array.isArray(page.previews) ? page.previews : [];
  artifactFrame = null;
  artifactPage.hidden = true;
  chat.hidden = false;
  initialPosition = page.position;
  initialVisualPosition = initialPosition;
  previousPosition = initialPosition;
  scroller = null;
  rows = [];
  const view = page.content.view;
  const root = document.documentElement;
  root.toggleAttribute('data-reading-view', Boolean(view));
  root.removeAttribute('data-theme');
  root.removeAttribute('data-touch-h5');
  root.style.removeProperty('--app-zoom');
  root.style.removeProperty('color-scheme');
  root.lang = 'zh-CN';
  document.getElementById('cache-placeholder').hidden = Boolean(view);
  legacy.replaceChildren();
  legacy.hidden = true;
  shell.hidden = false;
  readingMode.hidden = !view || !page.content.rows?.length;
  readingMode.textContent = '查看已缓存文字';
  showLegacy.hidden = !page.content.rows?.length;
  showLegacy.onclick = () => {
    const position = currentReadingPosition() || initialPosition;
    shell.hidden = true;
    legacy.hidden = false;
    showLegacy.hidden = true;
    readingMode.textContent = '返回原样画面';
    const item = document.createDocumentFragment();
    if (page.content.clipped) {
      const notice = document.createElement('p');
      notice.textContent = '部分会话文字尚未缓存，连接工作机后可继续查看。';
      item.append(notice);
    }
    for (const row of page.content.rows) {
      if (!row || typeof row.key !== 'string' || typeof row.text !== 'string') continue;
      const article = document.createElement('article');
      article.dataset.key = row.key;
      let body = article;
      if (typeof row.disclosure === 'string' && row.disclosure) {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = row.disclosure;
        details.append(summary);
        article.append(details);
        body = details;
      }
      appendText(body, row.text);
      for (const path of row.files || []) body.append(document.createElement('br'), link(path, path));
      item.append(article);
    }
    legacy.append(item);
    scroller = legacy;
    rows = Array.from(legacy.querySelectorAll('[data-key]'));
    bottomClipped = Boolean(page.content.clipped);
    const limit = legacy.scrollHeight - legacy.clientHeight;
    const anchor = rows.find(row => row.dataset.key === position?.key);
    legacy.scrollTop = anchor
      ? anchor.offsetTop - (rows[0]?.offsetTop || 0) + (position?.fraction || 0) * anchor.offsetHeight
      : (position?.bottom ? limit : (position?.progress || 0) * limit);
    initialVisualPosition = previousPosition = currentReadingPosition();
  };
  readingMode.onclick = () => {
    if (legacy.hidden) { showLegacy.click(); return; }
    const position = currentReadingPosition();
    legacy.hidden = true;
    shell.hidden = false;
    scroller = shell.querySelector('[data-reading-scroll]');
    rows = Array.from(scroller?.querySelectorAll('[data-key]') ?? []);
    bottomClipped = Boolean(view?.bottomClipped);
    const anchor = rows.find(row => row.dataset.key === position?.key);
    if (scroller && anchor) scroller.scrollTop += anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top + (position?.offset || 0);
    previousPosition = currentReadingPosition();
    readingMode.textContent = '查看已缓存文字';
  };
  lastArtifact.hidden = !artifact;
  document.getElementById('title').textContent = page.title;
  document.getElementById('machine').textContent = page.machine;
  cacheStyles.textContent = '';
  shell.replaceChildren();
  if (view) {
    root.lang = view.language || 'zh-CN';
    if (view.theme) root.setAttribute('data-theme', view.theme);
    root.toggleAttribute('data-touch-h5', Boolean(view.touch));
    if (view.zoom) root.style.setProperty('--app-zoom', view.zoom);
    if (view.colorScheme) root.style.colorScheme = view.colorScheme;
    cacheStyles.textContent = view.css;
    shell.append(passiveView(view.html));
    // The cached page is passive: an open mobile drawer cannot be closed here.
    // Normalize older snapshots as well as newly captured ones without touching live UI state.
    shell.querySelectorAll('[data-testid="sidebar-backdrop"], .sidebar-shell--mobile').forEach(node => node.remove());
    const contentArea = shell.querySelector('#content-area');
    if (contentArea) contentArea.dataset.sidebarState = 'closed';
    shell.querySelector('[data-testid="mobile-sidebar-toggle"]')?.remove();
    const activity = shell.querySelector('[data-testid="session-activity-panel"]');
    if (activity) activity.style.setProperty('display', 'none', 'important');
    const heading = shell.querySelector('[data-reading-session-title]');
    if (heading) heading.textContent = page.title;
    scroller = shell.querySelector('[data-reading-scroll]');
    rows = Array.from(scroller?.querySelectorAll('[data-key]') ?? []);
    bottomClipped = Boolean(view.bottomClipped);
    if (scroller) {
      scroller.scrollTop = view.scrollTop;
      initialVisualPosition = currentReadingPosition();
      previousPosition = initialVisualPosition;
    }
  }
  if (!view && page.content.rows?.length) showLegacy.click();
  // A cached session always starts on the conversation; previews open on request.
}

function currentReadingPosition() {
  if (!scroller || chat.hidden) return previousPosition;
  const top = scroller.getBoundingClientRect().top;
  const row = rows.find(item => item.getBoundingClientRect().bottom > top);
  const rect = row?.getBoundingClientRect();
  const limit = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const offset = rect ? Math.max(0, top - rect.top) : 0;
  return {
    key: row?.dataset.key || '',
    ...(rect ? { offset } : {}),
    fraction: rect ? Math.min(1, offset / Math.max(1, rect.height)) : 0,
    progress: limit ? Math.min(1, scroller.scrollTop / limit) : 0,
    bottom: !bottomClipped && limit > 0 && limit - scroller.scrollTop < 24,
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

function safeImage(value, alt) {
  if (typeof value !== 'string' || !/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(value)) return null;
  const image = document.createElement('img');
  image.src = value;
  image.alt = alt;
  return image;
}

function artifactScrollElement() {
  return artifactFrame?.contentDocument?.scrollingElement || artifactScroller;
}

function artifactReadingBlocks() {
  const documentBody = artifactFrame?.contentDocument?.body;
  return (documentBody || artifactBody).querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,pre,tr,figcaption');
}

function artifactBlockKey(block) {
  return block.id || block.textContent.trim().slice(0, 160);
}

function artifactViewportTop() {
  return artifactFrame ? 0 : artifactScroller.getBoundingClientRect().top;
}

function restoreArtifactScroll(element, anchor) {
  if (!anchor) {
    element.scrollTop = (artifact.progress || 0) * Math.max(0, element.scrollHeight - element.clientHeight);
    return;
  }
  element.scrollTop = anchor.scrollTop;
  if (anchor.key) {
    const expectedTop = artifactViewportTop() + anchor.offset;
    let delta = Infinity;
    for (const block of artifactReadingBlocks()) {
      if (artifactBlockKey(block) !== anchor.key || !block.getClientRects().length) continue;
      const distance = block.getBoundingClientRect().top - expectedTop;
      if (Math.abs(distance) < Math.abs(delta)) delta = distance;
    }
    if (Number.isFinite(delta)) element.scrollTop += delta;
  }
  saveArtifactPosition();
}

function showCachedArtifact(serialized) {
  const next = JSON.parse(serialized);
  artifact = next;
  drawArtifact();
}

function refreshCachedArtifact(serialized) {
  const next = JSON.parse(serialized);
  if (artifactPage.hidden || next.path !== artifact?.path) return;
  const viewportTop = artifactViewportTop();
  const block = Array.from(artifactReadingBlocks()).find(node =>
    node.getBoundingClientRect().bottom > viewportTop && node.getClientRects().length);
  const anchor = { scrollTop: artifactScrollElement().scrollTop };
  if (block) {
    anchor.key = artifactBlockKey(block);
    anchor.offset = block.getBoundingClientRect().top - viewportTop;
  }
  artifact = next;
  drawArtifact(anchor);
}

function openArtifact(report = true) {
  if (!artifact || !artifactPage.hidden) return;
  if (report) { send('artifact-open', { path: artifact.path }); return; }
  drawArtifact();
}

function drawArtifact(anchor) {
  if (!artifact) return;
  if (artifactPage.hidden) saveReadingPosition();
  chat.hidden = true;
  artifactPage.hidden = false;
  artifactFrame = null;
  artifactScroller.classList.toggle('web-preview', artifact.format === 'html' && Boolean(artifact.content));
  document.getElementById('artifact-title').textContent = normalizedPath(artifact.path).split('/').pop();
  artifactBody.replaceChildren();
  if (!artifact.content) {
    artifactBody.append('这个产物没有可用的本地副本。返回实时会话后可从原链接打开。');
  } else if (artifact.format === 'html') {
    const frame = document.createElement('iframe');
    frame.title = artifact.path;
    frame.setAttribute('sandbox', 'allow-same-origin');
    const source = new DOMParser().parseFromString(artifact.content, 'text/html');
    sanitizeView(source, true);
    const policy = source.createElement('meta');
    policy.httpEquiv = 'Content-Security-Policy';
    policy.content = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
    source.head.prepend(policy);
    frame.addEventListener('load', () => {
      if (artifactFrame !== frame) return;
      const doc = frame.contentDocument;
      if (!doc) return;
      const root = doc.scrollingElement;
      if (root) restoreArtifactScroll(root, anchor);
      doc.addEventListener('click', handlePreviewLink);
      frame.contentWindow?.addEventListener('scroll', rememberArtifactScroll, { passive: true });
    });
    artifactFrame = frame;
    frame.srcdoc = '<!doctype html>' + source.documentElement.outerHTML;
    artifactBody.append(frame);
  } else if (artifact.format === 'markdown') {
    artifactBody.append(passiveView(artifact.content));
  } else if (artifact.format === 'image') {
    const image = safeImage(artifact.content, artifact.path);
    if (image) artifactBody.append(image);
    else artifactBody.append('此图片未保留可用的本地副本。');
  } else {
    const pre = document.createElement('pre');
    appendText(pre, artifact.content);
    artifactBody.append(pre);
  }
  if (!artifactFrame) restoreArtifactScroll(artifactScroller, anchor);
}

function handlePreviewLink(event) {
  const link = event.target.closest('a');
  if (!link) return;
  event.preventDefault();
  followCachedLink(link.dataset.readingTarget || '');
}

function saveArtifactPosition() {
  if (artifactPage.hidden || !artifact) return;
  const element = artifactScrollElement();
  artifact.progress = element.scrollTop / Math.max(1, element.scrollHeight - element.clientHeight);
  send('artifact-position', { path: artifact.path, progress: artifact.progress });
}

function closeArtifact() {
  if (artifactPage.hidden) return;
  saveArtifactPosition();
  artifactFrame = null;
  artifactPage.hidden = true;
  chat.hidden = false;
  send('artifact-close');
}

function rememberArtifactScroll() {
  clearTimeout(artifactTimer);
  artifactTimer = setTimeout(saveArtifactPosition, 90);
}

artifactBody.addEventListener('click', handlePreviewLink);
lastArtifact.addEventListener('click', () => openArtifact());
document.getElementById('back').addEventListener('click', closeArtifact);
shell.addEventListener('click', event => {
  const activity = shell.querySelector('[data-testid="session-activity-panel"]');
  const trigger = event.target.closest('[data-session-activity-trigger="true"]');
  if (trigger) {
    if (!activity) { send('activity-unavailable'); return; }
    const open = activity.style.display === 'none';
    activity.style.setProperty('display', open ? 'flex' : 'none', 'important');
    trigger.setAttribute('aria-pressed', String(open));
    return;
  }
  if (activity && event.target.closest('[data-testid="session-activity-panel"] > div:first-child button')) {
    activity.style.setProperty('display', 'none', 'important');
    return;
  }
  const link = event.target.closest('a');
  if (!link) return;
  event.preventDefault();
  followCachedLink(link.dataset.readingTarget || '');
});
shell.addEventListener('submit', event => event.preventDefault());
chat.addEventListener('pointerdown', event => { if (scroller?.contains(event.target)) touching = true; });
for (const event of ['pointerup', 'pointercancel']) {
  window.addEventListener(event, () => { touching = false; });
}
chat.addEventListener('scroll', event => {
  if (event.target !== scroller) return;
  lastMotion = performance.now();
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(saveReadingPosition, 90);
}, { capture: true, passive: true });
artifactScroller.addEventListener('scroll', rememberArtifactScroll, { passive: true });
