#!/usr/bin/env python3
"""Collect authoritative web description rescue proposals without checking out PRs."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[1]
BASE = "data/neon-workbench/external/description-completion/2026-09-30"
MERGED = Path(BASE, "merged/descriptions.jsonl")
PR32_ROOT = f"{BASE}/web-a-description-rescue"
PR31_ROOT = f"{BASE}/web-b-description-rescue"
FIELDS = ("description_medium", "description_long")
URL_RE = re.compile(r"^https?://[^\s]+$")


def git(ref: str, path: str) -> bytes:
    result = subprocess.run(
        ["git", "show", f"{ref}:{path}"], cwd=ROOT, check=True, capture_output=True
    )
    return result.stdout


def jsonl(data: bytes, source: str) -> list[dict[str, Any]]:
    rows = []
    for number, line in enumerate(data.decode("utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            value = json.loads(line)
        except json.JSONDecodeError as exc:
            raise ValueError(f"{source}:{number}: invalid JSON: {exc}") from exc
        if not isinstance(value, dict):
            raise ValueError(f"{source}:{number}: expected object")
        rows.append(value)
    return rows


def count_words(value: Any) -> int:
    return len(value.split()) if isinstance(value, str) else 0


def walk_ref(ref: str, path: str) -> list[str]:
    out = subprocess.run(
        ["git", "ls-tree", "-r", "--name-only", ref, "--", path],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    return [line for line in out.splitlines() if line]


def load_assignments(ref: str, root: str) -> dict[str, dict[str, Any]]:
    data = json.loads(git(ref, f"{root}/assignment.json"))
    records = data.get("records", data.get("assignments", data.get("items", [])))
    if not records and isinstance(data.get("workers"), list):
        records = [row for worker in data["workers"] for row in worker.get("records", [])]
    if not records and isinstance(data.get("slices"), list):
        records = [row for worker in data["slices"] for row in worker.get("records", [])]
    if isinstance(records, dict):
        records = list(records.values())
    result = {}
    for row in records:
        rid = row.get("record_id") or row.get("target_record_id")
        if rid:
            if rid in result:
                raise ValueError(f"duplicate assigned ID {rid} in {root}")
            result[rid] = row
    if not result:
        raise ValueError(f"no assignment rows found in {root}/assignment.json")
    return result


def proposal_map(ref: str, root: str, assignments: dict[str, Any]) -> tuple[dict[str, dict], dict[str, str]]:
    index_path = f"{root}/final/proposal-index.jsonl" if "web-a-" in root else f"{root}/effective-index.jsonl"
    index = jsonl(git(ref, index_path), index_path)
    index_by_id = {row["record_id"]: row for row in index}
    if len(index_by_id) != len(index):
        raise ValueError(f"duplicate IDs in authoritative index {index_path}")
    proposals: dict[str, dict] = {}
    locations: dict[str, str] = {}
    for rid, item in index_by_id.items():
        if rid not in assignments:
            raise ValueError(f"unassigned ID {rid} in {index_path}")
        if "web-a-" in root:
            relative = item["proposal_file"]
            batch = jsonl(git(ref, relative), relative)
            match = next((row for row in batch if row.get("record_id") == rid), None)
            if match is None:
                raise ValueError(f"{rid} missing from indexed batch {relative}")
            proposals[rid] = dict(match)
            locations[rid] = relative
        else:
            loc = item["proposal_location"]
            relative = f"{root}/{loc['file']}"
            rows = jsonl(git(ref, relative), relative)
            line = int(loc["line"]) - 1
            if line < 0 or line >= len(rows) or rows[line].get("record_id") != rid:
                raise ValueError(f"effective-index location mismatch for {rid}: {relative}:{loc['line']}")
            proposals[rid] = dict(rows[line])
            locations[rid] = relative
            # Apply only explicitly indexed metadata amendments; prose amendments are
            # represented by effective proposal locations in this branch's index.
            for amendment in item.get("metadata_amendment_locations", []):
                amend_path = f"{root}/{amendment['file']}"
                amend_rows = jsonl(git(ref, amend_path), amend_path)
                amend_line = int(amendment["line"]) - 1
                if amend_line < 0 or amend_line >= len(amend_rows) or amend_rows[amend_line].get("record_id") != rid:
                    raise ValueError(f"metadata amendment location mismatch for {rid}")
                proposals[rid].update(amend_rows[amend_line].get("patch", amend_rows[amend_line]))
    if not set(index_by_id).issubset(assignments):
        raise ValueError(f"authoritative index contains IDs outside assignment in {index_path}")
    missing_ids = set(assignments) - set(index_by_id)
    if missing_ids and "web-b-" in root:
        checkpoint_path = f"{root}/worker-04/resume-20261002-checkpoint-015.json"
        checkpoint = json.loads(git(ref, checkpoint_path))
        # The terminal batch is introduced at its recorded commit, which can be
        # earlier than the PR tip (the user may have fetched a partially cherry-picked PR).
        batch_ref = checkpoint.get("batch_commit_sha") or ref
        all_batches = [p for p in walk_ref(batch_ref, f"{root}/worker-04") if p.endswith(".jsonl") and "resume-" in p]
        for relative in all_batches:
            rows = jsonl(git(batch_ref, relative), relative)
            for row in rows:
                rid = row.get("record_id")
                if rid in missing_ids and rid in checkpoint.get("cumulative_resumed_terminal_ids", []):
                    proposals[rid] = row
                    locations[rid] = f"{batch_ref}:{relative}"
        missing_ids -= set(proposals)
    # Partial PRs are valid inputs: absent assignments are reported by the caller.
    if "web-a-" in root:
        validation = json.loads(git(ref, f"{root}/final/validation.json"))
        for path in validation.get("patch_order", []):
            raw = git(ref, path)
            if path.endswith(".json"):
                patch_rows = [json.loads(raw)]
            else:
                patch_rows = jsonl(raw, path)
            for patch in patch_rows:
                rid = patch.get("target_record_id") or patch.get("record_id")
                if rid not in proposals:
                    raise ValueError(f"editorial patch targets non-assigned ID {rid}: {path}")
                changes = patch.get("patch")
                if isinstance(changes, dict):
                    proposals[rid].update(changes)
                else:
                    proposals[rid].update({k: v for k, v in patch.items() if k not in {"record_id", "proposal_file", "reason"}})
    return proposals, locations


def load_merged(path: Path) -> dict[str, dict]:
    rows = jsonl(path.read_bytes(), str(path))
    by_id = {}
    for row in rows:
        rid = row.get("record_id") or f"entry-{row.get('entry_number')}"
        if rid in by_id:
            raise ValueError(f"duplicate current merged ID {rid}")
        by_id[rid] = row
    return by_id


def assignments_for(ref: str, root: str, assigned_ids: set[str]) -> dict[str, dict]:
    assignments = load_assignments(ref, root)
    if set(assignments) != assigned_ids:
        raise ValueError(f"assignment mismatch for {root}: {len(assignments)} vs {len(assigned_ids)} expected IDs")
    return assignments


def collect(pr32: str, pr31: str, merged_path: Path, outdir: Path) -> dict[str, Any]:
    merged = load_merged(merged_path)
    # PR32 says Account A is completed; this local project mapping is the authoritative
    # record set for assignments (frozen commit is separately checked by assignment).
    # The PR assignment file carries its own even-position IDs and remains source of truth.
    a_assign = load_assignments(pr32, PR32_ROOT)
    b_assign = load_assignments(pr31, PR31_ROOT)
    sources = [("accountA", pr32, PR32_ROOT, a_assign), ("accountB", pr31, PR31_ROOT, b_assign)]
    records: list[dict[str, Any]] = []
    remaining: list[dict[str, str]] = []
    for account, ref, root, assignments in sources:
        props, locations = proposal_map(ref, root, assignments)
        quality_hold_ids: set[str] = set()
        if account == "accountB":
            hold = json.loads(git(ref, f"{root}/quality-hold-20261002.json"))
            quality_hold_ids = {row["record_id"] for row in hold.get("held_proposals", [])}
        for rid in sorted(set(assignments) - set(props)):
            remaining.append({"record_id": rid, "account": account, "status": "no_authoritative_terminal_record", "reason": "assignment has no row in the fetched final/effective index or completed checkpoint"})
        for rid, assignment in assignments.items():
            if rid not in props:
                continue
            if rid in quality_hold_ids:
                remaining.append({"record_id": rid, "account": account, "status": "quality_hold", "reason": "excluded by PR31 quality-hold manifest pending a source-backed superseding proposal"})
                continue
            proposal = props[rid]
            current = merged.get(rid)
            status = proposal.get("status") if account == "accountA" else proposal.get("proposal_status", proposal.get("status"))
            medium = proposal.get("description_medium")
            long = proposal.get("description_long")
            blocker = proposal.get("exact_blocker") or proposal.get("blockers")
            urls = proposal.get("source_urls") or []
            if not isinstance(urls, list) or any(not isinstance(u, str) or not URL_RE.match(u) for u in urls):
                raise ValueError(f"invalid source URL list for {rid}")
            if status == "repaired":
                if not 45 <= count_words(medium) <= 90 or not 140 <= count_words(long) <= 300:
                    raise ValueError(f"repair length validation failed for {rid}")
                # Final-index status is authoritative; some rows retain an historical
                # exact_blocker as an audit warning even after repair.
            elif status not in {"supported_partial", "unresolved"}:
                raise ValueError(f"unknown proposal status {status!r} for {rid}")
            if status != "repaired":
                remaining.append({"record_id": rid, "account": account, "status": str(status), "reason": str(blocker or "not a complete repair")})
                continue
            if current is None:
                remaining.append({"record_id": rid, "account": account, "status": "current_record_missing", "reason": "cannot safely compare or preserve current record"})
                continue
            old_urls = current.get("source_urls") if isinstance(current.get("source_urls"), list) else []
            # Preserve every current URL even when an upstream proposal omits it.
            effective_urls = list(dict.fromkeys([*old_urls, *urls]))
            changed = {}
            for field in FIELDS:
                val = proposal.get(field)
                old = current.get(field)
                if val is not None and val != old:
                    changed[field] = val
            if effective_urls != old_urls:
                changed["source_urls"] = effective_urls
            if not changed:
                continue
            # Only classify as useful if it fills a missing/short field or corrects
            # materially deficient text; retain conservative evidence for root review.
            useful = account == "accountA" or any(
                field in FIELDS and (not isinstance(current.get(field), str) or count_words(current.get(field)) < (45 if field == "description_medium" else 140))
                for field in changed
            )
            if not useful:
                remaining.append({"record_id": rid, "account": account, "status": "changed_but_current_adequate", "reason": "existing description meets supported repair length; root may review correction"})
                continue
            proposal_record = {
                "record_id": rid,
                "entry_number": current.get("entry_number", assignment.get("entry_number")),
                "account": account,
                "status": "repaired",
                "patch": changed,
                "preserve_current_fields": [k for k in current if k not in changed],
                "source_urls_before": old_urls,
                "source_urls_after": effective_urls,
                "source_urls_preserved": True,
                "repair_word_counts": {field: count_words(proposal.get(field)) for field in FIELDS if proposal.get(field) is not None},
                "assignment_position": assignment.get("position", assignment.get("assignment_position")),
                "proposal_source": locations[rid],
                "source_ref": ref,
                "source_commit": subprocess.run(["git", "rev-parse", ref], cwd=ROOT, check=True, capture_output=True, text=True).stdout.strip(),
            }
            records.append(proposal_record)
    records.sort(key=lambda x: (x["account"], str(x["record_id"])))
    remaining.sort(key=lambda x: (x["account"], x["record_id"]))
    digest = hashlib.sha256("\n".join(json.dumps(r, sort_keys=True, ensure_ascii=False) for r in records).encode()).hexdigest()
    outdir.mkdir(parents=True, exist_ok=True)
    proposals_path = outdir / f"proposals-{digest}.jsonl"
    remaining_path = outdir / f"remaining-{digest}.jsonl"
    report_path = outdir / f"report-{digest}.json"
    for path, content in ((proposals_path, "".join(json.dumps(r, ensure_ascii=False, sort_keys=True) + "\n" for r in records)),
                          (remaining_path, "".join(json.dumps(r, ensure_ascii=False, sort_keys=True) + "\n" for r in remaining))):
        if path.exists() and path.read_text() != content:
            raise FileExistsError(f"refusing to overwrite non-identical hash-named artifact: {path}")
        path.write_text(content)
    report = {
        "schema_version": 1,
        "proposal_sha256": digest,
        "inputs": {"accountA": {"ref": pr32, "commit": subprocess.run(["git", "rev-parse", pr32], cwd=ROOT, check=True, capture_output=True, text=True).stdout.strip()},
                   "accountB": {"ref": pr31, "commit": subprocess.run(["git", "rev-parse", pr31], cwd=ROOT, check=True, capture_output=True, text=True).stdout.strip()},
                   "current_merged_file": str(merged_path), "current_merged_sha256": hashlib.sha256(merged_path.read_bytes()).hexdigest()},
        "counts": {"integration_ready_repairs": len(records), "remaining_or_review": len(remaining)},
        "integration_ready_ids": [r["record_id"] for r in records],
        "proposal_file": proposals_path.name,
        "remaining_file": remaining_path.name,
    }
    report_content = json.dumps(report, indent=2, ensure_ascii=False) + "\n"
    if report_path.exists() and report_path.read_text() != report_content:
        raise FileExistsError(f"refusing to overwrite non-identical hash-named artifact: {report_path}")
    report_path.write_text(report_content)
    return report


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pr32", default="refs/codex/web-rescue/pr32")
    parser.add_argument("--pr31", default="refs/codex/web-rescue/pr31")
    parser.add_argument("--merged", type=Path, default=ROOT / MERGED)
    parser.add_argument("--outdir", type=Path, default=ROOT / "web-rescue-import")
    args = parser.parse_args()
    print(json.dumps(collect(args.pr32, args.pr31, args.merged, args.outdir), indent=2))


if __name__ == "__main__":
    main()
