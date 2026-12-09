// The strict shape of a team memory proposal: the fields every kind takes and the fields of each kind, with their sizes in
// characters and items. The write gate (team-entries.cjs) checks a proposal against it. proposalFields is the same shape as
// the JSON Schema a model is shown; the propose_memory tool (integration/role-tools.cjs) is held equal to it by test.
const text = max => ({ text: max });
const list = (item, max, min = 1) => ({ list: item, max, min });
const optional = spec => ({ ...spec, optional: true });
const glob = { glob: 200 };

const ENTRY_SHAPE = Object.freeze({
  common: {
    title: text(160), key: optional(text(80)), paths: optional(list(glob, 20, 0)),
    anchors: optional(list({ object: { type: { one: ['commit', 'check', 'file', 'run'] }, ref: text(300), detail: optional(text(300)) } }, 8, 0)),
  },
  kinds: {
    decision: { statement: text(600), reason: text(600),
      alternatives: optional(list({ object: { option: text(200), rejected_because: text(300) } }, 5, 0)) },
    contract: { subject: text(200), provider_paths: list(glob, 20), consumer_paths: optional(list(glob, 20, 0)), terms: list(text(300), 12) },
    constraint: { rule: text(600), check: optional({ object: { command: text(300) } }) },
    pitfall: { symptom: text(600), cause: text(600), avoid: text(600) },
    dead_end: { tried: text(600), failed_because: text(600), constraint: text(600) },
  },
  // Only the lead names the task an entry belongs to; a role's entry belongs to the task of its run.
  lead: { task_id: optional(text(200)) },
});

function jsonSchema(spec) {
  if (spec.text ?? spec.glob) return { type: 'string', minLength: 1, maxLength: spec.text ?? spec.glob };
  if (spec.one) return { type: 'string', enum: spec.one };
  if (spec.list) return { type: 'array', items: jsonSchema(spec.list), minItems: spec.min, maxItems: spec.max };
  const required = Object.keys(spec.object).filter(key => !spec.object[key].optional);
  return { type: 'object', properties: schemaFields(spec.object), required, additionalProperties: false };
}
const schemaFields = fields => Object.fromEntries(Object.entries(fields).map(([key, spec]) => [key, jsonSchema(spec)]));

// The tool input a model is shown. Every kind's fields are listed; the gate accepts only those of the kind named.
function proposalFields(lead = false) {
  const kinds = Object.keys(ENTRY_SHAPE.kinds), fields = Object.assign({}, ...Object.values(ENTRY_SHAPE.kinds));
  return { kind: { type: 'string', enum: kinds }, ...schemaFields({ ...ENTRY_SHAPE.common, ...fields, ...(lead && ENTRY_SHAPE.lead) }) };
}

module.exports = { ENTRY_SHAPE, proposalFields };
