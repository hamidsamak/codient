'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const STATE_DIR = path.join(os.homedir(), '.codient', 'chats');

function realPath(p) {
  let current = path.resolve(p);
  const rest = [];
  while (!fs.existsSync(current) && path.dirname(current) !== current) {
    rest.unshift(path.basename(current));
    current = path.dirname(current);
  }
  try {
    current = fs.realpathSync(current);
  } catch {
  }
  return path.join(current, ...rest);
}

function contains(dir, target) {
  const rel = path.relative(dir, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function rootOf(filePath, roots) {
  const real = realPath(filePath);
  return roots.find((root) => contains(realPath(root), real)) || null;
}

function displayPath(cwd, filePath) {
  const abs = path.resolve(cwd, filePath);
  return contains(path.resolve(cwd), abs) ? path.relative(cwd, abs) : abs;
}

function expandHome(p) {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isGrantable(dir) {
  return isDirectory(dir) && !contains(realPath(dir), realPath(os.homedir()));
}

function extractDirs(text) {
  const found = new Set();
  const quoted = /["'`]((?:~\/|\/|[A-Za-z]:[\\/])[^"'`\r\n]+)["'`]/g;
  const bare = /(?:^|[\s(\[{«:=])((?:~\/|\/|[A-Za-z]:[\\/])[^\s"'`<>()\[\]{}«»،؛؟]+)/g;
  for (const re of [quoted, bare]) {
    for (const match of String(text || '').matchAll(re)) {
      let candidate = expandHome(match[1].trim());
      if (!isDirectory(candidate)) candidate = candidate.replace(/[.,:;!?]+$/, '');
      if (isGrantable(candidate)) found.add(path.resolve(candidate));
    }
  }
  return [...found];
}

function suggestRoot(filePath) {
  if (isDirectory(filePath)) return path.resolve(filePath);
  const start = path.dirname(path.resolve(filePath));
  for (let dir = start; isGrantable(dir); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
  }
  return start;
}

const hashContent = (content) => crypto.createHash('sha1').update(content, 'utf8').digest('hex');

function stateFile(model, chatId) {
  return path.join(STATE_DIR, `${model}_${String(chatId).replace(/[^\w-]/g, '_')}.json`);
}

function emptyState() {
  return { roots: [], seen: {}, workspaceRules: false };
}

function loadState(model, chatId) {
  if (!chatId) return emptyState();
  try {
    return { ...emptyState(), ...JSON.parse(fs.readFileSync(stateFile(model, chatId), 'utf8')) };
  } catch {
    return emptyState();
  }
}

function saveState(model, chatId, state) {
  if (!chatId) return;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(stateFile(model, chatId), JSON.stringify(state), 'utf8');
}

function markSeen(state, entries) {
  for (const [, filePath, content] of entries) state.seen[path.resolve(filePath)] = hashContent(content);
}

module.exports = {
  contains, rootOf, displayPath, expandHome, extractDirs, suggestRoot, isGrantable,
  isDirectory, hashContent, loadState, saveState, markSeen,
};
