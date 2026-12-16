#!/usr/bin/env node
/** Project the curated graph tables into Neo4j. Default is local read-only dry-run. */
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DB = path.join(ROOT, 'data/neon-workbench/working/schema_v2_graph_staged.sqlite');
const BATCH_SIZE = 250;
const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const value = (flag, fallback) => { const i = argv.indexOf(flag); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback; };
const APPLY = has('--apply');
const DB_PATH = value('--db', process.env.NEO4J_IMPORT_DB || DEFAULT_DB);

const parseJson = (value, fallback) => {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return fallback; }
};
const nullable = (value) => value == null || value === '' ? null : value;
const rows = (db, table) => db.prepare(`SELECT * FROM ${table}`).all().map((row) => ({ ...row }));

function loadLocal(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      entries: rows(db, 'trump_entries').map((r) => ({
        entry_id: r.entry_id || `evt-${r.entry_number}`, entry_number: Number(r.entry_number), title: r.title,
        synopsis: nullable(r.synopsis), rationale: nullable(r.rationale), date_start: nullable(r.date_start), date_end: nullable(r.date_end),
        phase: nullable(r.phase), category: nullable(r.category), subcategory: nullable(r.subcategory), soft_hidden: Boolean(r.soft_hidden), retrieval_weight: Number(r.retrieval_weight ?? 1),
      })),
      entities: rows(db, 'entities').map((r) => ({ ...r, aliases: parseJson(r.aliases, []) })),
      aliases: rows(db, 'entity_aliases'), entityLinks: rows(db, 'entity_entry_links'), sources: rows(db, 'trump_sources'),
      keywords: rows(db, 'trump_keywords'), entryLinks: rows(db, 'trump_entry_links'), source: dbPath,
    };
  } finally { db.close(); }
}

async function loadPostgres() {
  if (!process.env.DATABASE_URL) throw new Error('--apply requires DATABASE_URL');
  const { neon } = await import('@neondatabase/serverless');
  const sql = neon(process.env.DATABASE_URL);
  const [entries, entities, aliases, entityLinks, sources, keywords, entryLinks] = await Promise.all([
    sql`SELECT entry_id, entry_number, title, synopsis, rationale, date_start::text, date_end::text, phase, category, subcategory, soft_hidden, retrieval_weight FROM trump_entries`,
    sql`SELECT id, name, entity_type, aliases, description, created_at FROM entities`, sql`SELECT entity_id, alias, canonical_name, alias_type, source FROM entity_aliases`,
    sql`SELECT id, entity_id, entry_number, role, created_at FROM entity_entry_links`, sql`SELECT source_id, entry_number, url, title, publisher, date_published::text, source_type, is_primary FROM trump_sources`,
    sql`SELECT keyword_id, entry_number, keyword, created_at FROM trump_keywords`, sql`SELECT link_id, entry_number, to_entry_number, relation_type, note, source_url FROM trump_entry_links`,
  ]);
  return { entries, entities, aliases, entityLinks, sources, keywords, entryLinks, source: 'Postgres DATABASE_URL' };
}

function planGraph(data) {
  const integer = (value, name) => {
    const result = Number(value);
    if (!Number.isSafeInteger(result)) throw new Error(`Invalid ${name}: ${value}`);
    return result;
  };
  const entry = (number) => ({ label: 'Entry', key: integer(number, 'entry_number') });
  const entity = (id) => ({ label: 'Entity', key: id });
  const aliases = new Map();
  for (const a of data.aliases) {
    if (!aliases.has(a.entity_id)) aliases.set(a.entity_id, new Set());
    aliases.get(a.entity_id).add(a.alias);
  }
  const themes = new Map();
  for (const k of data.keywords) {
    const name = String(k.keyword || '').trim();
    if (name) themes.set(name.toLowerCase(), { key: name.toLowerCase(), name });
  }
  const nodes = {
    Project: [{ key: 'trump-files', name: 'Trump Files' }],
    Entry: data.entries.map((e) => ({ entry_number: integer(e.entry_number, 'entry_number'), entry_id: e.entry_id || `evt-${e.entry_number}`, title: e.title, synopsis: nullable(e.synopsis), rationale: nullable(e.rationale), date_start: nullable(e.date_start), date_end: nullable(e.date_end), phase: nullable(e.phase), category: nullable(e.category), subcategory: nullable(e.subcategory), soft_hidden: Boolean(e.soft_hidden), retrieval_weight: Number(e.retrieval_weight ?? 1) })),
    Entity: data.entities.map((e) => ({ id: e.id, name: e.name, entity_type: String(e.entity_type || 'other').toLowerCase(), description: nullable(e.description), aliases: [...new Set([...(Array.isArray(parseJson(e.aliases, [])) ? parseJson(e.aliases, []) : []), ...(aliases.get(e.id) || [])])].filter((a) => typeof a === 'string' && a.trim()) })),
    Source: data.sources.filter((s) => s.url).map((s) => ({ source_id: integer(s.source_id, 'source_id'), url: s.url, title: nullable(s.title), publisher: nullable(s.publisher), date_published: nullable(s.date_published), source_type: nullable(s.source_type), is_primary: Boolean(s.is_primary) })),
    Theme: [...themes.values()],
    Phase: [...new Set(data.entries.map((e) => e.phase).filter(Boolean))].map((name) => ({ name })),
    Category: [...new Set(data.entries.map((e) => e.category).filter(Boolean))].map((name) => ({ name })),
  };
  const rels = [];
  const edge = (type, from, to, props = {}) => rels.push({ type, from, to, props });
  for (const e of nodes.Entry) {
    edge('CONTAINS', { label: 'Project', key: 'trump-files' }, entry(e.entry_number));
    if (e.phase) edge('IN_PHASE', entry(e.entry_number), { label: 'Phase', key: e.phase });
    if (e.category) edge('IN_CATEGORY', entry(e.entry_number), { label: 'Category', key: e.category });
  }
  for (const s of data.sources) if (s.url) edge('SOURCED_FROM', entry(s.entry_number), { label: 'Source', key: integer(s.source_id, 'source_id') }, { evidence: 'trump_sources' });
  for (const k of data.keywords) if (String(k.keyword || '').trim()) edge('HAS_THEME', entry(k.entry_number), { label: 'Theme', key: String(k.keyword).trim().toLowerCase() }, { evidence: 'trump_keywords' });
  for (const l of data.entityLinks) edge('MENTIONS', entity(l.entity_id), entry(l.entry_number), { id: l.id, role: l.role, evidence: 'entity_entry_links' });
  for (const l of data.entryLinks) {
    const type = String(l.relation_type || '').toUpperCase();
    if (!['RELATES_TO', 'SAME_AS', 'PRECEDES'].includes(type)) throw new Error(`Unsupported entry relation type: ${l.relation_type}`);
    edge(type, entry(l.entry_number), entry(l.to_entry_number), { link_id: integer(l.link_id, 'link_id'), note: nullable(l.note), source_url: nullable(l.source_url), evidence: 'trump_entry_links' });
  }
  const graph = { nodes, rels };
  validateGraph(graph);
  return graph;
}

const KEYS = { Project: 'key', Entry: 'entry_number', Entity: 'id', Source: 'source_id', Theme: 'key', Phase: 'name', Category: 'name' };
function validateGraph(graph) {
  const scalar = (value) => value == null || ['string', 'number', 'boolean'].includes(typeof value) && (typeof value !== 'number' || Number.isFinite(value));
  const indexes = {};
  for (const [label, rows] of Object.entries(graph.nodes)) {
    const key = KEYS[label];
    if (!key) throw new Error(`Unsupported node label: ${label}`);
    indexes[label] = new Set();
    for (const row of rows) {
      if (row[key] == null || indexes[label].has(row[key])) throw new Error(`Missing or duplicate ${label}.${key}: ${row[key]}`);
      indexes[label].add(row[key]);
      for (const [name, value] of Object.entries(row)) if (!scalar(value) && !(Array.isArray(value) && value.every((item) => item != null && scalar(item) && typeof item === typeof value[0]))) throw new Error(`Unsupported Neo4j property ${label}.${name}`);
    }
  }
  for (const rel of graph.rels) {
    for (const endpoint of [rel.from, rel.to]) if (!indexes[endpoint.label]?.has(endpoint.key)) throw new Error(`Unresolved ${rel.type} endpoint ${endpoint.label}:${endpoint.key}`);
    for (const [name, value] of Object.entries(rel.props)) if (!scalar(value)) throw new Error(`Unsupported Neo4j relationship property ${rel.type}.${name}`);
  }
  return graph;
}

function summary(graph, source) {
  return { source, read_only: !APPLY, nodes: Object.fromEntries(Object.entries(graph.nodes).map(([k, v]) => [k, v.length])), relationships: graph.rels.length, relationship_types: Object.fromEntries([...new Set(graph.rels.map((r) => r.type))].sort().map((t) => [t, graph.rels.filter((r) => r.type === t).length])) };
}

async function applyGraph(graph) {
  if (!process.env.NEO4J_URI || !process.env.NEO4J_PASSWORD) throw new Error('--apply requires NEO4J_URI and NEO4J_PASSWORD');
  const { default: neo4j } = await import('neo4j-driver');
  const driver = neo4j.driver(process.env.NEO4J_URI, neo4j.auth.basic(process.env.NEO4J_USER || 'neo4j', process.env.NEO4J_PASSWORD));
  const session = driver.session();
  const runMany = async (query, values) => { for (let i = 0; i < values.length; i += BATCH_SIZE) await session.run(query, { rows: values.slice(i, i + BATCH_SIZE) }); };
  try {
    for (const [label, key] of [['Project', 'key'], ['Entry', 'entry_number'], ['Entity', 'id'], ['Source', 'source_id'], ['Theme', 'key'], ['Phase', 'name'], ['Category', 'name']]) await session.run(`CREATE CONSTRAINT ${label.toLowerCase()}_${key} IF NOT EXISTS FOR (n:${label}) REQUIRE n.${key} IS UNIQUE`);
    await session.run('MERGE (p:Project {key:"trump-files"}) SET p.name="Trump Files"');
    await runMany('UNWIND $rows AS r MERGE (n:Entry {entry_number:r.entry_number}) SET n += r', graph.nodes.Entry);
    await runMany('UNWIND $rows AS r MERGE (n:Entity {id:r.id}) SET n += r', graph.nodes.Entity);
    for (const type of ['person', 'org', 'other']) await runMany(`UNWIND $rows AS r MATCH (n:Entity {id:r.id}) SET n:${type[0].toUpperCase() + type.slice(1)}`, graph.nodes.Entity.filter((r) => r.entity_type === type));
    await runMany('UNWIND $rows AS r MERGE (n:Source {source_id:r.source_id}) SET n += r', graph.nodes.Source);
    await runMany('UNWIND $rows AS r MERGE (n:Theme {key:r.key}) SET n.name=r.name', graph.nodes.Theme);
    await runMany('UNWIND $rows AS r MERGE (n:Phase {name:r.name})', graph.nodes.Phase); await runMany('UNWIND $rows AS r MERGE (n:Category {name:r.name})', graph.nodes.Category);
    const specs = { CONTAINS:['Project','Entry','key','entry_number'], IN_PHASE:['Entry','Phase','entry_number','name'], IN_CATEGORY:['Entry','Category','entry_number','name'], SOURCED_FROM:['Entry','Source','entry_number','source_id'], HAS_THEME:['Entry','Theme','entry_number','key'], MENTIONS:['Entity','Entry','id','entry_number'], RELATES_TO:['Entry','Entry','entry_number','entry_number'], SAME_AS:['Entry','Entry','entry_number','entry_number'], PRECEDES:['Entry','Entry','entry_number','entry_number'] };
    for (const [type, [fromLabel, toLabel, fromKey, toKey]] of Object.entries(specs)) {
      const values = graph.rels.filter((r) => r.type === type).map((r) => ({ fromKey: r.from.key, toKey: r.to.key, props: Object.fromEntries(Object.entries(r.props).filter(([, value]) => value != null)) }));
      if (values.length) await runMany(`UNWIND $rows AS r MATCH (a:${fromLabel} {${fromKey}:r.fromKey}) MATCH (b:${toLabel} {${toKey}:r.toKey}) MERGE (a)-[rel:${type}]->(b) SET rel += r.props`, values);
    }
  } finally { await session.close(); await driver.close(); }
}

export { loadLocal, planGraph, summary, validateGraph };

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const data = APPLY ? await loadPostgres() : loadLocal(DB_PATH);
    if (APPLY && (!data.entities.length || !data.entityLinks.length)) throw new Error('Postgres graph rows are empty; populate entities and entity_entry_links before --apply');
    const graph = planGraph(data);
    const result = summary(graph, data.source);
    if (has('--json')) console.log(JSON.stringify(result, null, 2));
    else console.log(`Neo4j ${APPLY ? 'apply' : 'dry-run'}: ${result.nodes.Entry} entries, ${result.nodes.Entity} entities, ${result.relationships} relationships from ${result.source}`);
    if (APPLY) await applyGraph(graph);
    else if (!has('--json')) console.log('No network writes performed. Use --apply explicitly for live projection.');
  }
  catch (error) { console.error(`Fatal: ${error.message}`); process.exitCode = 1; }
}
