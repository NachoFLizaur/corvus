import { readDocument, planEdit } from './config-document.mjs';

/** Match "corvus-ai" alone or followed by "@" and any suffix, as the previous installer did, except an npm alias ("corvus-ai@npm:<name>") of another package. Spelling only: nothing is resolved or evaluated. */
export function isCorvusSpec(spec) {
  return typeof spec === 'string' && (spec === 'corvus-ai' || spec.startsWith('corvus-ai@')) && !/^corvus-ai@npm:(?!corvus-ai(@|$))/.test(spec);
}

function render(plans) {
  const changes = [];
  for (const { path, bytes, document, operations } of plans.filter(plan => plan.operations.length)) {
    const rendered = planEdit(document, operations);
    if (rendered.refused) return { changes: [], blocked: { path, ...rendered.refused } };
    const entries = operations.filter(op => op.index !== undefined).map(op => document.plugins.entries[op.index]).sort((a, b) => a.index - b.index);
    if (rendered.text !== document.text) changes.push({ path, expected: bytes, next: rendered.text, removed: operations.filter(op => op.type === 'remove').length, entries });
  }
  return { changes };
}

/** Plan the install edit over the global documents: every recognised "plugins" entry the host accepts is set to spec in place;
 * with none, one string entry is appended to the last existing document, else the first. Nothing is removed. Each change lists the entries it sets. */
export function planInstall(documents, spec) {
  const plans = documents.map(item => ({ ...item, operations: item.document.plugins.entries
    .filter(entry => isCorvusSpec(entry.spec) && !entry.ignored).map(entry => ({ type: 'replace', index: entry.index, spec })) }));
  if (!plans.some(plan => plan.operations.length)) {
    (plans.filter(plan => plan.document.status !== 'absent').at(-1) ?? plans[0]).operations.push({ type: 'append', spec });
  }
  return render(plans);
}

/** Plan removal of every recognised "plugins" entry from the global documents; an emptied key is dropped unless the property carries a comment. Each change lists the entries it removes. */
export function planUninstall(documents) {
  return render(documents.map(item => {
    const operations = item.document.plugins.entries.filter(entry => isCorvusSpec(entry.spec)).reverse().map(entry => ({ type: 'remove', index: entry.index }));
    if (operations.length && operations.length === item.document.plugins.entries.length) {
      const preview = planEdit(item.document, operations);
      if (!preview.refused && !readDocument(preview.text).plugins.hasComments) operations.push({ type: 'drop' });
    }
    return { ...item, operations };
  }));
}
