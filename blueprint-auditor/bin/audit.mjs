#!/usr/bin/env node
import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { AuditInputError, auditWorkflow, MAX_INPUT_BYTES, renderMarkdown } from '../src/auditor.mjs';

const usage = 'Usage: node bin/audit.mjs [--format json|markdown] <file|->';

async function fileStream(path) {
  const file = await open(path, 'r');
  try {
    if (!(await file.stat()).isFile()) {
      throw new Error('Input is not a regular file');
    }
    return file.createReadStream();
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function readInput(path) {
  const stream = path === '-' ? process.stdin : await fileStream(path);
  let size = 0;
  const chunks = [];
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_INPUT_BYTES) throw new AuditInputError('Input exceeds size limit');
    chunks.push(chunk);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new AuditInputError('Input is not valid UTF-8');
  }
}

async function main() {
  let positionals;
  let values;
  try {
    ({ positionals, values } = parseArgs({
      allowPositionals: true,
      options: {
        format: { type: 'string', default: 'markdown' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch {
    process.stderr.write(`Invalid arguments. ${usage}\n`);
    return 2;
  }
  if (values.help) {
    process.stdout.write(`${usage}\nUse - to read JSON from stdin. Accepts Make, n8n, or an n8n export bundle. Default output: markdown.\n`);
    return 0;
  }
  if (positionals.length !== 1 || !['json', 'markdown'].includes(values.format)) {
    process.stderr.write(`Invalid arguments. ${usage}\n`);
    return 2;
  }

  let input;
  try {
    input = await readInput(positionals[0]);
  } catch (error) {
    const message = error instanceof AuditInputError
      ? `Invalid input. Use a UTF-8 JSON export no larger than ${MAX_INPUT_BYTES / (1024 * 1024)} MiB.`
      : 'Unable to read the workflow input.';
    process.stderr.write(`${message}\n`);
    return 2;
  }

  try {
    const result = auditWorkflow(input);
    const output = values.format === 'json' ? JSON.stringify(result, null, 2) : renderMarkdown(result);
    process.stdout.write(`${output.trimEnd()}\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof AuditInputError)) {
      process.stderr.write('The audit could not be completed.\n');
      return 1;
    }
    process.stderr.write('Invalid input. Supply a supported Make blueprint, n8n workflow, or n8n workflow bundle as JSON.\n');
    return 2;
  }
}

process.exitCode = await main();
