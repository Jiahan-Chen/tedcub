"""Intent-driven SOP activation, scoped routing guardrails, impact/graph analysis, backprop, and run init."""

from __future__ import annotations

import datetime as dt
import os
import re
import shutil
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from .constants import (
    ACTIVATE_DEFAULT_ACTIVE_TRAIL_LIMIT,
    ACTIVE_RUN_STATUSES,
    CLI_VERSION,
    FIELD_NOTES_HEADING_RE,
    MIN_ACTIVATE_SCORE,
    RUNS_ARCHIVE_DIRNAME,
    VALID_RUN_STATUSES,
    VALID_RUN_UNIT_STATUSES,
    _CJK_GENERIC_BIGRAMS,
    _GENERIC_INTENT_WORDS,
    _INTENT_STOPWORDS,
    _atomic_modify_file,
    _emit_json,
    parse_iso_date_safe,
    safe_read_text,
)
from .governance import validate_backprop_candidate
from .parser import extract_field_notes, normalize_unit_entry, parse_frontmatter, parse_yaml_block
from .trails import check_compaction_hints, evaluate_trails, lint_trails_file, print_trails_summary, serialize_trails_summary
from .workspace import find_nearest_workspace, load_workspace, resolve_unit_ref, resolve_workspace_arg, resolve_workspace_with_source


def _extract_intent_features(text: str) -> Tuple[Set[str], Set[str]]:
    """Extract normalized alphanumeric word tokens and overlapping CJK 2-grams with zero external dependencies."""
    low = text.lower()
    words: Set[str] = set()
    for w in re.findall(r"[a-z0-9]{2,}", low):
        if w in _INTENT_STOPWORDS:
            continue
        words.add(w)
        if len(w) > 5 and w.endswith("ies"):
            words.add(w[:-3] + "y")
        elif len(w) > 4 and w.endswith("s") and not w.endswith("ss"):
            words.add(w[:-1])
    cjk_bigrams: Set[str] = set()
    for seq in re.findall(r"[\u4e00-\u9fff]{2,}", low):
        for i in range(len(seq) - 1):
            cjk_bigrams.add(seq[i : i + 2])
    return words, cjk_bigrams


_ASCII_ONLY_RE = re.compile(r"^[a-z0-9][a-z0-9\s._/-]*$")


def _contains_with_boundary(haystack: str, needle: str) -> bool:
    """Substring match that enforces ASCII word boundaries for pure-ASCII phrases."""
    if not needle or needle not in haystack:
        return False
    if _ASCII_ONLY_RE.match(needle):
        return re.search(rf"(?<![a-z0-9]){re.escape(needle)}(?![a-z0-9])", haystack) is not None
    return True


def score_master_intent(
    query: str,
    fm: Dict[str, object],
    precomputed_q: Optional[Tuple[str, Set[str], Set[str]]] = None,
) -> int:
    """Phrase-cohesion-first intent scorer with ASCII word boundaries & generic-term filtering.

    Prevents single generic words stripped from multi-word triggers (e.g. `app` or `release`
    from `app store release`, or generic CJK bigrams like `工作`/`项目`/`产品`) from
    falsely activating unrelated Master SOPs while keeping multi-word rephrasing resilient.
    """
    if precomputed_q is not None:
        q, q_words, q_cjk = precomputed_q
    else:
        q = query.strip().lower()
        if not q:
            return 0
        q_words, q_cjk = _extract_intent_features(q)
    if not q:
        return 0

    q_specific_words = q_words - _GENERIC_INTENT_WORDS
    q_specific_cjk = q_cjk - _CJK_GENERIC_BIGRAMS

    score = 0
    raw_triggers = fm.get("triggers", []) if isinstance(fm.get("triggers"), list) else []
    triggers = [str(t).strip().lower() for t in raw_triggers if str(t).strip()]

    matched_specific_trigger_words: Set[str] = set()
    matched_specific_trigger_cjk: Set[str] = set()

    for t_low in triggers:
        tw, tc = _extract_intent_features(t_low)
        is_multi_word = len(tw) >= 2
        if t_low == q:
            score += 12
            continue
        if len(t_low) >= 2 and _contains_with_boundary(q, t_low):
            # Full phrase match: high weight for cohesive multi-word/CJK phrases or specific single words
            if is_multi_word or len(tc) >= 2:
                score += 10
            elif t_low not in _GENERIC_INTENT_WORDS and t_low not in _CJK_GENERIC_BIGRAMS:
                score += 6
            else:
                score += 2
            continue
        if len(q) >= 3 and _contains_with_boundary(t_low, q):
            if q not in _GENERIC_INTENT_WORDS and q not in _CJK_GENERIC_BIGRAMS:
                score += 4
            continue

        # Cohesive multi-word ASCII trigger partial scoring (never award points for 1 lone generic word!)
        if is_multi_word:
            overlap_all = q_words & tw
            overlap_spec = q_specific_words & tw
            if len(overlap_all) == len(tw):
                score += 8
            elif len(overlap_all) >= 2 and len(overlap_spec) >= 1:
                score += 4
            elif len(overlap_spec) >= 1:
                matched_specific_trigger_words.update(overlap_spec)
        elif tw:
            matched_specific_trigger_words.update(q_specific_words & tw)

        if tc:
            matched_specific_trigger_cjk.update(q_specific_cjk & tc)

    # Deduplicated specific trigger token bonus (capped to avoid runaway overlap)
    score += 2 * min(6, len(matched_specific_trigger_words))
    score += 2 * min(6, len(matched_specific_trigger_cjk))

    # Specific metadata tokens (id / title / summary), strictly excluding generic terms & already-scored trigger tokens
    meta_text = f"{fm.get('id', '')} {fm.get('title', '')} {fm.get('summary', '')}".lower()
    m_words, m_cjk = _extract_intent_features(meta_text)
    spec_meta_words = (q_specific_words & m_words) - matched_specific_trigger_words
    spec_meta_cjk = (q_specific_cjk & m_cjk) - matched_specific_trigger_cjk
    score += 1 * min(4, len(spec_meta_words))
    score += 1 * min(4, len(spec_meta_cjk))

    return score


def _target_matches_pattern(target: str, pattern: str) -> bool:
    t_low = target.lower()
    p_low = pattern.strip().lower()
    if not p_low:
        return False
    if p_low.endswith("*"):
        return t_low.startswith(p_low[:-1])
    return t_low == p_low


_SLUG_TOKEN_RE = re.compile(r"[a-z0-9]+(?:[-_][a-z0-9]+)*")
_WORD_ONLY_RE = re.compile(r"[a-z0-9]{2,}")


def _scope_trails_for_activation(
    trails_summary: Dict[str, List[Tuple[str, float, str, str]]],
    declared_patterns: List[str],
    search_corpus: str,
    all_trails: bool,
) -> Tuple[Dict[str, List[Tuple[str, float, str, str]]], str, Dict[str, int], Dict[str, List[str]]]:
    """Keep activation context bounded on large multi-project hubs in O(N) time without per-target regex compilation."""
    totals = {
        "inhibited": len(trails_summary["inhibited"]),
        "cooling": len(trails_summary["cooling"]),
        "check_req": len(trails_summary["check_req"]),
        "active": len(trails_summary["active"]),
        "faded": len(trails_summary["regrown"]),
    }
    guardrails = {
        "inhibited_targets": [t for t, _, _, _ in trails_summary["inhibited"]],
        "cooling_targets": [f"{t} ({tag})" for t, _, tag, _ in trails_summary["cooling"]],
        "check_req_targets": [f"{t} ({tag})" for t, _, tag, _ in trails_summary["check_req"]],
    }
    total_count = sum(totals.values())
    if all_trails:
        return trails_summary, "all", totals, guardrails

    corpus_low = search_corpus.lower()
    slug_tokens = set(_SLUG_TOKEN_RE.findall(corpus_low))
    word_list = _WORD_ONLY_RE.findall(corpus_low)
    bigrams = {f"{word_list[i]} {word_list[i + 1]}" for i in range(len(word_list) - 1)}
    trigrams = {f"{word_list[i]} {word_list[i + 1]} {word_list[i + 2]}" for i in range(len(word_list) - 2)}

    known_targets = {t for bucket in trails_summary.values() for t, _, _, _ in bucket}
    mentioned: Set[str] = set()
    for t in known_targets:
        t_low = t.lower()
        if t_low in slug_tokens:
            mentioned.add(t)
            continue
        if "-" in t_low or "_" in t_low:
            parts = [p for p in t_low.replace("_", "-").split("-") if p]
            phrase = " ".join(parts)
            if (len(parts) == 2 and phrase in bigrams) or (len(parts) == 3 and phrase in trigrams):
                mentioned.add(t)

    if declared_patterns:
        keep = {
            t
            for t in known_targets
            if t in mentioned or any(_target_matches_pattern(t, pat) for pat in declared_patterns)
        }
        scoped = {k: [row for row in rows if row[0] in keep] for k, rows in trails_summary.items()}
        return scoped, "declared", totals, guardrails

    if total_count <= 8:
        return trails_summary, "full", totals, guardrails

    scoped = {k: [row for row in rows if row[0] in mentioned] for k, rows in trails_summary.items()}
    return scoped, "relevant", totals, guardrails


def _collect_unfinished_runs(
    candidate_runs_dirs: List[Path],
    master_id: Optional[str] = None,
) -> List[Tuple[Path, Dict[str, object]]]:
    active_runs: List[Tuple[Path, Dict[str, object]]] = []
    seen_files: Set[Path] = set()
    for rdir in candidate_runs_dirs:
        if not rdir.is_dir():
            continue
        for rf in sorted(rdir.rglob("run.yaml")):
            rf_resolved = rf.resolve()
            if rf_resolved in seen_files:
                continue
            if RUNS_ARCHIVE_DIRNAME in rf.relative_to(rdir).parts:
                continue
            r_txt, _ = safe_read_text(rf)
            if r_txt is None:
                continue
            rdata = parse_yaml_block(r_txt)
            st = str(rdata.get("status", ""))
            if st not in ACTIVE_RUN_STATUSES:
                continue
            if master_id is not None:
                touches = rdata.get("also_touches", []) if isinstance(rdata.get("also_touches"), list) else []
                if rdata.get("sop_id") != master_id and master_id not in touches:
                    continue
            seen_files.add(rf_resolved)
            active_runs.append((rf, rdata))
    return active_runs


def cmd_activate(
    ws_file_str: str,
    query: str,
    unit_filter: Optional[str],
    today_str: Optional[str] = None,
    all_trails: bool = False,
    as_json: bool = False,
) -> int:
    def fail(msg: str) -> int:
        if as_json:
            _emit_json({"ok": False, "error": msg, "query": query})
        else:
            print(f"[ERROR] {msg}")
        return 1

    ws_path, ws_source, ws_err = resolve_workspace_with_source(ws_file_str)
    if ws_path is None:
        return fail(ws_err or "Workspace not found.")
    if today_str:
        parsed_today = parse_iso_date_safe(today_str)
        if parsed_today is None:
            return fail(f"Invalid `--today` `{today_str}` (expected valid ISO date `YYYY-MM-DD`).")
        today = parsed_today
    else:
        today = dt.date.today()

    ctx = load_workspace(ws_path)
    env: Dict[str, str] = ctx["env"]  # type: ignore[assignment]
    mounts: Dict[str, Path] = ctx["mounts"]  # type: ignore[assignment]
    registry: Dict[str, Path] = ctx["registry"]  # type: ignore[assignment]
    masters: List[Path] = ctx["masters"]  # type: ignore[assignment]
    runs_dir: Path = ctx["runs_dir"]  # type: ignore[assignment]
    tfiles: List[Path] = ctx["trails_files"]  # type: ignore[assignment]

    q = query.strip().lower()
    is_catalog_probe = q in ("", "*", "?", "list")
    pre_q = (q, *_extract_intent_features(q)) if not is_catalog_probe else None
    scored_masters: List[Tuple[int, Path, Dict[str, object], str]] = []
    available_masters: List[Dict[str, object]] = []
    for mp in masters:
        if not mp.is_file():
            continue
        m_txt, _ = safe_read_text(mp)
        if m_txt is None:
            continue
        fm, mbody = parse_frontmatter(m_txt)
        if not fm:
            continue
        raw_trigs = fm.get("triggers", []) if isinstance(fm.get("triggers"), list) else []
        available_masters.append({
            "id": str(fm.get("id", mp.stem)),
            "title": str(fm.get("title", "")),
            "gate": str(fm.get("gate", "auto")),
            "triggers": [str(x) for x in raw_trigs],
        })
        if not is_catalog_probe:
            score = score_master_intent(query, fm, precomputed_q=pre_q)
            if score >= MIN_ACTIVATE_SCORE:
                scored_masters.append((score, mp, fm, mbody))

    if is_catalog_probe:
        cat_runs_dirs: List[Path] = list(ctx.get("runs_dirs", [runs_dir]))  # type: ignore[arg-type]
        if runs_dir not in cat_runs_dirs:
            cat_runs_dirs.append(runs_dir)
        all_active_runs = _collect_unfinished_runs(cat_runs_dirs, master_id=None)
        full_trails = evaluate_trails(tfiles, today)
        _, _, routing_totals, routing_guardrails = _scope_trails_for_activation(full_trails, [], "", False)
        hints = check_compaction_hints(tfiles, runs_dir, today=today, extra_runs_dirs=cat_runs_dirs)
        warnings: List[str] = list(ctx.get("load_errors", []))  # type: ignore[arg-type]
        for tf in tfiles:
            for li in lint_trails_file(tf):
                warnings.append(f"[TRAIL-LINT] {li}")
        if as_json:
            payload_cat: Dict[str, Any] = {
                "ok": True,
                "mode": "catalog",
                "server_version": CLI_VERSION,
                "query": query or "*",
                "today": today.isoformat(),
                "workspace": str(ws_path),
                "workspace_source": ws_source,
                "counts": {
                    "masters": len(available_masters),
                    "registered_nodes": len(registry),
                    "mounts": len(mounts),
                    "trails_sources": sum(1 for tf in tfiles if tf.is_file()),
                },
                "available_masters": available_masters,
                "unfinished_runs": [
                    {
                        "run_id": rdata.get("run_id"),
                        "sop_id": rdata.get("sop_id"),
                        "status": rdata.get("status"),
                        "stage": rdata.get("stage"),
                        "path": str(rf),
                        "blockers": rdata.get("blockers", []) if isinstance(rdata.get("blockers"), list) else [],
                    }
                    for rf, rdata in all_active_runs
                ],
                "routing_totals": routing_totals,
                "routing_guardrails": routing_guardrails,
                "warnings": warnings,
                "compaction_hints": hints,
            }
            if all_trails:
                payload_cat["routing"] = serialize_trails_summary(full_trails, active_limit=None)
            _emit_json(payload_cat)
            return 0

        print(f"=== SOP.md WORKSPACE CATALOG & INIT STATUS (v{CLI_VERSION}) ===")
        print(f"Workspace: {ws_path} (source={ws_source})")
        print(f"Graph    : {len(available_masters)} master(s), {len(registry)} registered node(s), {len(mounts)} mount(s)")
        print("Available Master SOPs:")
        if not available_masters:
            print("  (none registered)")
        for am in available_masters:
            t_preview = ", ".join(am["triggers"][:5]) if am["triggers"] else "(no triggers)"  # type: ignore[index]
            print(f"  - `{am['id']}`: {am['title']} [gate={am['gate']}, triggers: {t_preview}]")
        if all_active_runs:
            print(f"\nUnfinished Runs ({len(all_active_runs)}):")
            for rf, rdata in all_active_runs:
                print(f"  - {rdata.get('run_id')} [{rdata.get('sop_id')}] status={rdata.get('status')} stage={rdata.get('stage')} ({rf})")
        if routing_guardrails["inhibited_targets"] or routing_guardrails["cooling_targets"] or routing_guardrails["check_req_targets"]:
            print("\nRouting Guardrails:")
            if routing_guardrails["inhibited_targets"]:
                print(f"  - HARD INHIBITED (x): {', '.join(routing_guardrails['inhibited_targets'])}")
            if routing_guardrails["cooling_targets"]:
                print(f"  - COOLING (~): {', '.join(routing_guardrails['cooling_targets'])}")
            if routing_guardrails["check_req_targets"]:
                print(f"  - CHECK REQ: {', '.join(routing_guardrails['check_req_targets'])}")
        for w in warnings:
            print(f"  [WARN] {w}")
        if hints:
            print("\nCompaction Hints:")
            for h in hints:
                print(f"  - {h}")
        return 0

    if not scored_masters:
        msg = f"No Master SOP matched intent query: `{query}` (checked {len(available_masters)} Master SOP(s) via `{ws_path.name}`)"
        if as_json:
            _emit_json({
                "ok": False,
                "error": msg,
                "query": query,
                "workspace": str(ws_path),
                "workspace_source": ws_source,
                "masters_checked": len(available_masters),
                "available_masters": available_masters,
            })
        else:
            print(f"[MISS] {msg}")
            if available_masters:
                print("Available Master SOPs:")
                for am in available_masters:
                    t_preview = ", ".join(am["triggers"][:5]) if am["triggers"] else "(no triggers)"  # type: ignore[index]
                    print(f"  - `{am['id']}`: {am['title']} [triggers: {t_preview}]")
        return 1

    scored_masters.sort(key=lambda item: item[0], reverse=True)
    best_score, best_master, best_fm, best_body = scored_masters[0]
    tied_ids = [str(fm.get("id")) for sc, _, fm, _ in scored_masters[1:] if sc == best_score]

    mid = str(best_fm.get("id"))
    units = best_fm.get("units", []) if isinstance(best_fm.get("units"), list) else []
    selected: List[Tuple[str, Path, Dict[str, str]]] = []
    notes_pack: List[Tuple[str, List[str]]] = []
    combined_bodies = [best_body]
    declared_targets: List[str] = [
        str(x) for x in (best_fm.get("targets", []) if isinstance(best_fm.get("targets"), list) else []) if str(x).strip()
    ]

    for uitem in units:
        uref, binds = normalize_unit_entry(uitem)
        upath = resolve_unit_ref(uref, best_master, registry)
        if not upath or not upath.is_file():
            continue
        if unit_filter and not uref.startswith("sop://"):
            if unit_filter.lower() not in uref.lower():
                continue
        selected.append((uref, upath, binds))
        u_txt, _ = safe_read_text(upath)
        if u_txt is not None:
            ufm, ubody = parse_frontmatter(u_txt)
            if ufm and isinstance(ufm.get("targets"), list):
                for ut in ufm["targets"]:  # type: ignore[union-attr]
                    if str(ut).strip() and str(ut) not in declared_targets:
                        declared_targets.append(str(ut))
            combined_bodies.append(ubody)
            fn = extract_field_notes(ubody)
            if fn:
                notes_pack.append((uref, fn))

    # Check declared workspace + inherited parent runs_dirs without guessing parent directories
    candidate_runs_dirs: List[Path] = list(ctx.get("runs_dirs", [runs_dir]))  # type: ignore[arg-type]
    if runs_dir not in candidate_runs_dirs:
        candidate_runs_dirs.append(runs_dir)
    active_runs = _collect_unfinished_runs(candidate_runs_dirs, master_id=mid)

    act_paths = list(dict.fromkeys([ws_path, best_master] + [p for _, p, _ in selected] + [r for r, _ in active_runs]))
    act_bytes = sum(p.stat().st_size for p in act_paths if p.is_file())
    joined_text = "\n".join(combined_bodies)
    used_mounts = [(alias, mp) for alias, mp in mounts.items() if f"@{alias}" in joined_text]
    full_trails = evaluate_trails(tfiles, today)
    scoped_trails, routing_scope, routing_totals, routing_guardrails = _scope_trails_for_activation(
        full_trails,
        declared_targets,
        f"{query}\n{best_fm.get('id', '')}\n{best_fm.get('title', '')}\n{best_body}",
        all_trails,
    )
    limit = None if all_trails else ACTIVATE_DEFAULT_ACTIVE_TRAIL_LIMIT
    hints = check_compaction_hints(tfiles, runs_dir, today=today, extra_runs_dirs=candidate_runs_dirs)

    if as_json:
        payload: Dict[str, Any] = {
            "ok": True,
            "mode": "matched",
            "query": query,
            "today": today.isoformat(),
            "workspace": str(ws_path),
            "workspace_source": ws_source,
            "master": {
                "id": mid,
                "title": best_fm.get("title"),
                "gate": best_fm.get("gate"),
                "source": str(best_master),
                "match_score": best_score,
                "tied_alternatives": tied_ids,
            },
            "env": env,
            "mounts": {a: str(p) for a, p in used_mounts},
            "units": [{"ref": uref, "path": str(upath), "bind": binds} for uref, upath, binds in selected],
            "unfinished_runs": [
                {
                    "run_id": rdata.get("run_id"),
                    "status": rdata.get("status"),
                    "stage": rdata.get("stage"),
                    "path": str(rf),
                    "blockers": rdata.get("blockers", []) if isinstance(rdata.get("blockers"), list) else [],
                }
                for rf, rdata in active_runs
            ],
            "field_notes": [{"unit": uref, "notes": notes} for uref, notes in notes_pack],
            "routing_scope": routing_scope,
            "routing_totals": routing_totals,
            "routing": serialize_trails_summary(scoped_trails, active_limit=limit),
            "context_files": len(act_paths),
            "context_bytes": act_bytes,
            "compaction_hints": hints,
        }
        if routing_scope in ("relevant", "declared"):
            payload["routing_guardrails"] = routing_guardrails
        _emit_json(payload)
        return 0

    print(f'=== SOP.md ACTIVATION PACK (Query: "{query}") ===')
    print(f"Master   : `{mid}` — {best_fm.get('title')} (gate={best_fm.get('gate')})")
    if tied_ids:
        print(f"Note     : Tied match score ({best_score}) with alternative Master SOP(s): {', '.join(tied_ids)}")
    print(f"Source   : {best_master}")
    if env:
        env_preview = " | ".join(f"{k}={v}" for k, v in env.items())
        print(f"Env      : {env_preview}")
    if used_mounts:
        print("Mounts   : " + " | ".join(f"@{a}={p}" for a, p in used_mounts))

    print(f"\n1. Activated Units ({len(selected)}):")
    for idx, (uref, upath, binds) in enumerate(selected, start=1):
        b_str = f"  bind={binds}" if binds else ""
        print(f"   {idx}. {uref} -> {upath}{b_str}")

    print(f"\n2. Unfinished Runs ({len(active_runs)}):")
    if not active_runs:
        print("   (None)")
    for rf, rdata in active_runs:
        print(f"   - `{rdata.get('run_id')}` [status={rdata.get('status')}, stage={rdata.get('stage')}] ({rf})")
        for b in (rdata.get("blockers", []) if isinstance(rdata.get("blockers"), list) else []):
            print(f"     * blocker: {b}")

    print("\n3. Field Notes:")
    if not notes_pack:
        print("   (None)")
    for uref, notes in notes_pack:
        for n in notes:
            print(f"   [{uref}] {n}")

    if any(scoped_trails.values()):
        print(f"\n4. Routing State (today={today}, scope={routing_scope}):")
        print_trails_summary(scoped_trails, indent="   ", active_limit=limit)
    elif sum(routing_totals.values()) > 0:
        print(
            f"\n4. Routing State (today={today}, scope={routing_scope}): "
            f"0 matched targets in this SOP (workspace totals: {routing_totals['inhibited']} inhibited, "
            f"{routing_totals['cooling']} cooling, {routing_totals['active']} active; pass --all-trails to expand)."
        )

    print(f"\n5. Activated Context Size: {len(act_paths)} file(s) ({act_bytes:,} bytes)")
    if hints:
        print("\n6. Compaction Hints:")
        for h in hints:
            print(f"   - {h}")
    return 0


def cmd_impact(ws_file_str: str, target_ref: str, as_json: bool = False) -> int:
    ws_path, ws_err = resolve_workspace_arg(ws_file_str)
    if ws_path is None:
        if as_json:
            _emit_json({"ok": False, "error": ws_err})
        else:
            print(f"[ERROR] {ws_err}")
        return 1
    ctx = load_workspace(ws_path)
    registry: Dict[str, Path] = ctx["registry"]  # type: ignore[assignment]
    masters: List[Path] = ctx["masters"]  # type: ignore[assignment]
    norm_ref = target_ref if target_ref.startswith("sop://") else f"sop://{target_ref}"
    target_path = registry.get(norm_ref)

    hits: List[Tuple[str, str]] = []
    for mp in masters:
        if not mp.is_file():
            continue
        m_txt, _ = safe_read_text(mp)
        if m_txt is None:
            continue
        fm, _ = parse_frontmatter(m_txt)
        if not fm:
            continue
        for uitem in (fm.get("units", []) if isinstance(fm.get("units"), list) else []):
            uref, _ = normalize_unit_entry(uitem)
            if uref == norm_ref or (target_path and resolve_unit_ref(uref, mp, registry) == target_path):
                hits.append((str(fm.get("id")), str(fm.get("title"))))
                break

    if as_json:
        _emit_json({
            "ok": True,
            "workspace": str(ws_path),
            "unit_ref": norm_ref,
            "impact_count": len(hits),
            "masters": [{"id": hid, "title": title} for hid, title in hits],
        })
        return 0

    print(f"Impact Radius for `{norm_ref}`: {len(hits)} Master SOP(s)")
    for hid, title in hits:
        print(f"  - `{hid}` ({title})")
    return 0


def cmd_graph(ws_file_str: str) -> int:
    ws_path, ws_err = resolve_workspace_arg(ws_file_str)
    if ws_path is None:
        print(f"[ERROR] {ws_err}")
        return 1
    ctx = load_workspace(ws_path)
    registry: Dict[str, Path] = ctx["registry"]  # type: ignore[assignment]
    masters: List[Path] = ctx["masters"]  # type: ignore[assignment]

    usage: Dict[str, int] = {}
    edges: List[Tuple[str, str]] = []
    m_labels: Dict[str, str] = {}
    u_labels: Dict[str, str] = {}

    for mp in masters:
        if not mp.is_file():
            continue
        m_txt, _ = safe_read_text(mp)
        if m_txt is None:
            continue
        fm, _ = parse_frontmatter(m_txt)
        if not fm:
            continue
        mid = str(fm.get("id"))
        m_labels[mid] = str(fm.get("title"))
        for uitem in (fm.get("units", []) if isinstance(fm.get("units"), list) else []):
            uref, _ = normalize_unit_entry(uitem)
            uid = re.sub(r"[^a-zA-Z0-9_]", "_", uref)
            upath = resolve_unit_ref(uref, mp, registry)
            if upath and upath.is_file():
                u_txt, _ = safe_read_text(upath)
                ufm, _ = parse_frontmatter(u_txt or "")
                lbl = str(ufm.get("id")) if ufm else upath.stem
            else:
                lbl = uref
            prefix = "[SHARED] " if uref.startswith("sop://") else "[LOCAL] "
            u_labels[uid] = f"{prefix}{lbl}"
            usage[uid] = usage.get(uid, 0) + 1
            edges.append((mid, uid))

    print("```mermaid")
    print("flowchart LR")
    for mid, title in m_labels.items():
        sm = re.sub(r"[^a-zA-Z0-9_]", "_", mid)
        safe_title = title.replace('"', "'")
        print(f'    {sm}["Master: {mid}<br/>{safe_title}"]')
    for uid, label in u_labels.items():
        safe_lbl = label.replace('"', "'")
        print(f'    {uid}(["{safe_lbl}<br/>mounted by {usage.get(uid, 1)} master(s)"])')
    for mid, uid in edges:
        sm = re.sub(r"[^a-zA-Z0-9_]", "_", mid)
        print(f"    {sm} --> {uid}")
    print("```")
    return 0


def insert_field_note(text: str, entry: str) -> str:
    """Insert a bullet inside `## Field Notes` (or create `## Field Notes` if absent) so extract_field_notes always reads it."""
    lines = text.splitlines()
    sec_start: Optional[int] = None
    sec_end = len(lines)
    for idx, ln in enumerate(lines):
        if sec_start is None:
            if FIELD_NOTES_HEADING_RE.match(ln):
                sec_start = idx
        elif ln.startswith("## "):
            sec_end = idx
            break

    if sec_start is None:
        base = text.rstrip("\n")
        return f"{base}\n\n## Field Notes\n\n{entry}\n"

    insert_at = sec_end
    while insert_at > sec_start + 1 and not lines[insert_at - 1].strip():
        insert_at -= 1
    updated = lines[:insert_at] + [entry] + lines[insert_at:]
    return "\n".join(updated) + "\n"


def cmd_backprop(
    ws_file_str: str,
    unit_ref: str,
    title: str,
    note: str,
    as_json: bool = False,
    allow_local_paths: bool = False,
) -> int:
    def fail(msg: str, *, extra: Optional[Dict[str, Any]] = None) -> int:
        if as_json:
            payload: Dict[str, Any] = {"ok": False, "error": msg}
            if extra:
                payload.update(extra)
            _emit_json(payload)
        else:
            print(f"[ERROR] {msg}")
        return 1

    ws_path, ws_err = resolve_workspace_arg(ws_file_str)
    if ws_path is None:
        return fail(ws_err or "Workspace not found.")
    ctx = load_workspace(ws_path)
    registry: Dict[str, Path] = ctx["registry"]  # type: ignore[assignment]
    ws_dir: Path = ctx["ws_dir"]  # type: ignore[assignment]
    is_registered = False
    norm_ref = unit_ref if unit_ref.startswith("sop://") else f"sop://{unit_ref}"
    upath = registry.get(norm_ref)
    if upath and upath.is_file():
        is_registered = True
    elif not unit_ref.startswith("sop://"):
        # Level-0 / local unit fallback (strictly confined inside workspace directory)
        cand = (ws_dir / unit_ref).resolve()
        try:
            cand.relative_to(ws_dir.resolve())
            within_ws = True
        except ValueError:
            within_ws = False
        if within_ws and cand.is_file() and (cand.name == "SOP.md" or cand.name.endswith(".sop.md")):
            upath = cand
            norm_ref = str(cand.relative_to(ws_dir.resolve()))
    if not upath or not upath.is_file():
        avail = sorted(registry.keys())
        hint = f" Available units: {avail}" if avail else " Pass a registered `sop://...` ref or a local `SOP.md` / `*.sop.md` path."
        return fail(f"Unit not found: `{unit_ref}`.{hint}")

    clean_title = " ".join(title.splitlines()).strip()
    clean_note = " ".join(note.splitlines()).strip()
    if not clean_title or not clean_note:
        return fail("Both `--title` and `--note` must be non-empty.")

    gov = validate_backprop_candidate(clean_title, clean_note, allow_local_paths=allow_local_paths)
    if not gov.get("allowed", False):
        return fail(
            str(gov.get("reason") or "Blocked by SOP.md Field Note anti-poisoning governance."),
            extra={"rule_id": gov.get("rule_id"), "governance": gov},
        )

    ym = dt.date.today().strftime("%Y-%m")
    entry = f"- [verified: {ym}] **{clean_title}**: {clean_note}"

    exact_sig = f"**{clean_title}**: {clean_note}"

    def _apply_note(cur_txt: str) -> Tuple[Optional[str], Dict[str, Any]]:
        _, cur_body = parse_frontmatter(cur_txt)
        cur_notes = extract_field_notes(cur_body)
        if any(n.endswith(exact_sig) or f"] {exact_sig}" in n or n == f"- {exact_sig}" for n in cur_notes):
            return None, {"skipped": True, "notes": cur_notes}
        updated = insert_field_note(cur_txt, entry)
        _, upd_body = parse_frontmatter(updated)
        upd_notes = extract_field_notes(upd_body)
        return updated, {"skipped": False, "notes": upd_notes}

    write_err, meta = _atomic_modify_file(upath, _apply_note)
    if write_err is not None:
        return fail(write_err)

    all_notes: List[str] = meta["notes"]
    skipped: bool = meta["skipped"]
    over_cap = len(all_notes) > 12

    if as_json:
        _emit_json({
            "ok": True,
            "workspace": str(ws_path),
            "unit_ref": norm_ref,
            "file": str(upath),
            "skipped_duplicate": skipped,
            "entry": entry,
            "field_notes_count": len(all_notes),
            "soft_cap_exceeded": over_cap,
            "consolidation_hint": (
                f"`{norm_ref}` now has {len(all_notes)} Field Notes (>12 soft cap); consider consolidating older entries."
                if over_cap
                else None
            ),
        })
        return 0

    if skipped:
        print(f"[SKIP] Field Note already exists in `{norm_ref}`.")
        return 0
    print(f"Recorded Field Note in `{norm_ref}` ({upath.name}):\n  + {entry}\n")
    if over_cap:
        print(f"[WARN] `{norm_ref}` now has {len(all_notes)} Field Notes (>12 soft cap; consolidate recommended).")
    return cmd_impact(str(ws_path), norm_ref) if is_registered else 0



def _render_yaml_scalar_safe(val: str) -> str:
    cleaned = " ".join(str(val).splitlines()).strip()
    if cleaned and re.match(r"^[A-Za-z0-9._/-]+$", cleaned):
        return cleaned
    return _quote_yaml_scalar(cleaned)


def _normalize_run_status_alias(status: Optional[str]) -> Optional[str]:
    if status is None or not status.strip():
        return None
    raw_st = status.strip()
    if raw_st == "in_progress":
        return "running"
    if raw_st == "cancelled":
        return "abandoned"
    return raw_st


def _quote_yaml_scalar(val: str) -> str:
    cleaned = " ".join(str(val).splitlines()).strip()
    escaped = cleaned.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _resolve_master_for_init_run(
    master_sop_str: str,
    master_id: Optional[str] = None,
) -> Tuple[Optional[Path], Optional[Path], Optional[str]]:
    """Resolve a master SOP file directly or by `master_id` inside a workspace directory."""
    cand = Path(master_sop_str).expanduser().resolve()
    if cand.is_file() and cand.name != "sop-workspace.yaml":
        ws_file = find_nearest_workspace(cand)
        return cand, ws_file, None

    ws_path, _, ws_err = resolve_workspace_with_source(master_sop_str)
    if ws_path is None:
        return None, None, ws_err or f"File not found: {cand}"
    if ws_path.name == "SOP.md":
        return ws_path, ws_path, None

    ctx = load_workspace(ws_path)
    masters: List[Path] = ctx["masters"]  # type: ignore[assignment]
    if not masters:
        return None, ws_path, f"No Master SOPs declared in workspace `{ws_path}`."
    if not master_id:
        if len(masters) == 1:
            return masters[0], ws_path, None
        return None, ws_path, "Multiple Master SOPs exist in workspace; pass `--master <master_id>` or a direct Master SOP file path."

    target_low = master_id.strip().lower()
    for mp in masters:
        if not mp.is_file():
            continue
        m_txt, _ = safe_read_text(mp)
        if not m_txt:
            continue
        fm, _ = parse_frontmatter(m_txt)
        fid = str(fm.get("id", mp.stem)).strip().lower() if fm else mp.stem.lower()
        if fid == target_low or mp.stem.lower() == target_low or target_low in fid:
            return mp, ws_path, None
    return None, ws_path, f"Master SOP `{master_id}` not found in workspace `{ws_path}`."


def cmd_init_run(
    master_sop_str: str,
    run_name: str,
    as_json: bool = False,
    master_id: Optional[str] = None,
    stage: Optional[str] = None,
    status: Optional[str] = None,
) -> int:
    def fail(msg: str) -> int:
        if as_json:
            _emit_json({"ok": False, "error": msg})
        else:
            print(f"[ERROR] {msg}")
        return 1

    master_path, ws_file, resolve_err = _resolve_master_for_init_run(master_sop_str, master_id=master_id)
    if master_path is None:
        return fail(resolve_err or f"File not found: {master_sop_str}")

    m_txt, read_err = safe_read_text(master_path)
    if m_txt is None:
        return fail(read_err or f"Cannot read `{master_path}`.")
    fm, _ = parse_frontmatter(m_txt)
    if not fm or fm.get("kind") != "master":
        return fail(f"`{master_path.name}` is not a valid `kind: master` SOP.")

    init_status = _normalize_run_status_alias(status) or "running"
    if init_status not in VALID_RUN_STATUSES:
        return fail(f"Invalid run status `{status}` (expected one of {sorted(VALID_RUN_STATUSES)}).")
    init_stage = (stage or "01_init").strip() or "01_init"

    today = dt.date.today().isoformat()
    slug = re.sub(r"[^A-Za-z0-9_-]+", "-", run_name.strip()).strip("-") or "batch"
    run_id = slug if re.match(r"^\d{4}-\d{2}-\d{2}_", slug) else f"{today}_{slug}"

    registry: Dict[str, Path] = {}
    if ws_file and ws_file.name == "sop-workspace.yaml":
        ws_ctx = load_workspace(ws_file)
        registry = ws_ctx["registry"]  # type: ignore[assignment]
        run_file = ws_ctx["runs_dir"] / run_id / "run.yaml"  # type: ignore[operator]
    else:
        run_file = master_path.parent / "runs" / run_id / "run.yaml"

    inputs = fm.get("inputs") if isinstance(fm.get("inputs"), list) else []
    outputs = fm.get("outputs") if isinstance(fm.get("outputs"), list) else []
    units = fm.get("units") if isinstance(fm.get("units"), list) else []
    now_iso = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    sop_id = str(fm.get("id", "unnamed-sop"))

    lines = [
        f"# Shared State Bus (SOP.md v{fm.get('sop_version', '0.3')})",
        f"sop_id: {sop_id}",
        f"run_id: {run_id}",
        f"stage: {_render_yaml_scalar_safe(init_stage)}",
        f"status: {init_status}",
        f'created_at: "{now_iso}"',
        f'updated_at: "{now_iso}"',
        "",
    ]
    seen_art: Set[str] = set()
    ordered_arts: List[str] = []
    for art in list(inputs) + list(outputs):
        a = str(art)
        if a not in seen_art:
            seen_art.add(a)
            ordered_arts.append(a)
    if ordered_arts:
        lines.append("artifacts:")
        for a in ordered_arts:
            lines.append(f"  {a}: null")
    else:
        lines.append("artifacts: {}")

    lines.append("")
    if units:
        lines.append("units:")
        seen_uids: Dict[str, int] = {}
        for uitem in units:
            uref, _ = normalize_unit_entry(uitem)
            upath = resolve_unit_ref(uref, master_path, registry)
            uid = Path(uref).stem.replace(".sop", "")
            ugate = "auto"
            if upath and upath.is_file():
                u_txt, _ = safe_read_text(upath)
                ufm, _ = parse_frontmatter(u_txt or "")
                if ufm:
                    uid = str(ufm.get("id", uid))
                    ugate = str(ufm.get("gate", ugate))
            seen_uids[uid] = seen_uids.get(uid, 0) + 1
            unique_uid = uid if seen_uids[uid] == 1 else f"{uid}__{seen_uids[uid]}"
            lines.append(f"  {unique_uid}:")
            lines.append("    status: pending")
            lines.append(f"    gate: {ugate}")
            lines.append('    notes: ""')
    else:
        lines.append("units: {}")

    lines.append("")
    lines.append("blockers: []")

    try:
        run_file.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(str(run_file), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    except FileExistsError:
        return fail(f"Run state file already exists: {run_file}")
    except OSError as exc:
        return fail(f"Cannot create run state file `{run_file}` ({exc.strerror or exc})")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")

    if as_json:
        _emit_json({
            "ok": True,
            "sop_id": sop_id,
            "run_id": run_id,
            "stage": init_stage,
            "status": init_status,
            "file": str(run_file),
            "created_at": now_iso,
        })
        return 0
    print(f"Initialized shared state bus: {run_file}")
    return 0


def _update_top_scalar(lines: List[str], key: str, value_rendered: str) -> List[str]:
    prefix = f"{key}:"
    for idx, line in enumerate(lines):
        if not line.startswith((" ", "\t")) and line.startswith(prefix):
            lines[idx] = f"{key}: {value_rendered}"
            return lines
    lines.append(f"{key}: {value_rendered}")
    return lines


def _update_mapping_entry(lines: List[str], section: str, entry_key: str, rendered_val: str) -> List[str]:
    for idx, line in enumerate(lines):
        if line.strip() == f"{section}: {{}}":
            lines[idx] = f"{section}:"
            lines.insert(idx + 1, f"  {entry_key}: {rendered_val}")
            return lines
        if not line.startswith((" ", "\t")) and line.strip() == f"{section}:":
            end = idx + 1
            while end < len(lines) and (lines[end].startswith(("  ", "\t")) or not lines[end].strip()):
                if lines[end].startswith(f"  {entry_key}:"):
                    lines[end] = f"  {entry_key}: {rendered_val}"
                    return lines
                end += 1
            insert_at = end
            while insert_at > idx + 1 and not lines[insert_at - 1].strip():
                insert_at -= 1
            lines.insert(insert_at, f"  {entry_key}: {rendered_val}")
            return lines
    lines.extend(["", f"{section}:", f"  {entry_key}: {rendered_val}"])
    return lines


def _update_unit_block(
    lines: List[str],
    unit_id: str,
    unit_status: Optional[str],
    unit_note: Optional[str],
) -> List[str]:
    sec_idx = -1
    for idx, line in enumerate(lines):
        if line.strip() == "units: {}":
            lines[idx] = "units:"
            sec_idx = idx
            break
        if not line.startswith((" ", "\t")) and line.strip() == "units:":
            sec_idx = idx
            break
    if sec_idx < 0:
        lines.extend(["", "units:"])
        sec_idx = len(lines) - 1

    sec_end = sec_idx + 1
    while sec_end < len(lines) and (lines[sec_end].startswith(("  ", "\t")) or not lines[sec_end].strip()):
        sec_end += 1

    u_start = -1
    normalized_stem = Path(unit_id.replace("sop://", "")).stem.replace(".sop", "")
    for i in range(sec_idx + 1, sec_end):
        if lines[i].strip() == f"{unit_id}:" and lines[i].startswith("  ") and not lines[i].startswith("    "):
            u_start = i
            break
    if u_start < 0 and normalized_stem and normalized_stem != unit_id:
        for i in range(sec_idx + 1, sec_end):
            if lines[i].strip() == f"{normalized_stem}:" and lines[i].startswith("  ") and not lines[i].startswith("    "):
                u_start = i
                unit_id = normalized_stem
                break

    if u_start < 0:
        clean_new_uid = normalized_stem if ("/" in unit_id or unit_id.startswith("sop://")) and normalized_stem else unit_id
        insert_at = sec_end
        while insert_at > sec_idx + 1 and not lines[insert_at - 1].strip():
            insert_at -= 1
        new_block = [
            f"  {clean_new_uid}:",
            f"    status: {unit_status or 'running'}",
            "    gate: auto",
            f"    notes: {_quote_yaml_scalar(unit_note or '')}",
        ]
        lines[insert_at:insert_at] = new_block
        return lines

    u_end = u_start + 1
    while u_end < sec_end and (lines[u_end].startswith("    ") or not lines[u_end].strip()):
        u_end += 1

    updated_status = False
    updated_notes = False
    for i in range(u_start + 1, u_end):
        if unit_status and lines[i].startswith("    status:"):
            lines[i] = f"    status: {unit_status}"
            updated_status = True
        elif unit_note is not None and lines[i].startswith("    notes:"):
            lines[i] = f"    notes: {_quote_yaml_scalar(unit_note)}"
            updated_notes = True

    insert_at = u_end
    while insert_at > u_start + 1 and not lines[insert_at - 1].strip():
        insert_at -= 1
    extras: List[str] = []
    if unit_status and not updated_status:
        extras.append(f"    status: {unit_status}")
    if unit_note is not None and not updated_notes:
        extras.append(f"    notes: {_quote_yaml_scalar(unit_note)}")
    if extras:
        lines[insert_at:insert_at] = extras
    return lines


def _update_blockers(lines: List[str], blocker: Optional[str], clear_blockers: bool) -> List[str]:
    if not clear_blockers and not blocker:
        return lines
    idx = -1
    for i, line in enumerate(lines):
        if not line.startswith((" ", "\t")) and line.startswith("blockers:"):
            idx = i
            break
    if clear_blockers:
        if idx >= 0:
            end = idx + 1
            while end < len(lines) and lines[end].startswith(("  ", "\t")):
                end += 1
            lines[idx:end] = ["blockers: []"]
        else:
            lines.append("blockers: []")
    if blocker:
        rendered = f"  - {_quote_yaml_scalar(blocker)}"
        idx = -1
        for i, line in enumerate(lines):
            if not line.startswith((" ", "\t")) and line.startswith("blockers:"):
                idx = i
                break
        if idx < 0:
            lines.extend(["", "blockers:", rendered])
        elif lines[idx].strip() == "blockers: []":
            lines[idx] = "blockers:"
            lines.insert(idx + 1, rendered)
        else:
            end = idx + 1
            while end < len(lines) and lines[end].startswith(("  ", "\t")):
                if lines[end].strip() == rendered.strip():
                    return lines
                end += 1
            lines.insert(end, rendered)
    return lines


def cmd_update_run(
    ws_file_str: str,
    run_id_or_path: str,
    stage: Optional[str] = None,
    status: Optional[str] = None,
    unit: Optional[str] = None,
    unit_status: Optional[str] = None,
    unit_note: Optional[str] = None,
    artifact: Optional[str] = None,
    blocker: Optional[str] = None,
    clear_blockers: bool = False,
    as_json: bool = False,
    run_dir: Optional[str] = None,
    master_sop: Optional[str] = None,
    completed_units: Optional[List[str]] = None,
    artifacts_map: Optional[Dict[str, Any]] = None,
    archive: bool = False,
) -> int:
    """Atomically advance stage, status, unit progress, artifacts, blockers, or archive state in a run.yaml state bus."""
    target_label = run_dir or run_id_or_path

    def fail(msg: str) -> int:
        if as_json:
            _emit_json({"ok": False, "error": msg, "run_id": target_label})
        else:
            print(f"[ERROR] {msg}")
        return 1

    norm_status: Optional[str] = _normalize_run_status_alias(status)
    if norm_status is not None and norm_status not in VALID_RUN_STATUSES:
        return fail(f"Invalid run status `{status}` (expected one of {sorted(VALID_RUN_STATUSES)}).")

    if unit_status is not None and unit_status.strip() not in VALID_RUN_UNIT_STATUSES:
        return fail(f"Invalid unit status `{unit_status}` (expected one of {sorted(VALID_RUN_UNIT_STATUSES)}).")

    comp_units = [str(u).strip() for u in (completed_units or []) if str(u).strip()]
    if unit_status is not None and not unit:
        return fail("`--unit` is required when setting `--unit-status`.")

    run_file: Optional[Path] = None
    ws_label = ""
    runs_root_for_archive: Optional[Path] = None

    if run_dir and run_dir.strip():
        rd = Path(run_dir.strip()).expanduser().resolve()
        if rd.is_file() and rd.name == "run.yaml":
            run_file = rd
            runs_root_for_archive = rd.parent.parent
        else:
            run_file = (rd / "run.yaml").resolve()
            runs_root_for_archive = rd.parent
        ws_label = str(run_file.parent)
    else:
        direct = Path(run_id_or_path).expanduser() if run_id_or_path else Path("")
        if run_id_or_path and direct.is_file() and direct.name == "run.yaml":
            run_file = direct.resolve()
            runs_root_for_archive = run_file.parent.parent
            ws_label = str(run_file.parent)
        elif run_id_or_path and direct.is_dir() and (direct / "run.yaml").is_file():
            run_file = (direct / "run.yaml").resolve()
            runs_root_for_archive = direct.resolve().parent
            ws_label = str(run_file.parent)
        else:
            clean_id = (run_id_or_path or "").strip()
            if not clean_id or "/" in clean_id or "\\" in clean_id or ".." in clean_id:
                return fail(f"Invalid run_id `{run_id_or_path}` (path separators and `..` are forbidden).")

            def _find_date_prefixed_run(base_runs: Path, slug_id: str, expected_master_id: Optional[str] = None) -> Optional[Path]:
                if not base_runs.is_dir():
                    return None
                norm_slug = re.sub(r"[^A-Za-z0-9_-]+", "-", slug_id).strip("-")
                candidates: List[Path] = []
                for child in sorted(base_runs.iterdir(), key=lambda p: p.name, reverse=True):
                    if not child.is_dir() or child.name == RUNS_ARCHIVE_DIRNAME:
                        continue
                    if (
                        re.match(rf"^\d{{4}}-\d{{2}}-\d{{2}}_{re.escape(slug_id)}$", child.name)
                        or (norm_slug and re.match(rf"^\d{{4}}-\d{{2}}-\d{{2}}_{re.escape(norm_slug)}$", child.name))
                    ):
                        rf = (child / "run.yaml").resolve()
                        if rf.is_file():
                            candidates.append(rf)
                if not candidates:
                    return None
                if expected_master_id:
                    want = expected_master_id.strip().lower()
                    for rf in candidates:
                        txt, _ = safe_read_text(rf)
                        if txt:
                            parsed_rf = parse_yaml_block(txt)
                            if str(parsed_rf.get("sop_id", "")).strip().lower() == want:
                                return rf
                return candidates[0]

            expected_master_slug: Optional[str] = None
            if master_sop and master_sop.strip():
                mp = Path(master_sop.strip()).expanduser()
                if mp.is_file():
                    m_txt, _ = safe_read_text(mp.resolve())
                    m_fm, _ = parse_frontmatter(m_txt or "")
                    if m_fm and m_fm.get("id"):
                        expected_master_slug = str(m_fm.get("id"))
                    near_ws = find_nearest_workspace(mp.resolve())
                    if near_ws:
                        ctx = load_workspace(near_ws)
                        runs_root_for_archive = ctx["runs_dir"]  # type: ignore[assignment]
                        ws_label = str(near_ws)
                    else:
                        runs_root_for_archive = (mp.resolve().parent / "runs").resolve()
                        ws_label = str(mp.resolve().parent)
                    run_file = (runs_root_for_archive / clean_id / "run.yaml").resolve()
                    if not run_file.is_file():
                        prefixed = _find_date_prefixed_run(runs_root_for_archive, clean_id, expected_master_slug)
                        if prefixed is not None:
                            run_file = prefixed
                else:
                    expected_master_slug = master_sop.strip()

            if run_file is None:
                ws_path, _, ws_err = resolve_workspace_with_source(ws_file_str)
                if ws_path is None:
                    return fail(ws_err or "Workspace not found.")
                ctx = load_workspace(ws_path)
                runs_dir: Path = ctx["runs_dir"]  # type: ignore[assignment]
                runs_root_for_archive = runs_dir
                run_file = (runs_dir / clean_id / "run.yaml").resolve()
                try:
                    run_file.relative_to(runs_dir.resolve())
                except ValueError:
                    return fail(f"Path traversal blocked for run_id `{run_id_or_path}`.")
                if not run_file.is_file():
                    prefixed = _find_date_prefixed_run(runs_dir, clean_id, expected_master_slug)
                    if prefixed is not None:
                        run_file = prefixed
                ws_label = str(ws_path)

    if not run_file.is_file():
        return fail(f"Run state file not found: {run_file}")

    now_iso = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")

    def _apply_update(cur_txt: str) -> Tuple[Optional[str], Dict[str, Any]]:
        lines = cur_txt.splitlines()
        if stage is not None and stage.strip():
            lines = _update_top_scalar(lines, "stage", _render_yaml_scalar_safe(stage.strip()))
        if norm_status is not None:
            lines = _update_top_scalar(lines, "status", norm_status)
        lines = _update_top_scalar(lines, "updated_at", f'"{now_iso}"')

        if artifact is not None and artifact.strip():
            raw_art = artifact.strip()
            if "=" in raw_art:
                ak, av = raw_art.split("=", 1)
                ak = re.sub(r"[^A-Za-z0-9_-]+", "_", ak.strip()) or "artifact"
                av = av.strip()
            else:
                ak, av = "latest_artifact", raw_art
            lines = _update_mapping_entry(lines, "artifacts", ak, _quote_yaml_scalar(av))

        if isinstance(artifacts_map, dict):
            for raw_k, raw_v in artifacts_map.items():
                ak = re.sub(r"[^A-Za-z0-9_-]+", "_", str(raw_k).strip())
                if not ak:
                    continue
                if raw_v is None:
                    rendered_v = "null"
                elif isinstance(raw_v, bool):
                    rendered_v = "true" if raw_v else "false"
                elif isinstance(raw_v, (int, float)):
                    rendered_v = str(raw_v)
                else:
                    rendered_v = _quote_yaml_scalar(str(raw_v))
                lines = _update_mapping_entry(lines, "artifacts", ak, rendered_v)

        for cu in comp_units:
            lines = _update_unit_block(lines, cu, "completed", None)

        if unit and unit.strip():
            lines = _update_unit_block(lines, unit.strip(), unit_status.strip() if unit_status else None, unit_note)
        elif unit_note is not None and unit_note.strip():
            lines = _update_top_scalar(lines, "latest_note", _quote_yaml_scalar(unit_note))

        if clear_blockers or (blocker is not None and blocker.strip()):
            lines = _update_blockers(lines, blocker.strip() if blocker else None, clear_blockers)

        new_txt = "\n".join(lines).rstrip() + "\n"
        parsed = parse_yaml_block(new_txt)
        return new_txt, {
            "run_id": str(parsed.get("run_id", run_file.parent.name)),
            "sop_id": str(parsed.get("sop_id", "")),
            "stage": str(parsed.get("stage", "")),
            "status": str(parsed.get("status", "")),
            "updated_at": now_iso,
        }

    write_err, meta = _atomic_modify_file(run_file, _apply_update)
    if write_err is not None:
        return fail(write_err)

    final_run_file = run_file
    archived_flag = False
    if archive:
        src_run_dir = run_file.parent
        base_runs_dir = runs_root_for_archive or src_run_dir.parent
        if src_run_dir.parent.name != RUNS_ARCHIVE_DIRNAME:
            archive_parent = (base_runs_dir / RUNS_ARCHIVE_DIRNAME).resolve()
            dst_run_dir = archive_parent / src_run_dir.name
            try:
                archive_parent.mkdir(parents=True, exist_ok=True)
                if dst_run_dir.exists():
                    shutil.rmtree(dst_run_dir)
                shutil.move(str(src_run_dir), str(dst_run_dir))
                final_run_file = (dst_run_dir / "run.yaml").resolve()
                archived_flag = True
            except OSError as exc:
                return fail(f"Failed to archive run directory `{src_run_dir}` ({exc.strerror or exc})")
        else:
            archived_flag = True

    if as_json:
        _emit_json({
            "ok": True,
            "workspace": ws_label,
            "file": str(final_run_file),
            "run_id": meta["run_id"],
            "sop_id": meta["sop_id"],
            "stage": meta["stage"],
            "status": meta["status"],
            "archived": archived_flag,
            "updated_at": meta["updated_at"],
        })
        return 0

    arch_suffix = " [ARCHIVED]" if archived_flag else ""
    print(f"Updated run state `{meta['run_id']}` -> stage={meta['stage']} status={meta['status']}{arch_suffix} ({final_run_file})")
    return 0

