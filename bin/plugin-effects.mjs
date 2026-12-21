import jsonc from 'jsonc-parser';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDocument, planEdit } from './config-document.mjs';

const matches = (selector, id) => selector === '*'
  || (selector.endsWith('.*') ? id.startsWith(selector.slice(0, -1)) : selector === id);
const editable = document => ['editable', 'empty', 'absent'].includes(document.status);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identity = observation => observation.physicalId ?? observation.path;
const entriesFor = (document, key) => (key === 'plugin' ? document.legacy : document.plugins)?.entries ?? [];

/** Match owned package specs without resolving packages, aliases or paths. */
export function isCorvusSpec(spec) {
  return typeof spec === 'string' && (spec === 'corvus-ai' || spec.startsWith('corvus-ai@'));
}

/** Match the recognized entry descriptions returned by readDocument. */
export function isCorvusEntry(entry, key) {
  return isCorvusSpec(entry.spec) && (entry.form === 'string'
    || (key === 'plugins' && entry.form === 'object') || (key === 'plugin' && entry.form === 'tuple'));
}

/** Resolve a configured local spec against its config path, or return an unidentified local form. */
export function localPluginPath(spec, configPath) {
  if (typeof spec !== 'string') return null;
  const direct = spec.startsWith('file://') || spec.startsWith('./') || spec.startsWith('../') || path.isAbsolute(spec);
  if (!direct) return /^(?:file:|~(?:[/\\]|$)|\.{1,2}(?:\\|$)|[a-zA-Z]:|\\)/i.test(spec) ? { reason: 'indirect-path' } : null;
  if (/\{(?:env|file):[^}]+\}/.test(spec)) return { reason: 'substitution' };
  try {
    if (spec.startsWith('file://')) decodeURIComponent(new URL(spec).pathname);
    const target = spec.startsWith('file://') ? fileURLToPath(spec)
      : spec.startsWith('./') || spec.startsWith('../') ? path.resolve(path.dirname(configPath), spec) : spec;
    if (path.resolve(target) !== target) return { reason: 'version-dependent-path' };
    return { path: target };
  } catch { return { reason: 'invalid-path' }; }
}

/** Classify an entry using its package spec or the caller's read-only localIdentity inspection. */
export function identifyEntry(entry, key, localIdentity) {
  if (isCorvusEntry(entry, key)) return { kind: 'corvus', editable: key === 'plugins' };
  if (!localPluginPath(entry.spec, '/config/opencode.json')) return { kind: 'other', editable: false };
  return { kind: localIdentity?.status === 'identified' ? localIdentity.name === 'corvus-ai' ? 'corvus' : 'other'
    : localIdentity?.status === 'ignored' ? 'local-ignored' : 'local-unidentified', editable: false,
    localIdentity: localIdentity ?? { status: 'unidentified' } };
}

function valueOf(document, entry) {
  if (typeof document.text !== 'string' || !entry.span) return undefined;
  return jsonc.parse(document.text.slice(entry.span.offset, entry.span.offset + entry.span.length), [], { allowTrailingComma: true });
}

function loadable(document, entry, key) {
  if (entry.form === 'string') return typeof entry.spec === 'string';
  const value = valueOf(document, entry);
  if (key === 'plugin') return entry.form === 'tuple' && Array.isArray(value)
    && value.length === 2 && typeof value[0] === 'string' && record(value[1]);
  return entry.form === 'object' && record(value) && typeof value.package === 'string'
    && (!Object.hasOwn(value, 'options') || record(value.options));
}

function reference(observation, position, key, entry) {
  return {
    id: `${position}:${key}:${entry.index}`, path: observation.path, scope: observation.scope,
    physicalId: identity(observation), key, form: entry.form, index: entry.index,
    ...(entry.spec === undefined ? {} : { spec: entry.spec }), ...(entry.span ? { span: { ...entry.span } } : {}),
  };
}

function documentQualifications(observations) {
  const qualifications = [];
  const physical = new Map();
  for (const observation of observations) {
    const { document, path } = observation;
    if (!editable(document)) qualifications.push({ code: 'not-editable-document', path, status: document.status });
    else if (document.certainty !== 'resolved') qualifications.push({
      code: document.certainty === 'environment-dependent' ? 'environment-dependent' : 'unresolved-document', path,
    });
    const prior = physical.get(identity(observation));
    if (prior && (prior.text !== document.text || prior.certainty !== document.certainty || prior.status !== document.status)) {
      qualifications.push({ code: 'inconsistent-alias', path });
    }
    physical.set(identity(observation), document);
  }
  return qualifications;
}

/** Predict each Corvus entry's host effect from observations in host load order;
 * effects that depend on unknown documents or sources are unresolved. */
export function modelPluginEffects(observations, { uninspectedSources = [], discoveryQualifications = [] } = {}) {
  const qualifications = [...documentQualifications(observations), ...discoveryQualifications.map(item => ({ ...item }))];
  for (const source of new Set(uninspectedSources)) qualifications.push({ code: 'uninspected-source', source });
  const entries = [];
  const skipped = [];
  const packages = new Map();
  let enabled = false;
  let disabledBy = null;
  for (const [position, observation] of observations.entries()) {
    for (const key of ['plugin', 'plugins']) {
      for (const entry of entriesFor(observation.document, key)) {
        const ref = reference(observation, position, key, entry);
        const identification = identifyEntry(entry, key, observation.localIdentities?.[entry.spec]);
        const corvus = identification.kind === 'corvus';
        if (identification.localIdentity) ref.localIdentity = { ...identification.localIdentity };
        if (!loadable(observation.document, entry, key)) {
          skipped.push({ ...ref, reason: { code: 'malformed-entry' } });
          if (corvus) entries.push({ ...ref, kind: 'corvus', effect: 'disabled', reason: { code: 'malformed-entry' } });
          continue;
        }
        if (identification.kind === 'local-unidentified') {
          qualifications.push({ code: 'unidentified-local-entry', entry: ref.id, path: ref.path, spec: ref.spec });
          entries.push({ ...ref, kind: identification.kind, effect: 'unresolved', reason: { code: 'unidentified-local-entry' } });
          continue;
        }
        if (identification.kind === 'local-ignored') {
          entries.push({ ...ref, kind: identification.kind, effect: 'disabled', reason: { code: 'configured-file' } });
          continue;
        }
        const removal = entry.form === 'string' && entry.spec.startsWith('-');
        const target = removal ? entry.spec.slice(1) : entry.spec;
        if (removal && !target) {
          qualifications.push({ code: 'invalid-removal-directive', entry: ref.id, path: ref.path });
          continue;
        }
        const selector = !corvus && matches(target, 'corvus');
        if (selector) {
          const affected = [...packages.values()].map(item => item.id);
          const directive = {
            ...ref, kind: 'selector', action: removal ? 'remove' : 'enable', affected,
            effect: removal ? 'disabled' : 'active',
            reason: { code: affected.length ? removal ? 'selector-disabled' : 'selector-enabled' : 'selector-no-match' },
          };
          entries.push(directive);
          if (affected.length) {
            enabled = !removal;
            disabledBy = removal ? directive.id : null;
          } else if (!removal && target === 'corvus') {
            qualifications.push({ code: 'unknown-selector-target', entry: ref.id, path: ref.path });
          }
          continue;
        }
        if (!corvus) continue;
        const item = { ...ref, kind: 'corvus', effect: 'active', reason: { code: 'loaded' } };
        const packageTarget = ref.localIdentity?.path ?? entry.spec;
        const previous = packages.get(packageTarget);
        if (previous) {
          previous.effect = 'deduplicated';
          previous.reason = { code: 'exact-target-replaced', winner: item.id };
        }
        entries.push(item);
        packages.set(packageTarget, item);
        enabled = true;
        disabledBy = null;
      }
    }
  }
  const candidates = [...packages.values()];
  const winner = enabled ? candidates[0] : undefined;
  for (const item of candidates) {
    if (!enabled) {
      item.effect = 'disabled';
      item.reason = { code: 'disabled-by-selector', directive: disabledBy };
    } else if (item !== winner) {
      item.effect = 'failed-duplicate';
      item.reason = { code: 'duplicate-plugin-id', winner: winner.id };
    }
  }
  const unresolved = qualifications.some(item => item.code !== 'environment-dependent');
  if (unresolved) {
    for (const item of entries) {
      item.predictedEffect = item.effect;
      item.effect = 'unresolved';
      item.reason = { code: 'unresolved-dependency', dependency: qualifications.find(item => item.code !== 'environment-dependent') };
    }
  }
  return {
    entries, skipped, qualifications,
    certainty: unresolved ? 'unresolved' : qualifications.length ? 'environment-dependent' : 'resolved',
    loaded: {
      spec: unresolved ? null : winner?.spec ?? null, entry: unresolved ? null : winner?.id ?? null,
      effect: unresolved ? 'unresolved' : winner ? 'active' : candidates.length ? 'disabled' : 'absent',
      qualified: qualifications.length > 0,
    },
  };
}

function groupsFor(observations, { leaveUnresolved = false } = {}) {
  const groups = new Map();
  const blocked = [];
  for (const observation of observations.filter(item => item.scope === 'global')) {
    const { document, path, physicalId } = observation;
    if (typeof physicalId !== 'string' || !physicalId) blocked.push({ code: 'missing-physical-identity', path });
    if (!editable(document) && !(leaveUnresolved && document.status === 'unresolved')) blocked.push({ code: 'not-editable-document', path, status: document.status });
    const previous = groups.get(identity(observation));
    if (previous) {
      if (previous.document.text !== document.text || previous.document.certainty !== document.certainty
        || previous.document.status !== document.status) blocked.push({ code: 'inconsistent-alias', path });
      previous.paths.push(path);
    } else groups.set(identity(observation), { physicalId, path, paths: [path], document, operations: [] });
  }
  for (const observation of observations.filter(item => item.scope === 'other')) {
    if (groups.has(identity(observation))) blocked.push({ code: 'other-scope-alias', path: observation.path });
  }
  if (!groups.size) blocked.push({ code: 'missing-global-documents' });
  return { groups: [...groups.values()], blocked };
}

function renderPlan(observations, groups, blocked, options, spec) {
  const current = modelPluginEffects(observations, options);
  const changes = [];
  const replacements = new Map();
  if (!blocked.length) {
    for (const group of groups.filter(item => item.operations.length)) {
      const rendered = planEdit(group.document, group.operations, { env: options.env });
      if (rendered.refused) {
        blocked.push({ code: 'edit-refused', path: group.path, refusal: rendered.refused });
        break;
      }
      const document = readDocument(rendered.text, { env: options.env });
      replacements.set(group.physicalId, document);
      if (rendered.text !== group.document.text) changes.push({
        physicalId: group.physicalId, path: group.path, paths: [...group.paths], operations: group.operations,
        expected: group.document.text, next: rendered.text, certainty: document.certainty,
      });
    }
  }
  const predicted = blocked.length ? current : modelPluginEffects(observations.map(observation => ({
    ...observation, document: replacements.get(identity(observation)) ?? observation.document,
  })), options);
  return {
    changes: blocked.length ? [] : changes, blocked, current, predicted,
    installed: !blocked.length && spec !== undefined && predicted.loaded.effect === 'active' && predicted.loaded.spec === spec,
  };
}

function dropEmptiedKey(group, options) {
  const removed = group.operations.filter(op => op.type === 'remove').length;
  if (!removed || removed !== group.document.plugins.entries.length) return;
  const preview = planEdit(group.document, group.operations, { env: options.env });
  if (!preview.refused && !readDocument(preview.text, { env: options.env }).plugins.hasComments) group.operations.push({ type: 'drop' });
}

/** Plan the install edit once per physical global document, keeping the first entry the host would load and
 * leaving entries it skips as written; one unsafe global document or refused edit blocks the whole plan. */
export function planInstall(observations, spec, options = {}) {
  const { groups, blocked } = groupsFor(observations);
  if (!isCorvusSpec(spec) || !spec.startsWith('corvus-ai@') || spec.length === 'corvus-ai@'.length) {
    blocked.push({ code: 'invalid-pin' });
  }
  const loadableEntries = group => group.document.plugins.entries.filter(entry => isCorvusEntry(entry, 'plugins')
    && loadable(group.document, entry, 'plugins'));
  let first;
  for (const group of groups) {
    for (const entry of loadableEntries(group)) {
      if (!first) first = { group, entry };
    }
  }
  if (first) {
    first.group.operations.push({ type: 'replace', index: first.entry.index, spec });
    for (const group of groups) {
      const others = loadableEntries(group).filter(entry => !(group === first.group && entry === first.entry));
      for (const entry of [...others].reverse()) group.operations.push({ type: 'remove', index: entry.index });
    }
  } else {
    const existing = groups.filter(group => group.document.status !== 'absent');
    const target = existing.at(-1) ?? groups[0];
    if (target) target.operations.push({ type: 'append', spec });
  }
  return renderPlan(observations, groups, blocked, options, spec);
}

/** Plan removal of owned native global entries, preserving legacy entries, other scopes and selectors. */
export function planUninstall(observations, options = {}) {
  const { groups, blocked } = groupsFor(observations, { leaveUnresolved: true });
  const unchanged = [];
  for (const group of groups) {
    if (group.document.status === 'unresolved') {
      unchanged.push({ physicalId: group.physicalId, path: group.path, paths: [...group.paths], reason: 'substitution' });
      continue;
    }
    for (const entry of [...group.document.plugins.entries].reverse()) {
      if (isCorvusEntry(entry, 'plugins')) group.operations.push({ type: 'remove', index: entry.index });
    }
    dropEmptiedKey(group, options);
  }
  return { ...renderPlan(observations, groups, blocked, options), unchanged };
}
