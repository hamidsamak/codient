'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readFile, writeFile, ensureDir, parseHunks, applyHunks, validateHunks } = require('./fileOps');
const { rootOf, displayPath, expandHome, hashContent } = require('./workspace');
const { formatTimestamp, unifiedDiffLines, generateDiffHtml } = require('./backup');
const { MODEL_CONFIG } = require('./modelConfig');

const NEED_MORE_INFO_RE = /<need_more_info\s+reason="([^"]+)"\s+files="([^"]+)"\s*\/?>/;
const RUN_COMMAND_RE = /<run_command\s+reason="(.*?)"\s+command="(.+?)"\s*\/?>/g;
const FILE_TAG_RE = /<file\s+name="(?<name>[^"]+)"\s+path="(?<path>[^"]+)"(?:\s+action="(?<action>[^"]+)")?[^>]*>\s*(?:<!\[CDATA\[)?(?<content>.*?)(?:\]\]>)?\s*<\/file>/gs;

async function extractExplanationHtml(responseEl) {
  try {
    return await responseEl.evaluate((root) => {
      const FILE_MARK = new RegExp('<' + 'file\\s|<' + 'need_more_info\\s');
      const PROSE = 'p, ul, ol, h1, h2, h3, h4, h5, h6, blockquote, table';
      const clone = root.cloneNode(true);
      clone.querySelectorAll('pre').forEach((pre) => {
        if (!FILE_MARK.test(pre.textContent || '')) return;
        let target = pre;
        while (
          target.parentElement &&
          target.parentElement !== clone &&
          target.parentElement.querySelectorAll('pre').length === 1 &&
          !target.parentElement.querySelector(PROSE)
        ) {
          target = target.parentElement;
        }
        target.remove();

      });
      return clone.innerHTML;
    });
  } catch {
    return '';
  }
}
async function analyzeLastResponse(page, model) {
  const config = MODEL_CONFIG[model];
  const els = await page.$$(config.response_selector);
  if (els.length === 0) return { state: 'none', hash: null };

  const last = els[els.length - 1];
  const text = await last.innerText();
  const hash = crypto.createHash('md5').update(text, 'utf8').digest('hex');

  const opens = (text.match(/^\s*<file\s/gm) || []).length;
  const closes = (text.match(/<\/file>\s*$/gm) || []).length;
  const hasCommands = [...text.matchAll(RUN_COMMAND_RE)].length > 0;


  let state;
  if (opens > 0) {
    state = opens > closes ? 'incomplete' : 'files';
  } else if (/<need_more_info/.test(text)) {
    state = NEED_MORE_INFO_RE.test(text) ? 'need_more_info' : 'incomplete';
  } else if (/<run_command/.test(text)) {
    state = hasCommands ? 'run_command' : 'incomplete';
  } else {
    const blocks = await last.$$('pre');
    const endsCleanly = /[.!?؟。:)\]`"'»”*…]\s*$/.test(text.trim());
    state = blocks.length === 0 && !endsCleanly ? 'incomplete' : 'text';
  }

  return { state, hash };
}

async function processResponse(page, model, options) {
  const {
    overwrite,
    backupDir,
    reportDir,
    currentDir,
    onLog = () => {},
    openReport = null,
    roots = [currentDir],
    seen = {},
  } = options;

  const config = MODEL_CONFIG[model];
  const responseEls = await page.$$(config.response_selector);

  if (responseEls.length === 0) {
    onLog('❌ No response received');
    return null;
  }

  try {
    const last = responseEls[responseEls.length - 1];
    const fullText = await last.innerText();

    const commandMatches = [...fullText.matchAll(RUN_COMMAND_RE)];
    if (commandMatches.length > 0 && !/<file\s/.test(fullText)) {
      const commands = commandMatches.map((m) => ({ reason: m[1], command: m[2] }));
      return { needMoreInfo: false, runCommands: true, commands };
    }
    const needMoreMatch = /^\s*<file\s/m.test(fullText) ? null : fullText.match(NEED_MORE_INFO_RE);
    if (needMoreMatch) {
      const reason = needMoreMatch[1];
      const requestedFiles = needMoreMatch[2].split(',').map((f) => f.trim());
      return { needMoreInfo: true, reason, files: requestedFiles };
    }

    const explanationHtml = await extractExplanationHtml(last);

    const codeBlocks = await last.$$('pre');
    if (codeBlocks.length === 0) {
      onLog('⚠️ No code blocks found in response');
      const outputFile = path.join(currentDir, `full_response_${Date.now()}.txt`);
      writeFile(outputFile, `Full response:\n${fullText}\n`);
      onLog(`💾 Full response saved to ${outputFile}`);
      return { needMoreInfo: false, diffs: [], writtenFiles: [], reportPath: null, explanationHtml };
    }

    let xmlContent = null;
    for (const block of codeBlocks) {
      const text = await block.innerText();
      if (/<file\s/.test(text)) {
        xmlContent = text;
        break;
      }
    }
    if (xmlContent === null) xmlContent = await codeBlocks[0].innerText();


    const matches = [...xmlContent.matchAll(FILE_TAG_RE)];
    if (matches.length === 0) {
      onLog('⚠️ No <file> tags found in XML response');
      return { needMoreInfo: false, diffs: [], writtenFiles: [], reportPath: null, explanationHtml };
    }

    onLog(`✅ ${matches.length} file(s) found in response`);

    const diffs = [];
    const writtenFiles = [];
    const planned = [];
    const rejected = [];
    const targets = new Set();

    for (const match of matches) {
      const filePath = path.resolve(currentDir, expandHome(match.groups.path));
      const fileName = displayPath(currentDir, filePath);
      const action = (match.groups.action || 'edit').toLowerCase();
      const rawContent = (match.groups.content || '').trim();
      const reject = (reason, resend = false) => {
        onLog(`⛔ ${fileName}: ${reason}`);
        rejected.push({ filePath, fileName, reason, resend });
      };

      const root = rootOf(filePath, roots);
      if (!root) {
        reject('outside the allowed directories (request the directory with need_more_info first)');
        continue;
      }
      if (targets.has(filePath)) {
        reject('listed more than once; put all its hunks in one <file> tag');
        continue;
      }
      targets.add(filePath);

      const exists = fs.existsSync(filePath);
      const oldContent = exists ? readFile(filePath) : '';
      if (exists && seen[filePath] !== hashContent(oldContent)) {
        reject(seen[filePath] ? 'changed since you last received it' : 'you have not received this file', true);
        continue;
      }

      let codeContent = rawContent;
      if (action !== 'create') {
        if (!exists) {
          reject('does not exist; use action="create" for a new file');
          continue;
        }
        const hunks = parseHunks(rawContent);
        if (hunks.length === 0) {
          reject('no valid <hunk> tags', true);
          continue;
        }
        const problem = validateHunks(oldContent, hunks);
        if (problem) {
          reject(problem, true);
          continue;
        }
        codeContent = applyHunks(oldContent, hunks);
        onLog(`🧩 Prepared ${hunks.length} hunk(s) for '${fileName}'`);
      }

      planned.push({ filePath, fileName, action, root, exists, oldContent, codeContent });
    }

    if (rejected.length) {
      onLog('↩️ Nothing was written; asking the AI to send the changes again');
      return { needMoreInfo: false, rejected };
    }

    for (const { filePath, fileName, action, root, exists, oldContent, codeContent } of planned) {
      const isNewFile = action === 'create';
      diffs.push([fileName, unifiedDiffLines(oldContent, codeContent), action]);

      if (!overwrite) {
        onLog(isNewFile ? `⚠️ New file diff prepared: ${fileName}` : `⚠️ Diff prepared: ${fileName}`);
        continue;
      }

      if (exists) {
        const rootDir = path.resolve(root) === path.resolve(currentDir)
          ? backupDir
          : path.join(backupDir, '_roots', `${path.basename(root)}-${hashContent(root).slice(0, 8)}`);
        const ext = path.extname(filePath);
        const backupPath = path.join(rootDir, path.dirname(path.relative(root, filePath)), `${path.basename(filePath, ext)}_${formatTimestamp()}${ext}`);
        ensureDir(path.dirname(backupPath));
        writeFile(backupPath, oldContent);
        onLog(`🗂 Backup: ${backupPath}`);
      }

      ensureDir(path.dirname(filePath));
      writeFile(filePath, codeContent);
      writtenFiles.push({ fileName, filePath, action });
      onLog(isNewFile
        ? `🆕 Created: ${filePath} (${codeContent.length} characters)`
        : `💾 Saved: ${filePath} (${codeContent.length} characters)`);
    }

    let reportPath = null;
    if (!overwrite && diffs.length > 0) {
      reportPath = path.join(reportDir, `diff_${Date.now()}.html`);
      generateDiffHtml(diffs, reportPath);
      onLog(`📊 Diff report saved: ${reportPath}`);
      if (openReport) await openReport(reportPath);
    }

    return { needMoreInfo: false, diffs, writtenFiles, reportPath, explanationHtml };
  } catch (e) {
    onLog(`❌ Error extracting code: ${e.message}`);
    return null;
  }
}

module.exports = { processResponse, analyzeLastResponse };
