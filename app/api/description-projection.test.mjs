import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const catalogRoute = readFileSync(new URL("./catalog-data/route.ts", import.meta.url), "utf8");
const entryRoute = readFileSync(new URL("./entry/[entry_number]/route.ts", import.meta.url), "utf8");
const compact = (source) => source.replace(/\s+/g, " ");

test("catalog query projects optional descriptions from the real trump_entries row", () => {
  const source = compact(catalogRoute);
  assert.match(source, /FROM trump_entries entry/);
  assert.match(source, /to_jsonb\(entry\) ->> 'description_medium' AS description_medium/);
  assert.match(source, /to_jsonb\(entry\) ->> 'description_long' AS description_long/);
  assert.match(source, /description_medium: typeof row\.description_medium === "string"/);
  assert.match(source, /description_long: typeof row\.description_long === "string"/);
});

test("detail route joins the base table and does not name optional view columns", () => {
  const source = compact(entryRoute);
  assert.match(source, /FROM ai_complete_trump_data AS view_entry LEFT JOIN public\.trump_entries AS base_entry USING \(entry_number\)/);
  assert.match(source, /to_jsonb\(base_entry\) ->> 'description_medium' AS base_description_medium/);
  assert.match(source, /to_jsonb\(base_entry\) ->> 'description_long' AS base_description_long/);
  assert.doesNotMatch(source, /view_entry\.description_(?:medium|long)/);
  assert.match(source, /\.\.\.entryFields/);
  assert.match(source, /\.\.\.entry,/);
});
