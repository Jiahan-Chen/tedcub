"""Core constants, schema regexes, JSON emission control, and concurrency-safe file I/O."""

from __future__ import annotations

import contextlib
import datetime as dt
import json
import os
import re
import tempfile
import threading
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, Optional, Tuple

try:
    import fcntl
except ImportError:  # Windows stdlib fallback
    fcntl = None  # type: ignore[assignment]


CLI_VERSION = "0.3.14"
MAX_SOP_TEXT_BYTES = 10 * 1024 * 1024
SKIP_WALK_DIRS = {
    ".git",
    "__pycache__",
    "node_modules",
    ".venv",
    "venv",
    ".tox",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
}
_FILE_WRITE_MUTEX = threading.Lock()
_COMPACT_JSON_MODE = False
_INTENT_STOPWORDS = {
    "the", "and", "for", "with", "from", "into", "this", "that", "check",
    "run", "how", "please", "help", "before", "after", "our", "all", "are",
}
_GENERIC_INTENT_WORDS = {
    "app", "apps", "project", "projects", "work", "plan", "version", "update",
    "issue", "tool", "tools", "file", "files", "data", "code", "list", "guide",
    "system", "process", "status", "report", "design", "review", "product",
    "products", "release", "note", "notes", "markdown", "chat", "name", "naming",
    "master", "sop", "workflow", "global", "general", "doc", "docs", "test",
    "macos", "windows", "linux", "cli", "api", "web", "demo", "e2e", "custom",
    "choice", "choices", "confirmed", "local", "simple", "mini",
}
_CJK_GENERIC_BIGRAMS = {
    "工作", "项目", "产品", "版本", "计划", "发布", "问题", "流程", "总控",
    "管理", "文档", "记录", "系统", "方案", "工具", "开发", "内容", "情况",
    "进度", "研究", "检查", "一下", "我们", "最近", "这个", "那个", "什么",
    "如何", "怎么", "制作", "上线", "更新", "运营", "软件", "聊天", "规范",
    "协议", "设计", "思考", "分析", "总结", "汇报", "看看", "帮我", "目前",
    "近期", "大家", "可以", "需要", "已经", "开始", "继续", "准备", "测试",
    "新建", "文件", "桌面", "极简", "本地", "菜单", "形态", "希望", "选择",
    "确认", "直接", "写入", "初始", "应用", "代码", "数据", "功能", "模块",
    "接口", "配置", "目录", "平台", "服务",
}
MIN_ACTIVATE_SCORE = 3
RFC2119_PATTERN = re.compile(r"\b(MUST|MUST NOT|REQUIRED|SHALL|SHALL NOT|SHOULD|SHOULD NOT|MAY|NEVER)\b")
FIELD_NOTES_HEADING_RE = re.compile(r"^##\s+(?:\d+\.\s+)?Field Notes\b", re.IGNORECASE)
STRICT_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
ID_PATTERN = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
VALID_GATES = {"auto", "checkpoint", "human_signoff"}
VALID_VERSIONS = {"0.3"}
VALID_TRAIL_SYMBOLS = {"+", "-", "x", "~", "!"}
ACTIVE_RUN_STATUSES = {"running", "blocked", "awaiting_signoff", "staged_for_signoff"}
VALID_RUN_STATUSES = ACTIVE_RUN_STATUSES | {"completed", "abandoned"}
VALID_RUN_UNIT_STATUSES = {"pending", "running", "completed", "blocked", "awaiting_signoff", "staged_for_signoff", "skipped"}
TRAIL_DATE_PREFIX = re.compile(r"^(\d{4}-\d{2}-\d{2})(?:T.*)?$")
TRAIL_REQ_PATTERN = re.compile(r"\breq:([^\s;,|]+)")
TRAILS_SOFT_CAP_LINES = 150
RUNS_ARCHIVE_DIRNAME = "archive"
RUNS_STALE_HINT_THRESHOLD = 10
ACTIVE_RUN_STALE_DAYS = 14

TRAILS_HEADER = (
    "# SOP.md v0.3 Append-Only Time-Decaying Routing Log\n"
    "# Format: YYYY-MM-DD | <+|-|x|~|!> | <target_id> | <concise note (for ~ include until:YYYY-MM-DD and/or req:<cond>)>\n"
    "# Scope: Global trails.log tracks cross-project channel/tool/env signals; keep single-project release logs in runs/.\n"
    "# Compaction Policy (Soft Cap: 150 entries; no daemon required):\n"
    "#   When entries > 150, append stale lines to archive/trails-YYYY.log (cold audit; skip on hot reads),\n"
    "#   drop expired (~) and >30d (!), fold repetitive (+)/(-) by frequency, and ALWAYS keep active (x) vetoes.\n"
)

LOCAL_PATH_PATTERNS = [
    (
        "macOS/Linux personal home path",
        re.compile(r"(?:/Users/|/home/)(?!<|\.\.\.|username\b|realname\b|user\b|example\b)[A-Za-z0-9._-]{2,}"),
    ),
    (
        "Windows personal home path",
        re.compile(r"[A-Za-z]:\\Users\\(?!<|\.\.\.|username\b|user\b|example\b)[A-Za-z0-9._-]{2,}"),
    ),
]

SECRET_PATTERNS = [
    ("API Secret Key", re.compile(r"\bsk-[A-Za-z0-9_-]{20,}\b")),
    ("GitHub Token", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{25,}\b")),
    ("AWS Access Key ID", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("Google API Key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("Slack Token", re.compile(r"\bxox[baprs]-[0-9A-Za-z-]{10,}\b")),
    ("Stripe Live Key", re.compile(r"\b[sr]k_live_[0-9A-Za-z]{20,}\b")),
    ("JWT Token", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b")),
    ("Private Key Block", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----")),
    ("Internal Profile Hash", re.compile(r"\bProfile-[0-9a-fA-F]{6,}\b")),
]

EMAIL_PATTERN = re.compile(r"\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b")
SAFE_EMAIL_DOMAINS = {"example.com", "example.org"}
ACTIVATE_DEFAULT_ACTIVE_TRAIL_LIMIT = 10



def is_compact_json_mode() -> bool:
    return _COMPACT_JSON_MODE


def set_compact_json_mode(enabled: bool) -> bool:
    global _COMPACT_JSON_MODE
    prev = _COMPACT_JSON_MODE
    _COMPACT_JSON_MODE = bool(enabled)
    return prev


@contextlib.contextmanager
def compact_json_mode(enabled: bool = True) -> Iterator[None]:
    prev = set_compact_json_mode(enabled)
    try:
        yield
    finally:
        set_compact_json_mode(prev)


def _emit_json(payload: Dict[str, Any]) -> None:
    if _COMPACT_JSON_MODE:
        print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
    else:
        print(json.dumps(payload, ensure_ascii=False, indent=2))


def safe_read_text(path: Path, max_bytes: int = MAX_SOP_TEXT_BYTES) -> Tuple[Optional[str], Optional[str]]:
    """Read UTF-8 (including UTF-8 BOM) text safely with size cap and zero unhandled exceptions."""
    try:
        st = path.stat()
        if st.st_size > max_bytes:
            return None, f"File `{path}` exceeds {max_bytes} byte safety cap ({st.st_size} bytes)"
        return path.read_text(encoding="utf-8-sig"), None
    except UnicodeDecodeError as exc:
        return None, f"Invalid UTF-8 encoding in `{path}` ({exc.reason})"
    except OSError as exc:
        return None, f"Cannot read `{path}` ({exc.strerror or exc})"


def _atomic_modify_file(target: Path, transform_fn: Callable[[str], Tuple[Optional[str], Any]]) -> Tuple[Optional[str], Any]:
    """Thread- and process-safe locked read-modify-replace write preserving UTF-8 integrity."""
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        lock_path = target.parent / f".{target.name}.sop.lock"
        with _FILE_WRITE_MUTEX:
            lock_fd = os.open(str(lock_path), os.O_RDWR | os.O_CREAT, 0o644)
            try:
                if fcntl is not None:
                    fcntl.flock(lock_fd, fcntl.LOCK_EX)
                cur_txt, read_err = safe_read_text(target)
                if cur_txt is None:
                    return read_err or f"Cannot read `{target}`", None
                new_txt, meta = transform_fn(cur_txt)
                if new_txt is not None:
                    try:
                        orig_mode = target.stat().st_mode & 0o777
                    except OSError:
                        orig_mode = 0o644
                    tmp_fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
                    try:
                        with os.fdopen(tmp_fd, "w", encoding="utf-8") as fh:
                            fh.write(new_txt)
                            fh.flush()
                            os.fsync(fh.fileno())
                        try:
                            os.chmod(tmp_name, orig_mode)
                        except OSError:
                            pass
                        os.replace(tmp_name, str(target))
                    except Exception:
                        try:
                            os.unlink(tmp_name)
                        except OSError:
                            pass
                        raise
                return None, meta
            finally:
                if fcntl is not None:
                    try:
                        fcntl.flock(lock_fd, fcntl.LOCK_UN)
                    except OSError:
                        pass
                os.close(lock_fd)
    except OSError as exc:
        return f"Cannot write `{target}` ({exc.strerror or exc})", None


def parse_iso_date_safe(raw: str) -> Optional[dt.date]:
    if not isinstance(raw, str) or not STRICT_ISO_DATE_RE.match(raw):
        return None
    try:
        return dt.date.fromisoformat(raw)
    except (TypeError, ValueError):
        return None

