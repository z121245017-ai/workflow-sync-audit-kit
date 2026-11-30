import { constants } from 'node:fs';
import { appendFile, lstat, open, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { AuditInputError, auditWorkflow, MAX_INPUT_BYTES } from '../blueprint-auditor/src/auditor.mjs';

const MAX_ENTRIES = 4096;
const MAX_DEPTH = 24;
const MAX_FILES = 80;
const MAX_BYTES = 12 * 1024 * 1024;
const MAX_WORKFLOWS = 500;
const modes = new Set(['all', 'upgrade', 'sync']);
const policies = new Set(['blocker', 'risk', 'none']);
const jsonName = (name) => name.toLowerCase().endsWith('.json');
const ignored = (name) => ['.git', 'node_modules'].includes(name.toLowerCase());
const wildcard = (part) => part.includes('*') || part.includes('?');

class ScanInputError extends Error {}

function pathParts(input) {
  if (!input?.trim() || input.length > 512 || isAbsolute(input) || /^[A-Za-z]:/.test(input) ||
    /[\\\u0000-\u001f\u007f]/u.test(input)) {
    throw new ScanInputError('Set path to a workspace-relative file, directory or glob.');
  }
  const parts = input.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.length > MAX_DEPTH || parts.some((part) => part === '..' || ignored(part))) {
    throw new ScanInputError('Path contains a parent, ignored directory or too many components.');
  }
  return parts;
}

// Match a component without expanding it in a shell or compiling a regex from input.
function matchPart(name, part) {
  let cursor = 0;
  let index = 0;
  let star = -1;
  let retryAt = 0;
  while (cursor < name.length) {
    if (part[index] === '*') {
      star = index++;
      retryAt = cursor;
    } else if (part[index] === '?' || part[index] === name[cursor]) {
      cursor++;
      index++;
    } else if (star >= 0) {
      index = star + 1;
      cursor = ++retryAt;
    } else {
      return false;
    }
  }
  while (part[index] === '*') index++;
  return index === part.length;
}

function extendGlobstars(states, pattern) {
  for (const index of states) {
    if (pattern[index] === '**') states.add(index + 1);
  }
  return states;
}

function nextGlobStates(states, name, pattern) {
  const next = new Set();
  for (const index of states) {
    if (pattern[index] === '**') next.add(index);
    else if (index < pattern.length && matchPart(name, pattern[index])) next.add(index + 1);
  }
  return extendGlobstars(next, pattern);
}

async function collectFiles(workspace, parts) {
  let directory = workspace;
  let firstPattern = parts.findIndex(wildcard);
  const literal = firstPattern === -1;
  if (literal) firstPattern = parts.length;
  for (let index = 0; index < firstPattern; index++) {
    directory = join(directory, parts[index]);
    const type = await lstat(directory);
    if (literal && index === parts.length - 1 && type.isFile() && jsonName(parts[index])) {
      return [directory];
    }
    if (!type.isDirectory()) {
      throw new ScanInputError('Use a regular JSON file or directory without symbolic links.');
    }
  }

  const pattern = literal ? ['**'] : parts.slice(firstPattern);
  const files = [];
  let visited = 0;
  async function walk(base, depth, states) {
    if (depth > MAX_DEPTH) throw new ScanInputError('Directory depth limit exceeded. Narrow path.');
    const entries = await opendir(base);
    for await (const entry of entries) {
      if (++visited > MAX_ENTRIES) throw new ScanInputError('Directory scan limit exceeded. Narrow path.');
      if (ignored(entry.name)) continue;
      const next = nextGlobStates(states, entry.name, pattern);
      const canMatchBelow = [...next].some((index) => index < pattern.length);
      const selected = next.has(pattern.length) && jsonName(entry.name);
      const child = join(base, entry.name);
      if (entry.isDirectory() && canMatchBelow) await walk(child, depth + 1, next);
      else if (entry.isSymbolicLink() && (canMatchBelow || selected)) {
        throw new ScanInputError('A selected path contains a symbolic link. Use regular export files.');
      } else if (selected && !entry.isDirectory()) {
        if (!entry.isFile()) throw new ScanInputError('A selected path is not a regular file.');
        if (files.length === MAX_FILES) throw new ScanInputError('File count limit exceeded. Narrow path.');
        files.push(child);
      }
    }
  }
  await walk(directory, firstPattern + 1, extendGlobstars(new Set([0]), pattern));
  if (!files.length) throw new ScanInputError('No workflow JSON files matched path.');
  return files.sort();
}

async function readExport(path, budget) {
  if (await realpath(path) !== path) throw new AuditInputError('Expected a regular export file.');
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(path, flags);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_INPUT_BYTES) throw new AuditInputError('Invalid file size or type.');
    // Reserve one probe byte so a file growing during the read is rejected without reading it all.
    if (stat.size + budget.bytes > MAX_BYTES) throw new ScanInputError('Input byte limit exceeded. Narrow path.');
    budget.bytes += stat.size;
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new AuditInputError('Export size changed during scan.');
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
    } catch {
      throw new AuditInputError('Invalid export encoding.');
    }
  } finally {
    await file.close();
  }
}

function reportLine(summary, label, count) {
  summary.push(`| ${label} | ${count} |`);
}

async function main(env) {
  const mode = env.WORKFLOW_SYNC_INPUT_MODE ?? 'all';
  const policy = env.WORKFLOW_SYNC_INPUT_FAIL_ON ?? 'blocker';
  const sync = mode !== 'upgrade';
  const upgrade = mode !== 'sync';
  const totals = { workflows: 0, n8n: 0, risks: 0, blockers: 0, syncManual: 0, upgradeManual: 0 };
  const budget = { bytes: 0 };
  let files = 0;
  let invalid = 0;
  let status = 'complete';
  let message;

  try {
    if (!modes.has(mode) || !policies.has(policy)) {
      throw new ScanInputError('Use mode all, upgrade or sync and fail-on blocker, risk or none.');
    }
    if (!env.GITHUB_WORKSPACE || !isAbsolute(env.GITHUB_WORKSPACE)) {
      throw new ScanInputError('GitHub workspace is unavailable. Check out the repository before scanning.');
    }
    const workspace = await realpath(env.GITHUB_WORKSPACE);
    const paths = await collectFiles(workspace, pathParts(env.WORKFLOW_SYNC_INPUT_PATH));
    files = paths.length;
    for (const path of paths) {
      let result;
      try {
        result = auditWorkflow(await readExport(path, budget));
      } catch (error) {
        if (!(error instanceof AuditInputError) && !['ENOENT', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) throw error;
        invalid++;
        continue;
      }
      const count = result.kind === 'batch' ? result.summary.workflows : 1;
      if (totals.workflows + count > MAX_WORKFLOWS) {
        throw new ScanInputError('Workflow count limit exceeded. Narrow path.');
      }
      totals.workflows += count;
      if (result.platform === 'n8n') totals.n8n += count;
      if (sync) {
        totals.risks += result.summary.risk;
        totals.syncManual += result.summary.manualReview;
      }
      if (upgrade && result.upgrade) {
        totals.blockers += result.upgrade.summary.blockers;
        totals.upgradeManual += result.upgrade.summary.manualReview;
      }
    }
    if (invalid) {
      throw new ScanInputError('Some files were unreadable, unsupported or invalid. Use only Make and n8n JSON exports within the documented limits.');
    }
    if (mode === 'upgrade' && !totals.n8n) {
      throw new ScanInputError('Upgrade mode requires at least one valid n8n workflow.');
    }
  } catch (error) {
    if (error instanceof ScanInputError) {
      status = 'invalid';
      message = error.message;
    } else if (['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes(error.code)) {
      status = 'invalid';
      message = 'The workspace or selected path could not be read.';
    } else {
      status = 'error';
      message = 'The scan stopped unexpectedly.';
    }
  }

  const blocked = policy !== 'none' && (totals.blockers > 0 || (policy === 'risk' && totals.risks > 0));
  const summary = [
    '', '## Workflow Sync Audit', '',
    `Scan: **${status}**. Gate: **${status !== 'complete' ? 'incomplete' : blocked ? 'failed' : 'passed'}**.`,
    '', '| Check | Count |', '| --- | ---: |',
  ];
  reportLine(summary, 'Matched JSON files', files);
  reportLine(summary, 'Invalid JSON exports', invalid);
  reportLine(summary, 'Valid workflows', totals.workflows);
  reportLine(summary, 'n8n workflows eligible for upgrade checks', totals.n8n);
  reportLine(summary, 'Sync risks', sync ? totals.risks : 'Disabled');
  reportLine(summary, 'Sync manual checks', sync ? totals.syncManual : 'Disabled');
  reportLine(summary, 'n8n upgrade blockers', upgrade ? totals.blockers : 'Disabled');
  reportLine(summary, 'n8n upgrade manual checks', upgrade ? totals.upgradeManual : 'Disabled');
  if (message) summary.push('', message, 'Do not rely on counts from an incomplete scan.');
  summary.push('', 'Static export checks. Review the target instance configuration and replay representative events before changing production.', '');

  const outputs = [
    `workflow_count=${totals.workflows}`, `sync_risk_count=${totals.risks}`,
    `upgrade_blocker_count=${totals.blockers}`, `scan_status=${status}`, '',
  ];
  try {
    await appendFile(env.GITHUB_STEP_SUMMARY, summary.join('\n'));
    await appendFile(env.GITHUB_OUTPUT, outputs.join('\n'));
  } catch {
    process.stderr.write('Unable to write GitHub Actions summary or outputs.\n');
    return 2;
  }
  if (message) process.stderr.write(`${message}\n`);
  return status !== 'complete' ? 2 : blocked ? 1 : 0;
}

process.exitCode = await main(process.env);
