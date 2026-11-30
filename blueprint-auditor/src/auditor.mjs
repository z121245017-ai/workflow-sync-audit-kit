import { auditN8nUpgrade, upgradeChecklist, workflowIndex } from './n8n-upgrade.mjs';

export const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_VALUES = 60000;
const MAX_NODES = 500;
const MAX_EDGES = 3000;
const MAX_DEPTH = 40;
const MAX_WORKFLOWS = 100;

export class AuditInputError extends Error {}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const slug = (value) => typeof value === 'string' ? value.toLowerCase().replace(/[^a-z0-9]/g, '') : '';
const text = (value) => typeof value === 'string' ? value : '';
const isPositiveNumber = (value) => (typeof value === 'number' || typeof value === 'string') && Number(value) > 0;

function decode(input) {
  if (typeof input !== 'string') return input;
  if (input.length > MAX_INPUT_BYTES || new TextEncoder().encode(input).length > MAX_INPUT_BYTES) {
    throw new AuditInputError('Use an export up to 2 MiB.');
  }
  try {
    return JSON.parse(input.replace(/^\uFEFF/, ''));
  } catch {
    throw new AuditInputError('Invalid JSON. Export the workflow as one JSON document.');
  }
}

// An iterative walk also bounds input supplied by a browser as an already parsed object.
function walk(root, visit) {
  const stack = [[root, '', 0]];
  let count = 0;
  let chars = 0;
  while (stack.length) {
    const [value, key, depth] = stack.pop();
    chars += key.length + (typeof value === 'string' ? value.length : 0);
    if (++count > MAX_VALUES || depth > MAX_DEPTH || chars > MAX_INPUT_BYTES) {
      throw new AuditInputError('The export exceeds the audit size or nesting limit.');
    }
    visit(value, key);
    if (value === null || typeof value !== 'object') continue;
    const entries = Object.entries(value);
    if (entries.length + stack.length + count > MAX_VALUES) {
      throw new AuditInputError('The export contains too many fields.');
    }
    for (const [childKey, child] of entries) stack.push([child, childKey, depth + 1]);
  }
}

function newGraph(platform) {
  return { platform, nodes: [], edgeCount: 0, uncertainTopology: false, errorWorkflow: false };
}

function nodeFor(graph, raw, label, type, config) {
  if (graph.nodes.length >= MAX_NODES) throw new AuditInputError('Use an export with up to 500 nodes.');
  const node = { raw, label, type, config, order: graph.nodes.length + 1, edges: [], scheduled: false };
  graph.nodes.push(node);
  return node;
}

function connect(graph, from, to, guard = false, error = false) {
  if (++graph.edgeCount > MAX_EDGES) throw new AuditInputError('Use an export with up to 3,000 connections.');
  from.edges.push({ to, guard, error });
}

function normalizeMake(blueprint, schedule) {
  const graph = newGraph('make');
  graph.storesIncomplete = blueprint.metadata?.scenario?.dlq === true;
  graph.scheduleKnown = Boolean(slug(schedule?.type));
  const seenIds = new Set();
  function register(raw) {
    if (!isRecord(raw) || typeof raw.module !== 'string' || !raw.module.trim()) {
      throw new AuditInputError('A Make module is missing its module type.');
    }
    if (seenIds.has(raw.id)) graph.uncertainTopology = true;
    if (raw.id !== undefined) seenIds.add(raw.id);
    const node = nodeFor(graph, raw, raw.metadata?.designer?.name ?? raw.name, raw.module.toLowerCase(), {
      ...raw.parameters,
      ...raw.mapper,
    });
    return node;
  }
  function sequence(flow, parents = [], startsOnSchedule = false) {
    for (const raw of flow) {
      const node = register(raw);
      node.scheduled = startsOnSchedule && parents.length === 0;
      parents.forEach((parent) => connect(graph, parent, node, Array.isArray(raw.filter?.conditions) && raw.filter.conditions.length > 0));
      if (Array.isArray(raw.onerror)) {
        // Error directives and their side effects are inspected separately from the success graph.
        sequence(raw.onerror);
      }
      if (Array.isArray(raw.routes)) {
        const ends = raw.routes.flatMap((route) => {
          if (!Array.isArray(route?.flow)) {
            graph.uncertainTopology = true;
            return [node];
          }
          return sequence(route.flow, [node]);
        });
        parents = ends.length ? [...new Set(ends)] : [node];
      } else {
        parents = [node];
      }
    }
    return parents;
  }
  const scheduleType = slug(schedule?.type);
  const scheduled = Boolean(scheduleType && !['immediately', 'ondemand', 'indefinitely'].includes(scheduleType));
  if (Array.isArray(blueprint.flow) && blueprint.flow.length) {
    sequence(blueprint.flow, [], scheduled);
  } else {
    // Flat inventories have no trustworthy order. Inspect their parameters only.
    if (!Array.isArray(blueprint.modules) || !blueprint.modules.length) {
      throw new AuditInputError('The Make blueprint has no modules.');
    }
    blueprint.modules.forEach(register);
    graph.uncertainTopology = true;
  }
  return graph;
}

function normalizeN8n(workflow, allowEmpty = false) {
  const graph = newGraph('n8n');
  graph.errorWorkflow = Boolean(workflow.settings?.errorWorkflow);
  graph.uncertainTopology = !isRecord(workflow.connections);
  const named = new Map();
  for (const raw of workflow.nodes) {
    if (!isRecord(raw) || typeof raw.name !== 'string' || typeof raw.type !== 'string' || !raw.type) {
      throw new AuditInputError('An n8n node is missing its name or type.');
    }
    if (named.has(raw.name)) throw new AuditInputError('The n8n node names must be unique to resolve connections.');
    const node = nodeFor(graph, raw, raw.name, raw.type.toLowerCase(), isRecord(raw.parameters) ? raw.parameters : {});
    if (raw.parameters !== undefined && !isRecord(raw.parameters)) graph.uncertainTopology = true;
    named.set(raw.name, node);
    node.scheduled = /^(?:n8n-nodes-base)\.(?:scheduletrigger|cron|interval)$/.test(node.type);
  }
  for (const [source, ports] of Object.entries(workflow.connections ?? {})) {
    const from = named.get(source);
    if (!from || !isRecord(ports)) {
      graph.uncertainTopology = true;
      continue;
    }
    if (ports.main === undefined) continue;
    if (!Array.isArray(ports.main)) {
      graph.uncertainTopology = true;
      continue;
    }
    const guard = /^n8n-nodes-base\.(?:if|switch|filter)$/.test(from.type) && isRecord(from.config.conditions ?? from.config.rules);
    for (const [port, outputs] of ports.main.entries()) {
      if (outputs === null) continue;
      if (!Array.isArray(outputs)) {
        graph.uncertainTopology = true;
        continue;
      }
      for (const target of outputs) {
        const to = named.get(target?.node);
        if (!to) {
          graph.uncertainTopology = true;
          continue;
        }
        connect(graph, from, to, guard, port === 1 && from.raw.onError === 'continueErrorOutput');
      }
    }
  }
  if (!graph.nodes.length && !allowEmpty) throw new AuditInputError('The n8n workflow has no nodes.');
  return graph;
}

function workflowGraph(root) {
  const wrapper = isRecord(root?.response) && Object.hasOwn(root.response, 'blueprint') ? root.response : root;
  if (isRecord(root) && Array.isArray(root.nodes)) {
    if (Array.isArray(root.flow) || Array.isArray(root.modules) || wrapper?.blueprint !== undefined) {
      throw new AuditInputError('Provide one workflow export at a time.');
    }
    return normalizeN8n(root);
  }
  const blueprint = decode(wrapper?.blueprint ?? root);
  if (blueprint !== root) walk(blueprint, () => {});
  if (isRecord(blueprint) && (Array.isArray(blueprint.flow) || Array.isArray(blueprint.modules))) {
    return normalizeMake(blueprint, wrapper?.scheduling ?? blueprint.scheduling);
  }
  throw new AuditInputError('Unrecognized export. Use Make Blueprint JSON or n8n Workflow JSON.');
}

const SECRET_FIELDS = /^(?:authorization|proxyauthorization|(?:x)?api(?:key|token)|accesskey|xauthtoken|token|accesstoken|refreshtoken|bottoken|clientsecret|secretkey|secret|(?:x)?webhooksecret|signingsecret|password|passwd|privatekey|(?:x)?signature|sig|auth)$/;
const SECRET_SCHEME = /(?:^|[\s"':])(?:Bearer|Basic)\s+([^\r\n"']+)/i;
const HTTP_URLS = /https?:\/\/[^\s<>"'\\]+/gi;
const LONG_KEY = /\b(?:[a-f0-9]{24,}|[a-zA-Z0-9_-]{28,})\b/;
const VAULT_REF = /^(?:=?\{\{\s*(?:\$(?:env|vars|credentials|json|node)|\d+)(?:\.[\w$-]+|\[(['"])[\w$-]+\1\])+\s*\}\}|\$env\.[\w-]+|\$\{[A-Z_][A-Z0-9_]*\}|<redacted>|\[redacted\]|\*{4,})$/i;

function literalSecret(value) {
  if (typeof value !== 'string') return false;
  const material = value.trim().replace(/^=?(?:Bearer|Basic)\s+/i, '');
  return material.length > 0 && !VAULT_REF.test(material);
}

function secretScanner() {
  const values = new Set();
  function save(value) {
    if (!literalSecret(value)) return false;
    const candidate = value.trim();
    values.add(candidate.toLowerCase());
    if (candidate.includes('{{')) {
      for (const match of candidate.matchAll(/(["'])([^"'\\\r\n]+)\1/g)) {
        values.add(match[2].toLowerCase());
      }
    }
    return true;
  }
  function scan(root) {
    const categories = new Set();
    function mark(value, category) {
      if (save(value)) categories.add(category);
    }
    walk(root, (value, key) => {
      if (isRecord(value)) {
        const header = slug(value.name ?? value.key);
        if (SECRET_FIELDS.test(header)) mark(value.value, 'credential parameter');
        return;
      }
      if (typeof value !== 'string') return;
      const name = slug(key);
      if (SECRET_FIELDS.test(name)) mark(value, 'credential parameter');
      const scheme = value.match(SECRET_SCHEME);
      if (scheme) mark(scheme[1].trim(), 'authorization value');
      // n8n supports header JSON supplied as a string as well as a name/value list.
      if (/^(?:jsonheaders|headers|body|jsonbody|query|jsonquery)$/.test(name)) {
        for (const match of value.matchAll(/"([a-z][a-z0-9 _-]{0,35})"\s*:\s*"((?:[^"\\]|\\.)*)"/gi)) {
          if (!SECRET_FIELDS.test(slug(match[1]))) continue;
          try {
            mark(JSON.parse('"' + match[2] + '"'), 'embedded credential');
          } catch {
            mark(match[2], 'embedded credential');
          }
        }
      }
      for (const [candidate] of value.matchAll(HTTP_URLS)) {
        try {
          const url = new URL(candidate);
          if (url.username || url.password) {
            mark(url.username, 'URL credential');
            mark(url.password, 'URL credential');
            mark(decodeURIComponent(url.username), 'URL credential');
            mark(decodeURIComponent(url.password), 'URL credential');
          }
          for (const [param, parameterValue] of url.searchParams) {
            if (SECRET_FIELDS.test(slug(param))) mark(parameterValue, 'URL credential');
          }
        } catch {
          // A malformed URL can still contain credential parameters.
        }
      }
      for (const match of value.matchAll(/(?:[?&]|%3[fF]|%26)([\w-]+)(?:=|%3[dD])([^&#\s"']+)/g)) {
        if (SECRET_FIELDS.test(slug(match[1]))) mark(match[2], 'URL credential');
      }
    });
    return [...categories].sort();
  }
  function safeLabel(value, fallback) {
    if (typeof value !== 'string' || value.length > 80) return fallback;
    // Plain display labels are useful for locating nodes. Drop credential-like, URL-like,
    // markup and control characters even when they were not parsed as parameters.
    const label = value.trim();
    if (!/^[\p{L}\p{N} ._()#-]{1,80}$/u.test(label) ||
        !/[\p{L}]/u.test(label) || LONG_KEY.test(label) ||
        /(?:\b(?:bearer|basic|https?|ftp|www)\b|\b[\w-]+\.[a-z]{2,}\b)/i.test(label)) return fallback;
    const folded = label.toLowerCase();
    for (const secret of values) if (folded.includes(secret)) return fallback;
    return label;
  }
  function safeId(value) {
    if (!Number.isSafeInteger(value) || value <= 0) return '';
    const id = String(value);
    return values.has(id) ? '' : id;
  }
  return { scan, safeLabel, safeId };
}

const N8N_PREFIX = 'n8n-nodes-base.';
const CONNECTORS = new Map([
  ['airtable', 'airtable'], ['googlesheets', 'sheets'], ['capsulecrm', 'capsule'],
  ['hubspot', 'hubspot'], ['salesforce', 'salesforce'], ['quickbooks', 'quickbooks'],
  ['quickbooksonline', 'quickbooks'], ['notion', 'notion'], ['datastore', 'datastore'],
  ['datatable', 'datatable'], ['postgres', 'postgres'],
]);
const COLLECTION_PATH = /\/(?:orders|transactions|sales|payments|charges|refunds|invoices|contacts|customers|users|items|products|records|rows|events|search)(?:\.json)?\/?$/i;

function namedFields(config) {
  const fields = new Map();
  for (const [key, value] of Object.entries(config)) fields.set(slug(key), value);
  for (const key of ['options', 'additionalFields']) {
    if (!isRecord(config[key])) continue;
    for (const [field, value] of Object.entries(config[key])) {
      if (!fields.has(slug(field))) fields.set(slug(field), value);
    }
  }
  return fields;
}

function locator(value) {
  if (isRecord(value) && value.__rl === true) value = value.value;
  if (typeof value === 'string' && value.trim() && !/(?:\{\{|\$json|\$node|^=)/i.test(value)) {
    return value.trim();
  }
  return Number.isSafeInteger(value) ? String(value) : '';
}

function targetFor(connector, fields) {
  function first(keys) {
    return keys.map((key) => locator(fields.get(key))).find(Boolean) ?? '';
  }
  if (connector === 'airtable') {
    const base = first(['base', 'baseid']);
    const table = first(['table', 'tableid', 'tablename']);
    return base && table ? JSON.stringify([connector, base, table]) : '';
  }
  if (connector === 'sheets') {
    const doc = first(['documentid', 'spreadsheetid', 'spreadsheet']);
    const tab = first(['sheetname', 'sheet', 'sheetid', 'sheettitle']);
    return doc && tab ? JSON.stringify([connector, doc, tab]) : '';
  }
  return '';
}

function classify(node, platform) {
  const config = node.config;
  const fields = namedFields(config);
  const make = platform === 'make';
  const [app, makeOperation = ''] = node.type.split(':');
  const native = node.type.startsWith(N8N_PREFIX);
  const nodeType = native ? node.type.slice(N8N_PREFIX.length) : '';
  const triggerConnector = nodeType.replace(/trigger$/, '');
  const connector = CONNECTORS.get(slug(make ? app : triggerConnector));
  const http = make ? /^http(?:-v[0-9]+)?$/.test(app) : nodeType === 'httprequest';
  const method = config.method === undefined ? 'GET' : text(config.method).toUpperCase();
  const operation = slug(make ? makeOperation : config.operation ?? config.action);
  const trigger = make ? (app === 'gateway' || /^(?:action)?(?:watch|trigger|webhook)/.test(operation))
    : (native && (/(?:trigger|webhook)$/.test(nodeType) || ['cron', 'interval', 'formtrigger'].includes(nodeType)));
  const updateTrigger = trigger && connector &&
    (/watch(?:updated|modified)/.test(operation) ||
     (make && /watch(?:records|rows)/.test(operation) && /(?:modified|updated)/i.test(text(config.triggerField ?? config.event))) ||
     (!make && /(?:update|change|modify)/.test(slug(config.event))));
  const createsViaConnector = Boolean(connector && /^(?:action)?(?:create|append(?!orupdate)|add(?:a)?(?:row|record|contact|invoice)|insert(?!orupdate))/.test(operation));
  const upsert = Boolean(connector && /(?:upsert|appendorupdate|insertorupdate|updateorcreate)/.test(operation));
  const write = createsViaConnector || upsert || Boolean(connector && /^(?:action)?(?:update|delete|set(?:a)?cell|modify)/.test(operation)) ||
    (http && /^(?:POST|PUT|PATCH|DELETE)$/.test(method));
  const lookup = Boolean(connector && /^(?:action)?(?:lookup|search|get(?:row|record)|find)/.test(operation));
  const url = typeof config.url === 'string' ? config.url : '';
  const queryPath = url.split(/[?#]/, 1)[0];
  const collectionEndpoint = COLLECTION_PATH.test(queryPath);
  const listHttp = http && method === 'GET' && collectionEndpoint;
  const create = createsViaConnector || (http && method === 'POST' && collectionEndpoint && !/\/search\/?$/i.test(queryPath));
  const list = listHttp || Boolean(connector && /^(?:action)?(?:list|search|getall|readrows)/.test(operation));
  const opaque = make ? /^(?:code|customjs|scenarios?):/.test(node.type)
    : (!native || /^(?:executeworkflow|code|function|functionitem)$/.test(nodeType));
  const external = http && (method !== 'GET' && /(?:webhook|\/hook(?:[/?#]|$))/i.test(url) || !/^(?:GET|HEAD|POST|PUT|PATCH|DELETE)$/.test(method));
  const idempotencyHeader = (() => {
    let present = false;
    if (!http || !write) return false;
    walk(config, (value, key) => {
      if ((slug(key) === 'idempotencykey' && typeof value === 'string' && value.trim()) ||
          (isRecord(value) && slug(value.name ?? value.key) === 'idempotencykey' && typeof value.value === 'string' && value.value.trim())) {
        present = true;
      }
    });
    return present;
  })();
  return { connector, trigger, updateTrigger, create, upsert, write, lookup, list, opaque, external,
    delay: (make ? node.type === 'util:functionsleep' : nodeType === 'wait') &&
      isPositiveNumber(config.duration ?? config.amount),
    dynamicRead: http && method === 'GET' && queryPath.includes('{{'),
    fields, idempotencyHeader, target: targetFor(connector, fields) };
}

const LOOKUP = 1;
const CONDITIONAL = 2;
const OPAQUE = 4;
const DELAY = 8;

function eachPath(start, visit) {
  const stack = [[start, 0]];
  const seen = new Map();
  while (stack.length) {
    const [node, flags] = stack.pop();
    const bit = 1 << flags;
    const visited = seen.get(node) ?? 0;
    if (visited & bit) continue;
    seen.set(node, visited | bit);
    visit(node, flags);
    let downstream = flags;
    if (!node.raw.disabled) {
      if (node.info.lookup) downstream |= LOOKUP;
      if (node.info.opaque || node.info.external) downstream |= OPAQUE;
      if (node.info.delay) downstream |= DELAY;
    }
    for (const { to, guard, error } of node.edges) {
      if (!error) stack.push([to, downstream | (guard && !node.raw.disabled ? CONDITIONAL : 0)]);
    }
  }
}

const RECOMMENDATIONS = {
  H1: 'Use an atomic upsert or a unique external event key. Replay the same event and count the destination rows.',
  H2: 'Record failed writes with their event IDs. Exercise 429 and 5xx failures, then verify retry and recovery.',
  H3: 'Separate the source and destination, or filter writes made by this workflow. Replay a workflow-generated update.',
  H4: 'Move the value to the platform credential store. If it was live and shared, rotate it and re-export.',
  H5: 'Walk all pages or reconcile from a durable cursor. Check that request pacing and retry honor the API limits.',
  SCOPE: 'Review the referenced flow, execution settings, or dynamic step in the authorized environment.',
};

function concreteKey(node) {
  const keys = ['matchingcolumns', 'fieldstomergeon', 'conflictcolumns', 'uniquekey', 'updatekey', 'externalidfield', 'keyfield'];
  for (const key of keys) {
    const value = node.info.fields.get(key) ?? node.raw.parameters?.columns?.[key === 'matchingcolumns' ? 'matchingColumns' : key];
    if (Array.isArray(value) ? value.some((entry) => typeof entry === 'string' && entry.trim()) : typeof value === 'string' && value.trim()) {
      return true;
    }
  }
  return false;
}

function collectPathSignals(graph) {
  const seenFromTrigger = new Set();
  const createPaths = new Map();
  const writebacks = new Map();
  const scheduledNodes = new Set();
  const unpacedScheduledNodes = new Set();
  for (const start of graph.nodes) {
    if (start.raw.disabled || (!start.info.trigger && !start.scheduled)) continue;
    eachPath(start, (node, flags) => {
      if (node.raw.disabled) return;
      seenFromTrigger.add(node);
      if (start.scheduled) {
        scheduledNodes.add(node);
        if (!(flags & DELAY)) unpacedScheduledNodes.add(node);
      }
      if (node.info.create) {
        const uncertain = graph.uncertainTopology || Boolean(flags & OPAQUE) ||
          Boolean((flags & LOOKUP) && (flags & CONDITIONAL));
        if (!createPaths.has(node) || !uncertain) createPaths.set(node, uncertain);
      }
      if (!start.info.updateTrigger || !node.info.write ||
          node.info.connector !== start.info.connector || node === start) return;
      const startTarget = start.info.target;
      const writeTarget = node.info.target;
      if (startTarget && writeTarget && startTarget !== writeTarget) return;
      const uncertain = !startTarget || !writeTarget || graph.uncertainTopology ||
        Boolean(flags & (CONDITIONAL | OPAQUE));
      if (!writebacks.has(node) || !uncertain) writebacks.set(node, uncertain);
    });
  }
  return { seenFromTrigger, createPaths, writebacks, scheduledNodes, unpacedScheduledNodes };
}

function auditWriteErrors(graph, node, report) {
  const { raw, config } = node;
  if (graph.platform === 'make') {
    const handlers = Array.isArray(raw.onerror) ? raw.onerror : [];
    const directives = handlers.map((step) => String(step?.module ?? '').toLowerCase());
    if (directives.some((type) => /(?:^|:)(?:resume|ignore)$/.test(type))) {
      report(node, 'H2', 'MANUAL_REVIEW', 'An error directive can resume the flow or skip the failed bundle. Confirm it records the original event for recovery.');
      return;
    }
    if (handlers.length || graph.storesIncomplete) {
      report(node, 'H2', 'MANUAL_REVIEW', 'Error routing or incomplete execution storage is present. Recovery of this write is not established by the export.');
    } else {
      report(node, 'H2', 'RISK', 'No error route or incomplete execution storage is visible for this write.');
    }
    return;
  }
  const continuation = raw.continueOnFail === true || raw.onError === 'continueRegularOutput' ||
    config.options?.response?.response?.neverError === true || config.options?.neverError === true;
  if (continuation) {
    report(node, 'H2', 'RISK', 'The write can continue on the normal output after an error. No failed-write recovery can be established from this setting.');
    return;
  }
  if (node.edges.some(({ error, to }) => error && !to.raw.disabled) || graph.errorWorkflow || raw.retryOnFail === true) {
    report(node, 'H2', 'MANUAL_REVIEW', 'Retry or error routing is visible. Confirm that a final failure is recorded and can be replayed.');
  } else {
    report(node, 'H2', 'RISK', 'No retry, connected error output, or error workflow is visible for this write.');
  }
}

function paginationEvidence(node) {
  const { fields } = node.info;
  const pagination = fields.get('pagination');
  const settings = pagination?.pagination ?? pagination;
  const mode = slug(settings?.paginationMode);
  if (fields.get('returnall') === true) return true;
  if (mode === 'responsecontainsnexturl') return typeof settings.nextURL === 'string' && Boolean(settings.nextURL.trim());
  if (mode === 'updateaparameterineachrequest') {
    return Array.isArray(settings.parameters?.parameters) && settings.parameters.parameters.some((parameter) =>
      typeof parameter?.value === 'string' && /(?:\$pageCount|\$response)/.test(parameter.value));
  }
  return false;
}

function rateEvidence(node) {
  const { fields } = node.info;
  const batching = fields.get('batching');
  return isPositiveNumber(batching?.batch?.batchInterval) || isPositiveNumber(batching?.batchInterval);
}

function cursorEvidence(node) {
  const names = /^(?:since|updatedafter|updatedsince|updatedatmin|updatedmin|modifiedafter|startingafter|cursor)$/;
  let present = false;
  walk(node.config, (entry, key) => {
    if (typeof entry === 'string' && names.test(slug(key)) && /\{\{.+\}\}/s.test(entry)) present = true;
    if (isRecord(entry) && names.test(slug(entry.name ?? entry.key)) &&
        typeof entry.value === 'string' && /\{\{.+\}\}/s.test(entry.value)) present = true;
  });
  return present;
}

function auditScheduledRead(node, report, upstreamDelay) {
  const pagination = paginationEvidence(node);
  const cursor = cursorEvidence(node);
  const rate = rateEvidence(node) || upstreamDelay;
  if (pagination && rate) {
    report(node, 'H5', 'MANUAL_REVIEW', 'Paging and a pacing control are visible. Confirm that the cursor advances to the last page and that pacing applies to page requests.');
  } else if (pagination || cursor || rate) {
    const gaps = [];
    if (!pagination) gaps.push('full-page traversal');
    if (!rate) gaps.push('request pacing');
    report(node, 'H5', 'MANUAL_REVIEW', 'Some controls are visible. Confirm ' + gaps.join(' and ') + ' for the scheduled read.');
  } else {
    report(node, 'H5', 'RISK', 'This scheduled collection read has no visible pagination, moving time window, or request pacing.');
  }
}

function inspectGraphs(graphs) {
  const scanner = secretScanner();
  for (const graph of graphs) {
    for (const node of graph.nodes) {
      const { raw } = node;
      node.secrets = scanner.scan({
        parameters: raw.parameters,
        mapper: raw.mapper,
        credentials: raw.credentials,
        filter: raw.filter,
      });
      node.info = classify(node, graph.platform);
    }
  }
  return scanner;
}

function auditGraph(graph, scanner, index = new Map()) {
  const findings = [];
  function safeNode(node) {
    const prefix = graph.platform === 'make' ? 'Module ' : 'Node ';
    const id = node && graph.platform === 'make' ? scanner.safeId(node.raw.id) : '';
    const ref = node ? graph.platform + ':' + (id || '#' + node.order) : graph.platform;
    const label = node ? scanner.safeLabel(node.label, prefix + (id || node.order)) : 'Workflow';
    return { ref, label };
  }
  function report(node, rule, status, evidence) {
    findings.push({ rule, status, node: safeNode(node), evidence, recommendation: RECOMMENDATIONS[rule] });
  }
  if (!graph.nodes.length) {
    report(null, 'SCOPE', 'MANUAL_REVIEW', 'The exported workflow has no nodes to audit.');
  } else if (graph.uncertainTopology) {
    report(null, 'SCOPE', 'MANUAL_REVIEW', 'Some connections are absent, ambiguous, or unresolvable. The audit cannot establish every execution path.');
  }
  const { seenFromTrigger, createPaths, writebacks, scheduledNodes, unpacedScheduledNodes } = collectPathSignals(graph);
  for (const node of graph.nodes) {
    const { info } = node;
    // Disabled nodes can still leak literal credentials when the export is shared.
    if (node.secrets.length) {
      report(node, 'H4', 'RISK', 'Potential literal credential material in the export (' + node.secrets.join(', ') + '). Values redacted.');
    }
    if (node.raw.disabled) continue;
    if (info.external || info.opaque) {
      report(node, 'SCOPE', 'MANUAL_REVIEW', 'An external, scripted, or unsupported step cannot be inspected from this export.');
    }
    if (createPaths.has(node) && !info.idempotencyHeader) {
      const review = createPaths.get(node);
      report(node, 'H1', review ? 'MANUAL_REVIEW' : 'RISK', review
        ? 'The create path has conditional lookup or opaque logic. Confirm that every retry is gated by the same stable event key.'
        : 'A trigger can reach this create or append without a visible idempotent write or a gated lookup.');
    } else if (seenFromTrigger.has(node) && (info.upsert && !concreteKey(node) || info.create && info.idempotencyHeader)) {
      report(node, 'H1', 'MANUAL_REVIEW', 'An upsert or idempotency parameter is visible. Confirm that it uses a stable, unique key and the destination enforces it.');
    }
    if (info.write) auditWriteErrors(graph, node, report);
    if (writebacks.has(node)) {
      const review = writebacks.get(node);
      report(node, 'H3', review ? 'MANUAL_REVIEW' : 'RISK', review
        ? 'An update trigger reaches a write for the same connector. A dynamic target or intervening logic prevents a conclusive comparison.'
        : 'An update trigger reaches a write to the same configured table without visible intervening gating.');
    }
    if (scheduledNodes.has(node)) {
      if (info.list) auditScheduledRead(node, report, !unpacedScheduledNodes.has(node));
      else if (info.dynamicRead) {
        report(node, 'H5', 'MANUAL_REVIEW', 'The scheduled HTTP target depends on an expression. Confirm whether the resolved endpoint must be paginated or paced.');
      }
    } else if (graph.platform === 'make' && !graph.scheduleKnown && info.list && !seenFromTrigger.has(node)) {
      report(node, 'H5', 'MANUAL_REVIEW', 'The Make blueprint omits the schedule. If this collection read runs periodically, check pagination, source windows, and pacing.');
    }
  }
  const risk = findings.filter(({ status }) => status === 'RISK').length;
  const manualReview = findings.length - risk;
  const result = {
    platform: graph.platform,
    status: risk ? 'RISK_FOUND' : manualReview ? 'MANUAL_REVIEW' : 'NO_SIGNALS',
    summary: { nodes: graph.nodes.length, risk, manualReview },
    findings,
  };
  if (graph.platform === 'n8n') result.upgrade = auditN8nUpgrade(graph, safeNode, index);
  return result;
}

function auditBatch(workflows) {
  if (!workflows.length || workflows.length > MAX_WORKFLOWS) {
    throw new AuditInputError('Use an n8n batch with 1 to ' + MAX_WORKFLOWS + ' workflows.');
  }
  const graphs = workflows.map((workflow, offset) => {
    const entry = offset + 1;
    if (!isRecord(workflow) || !Array.isArray(workflow.nodes) ||
        Array.isArray(workflow.flow) || Array.isArray(workflow.modules) || workflow.blueprint !== undefined) {
      throw new AuditInputError('Invalid n8n workflow in batch entry ' + entry + '.');
    }
    try {
      return normalizeN8n(workflow, true);
    } catch (error) {
      if (!(error instanceof AuditInputError)) throw error;
      throw new AuditInputError('Invalid n8n workflow in batch entry ' + entry + '. ' + error.message);
    }
  });
  const byId = workflowIndex(workflows);
  const scanner = inspectGraphs(graphs);
  const summary = { workflows: workflows.length, nodes: 0, risk: 0, manualReview: 0 };
  const upgrade = { summary: { blockers: 0, manualReview: 0 }, instanceChecks: upgradeChecklist() };
  const entries = graphs.map((graph, offset) => {
    const result = auditGraph(graph, scanner, byId);
    for (const key of ['nodes', 'risk', 'manualReview']) summary[key] += result.summary[key];
    for (const key of ['blockers', 'manualReview']) upgrade.summary[key] += result.upgrade.summary[key];
    const index = offset + 1;
    return { index, label: 'Workflow ' + index, result };
  });
  return {
    kind: 'batch', platform: 'n8n',
    status: summary.risk ? 'RISK_FOUND' : summary.manualReview ? 'MANUAL_REVIEW' : 'NO_SIGNALS',
    summary, workflows: entries, upgrade,
  };
}

export function auditWorkflow(input) {
  const root = decode(input);
  walk(root, () => {});
  const batch = Array.isArray(root) ? root :
    isRecord(root) && !Array.isArray(root.nodes) && !Array.isArray(root.flow) &&
      !Array.isArray(root.modules) && root.blueprint === undefined && Array.isArray(root.workflows)
      ? root.workflows : null;
  if (batch) return auditBatch(batch);
  const graph = workflowGraph(root);
  return auditGraph(graph, inspectGraphs([graph]));
}

function appendUpgrade(lines, upgrade, { includeChecklist = true, includeDetails = true } = {}) {
  if (!upgrade) return;
  lines.push('', '## n8n upgrade checks', '',
    upgrade.summary.blockers + ' blockers against documented defaults · ' + upgrade.summary.manualReview + ' manual checks',
    '', 'Scope: these checks use exported workflow evidence and version-specific defaults. Confirm the target instance configuration and replay before upgrading.');
  if (includeDetails) {
    const findings = upgrade.findings ?? [];
    const visible = ['BLOCKER', 'MANUAL_REVIEW']
      .flatMap((status) => findings.filter((finding) => finding.status === status)).slice(0, 10);
    for (const { rule, version, status, node, evidence, recommendation, source } of visible) {
      const label = node.label.replace(/([_\\])/g, '\\$1');
      lines.push('- **' + rule + ' · v' + version + ' · ' + status + '** · ' + label + ' (' + node.ref + ') — ' +
        evidence + ' ' + recommendation + ' [n8n documentation](' + source + ')');
    }
    if (findings.length > visible.length) {
      lines.push('', (findings.length - visible.length) + ' further upgrade findings are available in the JSON report.');
    }
  }
  if (!includeChecklist) return;
  lines.push('', '### Instance checklist', '');
  for (const { version, description, source } of upgrade.instanceChecks) {
    lines.push('- v' + version + ' · ' + description + ' [n8n documentation](' + source + ')');
  }
}

export function renderMarkdown(result) {
  if (result.kind === 'batch') {
    const lines = [
      '# Workflow blueprint audit', '',
      'n8n batch · ' + result.summary.workflows + ' workflows · ' + result.summary.nodes + ' nodes', '',
      '| Workflow | Sync risks | Sync manual checks | Upgrade blockers | Upgrade manual checks |',
      '|---|---:|---:|---:|---:|',
      ...result.workflows.map(({ label, result: workflow }) => '| ' + label + ' | ' +
        workflow.summary.risk + ' | ' + workflow.summary.manualReview + ' | ' +
        workflow.upgrade.summary.blockers + ' | ' + workflow.upgrade.summary.manualReview + ' |'),
    ];
    appendUpgrade(lines, result.upgrade, { includeDetails: false });
    for (const { label, result: workflow } of result.workflows) {
      lines.push('', '## ' + label, ...renderSingle(workflow, false).slice(2));
    }
    return lines.join('\n') + '\n';
  }
  return renderSingle(result, true).join('\n') + '\n';
}

function renderSingle(result, includeChecklist) {
  const platform = result.platform === 'make' ? 'Make' : 'n8n';
  const { nodes, risk, manualReview } = result.summary;
  const lines = [
    '# Workflow blueprint audit',
    '',
    platform + ' · ' + nodes + ' nodes · ' + risk + ' risk signals · ' + manualReview + ' manual checks',
    '',
    'Scope: static review of the exported configuration. Runtime behavior requires an authorized replay.',
    '',
  ];
  const priorities = ['RISK', 'MANUAL_REVIEW'];
  const visible = priorities.flatMap((status) => result.findings.filter((finding) => finding.status === status)).slice(0, 10);
  for (const { rule, status, node, evidence, recommendation } of visible) {
    const label = node.label.replace(/([_\\])/g, '\\$1');
    lines.push('- **' + rule + ' · ' + status + '** · ' + label + ' (' + node.ref + ') — ' + evidence + ' ' + recommendation);
  }
  if (result.findings.length > 10) {
    lines.push('', (result.findings.length - 10) + ' additional findings are available in the JSON report.');
  } else if (!result.findings.length) {
    lines.push('No risk signals matched the supported rules. Verify the four replay checks before relying on the workflow.');
  }
  appendUpgrade(lines, result.upgrade, { includeChecklist });
  return lines;
}
