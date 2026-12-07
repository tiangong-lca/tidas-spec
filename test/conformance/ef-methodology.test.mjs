import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const root = fileURLToPath(new URL('../..', import.meta.url));
const methodology = YAML.parse(readFileSync(path.join(root, 'assets/tidas/methodologies/tidas_processes.yaml'), 'utf8'));
const flowMethodology = YAML.parse(readFileSync(path.join(root, 'assets/tidas/methodologies/tidas_flows.yaml'), 'utf8'));
const publicRules = JSON.parse(readFileSync(path.join(root, 'assets/tidas/rules/public-rules.v1.json'), 'utf8'));

function collectAllRuleLocations(document) {
  const found = [];
  const walk = (value, location = []) => {
    if (value === null || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (key === '<rules>') found.push({ location, rules: child });
      else walk(child, [...location, key]);
    }
  };
  walk(document);
  return found;
}

const entries = [];
for (const { location, rules } of collectAllRuleLocations(methodology)) {
  for (const rule of rules) {
    if (rule.id?.startsWith('ef.') || rule.id?.startsWith('writing.')) entries.push({ location, rule });
  }
}
const efEntries = entries.filter(({ rule }) => rule.id.startsWith('ef.'));
const writingEntries = entries.filter(({ rule }) => rule.id.startsWith('writing.'));

test('EF methodology entries retain explicit source, applicability and normative status', () => {
  assert.ok(efEntries.length > 0);
  const ids = new Set();
  const sources = methodology.metadata.ef_sources;
  for (const { rule } of efEntries) {
    assert.ok(!ids.has(rule.id), `duplicate methodology ID: ${rule.id}`);
    ids.add(rule.id);
    assert.ok(rule.applicability?.trim(), `${rule.id}: applicability required`);
    assert.ok(rule.requirement?.trim(), `${rule.id}: requirement required`);
    assert.ok(['shall', 'should', 'may', 'informative'].includes(rule.normative_level));
    assert.ok(rule.source_refs?.length, `${rule.id}: source binding required`);
    for (const ref of rule.source_refs) {
      assert.ok(sources[ref.source]?.url, `${rule.id}: unresolved source ${ref.source}`);
      assert.ok(ref.section?.trim(), `${rule.id}: source section required`);
    }
    for (const key of ['severity', 'default_blocker', 'phase', 'authorization']) {
      assert.ok(!(key in rule), `${rule.id}: product policy ${key} is not methodology`);
    }
  }
  // Permissions and model-specific requirements must remain separate entries,
  // not one universal prohibition applied to all EF and non-EF process data.
  const byId = new Map(efEntries.map(({ rule }) => [rule.id, rule]));
  const permission = byId.get('ef.elementary-duplicates');
  const modelRule = byId.get('ef.eilcd-flow-uniqueness');
  assert.equal(permission.normative_level, 'may');
  assert.equal(modelRule.normative_level, 'shall');
  assert.notEqual(permission.applicability, modelRule.applicability);
  assert.equal(permission.source_refs[0].source, 'ef-data-guide-2.0');
  assert.equal(modelRule.source_refs[0].source, 'ef-eilcd-modelling-2.1');
  assert.notEqual(byId.get('ef.supporting-compliance').applicability,
    byId.get('ef.compliance-declarations').applicability);
});

test('field-writing guidance is source-bound, informative and paired across languages', () => {
  assert.ok(writingEntries.length > 0);
  const sources = methodology.metadata.field_writing_sources;
  const pairs = new Map();
  const ids = new Set();
  for (const { location, rule } of writingEntries) {
    assert.ok(!ids.has(rule.id), `duplicate methodology ID: ${rule.id}`);
    ids.add(rule.id);
    assert.equal(rule.normative_level, 'informative', `${rule.id}: writing advice is not a new requirement`);
    assert.ok(['en', 'zh'].includes(rule.language), `${rule.id}: explicit language required`);
    assert.ok(rule.id.endsWith(`.${rule.language}`));
    assert.ok(rule.applicability?.trim());
    assert.ok(rule.requirement?.trim());
    assert.ok(rule.source_refs?.length, `${rule.id}: source binding required`);
    for (const ref of rule.source_refs) {
      assert.ok(sources[ref.source]?.url, `${rule.id}: unresolved source ${ref.source}`);
      assert.ok(ref.section?.trim(), `${rule.id}: source section required`);
    }
    assert.ok(rule.examples?.length, `${rule.id}: positive examples required`);
    assert.ok(rule.anti_examples?.length, `${rule.id}: contrasting examples required`);
    for (const example of rule.anti_examples) {
      assert.ok(example.text?.trim() && example.reason?.trim(), `${rule.id}: explain the mismatch`);
    }
    for (const key of ['severity', 'default_blocker', 'phase', 'authorization']) {
      assert.ok(!(key in rule), `${rule.id}: product policy ${key} is not methodology`);
    }
    const key = rule.id.slice(0, -3);
    if (!pairs.has(key)) pairs.set(key, []);
    pairs.get(key).push({ location, rule });
  }
  assert.equal(pairs.size, 3, 'cover the three distinct application/advice fields');
  for (const [id, pair] of pairs) {
    assert.deepEqual(pair.map(({ rule }) => rule.language).sort(), ['en', 'zh'], `${id}: language pair`);
    const [first, second] = pair;
    assert.deepEqual(first.location, second.location, `${id}: same field in both languages`);
    assert.deepEqual(first.rule.source_refs, second.rule.source_refs, `${id}: same source scope`);
    assert.equal(first.rule.examples.length, second.rule.examples.length, `${id}: positive example parity`);
    assert.equal(first.rule.anti_examples.length, second.rule.anti_examples.length, `${id}: contrast parity`);
  }
});

const cache = new Map();
function readSchema(file) {
  if (!cache.has(file)) cache.set(file, JSON.parse(readFileSync(file, 'utf8')));
  return cache.get(file);
}
function* expand(node, file, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  yield { node, file };
  if (node.$ref) {
    const [relative, fragment = ''] = node.$ref.split('#');
    const targetFile = relative ? path.resolve(path.dirname(file), relative) : file;
    let target = readSchema(targetFile);
    if (fragment) {
      assert.ok(fragment.startsWith('/'), 'this schema-path check supports JSON Pointer fragments');
      for (const token of decodeURIComponent(fragment).slice(1).split('/')) {
        target = target[token.replace(/~1/g, '/').replace(/~0/g, '~')];
      }
    }
    yield* expand(target, targetFile, seen);
  }
  if (node.items) yield* expand(node.items, file, seen);
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    for (const branch of node[key] ?? []) yield* expand(branch, file, seen);
  }
}

function assertSchemaPathExists(schemaFile, segments, label) {
  let candidates = [{ node: readSchema(schemaFile), file: schemaFile }];
  for (const name of segments) {
    const next = [];
    for (const candidate of candidates) {
      for (const variant of expand(candidate.node, candidate.file)) {
        if (variant.node.properties?.[name]) {
          next.push({ node: variant.node.properties[name], file: variant.file });
        }
      }
    }
    assert.ok(next.length, `${label} has no schema property ${segments.join('.')} at ${name}`);
    candidates = next;
  }
}

test('all Process and Flow methodology <rules> nodes map to real properties in both schema variants', () => {
  const targets = [
    ['tidas_processes.yaml', methodology, 'tidas_processes.json'],
    ['tidas_flows.yaml', flowMethodology, 'tidas_flows.json'],
  ];
  for (const language of ['schemas', 'schemas_zh']) {
    for (const [yamlName, document, schemaName] of targets) {
      const file = path.join(root, 'assets/tidas', language, schemaName);
      for (const { location } of collectAllRuleLocations(document)) {
        if (location[0] === 'global_rules') continue;
        assertSchemaPathExists(file, location, `${language}/${yamlName}`);
      }
    }
  }
});

test('all public-rules.v1.json locations map to real properties in both schema variants', () => {
  for (const language of ['schemas', 'schemas_zh']) {
    for (const rule of publicRules.rules) {
      const schemaName = rule.dataset_type === 'flow' ? 'tidas_flows.json' : 'tidas_processes.json';
      const file = path.join(root, 'assets/tidas', language, schemaName);
      for (const location of rule.locations) {
        const segments = location.split('.').map((segment) => segment.replace(/\[\*\]$/, ''));
        assertSchemaPathExists(file, segments, `${language}/${rule.id}`);
      }
    }
  }
});

test('methodology enums, version rules, Year examples, and referenced JSON filenames match shipped schemas', () => {
  const processSchema = readSchema(path.join(root, 'assets/tidas/schemas/tidas_processes.json'));
  const flowSchema = readSchema(path.join(root, 'assets/tidas/schemas/tidas_flows.json'));
  const dataTypes = readSchema(path.join(root, 'assets/tidas/schemas/tidas_data_types.json'));

  // Process common:referenceYear examples must be 4-digit integers matching Year.
  const refYearRule = methodology.processDataSet.processInformation.time['common:referenceYear']['<rules>'][0];
  assert.ok(refYearRule.examples.valid.length > 0);
  for (const year of refYearRule.examples.valid) {
    assert.equal(Number.isInteger(year), true, `referenceYear example ${JSON.stringify(year)} must be an integer`);
    assert.ok(year >= dataTypes.$defs.Year.minimum && year <= dataTypes.$defs.Year.maximum);
  }

  // Process review common:scope valid_scopes must match ProcessReview schema enum exactly.
  const reviewScopeEnum = processSchema.$defs.ProcessReview.properties['common:scope'].anyOf[0].properties['@name'].enum;
  const reviewScopeRule = methodology.processDataSet.modellingAndValidation.validation.review['common:scope']['<rules>'][0];
  assert.deepEqual([...reviewScopeRule.valid_scopes].sort(), [...reviewScopeEnum].sort());

  // Process common:permanentDataSetURI is required by the Process schema.
  const pubOwnership = processSchema.properties.processDataSet.properties.administrativeInformation.properties.publicationAndOwnership;
  assert.ok(pubOwnership.required.includes('common:permanentDataSetURI'));
  const uriRule = methodology.processDataSet.administrativeInformation.publicationAndOwnership['common:permanentDataSetURI']['<rules>'][0];
  assert.doesNotMatch(uriRule.requirement, /^Optional/i);

  // Flow typeOfDataSet enum must match both tidas_flows.yaml and public-rules.v1.json (including Other flow).
  const flowTypeEnum = flowSchema.properties.flowDataSet.properties.modellingAndValidation.properties.LCIMethod.properties.typeOfDataSet.enum;
  const flowTypeRule = flowMethodology.flowDataSet.modellingAndValidation.LCIMethod.typeOfDataSet['<rules>'][0];
  assert.deepEqual([...flowTypeRule.valid_values].sort(), [...flowTypeEnum].sort());
  const publicFlowTypeRule = publicRules.rules.find((rule) => rule.id === 'tidas.flow.type.required');
  for (const flowType of flowTypeEnum) {
    assert.ok(publicFlowTypeRule.statement.includes(flowType), `tidas.flow.type.required must include ${flowType}`);
  }

  // Flow common:dataSetVersion must agree with tidas_data_types.json#/$defs/Version (NN.NN and NN.NN.NNN).
  const versionPattern = new RegExp(dataTypes.$defs.Version.pattern);
  const flowVersionRules = flowMethodology.flowDataSet.administrativeInformation.publicationAndOwnership['common:dataSetVersion']['<rules>'];
  for (const rule of flowVersionRules) {
    assert.equal(rule.format, 'NN.NN or NN.NN.NNN');
    assert.ok(rule.examples.includes('01.00'), `${rule.language}: must include two-group version example`);
    for (const example of rule.examples) {
      assert.equal(versionPattern.test(example), true, `${rule.language}: example ${example} must match Version schema`);
    }
  }

  // Every schema JSON filename referenced in methodology YAMLs must exist in assets/tidas/schemas/.
  for (const relative of ['assets/tidas/methodologies/tidas_flows.yaml', 'assets/tidas/methodologies/tidas_processes.yaml']) {
    const raw = readFileSync(path.join(root, relative), 'utf8');
    for (const match of new Set(raw.match(/[A-Za-z0-9_.-]+\.json/g) ?? [])) {
      assert.equal(existsSync(path.join(root, 'assets/tidas/schemas', match)), true, `${relative} references missing schema file ${match}`);
    }
  }
});
