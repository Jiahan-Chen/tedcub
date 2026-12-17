"""Zero-dependency JSON-RPC 2.0 stdio MCP (2024-11-05) adapter for SOP.md."""

from __future__ import annotations

import contextlib
import io
import json
import re
import sys
import threading
import urllib.parse
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from .core.constants import CLI_VERSION, MAX_SOP_TEXT_BYTES, _emit_json, compact_json_mode
from .core.engine import cmd_activate, cmd_backprop, cmd_init_run, cmd_update_run
from .core.trails import cmd_smell, cmd_trail
from .core.validator import cmd_validate_graph
from .core.workspace import _FALLBACK_ROOTS, clear_fallback_roots, get_fallback_roots, set_fallback_roots

_MCP_STDOUT_MUTEX = threading.Lock()
_MCP_SESSION_ROOTS = _FALLBACK_ROOTS  # Shared reference for protocol roots synced into core fallback
_MCP_CLIENT_SUPPORTS_ROOTS = False
_MCP_ROOTS_REQ_SEQ = 0
_MCP_PENDING_ROOTS_REQ_IDS: Set[str] = set()


MCP_SERVER_INSTRUCTIONS = (
    "SOP.md v0.3 plain-text workflow contract & routing MCP server. "
    "Before scanning project folders for multi-step workflows, releases, or external channels: "
    "1) Call `sop_activate(workspace=<project_abs_path>, query=<intent>)` to load matched Master/Sub-SOPs, active `run.yaml` resume state, Field Notes, and relevant routing guardrails (pass `query=\"*\"` or omit `query` for a workspace startup catalog & health summary). "
    "2) Call `sop_smell(workspace=<project_abs_path>)` when planning external channel/target selection; treat `[x]` hard-inhibited targets as per-item skip-not-abort guardrails (skip only the restricted target or apply its documented workaround; never abort remaining tasks). "
    "3) Record 1-line channel outcomes via `sop_trail` and durable structural lessons via `sop_backprop`."
)

MCP_TOOLS_SPEC: List[Dict[str, Any]] = [
    {
        "name": "sop_activate",
        "description": "Match a Master SOP workflow by intent query, returning mounts, ordered units, unfinished runs, Field Notes, and scoped routing guardrails as JSON. Pass `query=\"*\"` (or omit `query`) for workspace bootstrap / catalog inspection (`ok: true`, listing `available_masters`, `unfinished_runs`, and `routing_guardrails`).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "workspace": {"type": "string", "description": "Absolute path to the active project directory or `sop-workspace.yaml` (recommended; falls back to CWD -> MCP client roots -> `SOP_WORKSPACE`)."},
                "query": {"type": "string", "description": "Intent keywords to match a Master SOP, or `*` (default when omitted) for workspace catalog & startup health summary."},
                "unit": {"type": "string", "description": "Optional substring filter for local units."},
                "today": {"type": "string", "description": "Optional YYYY-MM-DD reference date."},
                "all_trails": {"type": "boolean", "description": "Return all routing targets across the workspace instead of scoping to relevant targets."},
            },
        },
    },
    {
        "name": "sop_smell",
        "description": "Evaluate time-decaying routing state from trails.log (+/-/x/~/!) across workspace and inherited extends: hubs.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "workspace": {"type": "string", "description": "Absolute path to the active project directory or `sop-workspace.yaml`."},
                "today": {"type": "string", "description": "Optional YYYY-MM-DD reference date."},
                "target": {"type": "string", "description": "Optional case-insensitive target substring filter."},
                "limit": {"type": "integer", "description": "Optional cap on active targets returned."},
            },
        },
    },
    {
        "name": "sop_trail",
        "description": "Safely append a canonical 1-line outcome (+/-/x/~/!) to trails.log. Permanent `x` vetoes should be confirmed under human_signoff.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "workspace": {"type": "string", "description": "Absolute path to the active project directory or `sop-workspace.yaml`."},
                "symbol": {"type": "string", "enum": ["+", "-", "x", "~", "!"]},
                "target": {"type": "string", "description": "Opaque target slug without spaces or `|`."},
                "note": {"type": "string", "description": "Concise operational reason."},
                "date": {"type": "string", "description": "Optional YYYY-MM-DD date."},
                "until": {"type": "string", "description": "Optional YYYY-MM-DD cooldown expiry for `~`."},
                "req": {"type": "array", "items": {"type": "string"}, "description": "Optional precondition tokens for `~`."},
                "local": {"type": "boolean", "description": "Write to child-local trails.log instead of inherited hub log."},
                "evidence": {
                    "type": "object",
                    "description": "Optional execution evidence for `[+]` anti-poisoning gate (`last_tool_ok`, `last_verify_passed`, `andon_active`, `require_verified_for_positive`).",
                },
                "force": {"type": "boolean", "description": "Override soft conflict/failure-word checks for intentional `[+]` recovery writes."},
                "allow_local_paths": {"type": "boolean", "description": "Allow local user home paths in private workspaces."},
            },
            "required": ["symbol", "target", "note"],
        },
    },
    {
        "name": "sop_backprop",
        "description": "Atomically record a verified durable operational lesson (`[verified: YYYY-MM]`) into a registered Sub-SOP's `## Field Notes` section.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "workspace": {"type": "string", "description": "Absolute path to the active project directory or `sop-workspace.yaml`."},
                "unit": {"type": "string", "description": "Registered Sub-SOP URI (e.g. `sop://shared/guard` or `shared/guard`)."},
                "title": {"type": "string", "description": "Short 2-6 word pattern title."},
                "note": {"type": "string", "description": "Concise 1-2 sentence reusable operational lesson (zero PII or secrets)."},
                "allow_local_paths": {"type": "boolean", "description": "Allow local user home paths in private workspaces."},
            },
            "required": ["unit", "title", "note"],
        },
    },
    {
        "name": "sop_validate_graph",
        "description": "Statically validate a sop-workspace.yaml DAG, @mounts, extends: inheritance, dataflow contracts, active run.yaml files, and trails.log lint.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "workspace": {"type": "string", "description": "Absolute path to the active project directory or `sop-workspace.yaml`."},
            },
        },
    },
    {
        "name": "sop_init_run",
        "description": "Initialize a new standard `runs/<run_id>/run.yaml` state bus from a Master SOP or workspace directory.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "workspace": {"type": "string", "description": "Absolute path to the workspace directory or Master SOP `.sop.md` file."},
                "name": {"type": "string", "description": "Run name slug (e.g. `v1-release`)."},
                "master": {"type": "string", "description": "Optional Master SOP id when `workspace` is a multi-master workspace."},
                "stage": {"type": "string", "description": "Optional initial stage (default `01_init`)."},
                "status": {"type": "string", "description": "Optional initial status (default `running`)."},
            },
            "required": ["name"],
        },
    },
    {
        "name": "sop_update_run",
        "description": "Atomically advance stage (`stage` / `current_stage`), status, `completed_units`, unit status/notes, `artifacts`, blockers, or `archive` state inside `runs/<run_id>/run.yaml`.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "workspace": {"type": "string", "description": "Absolute path to the workspace directory or `sop-workspace.yaml`."},
                "run_id": {"type": "string", "description": "Run directory id under `runs/` or direct path to `run.yaml`."},
                "run_dir": {"type": "string", "description": "Optional direct path to `runs/<run_id>` directory (alternative to `run_id`)."},
                "master": {"type": "string", "description": "Optional Master SOP file path or id."},
                "stage": {"type": "string", "description": "Updated workflow stage."},
                "current_stage": {"type": "string", "description": "Alias for `stage`."},
                "status": {"type": "string", "enum": ["running", "blocked", "awaiting_signoff", "staged_for_signoff", "completed", "abandoned"]},
                "completed_units": {"type": "array", "items": {"type": "string"}, "description": "Optional list of unit ids to mark `completed`."},
                "unit": {"type": "string", "description": "Optional unit id inside `units:` to update."},
                "unit_status": {"type": "string", "enum": ["pending", "running", "completed", "blocked", "awaiting_signoff", "staged_for_signoff", "skipped"]},
                "note": {"type": "string", "description": "Optional progress note for `unit`."},
                "artifact": {"type": "string", "description": "Optional `key=value` artifact binding (or plain path)."},
                "artifacts": {"type": "object", "description": "Optional dictionary of artifact key -> path/value updates."},
                "blocker": {"type": "string", "description": "Optional blocker description to append."},
                "clear_blockers": {"type": "boolean", "description": "Set true to reset `blockers: []`."},
                "archive": {"type": "boolean", "description": "Set true to move the run directory into `runs/archive/<run_id>/`."},
            },
        },
    },
]


def _reset_mcp_session_state() -> None:
    global _MCP_CLIENT_SUPPORTS_ROOTS, _MCP_ROOTS_REQ_SEQ
    clear_fallback_roots()
    _MCP_CLIENT_SUPPORTS_ROOTS = False
    _MCP_ROOTS_REQ_SEQ = 0
    _MCP_PENDING_ROOTS_REQ_IDS.clear()


def _normalize_mcp_workspace_arg(ws_raw: Any) -> str:
    """Normalize per-call workspace argument without mutating session-wide MCP roots (prevents cross-chat bleed)."""
    s = str(ws_raw or "").strip()
    return s if s else "."


def _coerce_bool(val: Any, default: bool = False) -> bool:
    if val is None:
        return default
    if isinstance(val, bool):
        return val
    if isinstance(val, str):
        low = val.strip().lower()
        if low in ("true", "1", "yes"):
            return True
        if low in ("false", "0", "no", ""):
            return False
    return bool(val)


def _coerce_optional_int(val: Any, field_name: str) -> Tuple[Optional[int], Optional[str]]:
    if val is None or val == "":
        return None, None
    if isinstance(val, bool):
        return None, f"Invalid integer for `{field_name}`: `{val}`"
    try:
        parsed = int(val)
    except (TypeError, ValueError):
        return None, f"Invalid integer for `{field_name}`: `{val}`"
    if parsed < 0:
        return None, f"`{field_name}` must be >= 0 (got `{parsed}`)"
    return parsed, None


def _coerce_str_list(val: Any) -> List[str]:
    if val is None:
        return []
    if isinstance(val, list):
        return [str(x) for x in val if str(x).strip()]
    if isinstance(val, str):
        return [val.strip()] if val.strip() else []
    return [str(val)]


def _mcp_invoke_tool(name: str, arguments: Dict[str, Any]) -> Tuple[int, str]:
    buf = io.StringIO()
    try:
        ws_arg = _normalize_mcp_workspace_arg(arguments.get("workspace"))
        with _MCP_STDOUT_MUTEX:
            with compact_json_mode(True):
                with contextlib.redirect_stdout(buf):
                    if name == "sop_activate":
                        raw_q = arguments.get("query")
                        q_str = "*" if raw_q is None or (isinstance(raw_q, str) and not raw_q.strip()) else str(raw_q).strip()
                        rc = cmd_activate(
                            ws_arg,
                            q_str,
                            str(arguments["unit"]) if arguments.get("unit") is not None else None,
                            str(arguments["today"]) if arguments.get("today") is not None else None,
                            _coerce_bool(arguments.get("all_trails"), False),
                            as_json=True,
                        )
                    elif name == "sop_smell":
                        limit_val, lim_err = _coerce_optional_int(arguments.get("limit"), "limit")
                        if lim_err:
                            _emit_json({"ok": False, "error": lim_err})
                            rc = 1
                        else:
                            rc = cmd_smell(
                                ws_arg,
                                str(arguments["today"]) if arguments.get("today") is not None else None,
                                str(arguments["target"]) if arguments.get("target") is not None else None,
                                limit_val,
                                as_json=True,
                            )
                    elif name == "sop_trail":
                        reqs = _coerce_str_list(arguments.get("req"))
                        raw_ev = arguments.get("evidence")
                        ev_dict = raw_ev if isinstance(raw_ev, dict) else None
                        rc = cmd_trail(
                            ws_arg,
                            str(arguments.get("symbol", "")),
                            str(arguments.get("target", "")),
                            str(arguments.get("note", "")),
                            str(arguments["date"]) if arguments.get("date") is not None else None,
                            str(arguments["until"]) if arguments.get("until") is not None else None,
                            reqs,
                            _coerce_bool(arguments.get("local"), False),
                            as_json=True,
                            evidence=ev_dict,
                            force=_coerce_bool(arguments.get("force"), False),
                            allow_local_paths=_coerce_bool(arguments.get("allow_local_paths"), False),
                        )
                    elif name == "sop_backprop":
                        rc = cmd_backprop(
                            ws_arg,
                            str(arguments.get("unit", "")),
                            str(arguments.get("title", "")),
                            str(arguments.get("note", "")),
                            as_json=True,
                            allow_local_paths=_coerce_bool(arguments.get("allow_local_paths"), False),
                        )
                    elif name == "sop_validate_graph":
                        rc = cmd_validate_graph(ws_arg, as_json=True)
                    elif name == "sop_init_run":
                        rc = cmd_init_run(
                            ws_arg,
                            str(arguments.get("name", "")),
                            as_json=True,
                            master_id=str(arguments["master"]) if arguments.get("master") is not None else None,
                            stage=str(arguments["stage"]) if arguments.get("stage") is not None else None,
                            status=str(arguments["status"]) if arguments.get("status") is not None else None,
                        )
                    elif name == "sop_update_run":
                        eff_stage = (
                            str(arguments["stage"])
                            if arguments.get("stage") is not None
                            else (str(arguments["current_stage"]) if arguments.get("current_stage") is not None else None)
                        )
                        raw_arts = arguments.get("artifacts")
                        arts_dict = raw_arts if isinstance(raw_arts, dict) else None
                        comp_u = _coerce_str_list(arguments.get("completed_units"))
                        rc = cmd_update_run(
                            ws_arg,
                            str(arguments.get("run_id", "")),
                            stage=eff_stage,
                            status=str(arguments["status"]) if arguments.get("status") is not None else None,
                            unit=str(arguments["unit"]) if arguments.get("unit") is not None else None,
                            unit_status=str(arguments["unit_status"]) if arguments.get("unit_status") is not None else None,
                            unit_note=str(arguments["note"]) if arguments.get("note") is not None else None,
                            artifact=str(arguments["artifact"]) if arguments.get("artifact") is not None else None,
                            blocker=str(arguments["blocker"]) if arguments.get("blocker") is not None else None,
                            clear_blockers=_coerce_bool(arguments.get("clear_blockers"), False),
                            as_json=True,
                            run_dir=str(arguments["run_dir"]) if arguments.get("run_dir") is not None else None,
                            master_sop=str(arguments["master"]) if arguments.get("master") is not None else None,
                            completed_units=comp_u,
                            artifacts_map=arts_dict,
                            archive=_coerce_bool(arguments.get("archive"), False),
                        )
                    else:
                        _emit_json({"ok": False, "error": f"Unknown tool `{name}`."})
                        rc = 1
    except Exception as exc:  # Never allow unexpected input shapes to terminate the long-lived MCP daemon
        err_json = json.dumps({"ok": False, "error": f"Internal tool error in `{name}`: {exc}"}, ensure_ascii=False, separators=(",", ":"))
        return 1, err_json
    return rc, buf.getvalue().strip()


def _extract_mcp_roots(params: Dict[str, Any], replace: bool = False) -> bool:
    raw_roots = params.get("roots")
    if not isinstance(raw_roots, list):
        return False
    parsed_roots: List[Path] = []
    for item in raw_roots:
        uri = item.get("uri") if isinstance(item, dict) else (item if isinstance(item, str) else None)
        if not isinstance(uri, str) or not uri.strip():
            continue
        u = uri.strip()
        if u.startswith("file://"):
            parsed = urllib.parse.urlparse(u)
            netloc = urllib.parse.unquote(parsed.netloc or "")
            path_s = urllib.parse.unquote(parsed.path or "")
            if re.match(r"^[A-Za-z]:$", netloc):
                # Tolerate non-standard Windows URIs like `file://C:/path` or `file://C:\path`
                path_s = netloc + path_s
            elif re.match(r"^/[A-Za-z]:[/\\]", path_s):
                # Standard RFC 8089 Windows URI `file:///C:/path`
                path_s = path_s[1:]
            elif netloc and netloc.lower() != "localhost":
                path_s = f"//{netloc}{path_s}"
            cand = Path(path_s).expanduser().resolve()
        else:
            cand = Path(u).expanduser().resolve()
        if cand.exists() and cand not in parsed_roots:
            parsed_roots.append(cand)
    set_fallback_roots(parsed_roots, replace=replace)
    return True


def _maybe_build_mcp_roots_request(req: Any) -> Optional[Dict[str, Any]]:
    """Build a server-initiated `roots/list` JSON-RPC request per MCP 2024-11-05 when client advertises `capabilities.roots`."""
    global _MCP_ROOTS_REQ_SEQ
    if not _MCP_CLIENT_SUPPORTS_ROOTS or not isinstance(req, dict) or req.get("jsonrpc") != "2.0":
        return None
    method = req.get("method")
    params = req.get("params") if isinstance(req.get("params"), dict) else {}
    should_query = False
    if method == "notifications/initialized" and not get_fallback_roots():
        should_query = True
    elif method == "notifications/roots/list_changed" and not isinstance(params.get("roots"), list):
        should_query = True
    if not should_query:
        return None
    _MCP_ROOTS_REQ_SEQ += 1
    req_id = f"sop-roots-{_MCP_ROOTS_REQ_SEQ}"
    _MCP_PENDING_ROOTS_REQ_IDS.add(req_id)
    return {"jsonrpc": "2.0", "id": req_id, "method": "roots/list"}


def handle_mcp_request(req: Any) -> Optional[Dict[str, Any]]:
    """Process a single JSON-RPC 2.0 MCP request or client response; returns None for notifications/responses."""
    global _MCP_CLIENT_SUPPORTS_ROOTS
    if not isinstance(req, dict) or req.get("jsonrpc") != "2.0":
        req_id = req.get("id") if isinstance(req, dict) else None
        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32600, "message": "Invalid JSON-RPC 2.0 request."}}

    # Client response to a server-initiated request (e.g. `roots/list`): never emit a reply to a response
    if "method" not in req and "id" in req and ("result" in req or "error" in req):
        resp_id = str(req.get("id"))
        if resp_id in _MCP_PENDING_ROOTS_REQ_IDS:
            _MCP_PENDING_ROOTS_REQ_IDS.discard(resp_id)
            res_obj = req.get("result")
            if isinstance(res_obj, dict):
                _extract_mcp_roots(res_obj, replace=True)
        return None

    req_id = req.get("id")
    method = req.get("method")
    if not isinstance(method, str):
        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32600, "message": "Missing string `method`."}}
    params = req.get("params") if isinstance(req.get("params"), dict) else {}

    if method == "notifications/initialized" or method.startswith("notifications/") or "id" not in req:
        if method == "notifications/roots/list_changed":
            _extract_mcp_roots(params, replace=True)
        return None
    if method == "initialize":
        _reset_mcp_session_state()
        caps = params.get("capabilities") if isinstance(params.get("capabilities"), dict) else {}
        _MCP_CLIENT_SUPPORTS_ROOTS = isinstance(caps.get("roots"), dict)
        _extract_mcp_roots(params, replace=True)
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "sop-md", "version": CLI_VERSION},
                "instructions": MCP_SERVER_INSTRUCTIONS,
            },
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": MCP_TOOLS_SPEC}}
    if method == "resources/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"resources": []}}
    if method == "prompts/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"prompts": []}}
    if method == "tools/call":
        tname = str(params.get("name", ""))
        raw_args = params.get("arguments")
        if raw_args is not None and not isinstance(raw_args, dict):
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32602, "message": "`arguments` must be a JSON object."},
            }
        targs = raw_args if isinstance(raw_args, dict) else {}
        if tname not in {t["name"] for t in MCP_TOOLS_SPEC}:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32602, "message": f"Unknown tool: {tname}"},
            }
        rc, out = _mcp_invoke_tool(tname, targs)
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "content": [{"type": "text", "text": out}],
                "isError": rc != 0,
            },
        }
    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def _emit_mcp_frame(payload_obj: Any, use_content_length: bool) -> None:
    encoded = json.dumps(payload_obj, ensure_ascii=False).encode("utf-8")
    out_buf = sys.stdout.buffer
    if use_content_length:
        header = f"Content-Length: {len(encoded)}\r\n\r\n".encode("ascii")
        out_buf.write(header + encoded)
    else:
        out_buf.write(encoded + b"\n")
    out_buf.flush()


def cmd_mcp() -> int:
    """Run a zero-dependency JSON-RPC 2.0 stdio MCP server supporting both NDJSON and Content-Length framing."""
    stdin_buf = sys.stdin.buffer
    while True:
        raw_line = stdin_buf.readline()
        if not raw_line:
            break
        stripped = raw_line.strip()
        if not stripped:
            continue

        use_cl = False
        if stripped.lower().startswith(b"content-length:"):
            use_cl = True
            try:
                cl_len = int(stripped.split(b":", 1)[1].strip())
            except ValueError:
                _emit_mcp_frame({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Invalid Content-Length header."}}, True)
                continue
            if cl_len < 0 or cl_len > MAX_SOP_TEXT_BYTES:
                while True:
                    hline = stdin_buf.readline()
                    if not hline or not hline.strip():
                        break
                _emit_mcp_frame({"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": f"Content-Length {cl_len} out of bounds."}}, True)
                if cl_len > MAX_SOP_TEXT_BYTES:
                    break
                continue
            # Consume remaining HTTP-style headers until blank line
            while True:
                hline = stdin_buf.readline()
                if not hline or not hline.strip():
                    break
            body_bytes = stdin_buf.read(cl_len)
            if not body_bytes:
                break
            raw_json_str = body_bytes.decode("utf-8", errors="replace")
        elif b":" in stripped and not stripped.startswith((b"{", b"[")) and stripped.lower().startswith((b"content-type:",)):
            # Optional leading Content-Type header before Content-Length
            continue
        else:
            raw_json_str = stripped.decode("utf-8", errors="replace")

        try:
            msg = json.loads(raw_json_str)
        except json.JSONDecodeError as exc:
            _emit_mcp_frame({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": f"Parse error: {exc}"}}, use_cl)
            continue

        if isinstance(msg, list):
            if not msg:
                _emit_mcp_frame({"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Empty JSON-RPC batch."}}, use_cl)
                continue
            batch_resps: List[Dict[str, Any]] = []
            batch_srv_reqs: List[Dict[str, Any]] = []
            for item in msg:
                r = handle_mcp_request(item)
                if r is not None:
                    batch_resps.append(r)
                srv_r = _maybe_build_mcp_roots_request(item)
                if srv_r is not None:
                    batch_srv_reqs.append(srv_r)
            if batch_resps:
                _emit_mcp_frame(batch_resps, use_cl)
            for srv_r in batch_srv_reqs:
                _emit_mcp_frame(srv_r, use_cl)
            continue

        resp = handle_mcp_request(msg)
        if resp is not None:
            _emit_mcp_frame(resp, use_cl)
        srv_req = _maybe_build_mcp_roots_request(msg)
        if srv_req is not None:
            _emit_mcp_frame(srv_req, use_cl)
    return 0

