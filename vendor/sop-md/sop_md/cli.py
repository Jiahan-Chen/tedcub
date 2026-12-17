"""Command-line interface (CLI) adapter for SOP.md."""

from __future__ import annotations

import argparse
import json
from typing import List, Optional

from .core.constants import CLI_VERSION, VALID_TRAIL_SYMBOLS, _emit_json
from .core.engine import cmd_activate, cmd_backprop, cmd_graph, cmd_impact, cmd_init_run, cmd_update_run
from .core.trails import cmd_smell, cmd_trail
from .core.validator import cmd_sanitize, cmd_validate, cmd_validate_graph
from .mcp import cmd_mcp


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="sop-md",
        description=f"Domain-agnostic workflow contract validator, routing log evaluator, hygiene scanner & stdio MCP bridge for SOP.md (v{CLI_VERSION}).",
    )
    parser.add_argument("--version", action="version", version=f"sop-md {CLI_VERSION}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_val = sub.add_parser("validate", help="Validate SOP.md / *.sop.md contracts and unit links.")
    p_val.add_argument("path", nargs="?", default=".")
    p_val.add_argument("--json", action="store_true", dest="as_json", help="Emit machine-readable JSON output.")

    p_vg = sub.add_parser("validate-graph", help="Validate a sop-workspace.yaml workflow graph (accepts file or directory).")
    p_vg.add_argument("workspace", nargs="?", default=".")
    p_vg.add_argument("--json", action="store_true", dest="as_json", help="Emit machine-readable JSON output.")

    p_act = sub.add_parser("activate", help="Intent-driven SOP activation, run.yaml resume & routing log summary.")
    p_act.add_argument("workspace", nargs="?", default=".")
    p_act.add_argument("--query", required=True)
    p_act.add_argument("--unit", default=None, help="Optional filter to narrow non-shared local unit nodes.")
    p_act.add_argument("--today", default=None, help="Optional YYYY-MM-DD reference date for trail decay.")
    p_act.add_argument("--all-trails", action="store_true", help="Print all active trail targets without top-10 cap.")
    p_act.add_argument("--json", action="store_true", dest="as_json", help="Emit machine-readable JSON output.")

    p_tr = sub.add_parser("trail", help="Safely append a canonical 1-line outcome (+/-/x/~/!) to trails.log.")
    p_tr.add_argument("trail_args", nargs="+", metavar="[workspace] <+|-|x|~|!> <target> <note>")
    p_tr.add_argument("--date", default=None, help="Optional YYYY-MM-DD date (default: today).")
    p_tr.add_argument("--until", default=None, help="Optional YYYY-MM-DD cooldown expiry for `~` entries.")
    p_tr.add_argument("--req", action="append", default=[], help="Optional precondition gate token (e.g. `quota_reset`, repeatable).")
    p_tr.add_argument("--local", action="store_true", help="Write to child directory trails.log instead of inherited hub trails.log.")
    p_tr.add_argument("--evidence-json", default=None, dest="evidence_json", help="Optional JSON object with execution evidence (`last_tool_ok`, `last_verify_passed`, `andon_active`, `require_verified_for_positive`).")
    p_tr.add_argument("--force", action="store_true", help="Override soft governance checks for intentional `[+]` recovery writes (never bypasses prompt-injection or secret blocks).")
    p_tr.add_argument("--allow-local-paths", action="store_true", dest="allow_local_paths", help="Allow personal home paths in private local trails.")
    p_tr.add_argument("--json", action="store_true", dest="as_json", help="Emit machine-readable JSON output.")

    p_sm = sub.add_parser("smell", help="Evaluate read-time half-life decayed routing logs across workspace + extends.")
    p_sm.add_argument("workspace", nargs="?", default=".")
    p_sm.add_argument("--today", default=None, help="Optional YYYY-MM-DD date (default: today).")
    p_sm.add_argument("--target", default=None, help="Optional case-insensitive target substring filter.")
    p_sm.add_argument("--limit", type=int, default=None, help="Optional cap on `[ACTIVE]` targets displayed.")
    p_sm.add_argument("--json", action="store_true", dest="as_json", help="Emit machine-readable JSON output.")

    p_imp = sub.add_parser("impact", help="Show all Master SOPs mounting a shared unit.")
    p_imp.add_argument("workspace")
    p_imp.add_argument("unit_ref")
    p_imp.add_argument("--json", action="store_true", dest="as_json", help="Emit machine-readable JSON output.")

    p_g = sub.add_parser("graph", help="Render the workspace Master -> Unit graph as a Mermaid flowchart.")
    p_g.add_argument("workspace", nargs="?", default=".")

    p_bp = sub.add_parser("backprop", help="Insert a verified Field Note bullet into a registered unit's `## Field Notes` section.")
    p_bp.add_argument("workspace")
    p_bp.add_argument("unit_ref")
    p_bp.add_argument("--title", required=True)
    p_bp.add_argument("--note", required=True)
    p_bp.add_argument("--allow-local-paths", action="store_true", dest="allow_local_paths", help="Allow personal home paths in private local Field Notes.")
    p_bp.add_argument("--json", action="store_true", dest="as_json", help="Emit machine-readable JSON output.")

    p_san = sub.add_parser("sanitize", help="Lightweight pre-commit scan for local paths, common token prefixes, or private emails.")
    p_san.add_argument("path", nargs="?", default=".")
    p_san.add_argument("--allow-domain", action="append", default=[])
    p_san.add_argument("--json", action="store_true", dest="as_json", help="Emit machine-readable JSON output.")

    p_init = sub.add_parser("init-run", help="Initialize a new run.yaml instance from a Master SOP or workspace.")
    p_init.add_argument("master_sop", help="Path to a Master SOP file or workspace directory.")
    p_init.add_argument("run_name_pos", nargs="?", default=None, help="Optional positional run name (alternative to --name).")
    p_init.add_argument("--name", default=None, help="Run name slug (required unless passed positionally).")
    p_init.add_argument("--master", default=None, dest="master_id", help="Master SOP id when passing a workspace directory.")
    p_init.add_argument("--stage", default=None, help="Optional initial stage (default: 01_init).")
    p_init.add_argument("--status", default=None, help="Optional initial status (default: running).")
    p_init.add_argument("--json", action="store_true", dest="as_json", help="Emit machine-readable JSON output.")

    p_upd = sub.add_parser("update-run", help="Atomically update stage, status, unit progress, artifacts, blockers, or archive state in run.yaml.")
    p_upd.add_argument("run_args", nargs="*", metavar="[workspace] <run_id_or_path>")
    p_upd.add_argument("--run-dir", default=None, dest="run_dir", help="Direct path to `runs/<run_id>` directory or `run.yaml`.")
    p_upd.add_argument("--run-id", default=None, dest="run_id_flag", help="Explicit run_id (used with workspace or `--master`).")
    p_upd.add_argument("--stage", "--current-stage", default=None, dest="stage", help="New workflow stage.")
    p_upd.add_argument("--status", default=None, help="New run lifecycle status.")
    p_upd.add_argument("--unit", default=None, help="Unit id inside units: to update.")
    p_upd.add_argument("--unit-status", default=None, dest="unit_status", help="New status for --unit.")
    p_upd.add_argument("--completed-unit", action="append", default=[], dest="completed_units", help="Mark unit id as `completed` (repeatable).")
    p_upd.add_argument("--note", default=None, help="Progress note for --unit.")
    p_upd.add_argument("--artifact", action="append", default=[], dest="artifacts", help="Artifact entry (`key=value` or plain path, repeatable).")
    p_upd.add_argument("--blocker", default=None, help="Append a blocker item.")
    p_upd.add_argument("--clear-blockers", action="store_true", dest="clear_blockers", help="Reset blockers to [].")
    p_upd.add_argument("--archive", action="store_true", help="Atomically move run directory into `runs/archive/<run_id>/`.")
    p_upd.add_argument("--master", default=None, dest="master_id", help="Master SOP path or id.")
    p_upd.add_argument("--json", action="store_true", dest="as_json", help="Emit machine-readable JSON output.")

    sub.add_parser("mcp", help="Run zero-dependency JSON-RPC 2.0 stdio MCP server exposing SOP.md tools.")

    args = parser.parse_args(argv)
    if args.command == "validate":
        return cmd_validate(args.path, as_json=args.as_json)
    if args.command == "validate-graph":
        return cmd_validate_graph(args.workspace, as_json=args.as_json)
    if args.command == "activate":
        return cmd_activate(args.workspace, args.query, args.unit, args.today, args.all_trails, as_json=args.as_json)
    if args.command == "trail":
        targs = args.trail_args
        if len(targs) == 3 and targs[0] in VALID_TRAIL_SYMBOLS:
            ws_arg, sym, tgt, note = ".", targs[0], targs[1], targs[2]
        elif len(targs) == 4:
            ws_arg, sym, tgt, note = targs[0], targs[1], targs[2], targs[3]
        else:
            msg = 'Usage: sop-md trail [workspace_or_dir] <+|-|x|~|!> <target> "<note>"'
            if args.as_json:
                _emit_json({"ok": False, "error": msg})
            else:
                print(f"[ERROR] {msg}")
            return 1
        evidence_obj = None
        if args.evidence_json:
            try:
                parsed_ev = json.loads(args.evidence_json)
                if not isinstance(parsed_ev, dict):
                    raise ValueError("must be a JSON object")
                evidence_obj = parsed_ev
            except Exception as exc:
                msg = f"Invalid `--evidence-json`: {exc}"
                if args.as_json:
                    _emit_json({"ok": False, "error": msg})
                else:
                    print(f"[ERROR] {msg}")
                return 1
        return cmd_trail(
            ws_arg,
            sym,
            tgt,
            note,
            args.date,
            args.until,
            args.req,
            args.local,
            as_json=args.as_json,
            evidence=evidence_obj,
            force=args.force,
            allow_local_paths=args.allow_local_paths,
        )
    if args.command == "smell":
        return cmd_smell(args.workspace, args.today, args.target, args.limit, as_json=args.as_json)
    if args.command == "impact":
        return cmd_impact(args.workspace, args.unit_ref, as_json=args.as_json)
    if args.command == "graph":
        return cmd_graph(args.workspace)
    if args.command == "backprop":
        return cmd_backprop(
            args.workspace,
            args.unit_ref,
            args.title,
            args.note,
            as_json=args.as_json,
            allow_local_paths=args.allow_local_paths,
        )
    if args.command == "sanitize":
        return cmd_sanitize(args.path, args.allow_domain, as_json=args.as_json)
    if args.command == "init-run":
        rname = args.name or args.run_name_pos
        if not rname:
            msg = "Missing run name: pass `--name <run_name>` or positional `<run_name>`."
            if args.as_json:
                _emit_json({"ok": False, "error": msg})
            else:
                print(f"[ERROR] {msg}")
            return 1
        return cmd_init_run(
            args.master_sop,
            rname,
            as_json=args.as_json,
            master_id=args.master_id,
            stage=args.stage,
            status=args.status,
        )
    if args.command == "update-run":
        rargs = args.run_args
        ws_arg = "."
        run_ref = args.run_id_flag or ""
        if args.run_dir:
            if len(rargs) == 1 and not run_ref:
                ws_arg = rargs[0]
        elif len(rargs) == 1:
            if args.run_id_flag:
                ws_arg = rargs[0]
            else:
                ws_arg, run_ref = ".", rargs[0]
        elif len(rargs) == 2:
            ws_arg, run_ref = rargs[0], rargs[1]
        elif len(rargs) == 0 and (args.run_dir or args.run_id_flag):
            ws_arg = "."
        else:
            msg = "Usage: sop-md update-run [workspace] <run_id_or_path> | --run-dir <dir> | --master <sop> --run-id <id>"
            if args.as_json:
                _emit_json({"ok": False, "error": msg})
            else:
                print(f"[ERROR] {msg}")
            return 1

        art_list: List[str] = [a for a in (args.artifacts or []) if str(a).strip()]
        first_art = art_list[0] if len(art_list) == 1 else None
        art_map = {}
        if len(art_list) > 1:
            for idx_a, raw_a in enumerate(art_list, start=1):
                if "=" in raw_a:
                    k_a, v_a = raw_a.split("=", 1)
                    art_map[k_a.strip()] = v_a.strip()
                else:
                    art_map[f"artifact_{idx_a}"] = raw_a.strip()

        return cmd_update_run(
            ws_arg,
            run_ref,
            stage=args.stage,
            status=args.status,
            unit=args.unit,
            unit_status=args.unit_status,
            unit_note=args.note,
            artifact=first_art,
            blocker=args.blocker,
            clear_blockers=args.clear_blockers,
            as_json=args.as_json,
            run_dir=args.run_dir,
            master_sop=args.master_id,
            completed_units=args.completed_units,
            artifacts_map=art_map or None,
            archive=args.archive,
        )
    if args.command == "mcp":
        return cmd_mcp()
    return 1
