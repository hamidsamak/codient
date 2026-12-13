'use strict';

const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { rootOf, isDirectory } = require('./workspace');

const ALLOWED_COMMANDS = new Set([
  'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'sed', 'find',
  'ls', 'tree', 'wc', 'sort', 'uniq', 'cut', 'nl', 'file', 'stat',
  'diff', 'basename', 'dirname', 'pwd', 'tr', 'git',
]);

const GIT_ALLOWED_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'blame', 'branch', 'remote', 'ls-files', 'rev-parse',
]);

const GIT_FLAGS_ONLY_SUBCOMMANDS = new Set(['branch', 'remote']);
const GIT_SAFE_FLAGS_FOR_FLAGS_ONLY = new Set([
  '-a', '-r', '-v', '-vv', '-l',
  '--all', '--remotes', '--verbose', '--list', '--show-current',
]);

const GIT_FORBIDDEN_FLAGS = [
  '--output', '--ext-diff', '--exec', '--open-files-in-pager',
  '--upload-pack', '--receive-pack',
];

function isForbiddenGitFlag(arg) {
  if (!arg.startsWith('--')) return false;
  const name = arg.split('=')[0];
  if (name.length < 3) return false;
  return GIT_FORBIDDEN_FLAGS.some((f) => f.startsWith(name));
}

const FORBIDDEN_FIND_ARGS = new Set([
  '-exec', '-execdir', '-ok', '-okdir', '-delete',
  '-fprint', '-fprint0', '-fprintf', '-fls',
]);

const MAX_COMMANDS_PER_ROUND = 10;
const MAX_OUTPUT_CHARS = 20000;
const TIMEOUT_MS = 15000;

const FORBIDDEN_UNQUOTED = new Set([';', '&', '<', '>', '$', '(', ')', '\n', '\r', '\\']);
const SMART_SINGLE = '‘’‚‛';
const SMART_DOUBLE = '“”„‟';
const WORD_CHAR = /[\p{L}\p{N}_]/u;

const SAFE_UNQUOTED = /[A-Za-z0-9_\-.,:=\/@%+*?\[\]]/;

function unescapeEntities(s) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

}

function openQuote(ch, prev) {
  if (ch === "'" || ch === '"') return { closers: ch, smart: false };
  if (prev !== undefined && WORD_CHAR.test(prev)) return null;
  if (SMART_SINGLE.includes(ch)) return { closers: SMART_SINGLE, smart: true };
  if (SMART_DOUBLE.includes(ch)) return { closers: SMART_DOUBLE, smart: true };
  if (ch === '`') return { closers: '`', smart: false };
  return null;
}

function closesQuote(quote, ch, next) {
  if (!quote.closers.includes(ch)) return false;
  return !quote.smart || next === undefined || !WORD_CHAR.test(next);
}

// Splits a command line into pipeline segments, each an array of tokens.
// Throws an Error if forbidden shell syntax is found.
function parsePipeline(cmd) {
  const segments = [];
  let tokens = [];
  let cur = '';

  let shell = '';
  let hasToken = false;
  let glob = false;
  let quote = null;

  const pushToken = () => {
    if (hasToken) tokens.push({ text: cur, shell, glob });
    cur = '';
    shell = '';
    glob = false;
    hasToken = false;
  };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];

    if (quote) {
      if (closesQuote(quote, ch, cmd[i + 1])) {
        shell += "'";
        quote = null;
      } else {
        cur += ch;
        shell += ch === "'" ? "'\\''" : ch;
      }
      continue;
    }

    const opened = openQuote(ch, cmd[i - 1]);
    if (opened) {
      quote = opened;
      hasToken = true;
      shell += "'";
      continue;
    }


    if (ch === '|') {
      if (cmd[i + 1] === '|') throw new Error('"||" is not allowed');
      pushToken();
      if (tokens.length === 0) throw new Error('empty command in pipeline');
      segments.push(tokens);
      tokens = [];
      continue;
    }
    if (FORBIDDEN_UNQUOTED.has(ch)) throw new Error(`character "${ch === '\n' ? '\\n' : ch}" is not allowed outside quotes`);
    if (/\s/.test(ch)) { pushToken(); continue; }
    cur += ch;
    if ('*?['.includes(ch)) glob = true;
    shell += SAFE_UNQUOTED.test(ch) ? ch : `'${ch}'`;
    hasToken = true;
  }

  if (quote) throw new Error('unterminated quote');
  pushToken();
  if (tokens.length === 0) throw new Error('empty command');
  segments.push(tokens);
  return segments;
}

function checkPathToken({ text, glob }, roots) {
  let value = text;
  const attached = /^(?:--[^=]+=|-[A-Za-z]+(?=[\/~]))(.*)$/.exec(text);
  if (attached) value = attached[1];

  if (value.startsWith('~')) throw new Error(`path "${value}" is not allowed`);
  if (/(^|[\/\\])\.\.([\/\\]|$)/.test(value)) throw new Error(`path "${value}" goes outside the project`);
  if (!path.isAbsolute(value)) return;

  const target = glob ? path.dirname(`${value.split(/[*?[]/)[0]}_`) : value;
  if (fs.existsSync(target) && !rootOf(target, roots)) throw new Error(`path "${value}" is outside the allowed directories`);
}

function validateSegment(tokens, roots) {
  const name = tokens[0].text;
  if (!ALLOWED_COMMANDS.has(name)) throw new Error(`command "${name}" is not in the read-only allowlist`);

  const args = tokens.slice(1);

  for (const t of args) checkPathToken(t, roots);

  if (name === 'find') {
    for (const t of args) {
      if (FORBIDDEN_FIND_ARGS.has(t.text)) throw new Error(`find option "${t.text}" is not allowed`);
    }
  }

  if (name === 'sed') {
    let hasN = false;
    for (const t of args) {
      const a = t.text;
      if (a.startsWith('-')) {
        if (a === '--in-place' || a.startsWith('--in-place=')) throw new Error('sed in-place editing is not allowed');
        if (!a.startsWith('--') && /^-[a-zA-Z]*i/.test(a)) throw new Error('sed -i is not allowed');
        if (a === '-n' || a === '--quiet' || a === '--silent' || (!a.startsWith('--') && /^-[a-zA-Z]*n/.test(a))) hasN = true;
      }
      if (/(^|[;{}\n\d,$\/])\s*[weWE](\s|$)/.test(a)) throw new Error('sed w/e commands are not allowed');
    }
    if (!hasN) throw new Error('sed is only allowed with -n (e.g. sed -n \'10,40p\' file)');

  }


  if (name === 'git') {
    let subIdx = 0;
    while (subIdx < args.length) {
      if (args[subIdx].text === '--no-pager') subIdx += 1;
      else if (args[subIdx].text === '-C' && args[subIdx + 1] && isDirectory(args[subIdx + 1].text)) subIdx += 2;
      else break;
    }
    if (subIdx >= args.length) throw new Error('git requires a read-only subcommand (e.g. git --no-pager status, git --no-pager diff, git --no-pager log)');
    const sub = args[subIdx].text;
    if (!GIT_ALLOWED_SUBCOMMANDS.has(sub)) throw new Error(`git subcommand "${sub}" is not in the read-only allowlist`);
    const subArgs = args.slice(subIdx + 1);
    for (const t of subArgs) {
      if (isForbiddenGitFlag(t.text)) throw new Error(`git flag "${t.text}" is not allowed (it can write files or run external programs)`);
    }

    if (GIT_FLAGS_ONLY_SUBCOMMANDS.has(sub)) {
      for (const t of subArgs) {
        if (!GIT_SAFE_FLAGS_FOR_FLAGS_ONLY.has(t.text)) {
          throw new Error(`git ${sub} with argument "${t.text}" is not allowed (only read-only flags like -a/-r/-v/--list are permitted, since other arguments can create or modify state)`);
        }
      }
    }
  }
}

function validateCommand(cmd, cwd, roots = [cwd]) {
  const segments = parsePipeline(cmd);
  for (const seg of segments) {
    if (seg[0].text === 'git' && !(seg[1] && seg[1].text === '--no-pager')) {
      seg.splice(1, 0, { text: '--no-pager', shell: '--no-pager' });
    }
  }
  for (const seg of segments) validateSegment(seg, roots);
  return segments.map((seg) => seg.map((t) => t.shell).join(' ')).join(' | ');
}

function runShell(cmd, cwd) {
  return new Promise((resolve) => {
    exec(cmd, { cwd, timeout: TIMEOUT_MS, maxBuffer: 5 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      let code = 0;
      if (err) code = typeof err.code === 'number' ? err.code : (err.killed ? 'timeout' : 1);
      resolve({ code, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function truncate(text) {
  if (text.length <= MAX_OUTPUT_CHARS) return text;

  return text.slice(0, MAX_OUTPUT_CHARS) + `\n... [output truncated: ${text.length - MAX_OUTPUT_CHARS} more characters]`;
}

async function executeCommands(commands, cwd, { onLog = () => { }, roots = [cwd] } = {}) {
  const results = [];
  const list = commands.slice(0, MAX_COMMANDS_PER_ROUND);

  if (commands.length > MAX_COMMANDS_PER_ROUND) {
    onLog(`   ⚠️ Too many commands, only the first ${MAX_COMMANDS_PER_ROUND} will run`);
  }

  for (const item of list) {

    const command = unescapeEntities(item.command).trim();
    onLog(`   $ ${command}`);

    let shellCommand;
    try {
      shellCommand = validateCommand(command, cwd, roots);
    } catch (e) {
      onLog(`   ❌ Rejected: ${e.message}`);
      results.push({ command, text: `$ ${command}\n[REJECTED] ${e.message}\n` });
      continue;
    }

    const { code, stdout, stderr } = await runShell(shellCommand, cwd);
    let text = `$ ${command}\n[exit code: ${code}]\n`;
    if (stdout) text += `${truncate(stdout)}\n`;
    else text += '(no output)\n';
    if (stderr) text += `[stderr]\n${truncate(stderr)}\n`;
    onLog(`   ✅ Done (exit ${code}, ${stdout.length} chars)`);
    results.push({ command, text });

  }

  return results;
}

module.exports = { executeCommands, validateCommand };