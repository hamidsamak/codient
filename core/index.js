'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ensureDir, readFile } = require('./fileOps');
const { buildPrompt, collectFiles, buildTreeBlock } = require('./prompt');
const {
  rootOf, displayPath, expandHome, extractDirs, suggestRoot, isGrantable, isDirectory,
  hashContent, loadState, saveState, markSeen,
} = require('./workspace');
const { executeCommands } = require('./commands');
const { showHistory, rollbackFile } = require('./backup');
const {
  createContext, getPage, navigateAndCheckChat,
  sendPrompt, sendFollowUp, waitForGenerationDone,
  submitText, isGenerationDone, getLastResponseFingerprint,
} = require('./browser');
const { processResponse, analyzeLastResponse } = require('./responseProcessor');
const { MODEL_CONFIG, resolveTargetUrl } = require('./modelConfig');

const HOME_DIR = os.homedir();
const BASE_DIR = path.join(HOME_DIR, '.codient');

function dirs() {
  const backupDir = path.join(BASE_DIR, 'backups');
  const reportDir = path.join(BASE_DIR, 'reports');
  const profilesBaseDir = path.join(BASE_DIR, 'profiles');
  const debugDir = path.join(BASE_DIR, 'debug');
  [BASE_DIR, backupDir, reportDir, profilesBaseDir, debugDir].forEach(ensureDir);
  return { backupDir, reportDir, profilesBaseDir, debugDir };
}

function listProfiles(onLog = console.log) {
  const { profilesBaseDir } = dirs();
  if (!fs.existsSync(profilesBaseDir)) {
    onLog('\n❌ No profiles directory found. No profiles created yet.');
    return [];
  }
  const profiles = fs.readdirSync(profilesBaseDir)
    .filter((d) => fs.statSync(path.join(profilesBaseDir, d)).isDirectory())
    .sort();

  if (profiles.length === 0) {
    onLog('\n❌ No profiles found.');
    return [];
  }

  onLog(`\n👤 Available Chrome profiles (${profilesBaseDir}):`);
  onLog('='.repeat(50));
  profiles.forEach((p) => onLog(`  • ${p}`));
  onLog('='.repeat(50));
  return profiles;
}

async function defaultOpenReport(reportPath) {
  try {
    const open = require('open');
    await open(`file://${reportPath}`);
  } catch {
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));


const RESUME_PROMPT = 'Your previous response was cut off before it was finished. Please send the complete response again from the beginning, following the original rules (a short explanation, then exactly one XML code block with all file changes, or a single <need_more_info> / <run_command> tag if you need more information).';

function isBrowserClosedError(e) {
  return /has been closed|Target (page|closed)|Browser closed|context or browser/i.test((e && e.message) || '');
}

function guessChatUrl(page, model) {
  try {
    const url = page.url() || '';
    const config = MODEL_CONFIG[model];
    const origin = new URL(config.url).origin;
    const clean = url.replace(/\/$/, '');
    const base = config.url.replace(/\/$/, '');
    if (!url.startsWith(origin)) return null;
    if (clean === base || clean === origin || clean.endsWith('/new')) return null;
    return url;
  } catch {
    return null;
  }
}

async function currentResponseHash(page, model) {
  try {
    const fp = await getLastResponseFingerprint(page, MODEL_CONFIG[model].response_selector);
    return fp[1];
  } catch {
    return null;
  }
}


async function waitDoneWithin(page, config, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await isGenerationDone(page, config)) return true;
    await sleep(1000);
  }
  return false;
}

const MAX_REFRESH_FILES = 10;
const MAX_REFRESH_CHARS = 200000;

function chatIdFromUrl(url) {
  return url ? url.split(/[?#]/)[0].split('/').filter(Boolean).pop() : null;
}

async function requestRoot(dir, state, approveRoot, onLog) {
  if (!approveRoot || !isGrantable(dir) || !(await approveRoot(dir))) {
    onLog(`🚫 Access not granted: ${dir}`);
    return false;
  }
  state.roots.push(dir);
  onLog(`📂 Access granted: ${dir}`);
  return true;
}

function staleFiles(state, cwd, roots, skip) {
  const entries = [];
  let size = 0;
  for (const [filePath, hash] of Object.entries(state.seen)) {
    if (entries.length >= MAX_REFRESH_FILES) break;
    if (skip.has(filePath) || !rootOf(filePath, roots)) continue;
    if (!fs.existsSync(filePath)) {
      delete state.seen[filePath];
      continue;
    }
    const content = readFile(filePath);
    if (hashContent(content) === hash || size + content.length > MAX_REFRESH_CHARS) continue;
    size += content.length;
    entries.push([displayPath(cwd, filePath), filePath, content]);
  }
  return entries;
}

async function runResponseLoop(page, model, opts) {
  const {
    overwrite, backupDir, reportDir, cwd, onLog, openReport, maxRounds,
    nonInteractive, resolveMissingFile, debug, debugDir,
    state, persist, approveRoot,
  } = opts;

  let finalDiffs = [];
  let finalWritten = [];
  let finalReportPath = null;
  let finalExplanationHtml = '';
  let unresolved = null;

  const followUp = (files, extra = {}) => sendFollowUp(page, model, files, { debug, debugDir, onLog, ...extra });

  for (let round = 0; round < maxRounds; round++) {
    const roots = [cwd, ...state.roots];
    const result = await processResponse(page, model, {
      overwrite, backupDir, reportDir, currentDir: cwd, onLog, openReport, roots, seen: state.seen,
    });

    if (result === null) break;

    if (result.rejected) {
      unresolved = result.rejected.map((r) => `${r.fileName}: ${r.reason}`).join('; ');
      const fresh = result.rejected
        .filter((r) => r.resend)
        .map((r) => [r.fileName, r.filePath, readFile(r.filePath)]);
      const notes = [
        'None of your changes were applied:',
        ...result.rejected.map((r) => `- ${r.fileName}: ${r.reason}`),
        'Send the complete response again, with every file change, using the latest line numbers.',
      ];
      if (!(await followUp(fresh, { notes }))) break;
      markSeen(state, fresh);
      persist();
      continue;
    }

    if (result.runCommands) {
      onLog(`\n🖥️  AI requested ${result.commands.length} read-only command(s) (round ${round + 1}):`);
      for (const c of result.commands) {
        if (c.reason) onLog(`   Reason: ${c.reason}`);
      }

      const outputs = await executeCommands(result.commands, cwd, { onLog, roots });
      const pseudoFiles = outputs.map((o, i) => {
        const name = `command_output_${i + 1}.txt`;
        return [name, name, o.text];
      });

      if (!(await followUp(pseudoFiles))) break;
      continue;
    }

    if (!result.needMoreInfo) {
      unresolved = null;
      finalDiffs = result.diffs || [];
      finalWritten = result.writtenFiles || [];
      finalReportPath = result.reportPath || null;
      finalExplanationHtml = result.explanationHtml || '';
      break;
    }

    const { reason, files: requestedFiles } = result;
    onLog(`\n🔍 AI needs more information (round ${round + 1}):`);
    onLog(`   Reason: ${reason}`);
    onLog(`   Requested files: ${requestedFiles.join(', ')}`);

    const extraFilesContent = [];
    const missingFiles = [];
    const notes = [];
    for (const reqFile of requestedFiles) {
      const filePath = path.resolve(cwd, expandHome(reqFile));
      const known = rootOf(filePath, [cwd, ...state.roots]);
      if (!known) {
        const dir = suggestRoot(filePath);
        if (!(await requestRoot(dir, state, approveRoot, onLog))) {
          notes.push(`Access to ${reqFile} was not granted. Do not change anything there.`);
          continue;
        }
        notes.push(buildTreeBlock(dir));
      }

      const name = displayPath(cwd, filePath);
      if (isDirectory(filePath)) {
        if (known) notes.push(buildTreeBlock(filePath, 'Directory'));
      } else if (fs.existsSync(filePath)) {
        try {
          extraFilesContent.push([name, filePath, readFile(filePath)]);
          onLog(`   ✅ Found: ${name}`);
        } catch (e) {
          onLog(`   ❌ Could not read ${name}: ${e.message}`);
        }
      } else {
        let loaded = false;
        if (!nonInteractive && resolveMissingFile) {
          const userPath = await resolveMissingFile(reqFile);
          if (userPath && fs.existsSync(userPath) && fs.statSync(userPath).isFile()) {
            extraFilesContent.push([displayPath(cwd, userPath), path.resolve(userPath), readFile(userPath)]);
            loaded = true;
          }
        }
        if (!loaded) {
          onLog(`   ⚠️  File not found: ${name}`);
          missingFiles.push(name);
        }
      }
    }

    if (!(await followUp(extraFilesContent, { missingFiles, notes }))) break;
    markSeen(state, extraFilesContent);
    persist();
  }

  if (unresolved) throw new Error(`No changes were applied. ${unresolved}`);

  return {
    diffs: finalDiffs,
    written: finalWritten,
    reportPath: finalReportPath,
    explanationHtml: finalExplanationHtml,
  };
}

async function resumeTask(options) {
  const {
    model = 'deepseek',
    profile = 'default',
    chatId = null,
    proxy = null,
    overwrite = true,
    skipHash = null,
    cwd = process.cwd(),
    nonInteractive = true,
    maxRounds = 10,
    onLog = () => {},
    openReport = defaultOpenReport,
    approveRoot = null,
  } = options;

  if (!chatId) {
    return { success: false, error: 'No saved chat ID for this model. Save or set a chat ID first.' };
  }

  const { backupDir, reportDir, profilesBaseDir, debugDir } = dirs();
  const profileDir = path.join(profilesBaseDir, profile);
  const config = MODEL_CONFIG[model];

  onLog(`\n↻ Resuming chat ${chatId} (profile: ${profile})`);


  const context = await createContext(profileDir, proxy, { onLog });
  const page = await getPage(context);

  try {
    const nav = await navigateAndCheckChat(page, model, chatId, onLog);
    if (!nav.valid) {
      return {
        success: false,
        error: `The saved chat could not be opened (${nav.invalidReason || 'unknown reason'}).`,
      };
    }

    onLog('⏳ Waiting for the AI to finish generating (if it is still running)...');
    const finished = await waitDoneWithin(page, config, 180000);
    if (!finished) onLog('⚠️ Could not confirm that generation finished — using the response as it is now');
    await sleep(1000);

    const analysis = await analyzeLastResponse(page, model);
    onLog(`🔎 Last response state: ${analysis.state}`);

    if (analysis.state === 'none') {
      return { success: false, error: 'No AI response was found in this chat.' };
    }

    if (analysis.state === 'files' && skipHash && analysis.hash === skipHash) {
      return { success: true, alreadyApplied: true };
    }

    if (analysis.state === 'incomplete') {
      onLog('✂️ The last response looks cut off — asking the AI to send it again in full');
      const sent = await submitText(page, model, RESUME_PROMPT, { onLog, label: 'Resume request' });
      if (!sent) {
        return { success: false, error: 'Could not send the resume request (send button not found).' };
      }
    } else {
      onLog('📥 Processing the last response from the chat');
    }

    const state = loadState(model, chatId);
    const loop = await runResponseLoop(page, model, {
      overwrite, backupDir, reportDir, cwd, onLog, openReport, maxRounds,
      nonInteractive, resolveMissingFile: null, debug: false, debugDir,
      state, approveRoot, persist: () => saveState(model, chatId, state),
    });
    const lastResponseHash = await currentResponseHash(page, model);

    return {
      success: true,
      resumedFrom: analysis.state,
      diffs: loop.diffs,
      writtenFiles: loop.written,
      reportPath: loop.reportPath,
      explanationHtml: loop.explanationHtml,
      lastResponseHash,
    };
  } catch (e) {
    onLog(`❌ Error: ${e.message}`);
    return { success: false, error: e.message, browserClosed: isBrowserClosedError(e) };
  } finally {
    await context.close();

    onLog('✅ Browser closed - Profile information saved');
  }
}

async function runTask(options) {
  const {
    question,
    files = [],
    contextFiles = [],
    overwrite = false,
    debug = false,
    proxy = null,
    model = 'deepseek',
    profile = 'default',
    chatId = null,
    fullContext = false,
    nonInteractive = false,
    cwd = process.cwd(),
    maxRounds = 10,
    onLog = () => {},
    openReport = defaultOpenReport,
    resolveMissingFile = null,
    customRules = [],
    approveRoot = null,
  } = options;

  const { backupDir, reportDir, profilesBaseDir, debugDir } = dirs();
  const profileDir = path.join(profilesBaseDir, profile);

  const validFiles = collectFiles(files, cwd, onLog);

  onLog(`\n📝 Your question: ${question}`);
  onLog(`👤 Profile: ${profile}`);
  if (chatId) onLog(`💬 Requested chat: ${chatId}`);
  onLog(validFiles.length ? `📁 Number of files: ${validFiles.length}` : '📁 No input files — AI will create new file(s) from scratch');
  if (debug) onLog('🐛 Debug mode is ENABLED - Saving prompt, input, and response HTML');

  const context = await createContext(profileDir, proxy, { onLog });
  const page = await getPage(context);

  const hadChatId = Boolean(chatId);
  let usedChatId = chatId;
  let chatResult = { newChatUrl: null, invalidReason: null };

  try {
    const nav = await navigateAndCheckChat(page, model, chatId, onLog);
    usedChatId = nav.valid ? nav.chatId : null;
    const isContinuingChat = nav.valid && !fullContext;
    const includeRules = !isContinuingChat;
    const includeContext = !isContinuingChat;
    chatResult.invalidReason = nav.invalidReason;

    if (chatId) {
      if (nav.valid) {
        onLog(isContinuingChat
          ? '📦 Skipping Rules + project structure/cwd (already known to this chat)'
          : '📦 --full-context set: resending Rules + project structure/cwd');
      } else {
        onLog('📦 Falling back to a new chat with full Rules + project structure/cwd');
      }
    }

    const state = loadState(model, usedChatId);

    const newRoots = [];
    for (const dir of extractDirs(question)) {
      if (rootOf(dir, [cwd, ...state.roots])) continue;
      if (await requestRoot(dir, state, approveRoot, onLog)) newRoots.push(dir);
    }
    const treeDirs = includeContext ? state.roots.filter(isDirectory) : newRoots;

    const sentPaths = new Set(validFiles.map(([, filePath]) => path.resolve(filePath)));
    const refreshed = staleFiles(state, cwd, [cwd, ...state.roots], sentPaths);
    if (refreshed.length) onLog(`🔄 Sending ${refreshed.length} changed file(s) again`);

    const fullQuestion = buildPrompt(question, contextFiles, validFiles, cwd, {
      includeRules, includeContext, customRules, treeDirs,
      includeWorkspaceRules: includeRules || !state.workspaceRules,
      extraFiles: refreshed,
    });

    const sendResult = await sendPrompt(page, model, fullQuestion, {
      debug, debugDir, chatId: nav.valid ? nav.chatId : null, onLog,
    });
    if (!sendResult.success) {
      return { success: false, chat: { hadChatId, newChatUrl: null, model, invalidReason: chatResult.invalidReason } };
    }
    chatResult.newChatUrl = sendResult.newChatUrl;

    const persist = () => saveState(model, usedChatId || chatIdFromUrl(guessChatUrl(page, model)), state);
    state.workspaceRules = true;
    markSeen(state, validFiles.map(([name, filePath]) => [name, filePath, readFile(filePath)]));
    markSeen(state, refreshed);
    persist();

    const loop = await runResponseLoop(page, model, {
      overwrite, backupDir, reportDir, cwd, onLog, openReport, maxRounds,
      nonInteractive, resolveMissingFile, debug, debugDir,
      state, persist, approveRoot,
    });
    const finalDiffs = loop.diffs;
    const finalWritten = loop.written;
    const finalReportPath = loop.reportPath;
    const finalExplanationHtml = loop.explanationHtml;
    const lastResponseHash = await currentResponseHash(page, model);

    onLog(`\n💾 Profile session saved in: ${profileDir}`);

    return {
      success: true,
      diffs: finalDiffs,
      writtenFiles: finalWritten,
      reportPath: finalReportPath,
      explanationHtml: finalExplanationHtml,
      lastResponseHash,
      chat: { hadChatId, newChatUrl: chatResult.newChatUrl, model, invalidReason: chatResult.invalidReason },

    };
  } catch (e) {
    onLog(`❌ Error: ${e.message}`);
    if (!usedChatId && !chatResult.newChatUrl) chatResult.newChatUrl = guessChatUrl(page, model);
    return {
      success: false,
      error: e.message,
      browserClosed: isBrowserClosedError(e),
      chat: { hadChatId, newChatUrl: chatResult.newChatUrl, model, invalidReason: chatResult.invalidReason },
    };
  } finally {
    await context.close();
    onLog('✅ Browser closed - Profile information saved');
  }
}

async function openBrowserSession({ model = 'deepseek', profile = 'default', proxy = null, chatId = null, onLog = () => {} } = {}) {
  const { profilesBaseDir } = dirs();
  const profileDir = path.join(profilesBaseDir, profile);

  onLog(`\n🌐 Starting browser in standalone mode (profile: ${profile})...`);
  onLog('📝 Please login and do whatever you need.');
  onLog('🔒 Session cookies will be saved.');
  onLog('❌ Close the browser window when you\'re done.\n');

  const context = await createContext(profileDir, proxy, { onLog });
  const page = await getPage(context);
  await page.goto(resolveTargetUrl(model, chatId), { waitUntil: 'domcontentloaded' });

  await new Promise((resolve) => {
    context.on('close', () => {
      onLog('\n✅ Browser closed. Session saved!');
      resolve();
    });
  });
}

module.exports = {
  MODEL_CONFIG,
  runTask,
  openBrowserSession,
  resumeTask,
  listProfiles,
  showHistory: (fileName, onLog) => showHistory(dirs().backupDir, fileName, onLog),
  rollbackFile: (fileName, cwd, timestamp, onLog) => rollbackFile(dirs().backupDir, fileName, cwd, timestamp, onLog),
};
