#!/usr/bin/env python3
"""Offline structural/preservation release audit for the merged description snapshot.

No database writes, network access, factual review, or approval assertion occurs.
JSON output contains identifiers/reasons, never draft prose or source URLs.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import sqlite3
import sys
from collections import Counter, defaultdict
from pathlib import Path
from urllib.parse import urlparse


ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / "data/neon-workbench/external/description-completion/2026-09-30"
DEFAULT_DRAFTS = BASE / "merged/description_drafts.sqlite"
DEFAULT_EXPORT = ROOT / "data/neon-export/sqlite/trump_local.sqlite"
IMPORTER = ROOT / "data/neon-workbench/scripts/prepare_description_import.py"
REQUIRED = {
    "record_id", "entry_number", "status", "title", "description_short",
    "description_medium", "description_long", "category", "topic_tags",
    "people_tags", "source_urls", "notes",
}
LENGTHS = {"description_medium": (45, 90), "description_long": (140, 300)}


class AuditError(Exception):
    pass


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def load_assignments():
    assigned = {}
    for path in sorted(BASE.glob("*/input.jsonl")):
        for line_no, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if not raw.strip():
                continue
            row = json.loads(raw)
            rid = row.get("record_id")
            if rid in assigned:
                raise AuditError(f"duplicate assignment record_id {rid!r} in {path}:{line_no}")
            assigned[rid] = row
    return assigned


def read_draft_snapshot(path: Path):
    if not path.is_file():
        raise AuditError(f"draft SQLite file missing: {path}")
    uri = f"file:{path.resolve()}?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True)
        conn.execute("BEGIN")
        exists = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='entry_descriptions'"
        ).fetchone()
        if not exists:
            raise AuditError("draft SQLite missing entry_descriptions")
        cols = {r[1] for r in conn.execute("PRAGMA table_info(entry_descriptions)")}
        required = {"record_id", "entry_number", "status", "payload"}
        if not required <= cols:
            raise AuditError(f"draft table missing columns {sorted(required-cols)}")
        rows, digest = [], hashlib.sha256()
        query = "SELECT record_id, entry_number, status, payload FROM entry_descriptions ORDER BY record_id"
        for rec in conn.execute(query):
            try:
                row = json.loads(rec[3])
            except (TypeError, json.JSONDecodeError) as exc:
                raise AuditError(f"invalid payload JSON for {rec[0]!r}") from exc
            if not isinstance(row, dict):
                raise AuditError(f"non-object payload for {rec[0]!r}")
            if (row.get("record_id"), row.get("entry_number"), row.get("status")) != rec[:3]:
                raise AuditError(f"payload/index mismatch for {rec[0]!r}")
            digest.update(json.dumps(rec, ensure_ascii=False, separators=(",", ":")).encode())
            digest.update(b"\n")
            rows.append(row)
        conn.rollback()
        conn.close()
        return rows, digest.hexdigest()
    except sqlite3.Error as exc:
        raise AuditError(f"cannot read draft snapshot: {exc}") from exc


def read_export(path: Path):
    if not path.is_file():
        raise AuditError(f"frozen export missing: {path}")
    try:
        conn = sqlite3.connect(f"file:{path.resolve()}?mode=ro", uri=True)
        conn.execute("BEGIN")
        cols = {r[1] for r in conn.execute("PRAGMA table_info(trump_entries)")}
        if "entry_number" not in cols:
            raise AuditError("frozen trump_entries missing entry_number")
        numbers = [r[0] for r in conn.execute("SELECT entry_number FROM trump_entries")]
        conn.rollback()
        conn.close()
        return set(numbers), cols
    except sqlite3.Error as exc:
        raise AuditError(f"cannot read frozen export: {exc}") from exc


def count_words(value):
    return len(value.split()) if isinstance(value, str) else 0


def importer_eligibility(drafts: Path, export: Path):
    spec = importlib.util.spec_from_file_location("offline_description_importer", IMPORTER)
    if spec is None or spec.loader is None:
        raise AuditError("cannot load existing import generator")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    summary, plans = module.collect(drafts, export)
    return summary, plans


def audit(drafts: Path, export: Path):
    assigned = load_assignments()
    exceptions_path = BASE / "editorial-repairs/exceptions.json"
    exceptions = read_json(exceptions_path) if exceptions_path.exists() else {}
    rows, digest = read_draft_snapshot(drafts)
    exported_ids, export_cols = read_export(export)
    status_counts = Counter(str(row.get("status")) for row in rows)
    complete = [r for r in rows if r.get("status") == "complete"]
    snapshot_ids = {r.get("record_id") for r in rows}
    missing_assigned_ids = sorted(set(assigned) - snapshot_ids)

    # Identify duplicate complete identifiers up front so every colliding row is rejected.
    id_counts, number_counts = Counter(), Counter()
    for row in complete:
        id_counts[row.get("record_id")] += 1
        number = row.get("entry_number")
        if isinstance(number, int) and not isinstance(number, bool) and number > 0:
            number_counts[number] += 1

    reject_map = defaultdict(set)
    legacy_length_exceptions = defaultdict(set)
    source_match = source_mismatch = source_unavailable = source_expected_count = source_retained_count = 0
    import_structurally_eligible = set()
    for row in complete:
        rid, number = row.get("record_id"), row.get("entry_number")
        reasons = reject_map[rid]
        original = assigned.get(rid)
        valid_number = isinstance(number, int) and not isinstance(number, bool) and number > 0
        if not valid_number:
            reasons.add("missing_or_invalid_entry_number")
        if not (valid_number and rid == f"entry-{number}"):
            reasons.add("non_catalog_candidate_id" if isinstance(rid, str) and rid.startswith(("fresh-", "expanded-")) else "record_id_mismatch")
        if id_counts[rid] > 1 or (valid_number and number_counts[number] > 1):
            reasons.add("duplicate_complete_record_or_entry_id")
        if not valid_number or number not in exported_ids:
            reasons.add("entry_id_not_in_frozen_export")
        if original is None:
            reasons.add("outside_current_assignment")
        else:
            if number != original.get("entry_number"):
                reasons.add("assigned_entry_number_mismatch")
            missing = sorted(REQUIRED - row.keys())
            if missing:
                reasons.add("missing_required_fields:" + ",".join(missing))
            for key, value in (original.get("existing") or {}).items():
                override = (
                    str(row.get("draft_provenance", "")).startswith("editorial-repairs/")
                    and key in exceptions.get(rid, {}).get("fields", [])
                )
                if value and row.get(key) != value and not override:
                    reasons.add("preserved_field_changed:" + key)
            supplied = original.get("sources") or []
            expected_urls = {item.get("url") for item in supplied if isinstance(item, dict) and item.get("url")}
            if expected_urls:
                source_expected_count += len(expected_urls)
                actual_urls = {url for url in row.get("source_urls", []) if isinstance(url, str)} if isinstance(row.get("source_urls"), list) else set()
                kept = expected_urls & actual_urls
                source_retained_count += len(kept)
                if expected_urls <= actual_urls:
                    source_match += 1
                else:
                    source_mismatch += 1
                    reasons.add("assigned_source_link_dropped")
            else:
                source_unavailable += 1

        for key in ("topic_tags", "people_tags", "source_urls"):
            if not isinstance(row.get(key), list):
                reasons.add("expected_array:" + key)
        urls = row.get("source_urls")
        if isinstance(urls, list):
            for url in urls:
                parsed = urlparse(url) if isinstance(url, str) else None
                if parsed is None or parsed.scheme not in {"http", "https"} or not parsed.netloc:
                    reasons.add("malformed_source_url")
                    break
        short = row.get("description_short")
        if not isinstance(short, str) or not short or len(short) > 180:
            reasons.add("short_description_length")
        for key, bounds in LENGTHS.items():
            wc = count_words(row.get(key))
            if not bounds[0] <= wc <= bounds[1]:
                old_value = ((original or {}).get("existing") or {}).get(key)
                if original is not None and row.get(key) == old_value and old_value:
                    reasons.add("legacy_preserved_length_exception:" + key)
                    legacy_length_exceptions[rid].add(key)
                else:
                    reasons.add("generated_malformed_length:" + key)

        if not reasons:
            import_structurally_eligible.add(rid)

    imp_summary, plans = importer_eligibility(drafts, export)
    importer_ids = {row["record_id"] for row in plans}
    # Existing export may itself contain adequate destination text, which the planner preserves.
    held_ids = {r["record_id"] for r in rows if r.get("status") == "needs_context"}
    reject_records = []
    for rid in sorted(reject_map, key=lambda x: (str(x).removeprefix("entry-").zfill(8), str(x))):
        reasons = sorted(reject_map[rid])
        if reasons:
            row = next(r for r in complete if r.get("record_id") == rid)
            reject_records.append({"record_id": rid, "entry_number": row.get("entry_number"), "reasons": reasons})

    structural_ids = {r.get("record_id") for r in complete} - {r["record_id"] for r in reject_records}
    output = {
        "mode": "offline_read_only_snapshot_audit",
        "draft_snapshot_sha256_canonical_rows": digest,
        "sources": {"draft_sqlite": str(drafts), "frozen_export_sqlite": str(export)},
        "catalog_context": {
            "manifest_writing_or_tags_needed": 6944,
            "manifest_held": 283,
            "manifest_new_candidates": 84,
            "current_draft_rows": len(rows),
            "current_status_counts": dict(sorted(status_counts.items())),
            "current_complete_drafts": len(complete),
            "current_needs_context_rows": len(held_ids),
            "assigned_ids_missing_from_snapshot": len(missing_assigned_ids),
            "missing_assigned_record_ids": missing_assigned_ids,
        },
        "publication_structural": {
            "complete_unique_assigned_export_ids_passing": len(structural_ids),
            "rejected_complete_rows": len(reject_records),
            "reject_reason_counts": dict(sorted(Counter(reason for r in reject_records for reason in r["reasons"]).items())),
            "legacy_preserved_out_of_length_contract": len(legacy_length_exceptions),
            "legacy_preserved_fields_by_id": {rid: sorted(fields) for rid, fields in sorted(legacy_length_exceptions.items())},
            "rows_preserving_all_assigned_source_links": source_match,
            "rows_missing_one_or_more_assigned_source_links": source_mismatch,
            "assigned_source_links_expected": source_expected_count,
            "assigned_source_links_retained": source_retained_count,
            "assigned_source_link_retention_percent": round(100 * source_retained_count / source_expected_count, 2) if source_expected_count else None,
            "rows_without_assigned_source_links_to_compare": source_unavailable,
            "rejects": reject_records,
        },
        "import_generator_comparison": {
            "generator_complete_id_and_length_eligible": imp_summary["complete_drafts_passing_text_contract_and_frozen_id_check"],
            "generator_planned_rows_if_target_schema_available": imp_summary["planned_rows_if_target_schema_is_available"],
            "generator_eligible_ids": sorted(importer_ids),
            "publication_pass_but_not_generator_planned": sorted(structural_ids - importer_ids),
            "generator_planned_but_publication_rejected": sorted(importer_ids - structural_ids),
            "frozen_export_entry_count": imp_summary["frozen_export_entry_count"],
            "frozen_export_description_columns_present": imp_summary["frozen_export_target_columns_present"],
            "frozen_export_description_columns_missing": imp_summary["frozen_export_target_columns_missing"],
            "release_manifest_available": imp_summary["release_manifest_available"],
        },
        "scope": "Structural, assigned-field/source-link preservation, ID and length checks only; no new fact-check, live reads/writes, or release approval.",
    }
    return output


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--drafts-db", type=Path, default=DEFAULT_DRAFTS)
    parser.add_argument("--export-sqlite", type=Path, default=DEFAULT_EXPORT)
    args = parser.parse_args(argv)
    try:
        json.dump(audit(args.drafts_db, args.export_sqlite), sys.stdout, ensure_ascii=False, indent=2)
        sys.stdout.write("\n")
        return 0
    except (AuditError, OSError, ValueError, sqlite3.Error) as exc:
        print(f"audit error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
