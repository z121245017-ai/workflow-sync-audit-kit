// The reader never evaluates script, expressions, or imported workflow data.
const v2 = 'https://docs.n8n.io/changelog/v20-breaking-changes/';
const v3 = 'https://docs.n8n.io/changelog/v30-breaking-changes/';
const type = (name) => 'n8n-nodes-base.' + name;
const legacy = new Map([
  ['function', 'Code'],
  ['functionitem', 'Code'],
  ['cron', 'Schedule Trigger'],
  ['interval', 'Schedule Trigger'],
]);

const instanceChecks = [
  { id: 'backups', version: '2.0', description: 'Back up the instance database and the encryption key used to read existing credentials. Verify a restore in staging.',
    source: 'https://docs.n8n.io/hosting/configuration/configuration-examples/encryption-key/' },
  { id: 'database', version: '2.0', description: 'Check the instance storage backend. Migrate MySQL or MariaDB storage to PostgreSQL or SQLite before upgrading.',
    source: v2 + '#drop-mysqlmariadb-support' },
  { id: 'container', version: '3.0', description: 'For a planned v3 self-hosted upgrade, confirm a Docker-based deployment and persistent storage.',
    source: v3 + '#docker-based-deployment-required-for-self-hosted-n8n' },
  { id: 'publish', version: '2.0', description: 'Verify that each automated workflow is published after testing saved changes.',
    source: v2 + '#saving-and-publishing-workflows' },
];

export function upgradeChecklist() {
  return instanceChecks.map((check) => ({ ...check }));
}

function activeWait(workflow) {
  return workflow?.nodes.some((node) => node?.type === type('wait') && node.disabled !== true);
}

function workflowReference(config) {
  if (config.source !== undefined && config.source !== 'database') return null;
  const selector = config.workflowId;
  const value = selector?.__rl === true && ['list', 'id'].includes(selector.mode) ? selector.value : selector;
  return literalId(value);
}

function literalId(value) {
  if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)) return value;
  return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
}

export function workflowIndex(workflows) {
  const index = new Map();
  for (const workflow of workflows) {
    const id = literalId(workflow.id);
    if (id !== null) index.set(id, index.has(id) ? null : workflow);
  }
  return index;
}

// Mask comments, strings, template literals, and slash-delimited text.
// This conservative lexer may omit matches within interpolation or complex
// slash syntax. Treat an export audit as a subset of runtime verification.
const NON_CODE = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[dgimsuvy]*/g;
const ENV_MEMBER = /(?<![\p{ID_Continue}$.\u200c\u200d])\$env\s*(?:\??\.[\p{ID_Continue}$]|(?:\?\.)?\[)/u;
const PROCESS_ENV = /(?<![\p{ID_Continue}$.\u200c\u200d])process(?:\??\.env(?![\p{ID_Continue}$\u200c\u200d])|(?:\?\.)?\s*\[\s*["']env["']\s*\])/u;
const EXPRESSION_CALL = /(?<![\p{ID_Continue}$.\u200c\u200d])\$evaluateExpression\s*(?:\?\.)?\(/u;

function scriptEvidence(source) {
  if (typeof source !== 'string' || !source) return {};
  const code = source.replace(NON_CODE, (match) => /^(['"])env\1$/.test(match) ? match : ' ')
    .replace(/\s*\?\.\s*/g, '?.').replace(/\s*\.\s*/g, '.');
  const env = ENV_MEMBER.test(code) || PROCESS_ENV.test(code);
  const evaluate = EXPRESSION_CALL.test(code);
  // Scope can shadow the built-in identifiers. Declared or parameter-like
  // forms are useful leads but cannot establish a runtime blocker.
  const shadowsEnv = /(?:\b(?:const|let|var|function|class|import)\s+(?:process\b|\$env(?![\w$]))|(?:\(|,)\s*(?:process\b|\$env(?![\w$]))\s*(?:[=,)]|=>))/.test(code);
  const shadowsEvaluate = /(?:\b(?:const|let|var|function|class|import)\s+\$evaluateExpression(?![\w$])|\$evaluateExpression\s*\([^()\r\n]*\)\s*\{)/.test(code);
  return {
    env: env ? (shadowsEnv ? 'MANUAL_REVIEW' : 'BLOCKER') : undefined,
    evaluate: evaluate ? (shadowsEvaluate ? 'MANUAL_REVIEW' : 'BLOCKER') : undefined,
  };
}

export function auditN8nUpgrade(graph, labels, index) {
  const findings = [];
  function report(node, rule, version, status, evidence, recommendation, source) {
    findings.push({ rule, version, status, node: labels(node), evidence, recommendation, source });
  }

  for (const node of graph.nodes) {
    const { type: nodeType, raw, config } = node;
    // Removed or excluded types can still appear in disabled steps. Review
    // their import/publish behavior separately from active execution blockers.
    const executionStatus = raw.disabled ? 'MANUAL_REVIEW' : 'BLOCKER';
    const prefix = raw.disabled ? 'Disabled node. ' : '';
    if (nodeType === type('start')) {
      report(node, 'U1', '2.0', executionStatus, prefix + 'The legacy Start node was removed in v2.',
        'Replace it with the appropriate trigger or remove the disabled node.', v2 + '#start-node-removed');
    }
    const replacement = nodeType.startsWith(type('')) && legacy.get(nodeType.slice(type('').length));
    if (replacement) {
      report(node, 'U1', '3.0', executionStatus, prefix + 'This legacy node type was removed in v3.',
        'Migrate this node to ' + replacement + ' and replay the workflow.', v3 + '#removed-nodes');
    }
    if ([type('executecommand'), type('localfiletrigger')].includes(nodeType)) {
      report(node, 'U4', '2.0', executionStatus, prefix + 'This node is excluded by default starting in v2.',
        'Verify the target instance’s node policy and replace the node if unavailable.', v2 + '#disable-executecommand-and-localfiletrigger-nodes-by-default');
    }
    if (raw.disabled) continue;

    if (nodeType === type('code')) {
      // Code node version 1 always used JavaScript, even with a stale language setting.
      const language = raw.typeVersion === 1 ? 'javaScript' : (config.language ?? 'javaScript');
      if (language === 'python') {
        report(node, 'U5', '2.0', 'BLOCKER', 'The Code node selects the removed Pyodide-based Python runtime.',
          'Port the script to native Python with an external runner or to JavaScript.', v2 + '#remove-pyodide-based-python-code-node-and-tool');
      } else if (language === 'javaScript') {
        const signals = scriptEvidence(config.jsCode);
        if (signals.env) {
          report(node, 'U2', '2.0', signals.env, 'The JavaScript refers to a Code-node environment accessor. Access is blocked by default in v2.',
            'Confirm the binding and migrate sensitive input to the instance credential system.', v2 + '#block-environment-variable-access-from-code-node-by-default');
        }
        if (signals.evaluate) {
          report(node, 'U3', '2.0', signals.evaluate, 'The JavaScript contains a call to the expression helper. It fails under v2 secure runner defaults and is removed from Code in v3.',
            'Calculate the value in a node expression or in JavaScript and pass it to the Code step.', v3 + '#evaluateexpression-removed-from-the-code-node');
        }
      }
    }

    if (nodeType === type('executeworkflow')) {
      if (['localFile', 'url'].includes(config.source)) {
        const confirmed = [1, 1.1].includes(raw.typeVersion);
        const evidence = confirmed
          ? 'A legacy Execute Sub-workflow node uses the removed Local File or URL source.'
          : 'The export selects a removed Execute Sub-workflow source, but the reported node version cannot confirm its use.';
        report(node, 'U6', '3.0', confirmed ? 'BLOCKER' : 'MANUAL_REVIEW', evidence,
          'Import the child and select a stored workflow, or use a supported embedded definition.', v3 + '#execute-sub-workflow-node-local-file-and-url-sources-removed');
      }
      if (config.options?.waitForSubWorkflow !== false) {
        const child = index.get(workflowReference(config));
        if (!child || activeWait(child)) {
          const evidence = child
            ? 'The waiting Execute Sub-workflow call resolves to an exported child with an active Wait node.'
            : 'The child workflow cannot be resolved from this export. A waiting child can change the parent output.';
          report(node, 'U7', '2.0', 'MANUAL_REVIEW', evidence,
            'Replay the child’s resume path and verify that the parent handles the child’s final output.', v2 + '#behavior-changes');
        }
      }
    }
    if (nodeType === type('editimage') && [1, 1.1].includes(raw.typeVersion)) {
      report(node, 'U6', '3.0', 'BLOCKER', 'The Edit Image node uses a version removed in v3.',
        'Migrate the node to version 2 and compare its output.', v3 + '#edit-image-node-node-versions-1-and-11-removed');
    }

    if ([type('if'), type('switch')].includes(nodeType) && raw.alwaysOutputData === true) {
      report(node, 'U8', '3.0', 'MANUAL_REVIEW', 'Always Output Data is enabled on a node with multiple outputs.',
        'Test which branches run when some or all outputs are empty.', v3 + '#always-output-data-on-nodes-with-several-outputs');
    }
    if (nodeType === type('slacktrigger')) {
      report(node, 'U8', '3.0', 'MANUAL_REVIEW', 'Slack Trigger activation requires a signing secret in its Slack API credential in v3.',
        'Verify the referenced credential in the instance. A workflow export cannot confirm the stored secret.', v3 + '#slack-api-credential-requires-the-signing-secret');
    }
    if (nodeType === type('compression') && config.operation !== 'compress') {
      report(node, 'U8', '3.0', 'MANUAL_REVIEW', 'The Compression node may decompress archives under lower v3 default limits.',
        'Verify the largest expected archive and file count in the target instance.', v3 + '#lower-compression-node-decompression-limits');
    }
  }

  const blockers = findings.filter((finding) => finding.status === 'BLOCKER').length;
  return {
    summary: { blockers, manualReview: findings.length - blockers },
    findings,
    instanceChecks: upgradeChecklist(),
  };
}
