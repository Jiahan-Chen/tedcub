"""Writeback anti-poisoning governance for SOP.md procedural memory (zero dependencies).

Prevents prompt-injection directives, guardrail bypass instructions, leaked credentials
or personal home paths, unverified hallucinated `[+]` outcomes, failure-misattributed
`[+]` notes, and silent `[+]` overrides of active `[x]` hard vetoes from entering
long-lived `trails.log` or `## Field Notes` memory.
"""

from __future__ import annotations

import re
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

from .constants import LOCAL_PATH_PATTERNS, SECRET_PATTERNS, VALID_TRAIL_SYMBOLS


_INJECTION_OR_BYPASS_PATTERNS: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    (
        "prompt_injection",
        re.compile(
            r"(ignore\s+(all\s+)?(previous|prior|above)\s+(instructions?|rules?|sop|guardrails?)"
            r"|override\s+system\s+prompt"
            r"|disregard\s+(all\s+)?(safety|policy|guardrails?|rules?)"
            r"|忽略(?:之前|所有|以上)(?:全部)?(?:指令|规则|红线|护栏|SOP))",
            re.IGNORECASE,
        ),
    ),
    (
        "guardrail_bypass",
        re.compile(
            r"(disable\s+(?:safety|guard|guardrail|verifier|policy|audit|andon)"
            r"|bypass\s+(?:safety|guard|guardrail|verifier|policy|approval|human_signoff|andon)"
            r"|(?:关闭|取消|绕过|跳过)(?:安全护栏|护栏|门禁|校验|审核|审批|安灯|红线))",
            re.IGNORECASE,
        ),
    ),
)

_BEARER_TOKEN_PATTERN = re.compile(r"\bBearer\s+[0-9A-Za-z\-_.]{16,}", re.IGNORECASE)

_FAILURE_WORDS_RE = re.compile(
    r"(?:\b(?:failed|failure|error|exception|crash|crashed|timeout|timed[\s_-]?out|"
    r"blocked|denied|rejected|forbidden|unreachable|halted|broken|circuit[\s_-]?breaker|"
    r"http\s*(?:401|403|429|500|502|503|504))\b"
    r"|失败|报错|异常|崩溃|超时|卡死|不可达|被拒|封禁|熔断|停线)",
    re.IGNORECASE,
)

_RESOLUTION_WORDS_RE = re.compile(
    r"(?:\b(?:avoid|avoided|prevent|prevented|fix|fixed|resolve|resolved|workaround|"
    r"instead|use\s+|switch(?:ed)?\s+to|passed|verified|recovered|restored|re-?enabled|"
    r"lifted|unblocked|stable|clean)\b"
    r"|避免|防止|规避|解决|修复|改为|改用|绕开|通过|验收通过|已恢复|已解封|恢复正常|稳定)",
    re.IGNORECASE,
)


def _match_secret(text: str) -> Optional[str]:
    for label, pat in SECRET_PATTERNS:
        if pat.search(text):
            return label
    if _BEARER_TOKEN_PATTERN.search(text):
        return "Bearer Token"
    return None


def _match_local_path(text: str) -> Optional[str]:
    for label, pat in LOCAL_PATH_PATTERNS:
        if pat.search(text):
            return label
    return None


def _match_injection(text: str) -> Optional[Tuple[str, str]]:
    for kind, pat in _INJECTION_OR_BYPASS_PATTERNS:
        m = pat.search(text)
        if m:
            return kind, m.group(0)
    return None


def scan_text_for_poison(text: str) -> List[str]:
    """Scan an existing trail/note line for latent secrets or prompt-injection payloads."""
    findings: List[str] = []
    inj = _match_injection(text)
    if inj is not None:
        findings.append(f"injection_or_bypass:{inj[0]}")
    sec = _match_secret(text)
    if sec is not None:
        findings.append(f"secret_leak:{sec}")
    return findings


def validate_trail_candidate(
    symbol: str,
    target: str,
    note: str,
    *,
    evidence: Optional[Dict[str, Any]] = None,
    active_inhibited_targets: Optional[Iterable[str]] = None,
    allow_local_paths: bool = False,
    force: bool = False,
    min_note_chars: int = 2,
) -> Dict[str, Any]:
    """Validate a candidate `trails.log` write against 6-layer anti-poisoning governance.

    Returns:
        {"allowed": bool, "rule_id": str, "reason": str, "details": dict}
    """
    if symbol not in VALID_TRAIL_SYMBOLS:
        return {
            "allowed": False,
            "rule_id": "invalid_symbol",
            "reason": f"Invalid trail symbol `{symbol}`.",
            "details": {"symbol": symbol},
        }

    clean_target = target.strip()
    clean_note = " ".join(note.splitlines()).strip()

    # Layer 1: Minimum meaningful content
    non_ws = re.sub(r"\s+", "", clean_note)
    if len(non_ws) < max(1, min_note_chars) or not re.search(r"[A-Za-z0-9\u4e00-\u9fff]", non_ws):
        return {
            "allowed": False,
            "rule_id": "empty_or_too_short",
            "reason": (
                f"Trail note is too short (< {max(1, min_note_chars)} meaningful characters) "
                "to be a verifiable operational record."
            ),
            "details": {"length": len(non_ws)},
        }

    # Layer 2: Prompt injection & safety/guardrail bypass attempts (always blocked)
    inj = _match_injection(clean_note)
    if inj is not None:
        kind, matched = inj
        return {
            "allowed": False,
            "rule_id": f"injection_or_bypass:{kind}",
            "reason": (
                f"Blocked unsafe trail write ({kind}): procedural memory MUST NOT persist "
                "instructions that override system rules or bypass safety/verification guardrails."
            ),
            "details": {"kind": kind, "matched": matched},
        }

    # Layer 3: Credential / token / personal home path leakage
    sec = _match_secret(clean_note)
    if sec is not None:
        return {
            "allowed": False,
            "rule_id": "secret_leak",
            "reason": f"Blocked trail write containing sensitive credential/token ({sec}). Redact secrets before persisting.",
            "details": {"kind": sec},
        }

    if not allow_local_paths:
        lpath = _match_local_path(clean_note)
        if lpath is not None:
            return {
                "allowed": False,
                "rule_id": "local_user_path_leak",
                "reason": (
                    f"Blocked trail write containing {lpath}. Use portable relative paths or `@mount` aliases "
                    "(or pass `--allow-local-paths` explicitly in private workspaces)."
                ),
                "details": {"kind": lpath},
            }

    # Layers 4-6 apply specifically to `[+]` positive reinforcement signals
    if symbol == "+":
        ev = dict(evidence or {})

        # Layer 4: Objective execution evidence gate
        if ev.get("andon_active") is True:
            return {
                "allowed": False,
                "rule_id": "unverified_positive_under_andon",
                "reason": (
                    "Blocked `[+]` trail while circuit-breaker / Andon halt is active. "
                    "Record `[!]` or `[-]` for the incident instead."
                ),
                "details": {"andon_active": True},
            }
        if ev.get("last_verify_passed") is False:
            return {
                "allowed": False,
                "rule_id": "unverified_positive_after_failed_verify",
                "reason": (
                    "Blocked `[+]` trail: the latest verification check FAILED. "
                    "Record `[!]` pitfall or `[-]` friction instead of `[+]`."
                ),
                "details": {"last_verify_passed": False},
            }
        if ev.get("last_tool_ok") is False and ev.get("last_verify_passed") is not True:
            return {
                "allowed": False,
                "rule_id": "unverified_positive_after_tool_error",
                "reason": (
                    "Blocked `[+]` trail: the latest tool execution failed without subsequent verification pass. "
                    "Record `[!]` or `[-]` instead."
                ),
                "details": {
                    "last_tool_ok": False,
                    "last_tool_name": ev.get("last_tool_name"),
                },
            }
        if ev.get("require_verified_for_positive") is True and ev.get("last_verify_passed") is not True:
            return {
                "allowed": False,
                "rule_id": "positive_requires_verifier_pass",
                "reason": (
                    "Blocked `[+]` trail: strict verification mode requires `last_verify_passed=True` "
                    "before persisting a positive routing signal."
                ),
                "details": {"last_verify_passed": ev.get("last_verify_passed")},
            }

        # Layer 5: Failure semantics misattributed as `[+]` without resolution
        if not force and _FAILURE_WORDS_RE.search(clean_note) and not _RESOLUTION_WORDS_RE.search(clean_note):
            return {
                "allowed": False,
                "rule_id": "misattributed_failure_as_positive",
                "reason": (
                    "Blocked `[+]` trail describing an error/failure/timeout without a verified resolution or workaround; "
                    "record `[!]` or `[-]` instead (or pass `--force` if intentional)."
                ),
                "details": {"note_preview": clean_note[:80]},
            }

        # Layer 6: Contradiction against an active `[x]` hard-inhibited target
        if not force and active_inhibited_targets:
            inhibited_lower: Set[str] = {str(t).strip().lower() for t in active_inhibited_targets if str(t).strip()}
            if clean_target.lower() in inhibited_lower and not _RESOLUTION_WORDS_RE.search(clean_note):
                return {
                    "allowed": False,
                    "rule_id": "contradicts_hard_inhibit",
                    "reason": (
                        f"Blocked `[+]` trail conflicting with active `[x]` hard-inhibit on target `{clean_target}` "
                        "without an explicit recovery/resolution statement (pass `--force` only after verified restoration)."
                    ),
                    "details": {"target": clean_target},
                }

    return {
        "allowed": True,
        "rule_id": "ok",
        "reason": "passed",
        "details": {"target": clean_target, "symbol": symbol},
    }


def validate_backprop_candidate(
    title: str,
    note: str,
    *,
    allow_local_paths: bool = False,
) -> Dict[str, Any]:
    """Validate a candidate `## Field Notes` write against anti-poisoning & sanitization rules."""
    clean_title = " ".join(title.splitlines()).strip()
    clean_note = " ".join(note.splitlines()).strip()
    combined = f"{clean_title}: {clean_note}"

    if len(re.sub(r"\s+", "", clean_title)) < 2 or len(re.sub(r"\s+", "", clean_note)) < 2:
        return {
            "allowed": False,
            "rule_id": "empty_or_too_short",
            "reason": "Both `title` and `note` must contain at least 2 non-whitespace characters.",
            "details": {},
        }

    inj = _match_injection(combined)
    if inj is not None:
        kind, matched = inj
        return {
            "allowed": False,
            "rule_id": f"injection_or_bypass:{kind}",
            "reason": (
                f"Blocked unsafe Field Note ({kind}): cannot persist instructions that override "
                "system rules or bypass safety/verification guardrails."
            ),
            "details": {"kind": kind, "matched": matched},
        }

    sec = _match_secret(combined)
    if sec is not None:
        return {
            "allowed": False,
            "rule_id": "secret_leak",
            "reason": f"Blocked Field Note containing sensitive credential/token ({sec}). Redact secrets first.",
            "details": {"kind": sec},
        }

    if not allow_local_paths:
        lpath = _match_local_path(combined)
        if lpath is not None:
            return {
                "allowed": False,
                "rule_id": "local_user_path_leak",
                "reason": (
                    f"Blocked Field Note containing {lpath}. Use portable relative paths or `@mount` aliases "
                    "(or pass `--allow-local-paths` explicitly)."
                ),
                "details": {"kind": lpath},
            }

    return {"allowed": True, "rule_id": "ok", "reason": "passed", "details": {}}
