import test from 'node:test';
import assert from 'node:assert/strict';
import { loadLocal, planGraph, validateGraph } from './neo4j-import.mjs';

const fixture = {
  entries: [{ entry_number: 1, entry_id: 'evt-1', title: 'Test', phase: 'Phase', category: 'Category' }, { entry_number: 2, entry_id: 'evt-2', title: 'Other', phase: 'Phase', category: 'Category' }],
  entities: [{ id: 'entity-1', name: 'Jane Doe', entity_type: 'person', aliases: [] }],
  aliases: [{ entity_id: 'entity-1', alias: 'Jane', canonical_name: 'Jane Doe', source: 'people_tags' }],
  entityLinks: [{ id: 'link-1', entity_id: 'entity-1', entry_number: 1, role: 'mentioned' }],
  sources: [{ source_id: 7, entry_number: 1, url: 'https://example.com' }],
  keywords: [{ entry_number: 1, keyword: 'Test theme' }],
  entryLinks: [{ link_id: 9, entry_number: 1, to_entry_number: 2, relation_type: 'SAME_AS' }],
};

test('aliases stay on entities; only explicit entry links make SAME_AS edges', () => {
  const graph = planGraph(fixture);
  assert.deepEqual(graph.nodes.Entity[0].aliases, ['Jane']);
  assert.equal(graph.rels.filter((r) => r.type === 'SAME_AS').length, 1);
  assert.deepEqual(graph.rels.find((r) => r.type === 'SAME_AS').from, { label: 'Entry', key: 1 });
  assert.deepEqual(graph.rels.find((r) => r.type === 'SAME_AS').to, { label: 'Entry', key: 2 });
  assert.equal(typeof graph.rels.find((r) => r.type === 'SOURCED_FROM').to.key, 'number');
  assert.equal(typeof graph.rels.find((r) => r.type === 'MENTIONS').to.key, 'number');
});

test('unresolved endpoints and unsupported Neo4j property shapes fail before apply', () => {
  assert.throws(() => planGraph({ ...fixture, entityLinks: [{ ...fixture.entityLinks[0], entry_number: 99 }] }), /Unresolved MENTIONS endpoint/);
  assert.throws(() => planGraph({ ...fixture, entries: [{ ...fixture.entries[0], entry_number: 1, title: { nested: true } }, fixture.entries[1]] }), /Unsupported Neo4j property Entry.title/);
  const graph = planGraph(fixture);
  graph.rels[0].to.key = '1';
  assert.throws(() => validateGraph(graph), /Unresolved CONTAINS endpoint/);
});

test('staged SQLite projects complete, typed edges without alias self-loops', () => {
  const data = loadLocal(new URL('../data/neon-workbench/working/schema_v2_graph_staged.sqlite', import.meta.url).pathname);
  const graph = planGraph(data);
  assert.equal(graph.nodes.Entry.length, 7143);
  assert.equal(graph.nodes.Source.length, 4771);
  assert.equal(graph.rels.filter((r) => r.type === 'MENTIONS').length, 4749);
  assert.equal(graph.rels.filter((r) => r.type === 'SOURCED_FROM').length, 4771);
  assert.equal(graph.rels.filter((r) => r.type === 'SAME_AS').length, 0);
  assert.ok(graph.nodes.Entity.some((e) => e.aliases.length));
  assert.ok(graph.rels.every((r) => r.from.label !== 'Entry' || typeof r.from.key === 'number'));
  assert.ok(graph.rels.every((r) => r.to.label !== 'Entry' || typeof r.to.key === 'number'));
});
