import importlib.util
import sys
import unittest
from enum import Enum, auto
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch


class PolicyDecisionType(Enum):
    NAVIGATION_ACTION = auto()
    NEW_WINDOW_ACTION = auto()
    RESPONSE = auto()


webkit = SimpleNamespace(
    PolicyDecisionType=PolicyDecisionType,
    LoadEvent=SimpleNamespace(COMMITTED=auto(), FINISHED=auto()),
    ResponsePolicyDecision=type(
        "ResponsePolicyDecision", (), {"is_main_frame_main_resource": lambda self: False}
    ),
    PolicyError=SimpleNamespace(FRAME_LOAD_INTERRUPTED_BY_POLICY_CHANGE=102),
    policy_error_quark=lambda: 1,
)
gi = Mock()
repository = SimpleNamespace(
    Gdk=Mock(), GdkPixbuf=Mock(), Gio=Mock(), GLib=Mock(), Gtk=Mock(), WebKit2=webkit
)
spec = importlib.util.spec_from_file_location(
    "tedcub_linux_shell", Path(__file__).with_name("tedcub_linux_shell.py")
)
shell_module = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, {"gi": gi, "gi.repository": repository}):
    spec.loader.exec_module(shell_module)


APP_URL = "http://127.0.0.1:3789/"
LOCAL_PATH = APP_URL + "home/martin/ROADMAP.md:32"
RAW_URL = APP_URL + "api/artifacts/raw?path=%2Fhome%2Fmartin%2Freport.html"
UPLOAD_URL = APP_URL + "api/uploads/report.pdf"
EXTERNAL_URL = "https://example.org/report"


def navigation_action(uri):
    return SimpleNamespace(get_request=lambda: SimpleNamespace(get_uri=lambda: uri))


class NavigationPolicyTests(unittest.TestCase):
    def setUp(self):
        self.shell = shell_module.TedcubLinuxShell.__new__(shell_module.TedcubLinuxShell)
        self.shell.target_url = APP_URL
        self.shell.webview = Mock()
        self.shell._open_external_uri = Mock()
        self.shell.start = Mock()
        self.shell._showing_splash = False

    def decide_navigation(self, uri, *, new_window=False):
        decision = SimpleNamespace(
            get_navigation_action=lambda: navigation_action(uri), ignore=Mock()
        )
        decision_type = (
            PolicyDecisionType.NEW_WINDOW_ACTION
            if new_window else PolicyDecisionType.NAVIGATION_ACTION
        )
        handled = self.shell._on_decide_policy(self.shell.webview, decision, decision_type)
        return handled, decision.ignore

    def decide_response(self, uri, *, is_main_resource):
        decision = SimpleNamespace(
            get_request=lambda: SimpleNamespace(get_uri=lambda: uri), ignore=Mock()
        )
        if is_main_resource is not None:
            decision.is_main_frame_main_resource = lambda: is_main_resource
        handled = self.shell._on_decide_policy(
            self.shell.webview, decision, PolicyDecisionType.RESPONSE
        )
        return handled, decision.ignore

    def test_create_discards_all_same_origin_requests(self):
        for uri in (APP_URL, LOCAL_PATH, RAW_URL, UPLOAD_URL):
            with self.subTest(uri=uri):
                self.assertIsNone(
                    self.shell._on_create_webview(self.shell.webview, navigation_action(uri))
                )
                self.shell.webview.load_uri.assert_not_called()
                self.shell._open_external_uri.assert_not_called()

    def test_create_opens_valid_external_http_in_browser(self):
        self.assertIsNone(
            self.shell._on_create_webview(self.shell.webview, navigation_action(EXTERNAL_URL))
        )
        self.shell._open_external_uri.assert_called_once_with(EXTERNAL_URL)
        self.shell.webview.load_uri.assert_not_called()

    def test_new_window_discards_same_origin_and_retry_requests(self):
        for uri in (APP_URL, LOCAL_PATH, RAW_URL, UPLOAD_URL, "tedcub-retry://boot"):
            with self.subTest(uri=uri):
                handled, ignore = self.decide_navigation(uri, new_window=True)
                self.assertTrue(handled)
                ignore.assert_called_once_with()
        self.shell.webview.load_uri.assert_not_called()
        self.shell._open_external_uri.assert_not_called()
        self.shell.start.assert_not_called()

    def test_normal_app_entry_navigation_is_allowed(self):
        for uri in (APP_URL, APP_URL.rstrip("/"), APP_URL + "index.html#room", APP_URL + "?room=1"):
            with self.subTest(uri=uri):
                handled, ignore = self.decide_navigation(uri)
                self.assertFalse(handled)
                ignore.assert_not_called()
        self.shell._open_external_uri.assert_not_called()

    def test_configured_entry_preserves_origin_and_default_port(self):
        self.shell.target_url = "https://Tedcub.example:443/app/"
        handled, ignore = self.decide_navigation("https://tedcub.example/app/#room")
        self.assertFalse(handled)
        ignore.assert_not_called()
        handled, ignore = self.decide_navigation("https://tedcub.example/unrelated")
        self.assertTrue(handled)
        ignore.assert_called_once_with()
        self.shell._open_external_uri.assert_not_called()

    def test_unrecognized_same_origin_paths_are_blocked(self):
        for uri in (LOCAL_PATH, APP_URL + "home/martin/dir", APP_URL + "api/artifacts/raw-other"):
            with self.subTest(uri=uri):
                handled, ignore = self.decide_navigation(uri)
                self.assertTrue(handled)
                ignore.assert_called_once_with()
        self.shell._open_external_uri.assert_not_called()

    def test_external_origins_open_in_browser_for_both_navigation_types(self):
        for uri in (
            EXTERNAL_URL, "http://127.0.0.1:4000/", "https://127.0.0.1:3789/",
            "http://localhost:3789/",
        ):
            for new_window in (False, True):
                with self.subTest(uri=uri, new_window=new_window):
                    self.shell._open_external_uri.reset_mock()
                    handled, ignore = self.decide_navigation(uri, new_window=new_window)
                    self.assertTrue(handled)
                    ignore.assert_called_once_with()
                    self.shell._open_external_uri.assert_called_once_with(uri)

    def test_invalid_and_non_http_uris_are_discarded(self):
        for uri in (None, "", "http://", "http://example.org:invalid/", "http://[::1",
                    "file:///home/report.html", "javascript:alert(1)", "tedcub-retry://other"):
            with self.subTest(uri=uri):
                for new_window in (False, True):
                    handled, ignore = self.decide_navigation(uri, new_window=new_window)
                    self.assertTrue(handled)
                    ignore.assert_called_once_with()
                self.assertIsNone(
                    self.shell._on_create_webview(self.shell.webview, navigation_action(uri))
                )
        self.shell._open_external_uri.assert_not_called()
        self.shell.webview.load_uri.assert_not_called()
        self.shell.start.assert_not_called()

    def test_splash_and_retry_are_preserved(self):
        self.shell.last_system_appearance = "light"
        self.shell.show_splash("重试", "Retry", show_retry=True)
        self.assertIn("tedcub-retry://boot", self.shell.webview.load_html.call_args.args[0])
        handled, ignore = self.decide_navigation("about:blank")
        self.assertFalse(handled)
        ignore.assert_not_called()
        handled, ignore = self.decide_response("about:blank", is_main_resource=True)
        self.assertFalse(handled)
        ignore.assert_not_called()
        handled, ignore = self.decide_navigation("tedcub-retry://boot")
        self.assertTrue(handled)
        ignore.assert_called_once_with()
        self.shell.start.assert_called_once_with()

    def test_app_commit_closes_splash_navigation_exception(self):
        self.shell._showing_splash = True
        self.shell.webview.get_uri.return_value = APP_URL
        self.shell._on_load_changed(self.shell.webview, webkit.LoadEvent.COMMITTED)
        for uri in ("about:blank", "tedcub-retry://boot"):
            with self.subTest(uri=uri):
                handled, ignore = self.decide_navigation(uri)
                self.assertTrue(handled)
                ignore.assert_called_once_with()
        self.shell.start.assert_not_called()

    def test_attachment_navigation_leaves_frame_detection_to_response(self):
        for uri in (RAW_URL, RAW_URL.replace("report.html", "report.pdf") + "#view=FitH", UPLOAD_URL):
            with self.subTest(uri=uri):
                handled, ignore = self.decide_navigation(uri)
                self.assertFalse(handled)
                ignore.assert_not_called()
                handled, ignore = self.decide_response(uri, is_main_resource=False)
                self.assertFalse(handled)
                ignore.assert_not_called()
                handled, ignore = self.decide_response(uri, is_main_resource=True)
                self.assertTrue(handled)
                ignore.assert_called_once_with()
        self.shell._open_external_uri.assert_not_called()

    def test_legacy_webkit_blocks_unverifiable_attachment_navigation(self):
        with patch.object(webkit, "ResponsePolicyDecision", object):
            handled, ignore = self.decide_navigation(RAW_URL)
            self.assertTrue(handled)
            ignore.assert_called_once_with()
            handled, ignore = self.decide_response(RAW_URL, is_main_resource=None)
            self.assertTrue(handled)
            ignore.assert_called_once_with()
            handled, ignore = self.decide_response(APP_URL, is_main_resource=None)
            self.assertFalse(handled)
            ignore.assert_not_called()

    def test_response_checks_final_main_document_and_preserves_subresources(self):
        for uri in (LOCAL_PATH, EXTERNAL_URL):
            with self.subTest(uri=uri):
                handled, ignore = self.decide_response(uri, is_main_resource=True)
                self.assertTrue(handled)
                ignore.assert_called_once_with()
        for uri, is_main_resource in ((APP_URL, True), (APP_URL + "assets/main.js", False)):
            with self.subTest(uri=uri):
                handled, ignore = self.decide_response(uri, is_main_resource=is_main_resource)
                self.assertFalse(handled)
                ignore.assert_not_called()

    def test_policy_interruption_does_not_replace_chat_with_error_splash(self):
        error = Mock()
        error.matches.side_effect = lambda domain, code: (domain, code) == (1, 102)
        with patch.object(self.shell, "show_splash") as show_splash:
            handled = self.shell._on_load_failed(self.shell.webview, None, RAW_URL, error)
        self.assertTrue(handled)
        show_splash.assert_not_called()

    def test_web_process_recovery_reloads_only_an_app_entry(self):
        configured_app = "https://tedcub.example/app/"
        self.shell.target_url = configured_app
        self.shell.is_closing = False
        self.shell._web_crash_times = []
        self.shell._replace_webview = Mock()
        for uri, expected in (
            (configured_app + "#room", configured_app + "#room"),
            (configured_app + "unknown", configured_app),
        ):
            with self.subTest(uri=uri):
                self.shell.webview.load_uri.reset_mock()
                self.shell.webview.get_uri.return_value = uri
                self.shell._pending_web_recovery = False
                with patch.object(shell_module, "log_shell"):
                    self.shell._on_web_process_terminated(self.shell.webview, "crashed")
                self.shell._reload_once()
                self.shell.webview.load_uri.assert_called_once_with(expected)


if __name__ == "__main__":
    unittest.main()
