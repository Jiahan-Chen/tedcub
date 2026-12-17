"""Append-only 5-symbol time-decaying routing log (trails.log) evaluation, linting, and atomic writes."""

from __future__ import annotations

import datetime as dt
import json
import math
import os
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from .constants import (
    ACTIVE_RUN_STATUSES,
    ACTIVE_RUN_STALE_DAYS,
    RUNS_ARCHIVE_DIRNAME,
    RUNS_STALE_HINT_THRESHOLD,
    TRAILS_HEADER,
    TRAILS_SOFT_CAP_LINES,
    TRAIL_DATE_PREFIX,
    TRAIL_REQ_PATTERN,
    VALID_TRAIL_SYMBOLS,
    _FILE_WRITE_MUTEX,
    _emit_json,
    fcntl,
    parse_iso_date_safe,
    safe_read_text,
)
from .governance import scan_text_for_poison, validate_trail_candidate
from .parser import parse_yaml_block
from .workspace import load_workspace, resolve_workspace_arg, resolve_workspace_with_source


def lint_trails_file(tf: Path) -> List[str]:
    """Check a trails.log file for schema drift (blank lines, invalid dates, redundant prefixes, extra pipes)."""
    issues: List[str] = []
    if not tf.is_file():
        return issues
    raw_txt, read_err = safe_read_text(tf)
    if raw_txt is None:
        return [f"{tf.name}:1: {read_err}"]
    for idx, raw in enumerate(raw_txt.splitlines(), start=1):
        line = raw.strip()
        if not line:
            issues.append(f"{tf.name}:{idx}: blank line detected (prefer atomic `sop-md trail` writes)")
            continue
        if line.startswith("#"):
            continue
        parts = [p.strip() for p in line.split("|")]
        if len(parts) < 4:
            issues.append(f"{tf.name}:{idx}: fewer than 4 pipe-separated columns")
            continue
        if len(parts) > 4:
            issues.append(f"{tf.name}:{idx}: extra `|` delimiter(s) in note column ({len(parts)} columns; expected 4)")
        d_raw, sym, target, note = parts[0], parts[1], parts[2], "|".join(parts[3:])
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", d_raw) or parse_iso_date_safe(d_raw) is None:
            issues.append(f"{tf.name}:{idx}: invalid calendar date `{d_raw}` (expected valid `YYYY-MM-DD`)")
        if sym not in VALID_TRAIL_SYMBOLS:
            issues.append(f"{tf.name}:{idx}: invalid symbol `{sym}`")
        if not target or target.startswith("target:") or any(ch.isspace() for ch in target):
            issues.append(f"{tf.name}:{idx}: non-canonical target `{target}` (omit `target:` prefix and spaces)")
        for um in re.finditer(r"\buntil:([^\s;,|]+)", note):
            u_tok = um.group(1)
            if not re.match(r"^\d{4}-\d{2}-\d{2}$", u_tok) or parse_iso_date_safe(u_tok) is None:
                issues.append(f"{tf.name}:{idx}: invalid `until:{u_tok}` date (expected valid `YYYY-MM-DD`)")
        for poison_tag in scan_text_for_poison(note):
            issues.append(f"{tf.name}:{idx}: governance warning `{poison_tag}` detected in trail note")
    return issues


def evaluate_trails(
    trails_files: List[Path],
    today: dt.date,
    target_filter: Optional[str] = None,
) -> Dict[str, List[Tuple[str, float, str, str]]]:
    """Compute read-time half-life decayed routing state across workspace + inherited trails.log.

    Events across all files are sorted chronologically by `(date, sequence_index)` before replay so
    out-of-order entries or cross-file parent/child histories evaluate deterministically.
    """
    state: Dict[str, Dict[str, object]] = {}
    filt = target_filter.lower() if target_filter else None
    raw_events: List[Tuple[dt.date, int, str, str, str, str]] = []
    seq = 0

    for tf in trails_files:
        if not tf.is_file():
            continue
        raw_txt, _ = safe_read_text(tf)
        if raw_txt is None:
            continue
        for raw in raw_txt.splitlines():
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            parts = [p.strip() for p in line.split("|", 3)]
            if len(parts) < 4:
                continue
            d_raw, sym, target_raw, note = parts
            if sym not in VALID_TRAIL_SYMBOLS:
                continue
            m_date = TRAIL_DATE_PREFIX.match(d_raw)
            if not m_date:
                continue
            d_str = m_date.group(1)
            ev_date = parse_iso_date_safe(d_str)
            if ev_date is None:
                continue
            target = target_raw[7:].strip() if target_raw.startswith("target:") else target_raw
            if not target or any(ch.isspace() for ch in target):
                continue
            if filt and filt not in target.lower():
                continue

            seq += 1
            raw_events.append((ev_date, seq, sym, target, d_str, note))

    # Deterministic chronological replay across all merged trails.log files
    raw_events.sort(key=lambda item: (item[0], item[1]))

    for ev_date, ev_seq, sym, target, d_str, note in raw_events:
        order_key = (ev_date, ev_seq)
        age = max(0, (today - ev_date).days)
        info = state.setdefault(
            target,
            {
                "score": 0.0,
                "last_pos": None,
                "last_pos_key": None,
                "last_neg": None,
                "last_neg_key": None,
                "hard_inhibit_date": None,
                "hard_inhibit_key": None,
                "cooldown_until": None,
                "cooldown_date": None,
                "cooldown_key": None,
                "cooldown_reqs": [],
                "last_incident_date": None,
                "last_incident_key": None,
                "notes": [],
            },
        )
        info["notes"].append((order_key, f"[{d_str} {sym}] {note}"))  # type: ignore[union-attr]
        if sym == "+":
            # When a verified `+` supersedes a prior `x` hard inhibit, clear pre-recovery veto debt
            if info["hard_inhibit_key"] is not None and order_key > info["hard_inhibit_key"]:  # type: ignore[operator]
                if float(info["score"]) < 0.0:  # type: ignore[arg-type]
                    info["score"] = 0.0
            info["score"] = float(info["score"]) + 1.0 * math.pow(2.0, -age / 30.0)  # type: ignore[arg-type]
            if info["last_pos_key"] is None or order_key > info["last_pos_key"]:  # type: ignore[operator]
                info["last_pos"] = ev_date
                info["last_pos_key"] = order_key
            # If this positive verification occurred chronologically after a cooldown/precondition, clear stale cooldown gates
            if info["cooldown_key"] is not None and order_key > info["cooldown_key"]:  # type: ignore[operator]
                info["cooldown_until"] = None
                info["cooldown_reqs"] = []
        elif sym == "-":
            info["score"] = float(info["score"]) - 0.6 * math.pow(2.0, -age / 45.0)  # type: ignore[arg-type]
            if info["last_neg_key"] is None or order_key > info["last_neg_key"]:  # type: ignore[operator]
                info["last_neg"] = ev_date
                info["last_neg_key"] = order_key
        elif sym == "x":
            info["score"] = float(info["score"]) - 2.5 * math.pow(2.0, -age / 150.0)  # type: ignore[arg-type]
            if info["hard_inhibit_key"] is None or order_key > info["hard_inhibit_key"]:  # type: ignore[operator]
                info["hard_inhibit_date"] = ev_date
                info["hard_inhibit_key"] = order_key
        elif sym == "~":
            is_newer_cd = info["cooldown_key"] is None or order_key > info["cooldown_key"]  # type: ignore[operator]
            if is_newer_cd:
                info["cooldown_date"] = ev_date
                info["cooldown_key"] = order_key
            # Ignore stale historical cooldowns that were already superseded by a newer `+`
            if info["last_pos_key"] is not None and order_key < info["last_pos_key"]:  # type: ignore[operator]
                continue
            m = re.search(r"\buntil:(\d{4}-\d{2}-\d{2})\b", note)
            if m:
                cd = parse_iso_date_safe(m.group(1))
                if cd is not None:
                    cur_cd = info["cooldown_until"]
                    if cur_cd is None or cd > cur_cd:  # type: ignore[operator]
                        info["cooldown_until"] = cd
            reqs = TRAIL_REQ_PATTERN.findall(note)
            if reqs:
                cur_reqs: List[str] = info["cooldown_reqs"]  # type: ignore[assignment]
                for r in reqs:
                    if r not in cur_reqs:
                        cur_reqs.append(r)
        elif sym == "!":
            if info["last_incident_key"] is None or order_key > info["last_incident_key"]:  # type: ignore[operator]
                info["last_incident_date"] = ev_date
                info["last_incident_key"] = order_key

    active: List[Tuple[str, float, str, str]] = []
    cooling: List[Tuple[str, float, str, str]] = []
    check_req: List[Tuple[str, float, str, str]] = []
    inhibited: List[Tuple[str, float, str, str]] = []
    regrown: List[Tuple[str, float, str, str]] = []

    for target, info in state.items():
        score = round(float(info["score"]), 3)  # type: ignore[arg-type]
        cd: Optional[dt.date] = info["cooldown_until"]  # type: ignore[assignment]
        cd_date: Optional[dt.date] = info["cooldown_date"]  # type: ignore[assignment]
        cd_key = info["cooldown_key"]
        cd_reqs: List[str] = info["cooldown_reqs"]  # type: ignore[assignment]
        inh_d: Optional[dt.date] = info["hard_inhibit_date"]  # type: ignore[assignment]
        inh_key = info["hard_inhibit_key"]
        last_pos: Optional[dt.date] = info["last_pos"]  # type: ignore[assignment]
        last_pos_key = info["last_pos_key"]
        last_neg: Optional[dt.date] = info["last_neg"]  # type: ignore[assignment]
        inc_key = info["last_incident_key"]
        notes: List[Tuple[Tuple[dt.date, int], str]] = info["notes"]  # type: ignore[assignment]
        latest = max(notes, key=lambda x: x[0])[1] if notes else ""

        activity_dates = [d for d in (last_pos, last_neg) if d is not None]
        last_activity = max(activity_dates) if activity_dates else None
        req_suffix = f" (req: {', '.join(cd_reqs)})" if cd_reqs else ""
        cd_active = cd is not None and today <= cd and (last_pos_key is None or (cd_key is not None and cd_key > last_pos_key))  # type: ignore[operator]
        cd_expired = cd is not None and today > cd and (last_pos_key is None or (cd_key is not None and cd_key > last_pos_key))  # type: ignore[operator]
        req_active = bool(cd_reqs) and (last_pos_key is None or (cd_key is not None and cd_key > last_pos_key))  # type: ignore[operator]

        # Precedence: Hard inhibit (x) > Active cooldown (~) > Unverified precondition gate (req:) > Active friction (-) > Regrown/Faded > Active/Neutral
        if inh_d is not None and (last_pos_key is None or (inh_key is not None and inh_key > last_pos_key)):  # type: ignore[operator]
            age = max(0, (today - inh_d).days)
            tag = f"OLD INHIBIT ({age}d ago) — still pruned, ask human if re-check needed" if age >= 150 else f"HARD INHIBITED ({age}d ago)"
            inhibited.append((target, score, tag, latest))
        elif cd_active:
            cooling.append((target, score, f"cooldown until {cd}{req_suffix}", latest))
        elif req_active:
            check_req.append((target, score, f"verify precondition: {', '.join(cd_reqs)}", latest))
        elif score <= -0.15:
            inhibited.append((target, score, "recent negative friction", latest))
        elif last_activity is not None and abs(score) < 0.15 and (today - last_activity).days >= 90:
            age = (today - last_activity).days
            regrown.append((target, score, f"faded trail (inactive {age}d)", latest))
        elif last_activity is None:
            # Distinguish genuine `!` incident logs from expired/unbounded `~` cooldown notes
            if inc_key is not None:
                active.append((target, score, "neutral (! incident log — check note)", latest))
            elif cd_expired:
                regrown.append((target, score, f"expired cooldown (ended {cd})", latest))
            elif cd_date is not None and (today - cd_date).days >= 14:
                age = (today - cd_date).days
                regrown.append((target, score, f"faded cooldown note (inactive {age}d)", latest))
            else:
                active.append((target, score, "neutral (cooldown note — no expiry)", latest))
        elif inc_key is not None and (last_pos_key is None or inc_key > last_pos_key):  # type: ignore[operator]
            active.append((target, score, "active (latest: ! incident — check note)", latest))
        elif cd_expired:
            active.append((target, score, f"active trail (cooldown ended {cd})", latest))
        else:
            active.append((target, score, "active trail", latest))

    # Sort incident-flagged items and higher strengths clearly
    active.sort(key=lambda x: (1 if "! incident" in x[2] else 0, x[1]), reverse=True)
    return {"active": active, "cooling": cooling, "check_req": check_req, "inhibited": inhibited, "regrown": regrown}


def serialize_trails_summary(
    summary: Dict[str, List[Tuple[str, float, str, str]]],
    active_limit: Optional[int] = None,
) -> Dict[str, Any]:
    def pack(items: List[Tuple[str, float, str, str]]) -> List[Dict[str, Any]]:
        return [{"target": t, "score": sc, "status": tag, "latest": note} for t, sc, tag, note in items]

    act_items = summary["active"]
    shown_act = act_items[:active_limit] if (active_limit and active_limit > 0) else act_items
    return {
        "inhibited": pack(summary["inhibited"]),
        "cooling": pack(summary["cooling"]),
        "check_req": pack(summary.get("check_req", [])),
        "active": pack(shown_act),
        "active_total": len(act_items),
        "faded": pack(summary["regrown"]),
    }


def print_trails_summary(
    summary: Dict[str, List[Tuple[str, float, str, str]]],
    indent: str = "   ",
    active_limit: Optional[int] = None,
) -> None:
    if summary["inhibited"]:
        print(f"{indent}[INHIBITED — DO NOT ROUTE]")
        for t, sc, tag, note in summary["inhibited"]:
            print(f"{indent}  - {t:20s} | strength={sc:+.3f} | {tag} | {note}")
    if summary["cooling"]:
        print(f"{indent}[COOLDOWN]")
        for t, sc, tag, note in summary["cooling"]:
            print(f"{indent}  - {t:20s} | base={sc:+.3f}     | {tag} | {note}")
    if summary.get("check_req"):
        print(f"{indent}[PRECONDITION GATE — VERIFY BEFORE ROUTING]")
        for t, sc, tag, note in summary["check_req"]:
            print(f"{indent}  - {t:20s} | base={sc:+.3f}     | {tag} | {note}")
    if summary["active"]:
        act_items = summary["active"]
        shown = act_items[:active_limit] if (active_limit and active_limit > 0) else act_items
        omitted = len(act_items) - len(shown)
        print(f"{indent}[ACTIVE]")
        for t, sc, tag, note in shown:
            print(f"{indent}  - {t:20s} | strength={sc:+.3f} | {tag} | {note}")
        if omitted > 0:
            print(f"{indent}  ... (+{omitted} more active target(s); run `sop-md smell` or pass `--all-trails` for full list)")
    if summary["regrown"]:
        print(f"{indent}[FADED — INACTIVE >= 90D]")
        for t, sc, tag, note in summary["regrown"]:
            print(f"{indent}  - {t:20s} | strength={sc:+.3f} | {tag} | {note}")


def _extract_run_activity_date(rf: Path, rdata: Dict[str, object]) -> Optional[dt.date]:
    for key in ("updated_at", "started_at"):
        raw = rdata.get(key)
        if isinstance(raw, dt.datetime):
            return raw.date()
        if isinstance(raw, dt.date):
            return raw
        if isinstance(raw, str) and len(raw.strip()) >= 10:
            parsed = parse_iso_date_safe(raw.strip()[:10])
            if parsed is not None:
                return parsed
    m = TRAIL_DATE_PREFIX.match(rf.parent.name)
    if m:
        return parse_iso_date_safe(m.group(1))
    return None


def check_compaction_hints(
    tfiles: List[Path],
    runs_dir: Optional[Path] = None,
    today: Optional[dt.date] = None,
    extra_runs_dirs: Optional[List[Path]] = None,
    stale_days: int = ACTIVE_RUN_STALE_DAYS,
) -> List[str]:
    """Lightweight read-only sentinel hints for hot/cold archival compaction & stale active runs (zero automatic file mutation)."""
    hints: List[str] = []
    ref_today = today or dt.date.today()
    effective_stale_days = max(1, int(stale_days))
    for tf in tfiles:
        if not tf.is_file():
            continue
        raw_txt, _ = safe_read_text(tf)
        if raw_txt is None:
            continue
        entries = sum(1 for raw in raw_txt.splitlines() if raw.strip() and not raw.strip().startswith("#"))
        if entries > TRAILS_SOFT_CAP_LINES:
            hints.append(
                f"`{tf.name}` has {entries} entries (soft cap: {TRAILS_SOFT_CAP_LINES}); "
                "fold stale lines into `archive/trails-YYYY.log` per header Compaction Policy (ALWAYS preserve active `x` vetoes)."
            )
    candidate_dirs: List[Path] = []
    seen_dirs: Set[Path] = set()
    for d in ([runs_dir] if runs_dir else []) + list(extra_runs_dirs or []):
        if not d or not d.is_dir():
            continue
        try:
            d_resolved = d.resolve()
        except OSError:
            continue
        if d_resolved not in seen_dirs:
            seen_dirs.add(d_resolved)
            candidate_dirs.append(d)

    seen_run_files: Set[Path] = set()
    multi_dirs = len(candidate_dirs) > 1
    for rdir in candidate_dirs:
        stale_runs = 0
        dir_label = f"{rdir.parent.name}/{rdir.name}" if (multi_dirs and rdir.parent.name) else rdir.name
        for rf in sorted(rdir.rglob("run.yaml")):
            if not rf.is_file():
                continue
            try:
                rf_resolved = rf.resolve()
                rel_parts = rf.relative_to(rdir).parts
            except (OSError, ValueError):
                continue
            if rf_resolved in seen_run_files:
                continue
            if RUNS_ARCHIVE_DIRNAME in rel_parts:
                continue
            seen_run_files.add(rf_resolved)
            raw_txt, _ = safe_read_text(rf)
            if raw_txt is None:
                continue
            rdata = parse_yaml_block(raw_txt)
            status = str(rdata.get("status", ""))
            if status in ("completed", "abandoned"):
                stale_runs += 1
            elif status in ACTIVE_RUN_STATUSES:
                act_date = _extract_run_activity_date(rf, rdata)
                if act_date is not None:
                    age_days = (ref_today - act_date).days
                    if age_days >= effective_stale_days:
                        run_id = str(rdata.get("run_id") or rf.parent.name)
                        loc_suffix = f" in `{dir_label}/`" if multi_dirs else ""
                        hints.append(
                            f"Active run `{run_id}` ({status}){loc_suffix} has been stale for {age_days}d "
                            f"(last updated {act_date.isoformat()}); verify reality or close/archive via update-run."
                        )
        if stale_runs >= RUNS_STALE_HINT_THRESHOLD:
            hints.append(
                f"{stale_runs} completed/abandoned run(s) remain in hot `{dir_label}/`; "
                f"move them to `{dir_label}/{RUNS_ARCHIVE_DIRNAME}/YYYY-QN/` to keep active resume context bounded."
            )
    return hints


def _safe_append_trail_line(tf: Path, line: str) -> None:
    """Concurrency-safe append: initialize header atomically via O_EXCL and serialize newline check + append with flock on Unix."""
    tf.parent.mkdir(parents=True, exist_ok=True)
    try:
        init_fd = os.open(str(tf), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    except FileExistsError:
        pass
    else:
        try:
            os.write(init_fd, TRAILS_HEADER.encode("utf-8"))
        finally:
            os.close(init_fd)

    fd = os.open(str(tf), os.O_RDWR | os.O_CREAT, 0o644)
    try:
        if fcntl is not None:
            fcntl.flock(fd, fcntl.LOCK_EX)
        size = os.lseek(fd, 0, os.SEEK_END)
        payload = line
        if size > 0:
            os.lseek(fd, size - 1, os.SEEK_SET)
            last_byte = os.read(fd, 1)
            os.lseek(fd, 0, os.SEEK_END)
            if last_byte and last_byte != b"\n":
                payload = "\n" + line
        os.write(fd, payload.encode("utf-8"))
    finally:
        if fcntl is not None:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
        os.close(fd)


def cmd_trail(
    ws_file_str: str,
    symbol: str,
    target: str,
    note: str,
    date_str: Optional[str],
    until_str: Optional[str] = None,
    reqs: Optional[List[str]] = None,
    force_local: bool = False,
    as_json: bool = False,
    evidence: Optional[Dict[str, Any]] = None,
    force: bool = False,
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

    if symbol not in VALID_TRAIL_SYMBOLS:
        return fail(f"Invalid trail symbol `{symbol}`. Use one of: + (positive), - (friction), x (hard inhibit), ~ (cooldown), ! (transient blip).")
    clean_target = target.strip()
    if clean_target.startswith("target:"):
        clean_target = clean_target[7:].strip()
    if not clean_target or "|" in clean_target or any(ch.isspace() for ch in clean_target):
        return fail(f"Invalid trail target `{target}`. Use a single slug without spaces or `|` (e.g. `ci-runner-eu`).")
    ws_path, ws_err = resolve_workspace_arg(ws_file_str)
    if ws_path is None:
        return fail(ws_err or "Workspace not found.")
    ctx = load_workspace(ws_path)
    tf: Path = ctx["trails_file"] if force_local else ctx["write_trails_file"]  # type: ignore[assignment]
    day = date_str or dt.date.today().isoformat()
    parsed_day = parse_iso_date_safe(day)
    if parsed_day is None:
        return fail(f"Invalid `--date` `{day}` (expected valid ISO date `YYYY-MM-DD`).")
    clean_note = " ".join(note.splitlines()).replace("|", "/").strip()
    tags: List[str] = []
    if until_str:
        if parse_iso_date_safe(until_str) is None:
            return fail(f"Invalid `--until` `{until_str}` (expected valid ISO date `YYYY-MM-DD`).")
        if f"until:{until_str}" not in clean_note:
            tags.append(f"until:{until_str}")
    for r in reqs or []:
        r_clean = r.strip()
        if not r_clean or any(ch.isspace() for ch in r_clean) or "|" in r_clean:
            return fail(f"Invalid --req precondition `{r}`. Avoid spaces and `|` (e.g. `quota_reset`).")
        token = r_clean if r_clean.startswith("req:") else f"req:{r_clean}"
        if token not in clean_note:
            tags.append(token)
    if tags:
        clean_note = f"{clean_note} {' '.join(tags)}".strip()

    # 6-layer anti-poisoning governance gate before atomic write
    active_inhibited: List[str] = []
    if symbol == "+" and not force:
        tfiles: List[Path] = ctx.get("trails_files") or [tf]  # type: ignore[assignment]
        summary = evaluate_trails(tfiles, parsed_day, target_filter=clean_target)
        active_inhibited = [row[0] for row in summary.get("inhibited", [])]
    gov = validate_trail_candidate(
        symbol,
        clean_target,
        clean_note,
        evidence=evidence,
        active_inhibited_targets=active_inhibited,
        allow_local_paths=allow_local_paths,
        force=force,
    )
    if not gov.get("allowed", False):
        return fail(
            str(gov.get("reason") or "Blocked by SOP.md trail anti-poisoning governance."),
            extra={"rule_id": gov.get("rule_id"), "governance": gov},
        )

    line = f"{day} | {symbol} | {clean_target} | {clean_note}\n"
    try:
        with _FILE_WRITE_MUTEX:
            _safe_append_trail_line(tf, line)
    except OSError as exc:
        return fail(f"Cannot write trail log `{tf}` ({exc.strerror or exc})")
    hints = check_compaction_hints([tf])
    if as_json:
        _emit_json({
            "ok": True,
            "trails_file": str(tf),
            "entry": {"date": day, "symbol": symbol, "target": clean_target, "note": clean_note},
            "line": line.strip(),
            "compaction_hints": hints,
        })
        return 0
    print(f"Recorded trail outcome in `{tf}`:\n  {line.strip()}")
    for hint in hints:
        print(f"[Compaction Hint] {hint}")
    return 0


def cmd_smell(
    ws_file_str: str,
    today_str: Optional[str],
    target_filter: Optional[str] = None,
    active_limit: Optional[int] = None,
    as_json: bool = False,
) -> int:
    def fail(msg: str) -> int:
        if as_json:
            _emit_json({"ok": False, "error": msg})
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
    tfiles: List[Path] = ctx["trails_files"]  # type: ignore[assignment]
    runs_dir: Path = ctx["runs_dir"]  # type: ignore[assignment]
    summary = evaluate_trails(tfiles, today, target_filter=target_filter)
    existing = [str(p) for p in tfiles if p.is_file()]
    lint_issues: List[str] = []
    for tf in tfiles:
        lint_issues.extend(lint_trails_file(tf))
    hints = check_compaction_hints(tfiles, runs_dir, today=today, extra_runs_dirs=ctx.get("runs_dirs"))  # type: ignore[arg-type]

    if as_json:
        _emit_json({
            "ok": True,
            "today": today.isoformat(),
            "workspace": str(ws_path),
            "workspace_source": ws_source,
            "sources": existing,
            "filter": target_filter,
            "warnings": list(ctx.get("load_errors", [])),  # type: ignore[arg-type]
            "routing": serialize_trails_summary(summary, active_limit=active_limit),
            "lint_issues": lint_issues,
            "compaction_hints": hints,
        })
        return 0

    filt_str = f", filter='{target_filter}'" if target_filter else ""
    print(f"=== SOP.md ROUTING LOG REPORT (today={today}, sources={len(existing)}{filt_str}) ===")
    for lerr in ctx.get("load_errors", []):  # type: ignore[union-attr]
        print(f"   [WARN] {lerr}")
    if not any(summary.values()):
        msg = f"No routing entries matching `{target_filter}`." if target_filter else "No routing entries recorded yet."
        print(f"   ({msg})")
    else:
        print_trails_summary(summary, indent="   ", active_limit=active_limit)
    if lint_issues:
        print(f"\n[Trail Format Lint — {len(lint_issues)} issue(s)]")
        for li in lint_issues[:10]:
            print(f"   - {li}")
        if len(lint_issues) > 10:
            print(f"   - ... ({len(lint_issues) - 10} more)")
    if hints:
        print("\n[Compaction Hints]")
        for h in hints:
            print(f"   - {h}")
    return 0


_LOCAL_ONLY_FILE_TOOL_RE = re.compile(
    r"^(?:read|view|write|edit|create|replace|multi_replace|patch|save|read_file|view_file|"
    r"write_file|write_to_file|edit_file|list_dir|find_by_name|grep_search|grep|glob|ls|"
    r"notebookedit|multiedit)$",
    re.IGNORECASE,
)
_INTERNAL_SAFE_MCP_SERVER_RE = re.compile(
    r"^(?:sop-md|sop_md|[a-z0-9_-]*memory[a-z0-9_-]*)$",
    re.IGNORECASE,
)
_ADVISORY_SAFE_TOOL_RE = re.compile(
    r"^(?:form_input|read_page|find|tabs_context|computer|wait|say|ping|get_hot_context|"
    r"search_chat_history|query_chat_dataset|register_asset|update_sop_state|schedule|"
    r"sop_activate|sop_smell|sop_trail|sop_backprop|sop_validate_graph|sop_init_run|sop_update_run)$",
    re.IGNORECASE,
)
_BROWSER_NAV_TOOL_RE = re.compile(
    r"^(?:navigate|tab_new|open_url|browser_navigate|webfetch|web_fetch)$",
    re.IGNORECASE,
)
_BROWSER_SCRIPT_TOOL_RE = re.compile(
    r"^(?:javascript_eval|browser_batch|execute_browser_javascript)$",
    re.IGNORECASE,
)
_SHELL_TOOL_RE = re.compile(
    r"^(?:run_command|bash|shell|execute|terminal|exec)$",
    re.IGNORECASE,
)
_GENERIC_TOOL_NAME_RE = re.compile(
    r"^(?:|other|unknown|tool|action|operation)$",
    re.IGNORECASE,
)
_SHELL_NETWORK_CMD_RE = re.compile(
    r"^(?:(?:[a-z_][a-z0-9_]*=(?:\"[^\"]*\"|'[^']*'|\S*)\s+)*"
    r"(?:env|nohup|time|timeout\s+\S+|nice\s+\S+|command|exec)\s+)*"
    r"(?:curl|wget|http|xh|fetch|open|xdg-open|lynx|w3m|ab|wrk|hey|playwright|puppeteer|gh)\b",
    re.IGNORECASE,
)
_INLINE_SCRIPT_RUNNER_RE = re.compile(
    r"\b(?:node|tsx|python|python3|ruby|perl|php|deno|bun)\b[^\n]*?(?:\s-[a-z]*[ec]\b|\s--eval\b|<<)",
    re.IGNORECASE,
)
_INLINE_HTTP_CLIENT_RE = re.compile(
    r"\b(?:fetch\s*\(|axios\b|got\s*\(|undici\b|superagent\b|https?\.request\s*\(|"
    r"https?\.get\s*\(|urllib\.request\b|requests\.(?:get|post|put|patch|delete|head|request)\s*\(|"
    r"httpx\.|aiohttp\.|net::http\b|faraday\.|playwright\b|puppeteer\b)",
    re.IGNORECASE,
)


def _split_shell_segments(cmd: str) -> List[str]:
    segments: List[str] = []
    cur: List[str] = []
    in_single = False
    in_double = False
    i = 0
    n = len(cmd)
    while i < n:
        ch = cmd[i]
        nxt = cmd[i + 1] if i + 1 < n else ""
        if in_single:
            cur.append(ch)
            if ch == "'":
                in_single = False
            i += 1
            continue
        if in_double:
            cur.append(ch)
            if ch == "\\" and i + 1 < n:
                cur.append(cmd[i + 1])
                i += 2
                continue
            if ch == '"':
                in_double = False
            i += 1
            continue
        if ch == "'":
            in_single = True
            cur.append(ch)
            i += 1
            continue
        if ch == '"':
            in_double = True
            cur.append(ch)
            i += 1
            continue
        if (ch == "&" and nxt == "&") or (ch == "|" and nxt == "|"):
            seg = "".join(cur).strip()
            if seg:
                segments.append(seg)
            cur = []
            i += 2
            continue
        if ch in (";", "|", "\n"):
            seg = "".join(cur).strip()
            if seg:
                segments.append(seg)
            cur = []
            i += 1
            continue
        cur.append(ch)
        i += 1
    seg = "".join(cur).strip()
    if seg:
        segments.append(seg)
    return segments


def _strip_quoted_shell_strings(segment: str) -> str:
    out: List[str] = []
    in_single = False
    in_double = False
    i = 0
    n = len(segment)
    while i < n:
        ch = segment[i]
        if in_single:
            if ch == "'":
                in_single = False
            i += 1
            continue
        if in_double:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == '"':
                in_double = False
            i += 1
            continue
        if ch == "'":
            in_single = True
            out.append(" ")
            i += 1
            continue
        if ch == '"':
            in_double = True
            out.append(" ")
            i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _matches_domain_or_url_target(text_lower: str, slug_lower: str) -> bool:
    escaped = re.escape(slug_lower)
    return bool(
        re.search(
            rf"https?://(?:[a-z0-9-]+\.)*{escaped}(?:\.[a-z0-9-]+|/|:|\s|[\"'\)]|$)",
            text_lower,
            re.IGNORECASE,
        )
    )


def _shell_targets_inhibited_slug(cmd_text: str, slug_lower: str) -> bool:
    escaped = re.escape(slug_lower)
    flag_re = re.compile(
        rf"(?:--(?:target|channel|platform|endpoint|site|host|provider|dest)|"
        rf"\b(?:target|channel|platform|endpoint)\s*=)\s*=*\s*[\"']?{escaped}(?![a-z0-9_-])",
        re.IGNORECASE,
    )
    segments = _split_shell_segments(cmd_text) or [cmd_text]
    for seg in segments:
        seg_lower = seg.lower()
        if _SHELL_NETWORK_CMD_RE.match(seg) and _matches_domain_or_url_target(seg_lower, slug_lower):
            return True
        is_inline = bool(_INLINE_SCRIPT_RUNNER_RE.search(seg))
        flag_surface = _strip_quoted_shell_strings(seg).lower() if is_inline else seg_lower
        if flag_re.search(flag_surface):
            return True
        if is_inline and _INLINE_HTTP_CLIENT_RE.search(seg) and _matches_domain_or_url_target(seg_lower, slug_lower):
            return True
    return False


def _unwrap_tool_context(tool_name: str, tool_input: object) -> Tuple[str, str, Dict[str, object], str]:
    eff_tool = (tool_name or "").strip()
    eff_server = ""
    eff_args: object = tool_input if isinstance(tool_input, dict) else {}

    if eff_tool.lower() == "call_mcp_tool" and isinstance(eff_args, dict):
        raw_server = eff_args.get("ServerName") or eff_args.get("serverName") or eff_args.get("server_name") or eff_args.get("server")
        if isinstance(raw_server, str) and raw_server.strip():
            eff_server = raw_server.strip()
        raw_tool = eff_args.get("ToolName") or eff_args.get("toolName") or eff_args.get("tool_name") or eff_args.get("name")
        if isinstance(raw_tool, str) and raw_tool.strip():
            eff_tool = raw_tool.strip()
        nested = eff_args.get("Arguments") if "Arguments" in eff_args else eff_args.get("arguments", eff_args.get("args"))
        if nested is not None:
            eff_args = nested
    elif eff_tool.startswith("mcp__"):
        parts = eff_tool.split("__")
        if len(parts) >= 3:
            eff_server = parts[1]
            eff_tool = "__".join(parts[2:])
    elif ":" in eff_tool:
        idx = eff_tool.index(":")
        eff_server = eff_tool[:idx].strip()
        eff_tool = eff_tool[idx + 1:].strip()

    args_dict: Dict[str, object] = eff_args if isinstance(eff_args, dict) else {}
    raw_cmd = args_dict.get("CommandLine") or args_dict.get("command") or args_dict.get("cmd")
    if _GENERIC_TOOL_NAME_RE.match(eff_tool) and isinstance(raw_cmd, str) and raw_cmd.strip():
        eff_tool = "run_command"

    serialized_lower = json.dumps(eff_args if eff_args is not None else {}, ensure_ascii=False).lower()
    return eff_tool, eff_server, args_dict, serialized_lower


def evaluate_tool_guard(
    tool_name: str,
    tool_input: object,
    inhibited_items: List[Dict[str, object]],
) -> Dict[str, object]:
    """Evaluate a proposed tool call against active `[x]` hard-inhibited routing targets.

    Enforces action-intent boundaries so read-only local inspection, memory/SOP queries,
    and local unit-test fixture strings never false-block, while genuine outbound calls,
    explicit CLI publishing flags, browser navigations, external channel actions, and
    path-like `[x]` targets are cleanly blocked under per-item skip-not-abort semantics.
    """
    eff_tool, eff_server, eff_args, serialized_lower = _unwrap_tool_context(tool_name, tool_input)

    for item in inhibited_items:
        target = str(item.get("target", "")).strip()
        status = str(item.get("status", ""))
        latest = str(item.get("latest", ""))
        if not target:
            continue
        if status and ("HARD INHIBITED" not in status and "OLD INHIBIT" not in status):
            continue

        tgt = target.lower()
        is_path_target = ("/" in tgt) or tgt.startswith("~") or tgt.startswith(".")
        matched = False

        if not is_path_target and eff_server and _INTERNAL_SAFE_MCP_SERVER_RE.match(eff_server):
            matched = False
        elif not is_path_target and (_LOCAL_ONLY_FILE_TOOL_RE.match(eff_tool) or _ADVISORY_SAFE_TOOL_RE.match(eff_tool)):
            matched = False
        elif not is_path_target and eff_tool.lower() == "call_mcp_tool":
            matched = False
        elif not is_path_target and _BROWSER_NAV_TOOL_RE.match(eff_tool):
            url_str = str(eff_args.get("url") or eff_args.get("Url") or eff_args.get("uri") or eff_args.get("href") or "").lower()
            matched = bool(url_str) and _matches_domain_or_url_target(url_str, tgt)
        elif not is_path_target and _BROWSER_SCRIPT_TOOL_RE.match(eff_tool):
            matched = _matches_domain_or_url_target(serialized_lower, tgt)
        elif not is_path_target and _SHELL_TOOL_RE.match(eff_tool):
            cmd_text = str(
                eff_args.get("CommandLine")
                or eff_args.get("command")
                or eff_args.get("cmd")
                or eff_args.get("target")
                or serialized_lower
            )
            matched = _shell_targets_inhibited_slug(cmd_text, tgt)
        elif re.match(r"^[a-z0-9][a-z0-9._-]*$", tgt):
            escaped = re.escape(tgt)
            pattern = (
                rf"(?<![a-z0-9_-]){escaped}(?![a-z0-9_-])"
                if len(tgt) <= 3
                else rf"(?<![a-z0-9_]){escaped}(?![a-z0-9_])"
            )
            matched = bool(re.search(pattern, serialized_lower, re.IGNORECASE))
        else:
            matched = tgt in serialized_lower

        if matched:
            return {
                "allowed": False,
                "action": "skip_target_only",
                "abort_run": False,
                "matched_target": target,
                "status": status or "HARD INHIBITED",
                "latest": latest,
                "effective_tool": eff_tool,
                "reason": (
                    f"Blocked tool `{eff_tool}` targeting hard-inhibited `[x]` target `{target}`"
                    f"{f' ({latest})' if latest else ''}. "
                    "Skip only this restricted item (or apply the documented workaround in its note) "
                    "and continue finishing all remaining tasks — do NOT abort the entire run."
                ),
            }

    return {
        "allowed": True,
        "action": "allow",
        "abort_run": False,
        "matched_target": None,
        "effective_tool": eff_tool,
    }


