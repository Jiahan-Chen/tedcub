import ApplicationServices
import Cocoa
import WebKit

// MARK: - Layer 4: Native macOS Thin Desktop Shell for Tedcub
// Owns native AppKit window, macOS TCC permission checks, NSOpenPanel folder picker,
// System Settings deep-links, and automatic local Core server attach/spawn.

// Native WKWebView subclass that strips browser-only menu items (Reload, Inspect Element, etc.)
// while preserving native macOS Copy/Paste/Cut/Look Up for selected text and editable inputs.
final class TedcubWebView: WKWebView {
    private static let blockedMenuIdentifiers: Set<String> = [
        "WKMenuItemIdentifierReload",
        "WKMenuItemIdentifierInspectElement",
        "WKMenuItemIdentifierOpenLinkInNewWindow",
        "WKMenuItemIdentifierDownloadLinkedFile",
        "WKMenuItemIdentifierOpenFrameInNewWindow",
        "WKMenuItemIdentifierOpenImageInNewWindow",
        "WKMenuItemIdentifierOpenMediaInNewWindow",
        "WKMenuItemIdentifierGoBack",
        "WKMenuItemIdentifierGoForward",
    ]

    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        for item in menu.items {
            if let id = item.identifier?.rawValue,
               TedcubWebView.blockedMenuIdentifiers.contains(id) {
                menu.removeItem(item)
            }
        }
        // Clean up leading/trailing/consecutive separators after pruning
        while let first = menu.items.first, first.isSeparatorItem {
            menu.removeItem(first)
        }
        while let last = menu.items.last, last.isSeparatorItem {
            menu.removeItem(last)
        }
        var idx = menu.items.count - 1
        while idx > 0 {
            if menu.items[idx].isSeparatorItem && menu.items[idx - 1].isSeparatorItem {
                menu.removeItem(at: idx)
            }
            idx -= 1
        }
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let baseMods = event.modifierFlags
            .intersection(.deviceIndependentFlagsMask)
            .subtracting([.numericPad, .function, .capsLock])
        if baseMods == [.command] || baseMods == [.command, .shift] {
            let chars = event.charactersIgnoringModifiers ?? ""
            if chars == "=" || chars == "+" {
                evaluateJavaScript(
                    "window.dispatchEvent(new CustomEvent('tedcub:font-scale', { detail: { action: 'increase' } }));",
                    completionHandler: nil
                )
                return true
            }
        }
        return super.performKeyEquivalent(with: event)
    }

    private static let imageExtensions: Set<String> = [
        "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "heic", "heif", "tiff", "tif",
    ]

    private static func inferMimeType(ext: String, isDirectory: Bool) -> String {
        if isDirectory { return "inode/directory" }
        switch ext.lowercased() {
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "gif": return "image/gif"
        case "webp": return "image/webp"
        case "bmp": return "image/bmp"
        case "ico": return "image/x-icon"
        case "avif": return "image/avif"
        case "heic": return "image/heic"
        case "heif": return "image/heif"
        case "svg": return "image/svg+xml"
        case "pdf": return "application/pdf"
        case "md", "markdown": return "text/markdown"
        case "txt", "log": return "text/plain"
        case "json": return "application/json"
        case "mp4": return "video/mp4"
        case "mov": return "video/quicktime"
        case "mp3": return "audio/mpeg"
        case "m4a": return "audio/mp4"
        case "wav": return "audio/wav"
        default: return "application/octet-stream"
        }
    }

    static func buildLocalPathItems(from urls: [URL], limit: Int = 12) -> [[String: Any]] {
        let fm = FileManager.default
        var items: [[String: Any]] = []
        var seen = Set<String>()
        for url in urls {
            guard url.isFileURL else { continue }
            let resolved = url.standardizedFileURL.resolvingSymlinksInPath().path
            if resolved.isEmpty || seen.contains(resolved) { continue }
            var isDir: ObjCBool = false
            guard fm.fileExists(atPath: resolved, isDirectory: &isDir) else { continue }
            seen.insert(resolved)
            let ext = URL(fileURLWithPath: resolved).pathExtension.lowercased()
            let kind: String
            if isDir.boolValue {
                kind = "folder"
            } else if imageExtensions.contains(ext) {
                kind = "image"
            } else {
                kind = "file"
            }
            let sizeBytes: Int = {
                if isDir.boolValue { return 0 }
                let vals = try? URL(fileURLWithPath: resolved).resourceValues(forKeys: [.fileSizeKey])
                return vals?.fileSize ?? 0
            }()
            let name = URL(fileURLWithPath: resolved).lastPathComponent
            items.append([
                "path": resolved,
                "name": name.isEmpty ? resolved : name,
                "kind": kind,
                "size": sizeBytes,
                "mimeType": inferMimeType(ext: ext, isDirectory: isDir.boolValue),
            ])
            if items.count >= limit { break }
        }
        return items
    }

    private static func extractDroppedFileURLs(from sender: NSDraggingInfo) -> [URL] {
        let pb = sender.draggingPasteboard
        if let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL],
           !urls.isEmpty {
            return urls
        }
        return []
    }

    private func emitDragState(_ active: Bool) {
        evaluateJavaScript(
            "window.dispatchEvent(new CustomEvent('tedcub:native-drag-state', { detail: { active: \(active ? "true" : "false") } }));",
            completionHandler: nil
        )
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        if !Self.extractDroppedFileURLs(from: sender).isEmpty {
            emitDragState(true)
            return .copy
        }
        return super.draggingEntered(sender)
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        if !Self.extractDroppedFileURLs(from: sender).isEmpty {
            return .copy
        }
        return super.draggingUpdated(sender)
    }

    override func draggingExited(_ sender: NSDraggingInfo?) {
        emitDragState(false)
        super.draggingExited(sender)
    }

    override func prepareForDragOperation(_ sender: NSDraggingInfo) -> Bool {
        if !Self.extractDroppedFileURLs(from: sender).isEmpty {
            return true
        }
        return super.prepareForDragOperation(sender)
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        emitDragState(false)
        let urls = Self.extractDroppedFileURLs(from: sender)
        let items = Self.buildLocalPathItems(from: urls)
        guard !items.isEmpty else {
            return super.performDragOperation(sender)
        }
        if let data = try? JSONSerialization.data(withJSONObject: ["items": items], options: []),
           let json = String(data: data, encoding: .utf8) {
            evaluateJavaScript(
                "window.dispatchEvent(new CustomEvent('tedcub:native-file-drop', { detail: \(json) }));",
                completionHandler: nil
            )
        }
        return true
    }
}

final class TedcubAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, NSSoundDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var spawnedServerProcess: Process?
    private var isAppTerminating = false
    private var forceDistNextSpawn = false
    private var lastSpawnUsedTsx = false
    private let permissionPanel = PermissionDragPanelController()
    private var appearanceObservation: NSKeyValueObservation?
    private var lastReportedSystemAppearance: String?
    private var lastReportedWindowOccluded: Bool?
    private var activePreviewSound: NSSound?
    private var activeNotificationSounds: [ObjectIdentifier: NSSound] = [:]
    private var lastActivityPingAt: Date = .distantPast
    private var isEnsuringCore = false
    private var lastWebRecoveryAt: Date = .distantPast
    private var lastUnsupportedNodeFound: (path: String, version: String)? = nil
    private let defaultPort: Int = {
        if let raw = ProcessInfo.processInfo.environment["PORT"], let p = Int(raw), p > 0 {
            return p
        }
        return 3789
    }()

    private var targetAppURL: URL {
        if let custom = ProcessInfo.processInfo.environment["TEDCUB_APP_URL"],
           let url = URL(string: custom) {
            return url
        }
        return URL(string: "http://127.0.0.1:\(defaultPort)/")!
    }

    private var healthURL: URL {
        URL(string: "http://127.0.0.1:\(defaultPort)/api/health")!
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        MacOsAppInstaller.registerWithLaunchServices()
        setupMainMenu()
        setupWindow()
        setupAppearanceObservers()
        setupPowerAndOcclusionObservers()
        loadStartupSplash()
        ensureCoreAndLoad()
        TedcubUpdater.shared.onStateChanged = { [weak self] state in
            self?.emitUpdateStateToWebView(state)
        }
        TedcubUpdater.shared.activeDataDirProvider = { [weak self] in
            self?.resolvedUserDataDir()
        }
        TedcubUpdater.shared.activeServerPidProvider = { [weak self] in
            guard let self else { return nil }
            if let proc = self.spawnedServerProcess, proc.isRunning {
                return proc.processIdentifier
            }
            return self.findListeningPid(port: self.defaultPort)
        }
        TedcubUpdater.shared.activeVersionMetaProvider = { [weak self] in
            guard let self, let root = self.findPrototypeRoot() else { return nil }
            let isEmbedded = Bundle.main.resourcePath.map { root.hasPrefix($0) } ?? false
            guard !isEmbedded else { return nil }
            let meta = self.readExpectedVersionMeta(expectedRoot: root)
            let buildInt = Int(meta.build.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 1
            return (version: meta.version, build: buildInt)
        }
        TedcubUpdater.shared.scheduleStartupCheckIfDue()
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if let win = self.window {
            if win.isMiniaturized {
                win.deminiaturize(nil)
            }
            if !flag || !win.isVisible {
                win.makeKeyAndOrderFront(nil)
            }
            // If core went down while window was closed/hidden (e.g. attached core self-restarted), recover automatically
            if webView?.url == nil || webView?.url?.scheme == "about" {
                ensureCoreAndLoad()
            } else {
                checkHealth { [weak self] alive in
                    if !alive {
                        DispatchQueue.main.async {
                            self?.loadStartupSplash(subtitle: "正在重新连接本地核心服务…")
                            self?.ensureCoreAndLoad()
                        }
                    }
                }
            }
        } else {
            setupWindow()
            loadStartupSplash()
            ensureCoreAndLoad()
        }
        NSApp.activate(ignoringOtherApps: true)
        return true
    }

    func windowDidBecomeKey(_ notification: Notification) {
        repositionTrafficLights()
        // Zero-polling focus refresh (avoids wasteful background timers while keeping TCC status live)
        permissionPanel.refreshStatusIfVisible()
        pushSystemAppearanceToWeb(force: false)
        notifyUserActivityIfNeeded()
        webView?.evaluateJavaScript(
            "window.dispatchEvent(new CustomEvent('tedcub:window-focus'));",
            completionHandler: nil
        )
    }

    func windowDidResignKey(_ notification: Notification) {
        repositionTrafficLights()
    }

    func windowDidUpdate(_ notification: Notification) {
        repositionTrafficLights()
    }

    func windowDidResize(_ notification: Notification) {
        repositionTrafficLights()
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        repositionTrafficLights()
    }

    func windowDidEndLiveResize(_ notification: Notification) {
        repositionTrafficLights()
    }

    func windowDidDeminiaturize(_ notification: Notification) {
        repositionTrafficLights()
        pushSystemAppearanceToWeb(force: false)
        pushWindowOcclusionToWeb(force: true)
    }

    func windowDidChangeOcclusionState(_ notification: Notification) {
        pushWindowOcclusionToWeb(force: false)
    }

    private func repositionTrafficLights() {
        guard let window = self.window else { return }
        // In full-screen macOS hides/manages traffic lights automatically
        if window.styleMask.contains(.fullScreen) { return }
        let types: [NSWindow.ButtonType] = [.closeButton, .miniaturizeButton, .zoomButton]
        let buttons = types.compactMap { window.standardWindowButton($0) }
        guard let superview = buttons.first?.superview, !buttons.isEmpty else { return }
        // Leftmost frosted Activity Rail is 76pt wide.
        // Center the 3 standard traffic lights symmetrically inside the 76pt rail so there is
        // uniform breathing space on the left and before the unified white card corner at x = 76pt.
        let railWidth: CGFloat = 76
        let spacing: CGFloat = 20
        let btnW = buttons[0].frame.width
        let totalW = CGFloat(buttons.count - 1) * spacing + btnW
        let startX = round((railWidth - totalW) / 2.0)
        let containerH = superview.bounds.height
        for (idx, btn) in buttons.enumerated() {
            let h = btn.frame.height
            let targetX = startX + CGFloat(idx) * spacing
            // Sit neatly ~10pt below top window edge (matching WeChat macOS vertical rhythm)
            let targetY = max(2, min(containerH - h - 2, round(containerH - h - 10)))
            if abs(btn.frame.origin.x - targetX) > 0.5 || abs(btn.frame.origin.y - targetY) > 0.5 {
                btn.setFrameOrigin(NSPoint(x: targetX, y: targetY))
            }
        }
    }

    private func terminateProcessTree(rootPid: pid_t) {
        // Collect all descendant PIDs via `/bin/ps` so child `node` processes spawned by `tsx`
        // are terminated cleanly alongside the parent wrapper (never leaving orphan servers on :3789).
        let ps = Process()
        ps.executableURL = URL(fileURLWithPath: "/bin/ps")
        ps.arguments = ["-eo", "pid=,ppid="]
        let pipe = Pipe()
        ps.standardOutput = pipe
        ps.standardError = FileHandle.nullDevice

        var childrenByParent: [pid_t: [pid_t]] = [:]
        if (try? ps.run()) != nil {
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            ps.waitUntilExit()
            if let text = String(data: data, encoding: .utf8) {
                for line in text.split(separator: "\n") {
                    let parts = line.split(whereSeparator: { $0.isWhitespace })
                    if parts.count >= 2,
                       let pid = pid_t(parts[0]),
                       let ppid = pid_t(parts[1]) {
                        childrenByParent[ppid, default: []].append(pid)
                    }
                }
            }
        }

        // BFS to find all descendants, then send SIGTERM bottom-up (children first, root last)
        var order: [pid_t] = []
        var queue: [pid_t] = [rootPid]
        while !queue.isEmpty {
            let current = queue.removeFirst()
            order.append(current)
            for child in childrenByParent[current] ?? [] {
                queue.append(child)
            }
        }
        for pid in order.reversed() where pid > 1 {
            kill(pid, SIGTERM)
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        isAppTerminating = true
        DistributedNotificationCenter.default().removeObserver(self)
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        appearanceObservation?.invalidate()
        appearanceObservation = nil
        if let proc = spawnedServerProcess, proc.isRunning {
            terminateProcessTree(rootPid: proc.processIdentifier)
            proc.terminate()
            // Wait briefly for Node core server to close SQLite and release its port cleanly
            let deadline = Date().addingTimeInterval(2.5)
            while proc.isRunning && Date() < deadline {
                usleep(50_000)
            }
        }
    }

    // MARK: - Unified System Appearance & Liquid Glass Synchronization

    private func currentSystemAppearance() -> String {
        if let globalDomain = UserDefaults.standard.persistentDomain(forName: UserDefaults.globalDomain),
           let style = globalDomain["AppleInterfaceStyle"] as? String,
           style.caseInsensitiveCompare("Dark") == .orderedSame {
            return "dark"
        }
        // Fallback check when app has not explicitly overridden system appearance
        if NSApp.appearance == nil {
            let match = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua])
            if match == .darkAqua {
                return "dark"
            }
        }
        return "light"
    }

    private func setupPowerAndOcclusionObservers() {
        NSWorkspace.shared.notificationCenter.addObserver(
            self,
            selector: #selector(handleSystemWillSleep),
            name: NSWorkspace.willSleepNotification,
            object: nil
        )
        NSWorkspace.shared.notificationCenter.addObserver(
            self,
            selector: #selector(handleSystemDidWake),
            name: NSWorkspace.didWakeNotification,
            object: nil
        )
    }

    @objc private func handleSystemWillSleep(_ notification: Notification) {
        guard let url = URL(string: "http://127.0.0.1:\(defaultPort)/api/runtime/trim-idle") else {
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 1.0
        URLSession.shared.dataTask(with: req).resume()
    }

    @objc private func handleSystemDidWake(_ notification: Notification) {
        guard let url = URL(string: "http://127.0.0.1:\(defaultPort)/api/runtime/system-wake") else {
            return
        }
        let isDisplayAsleep = CGDisplayIsAsleep(CGMainDisplayID()) != 0
        let hidIdleSeconds = CGEventSource.secondsSinceLastEventType(
            .combinedSessionState,
            eventType: CGEventType(rawValue: ~0)!
        )
        if !isDisplayAsleep || hidIdleSeconds < 45 {
            lastActivityPingAt = Date()
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.timeoutInterval = 1.5
        let payload: [String: Any] = [
            "isDisplayAsleep": isDisplayAsleep,
            "hidIdleSeconds": hidIdleSeconds,
        ]
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload, options: [])
        URLSession.shared.dataTask(with: req).resume()
    }

    private func notifyUserActivityIfNeeded() {
        let now = Date()
        if now.timeIntervalSince(lastActivityPingAt) < 15.0 {
            return
        }
        lastActivityPingAt = now
        guard let url = URL(string: "http://127.0.0.1:\(defaultPort)/api/runtime/user-activity") else {
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 1.0
        URLSession.shared.dataTask(with: req) { [weak self] _, _, error in
            guard let self = self, let err = error as? URLError else { return }
            if err.code == .cannotConnectToHost || err.code == .networkConnectionLost {
                self.recoverCoreIfDisconnected()
            }
        }.resume()
    }

    private func recoverCoreIfDisconnected() {
        let now = Date()
        if now.timeIntervalSince(lastWebRecoveryAt) < 4.0 || isEnsuringCore {
            return
        }
        lastWebRecoveryAt = now
        DispatchQueue.main.async { [weak self] in
            guard let self = self, !self.isAppTerminating else { return }
            self.loadStartupSplash(subtitle: "正在重新连接本地核心服务…")
            self.ensureCoreAndLoad()
        }
    }

    private func pushWindowOcclusionToWeb(force: Bool) {
        guard let window = self.window else { return }
        let occluded = !window.occlusionState.contains(.visible)
        if !force && lastReportedWindowOccluded == occluded {
            return
        }
        lastReportedWindowOccluded = occluded
        let val = occluded ? "true" : "false"
        let js = """
        (() => {
          if (document.documentElement) {
            document.documentElement.dataset.tedcubOccluded = '\(val)';
          }
          window.dispatchEvent(new CustomEvent('tedcub:window-occlusion', { detail: { occluded: \(val) } }));
        })();
        """
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func setupAppearanceObservers() {
        DistributedNotificationCenter.default().addObserver(
            self,
            selector: #selector(handleSystemThemeChanged),
            name: Notification.Name("AppleInterfaceThemeChangedNotification"),
            object: nil
        )
        appearanceObservation = NSApp.observe(\.effectiveAppearance, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async {
                self?.pushSystemAppearanceToWeb(force: false)
            }
        }
    }

    @objc private func handleSystemThemeChanged(_ notification: Notification) {
        DispatchQueue.main.async { [weak self] in
            self?.pushSystemAppearanceToWeb(force: true)
        }
    }

    private func pushSystemAppearanceToWeb(force: Bool) {
        let appearance = currentSystemAppearance()
        if !force && lastReportedSystemAppearance == appearance {
            return
        }
        lastReportedSystemAppearance = appearance
        let js = """
        (() => {
          if (document.documentElement) {
            document.documentElement.dataset.tedcubSystemAppearance = '\(appearance)';
          }
          window.dispatchEvent(new CustomEvent('tedcub:system-appearance', { detail: { appearance: '\(appearance)' } }));
        })();
        """
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    @discardableResult
    private func applyNativeAppearance(mode: String) -> String {
        switch mode {
        case "light":
            let aqua = NSAppearance(named: .aqua)
            NSApp.appearance = aqua
            window?.appearance = aqua
            window?.contentView?.appearance = aqua
            window?.contentView?.needsDisplay = true
            return "light"
        case "dark":
            let darkAqua = NSAppearance(named: .darkAqua)
            NSApp.appearance = darkAqua
            window?.appearance = darkAqua
            window?.contentView?.appearance = darkAqua
            window?.contentView?.needsDisplay = true
            return "dark"
        default:
            NSApp.appearance = nil
            window?.appearance = nil
            window?.contentView?.appearance = nil
            window?.contentView?.needsDisplay = true
            return currentSystemAppearance()
        }
    }

    // MARK: - Native Menu Bar (Enables Cmd+C/V/X/A/Z, Cmd+R, Cmd+,)

    private func setupMainMenu() {
        let mainMenu = NSMenu()

        // App Menu
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu(title: "Tedcub")
        appMenuItem.submenu = appMenu

        let authItem = NSMenuItem(
            title: "设置…",
            action: #selector(openAuthSettings),
            keyEquivalent: ","
        )
        authItem.target = self
        appMenu.addItem(authItem)

        let checkUpdatesItem = NSMenuItem(
            title: "检查更新…",
            action: #selector(checkForUpdatesFromMenu),
            keyEquivalent: ""
        )
        checkUpdatesItem.target = self
        appMenu.addItem(checkUpdatesItem)

        let dragGrantItem = NSMenuItem(
            title: "打开拖拽授权助手…",
            action: #selector(openDragGrantAssistantMenu),
            keyEquivalent: ""
        )
        dragGrantItem.target = self
        appMenu.addItem(dragGrantItem)

        let reloadItem = NSMenuItem(
            title: "重新加载页面",
            action: #selector(reloadWebView),
            keyEquivalent: "r"
        )
        reloadItem.target = self
        appMenu.addItem(reloadItem)

        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(NSMenuItem(title: "隐藏 Tedcub", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h"))
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(NSMenuItem(title: "退出 Tedcub", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))

        // Edit Menu (Required for copy/paste inside WKWebView)
        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "编辑")
        editMenuItem.submenu = editMenu
        editMenu.addItem(NSMenuItem(title: "撤销", action: Selector(("undo:")), keyEquivalent: "z"))
        editMenu.addItem(NSMenuItem(title: "重做", action: Selector(("redo:")), keyEquivalent: "Z"))
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(NSMenuItem(title: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
        editMenu.addItem(NSMenuItem(title: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
        editMenu.addItem(NSMenuItem(title: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
        editMenu.addItem(NSMenuItem(title: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))

        // View Menu (Text scaling shortcuts Cmd++ / Cmd+- / Cmd+0)
        let viewMenuItem = NSMenuItem()
        mainMenu.addItem(viewMenuItem)
        let viewMenu = NSMenu(title: "显示")
        viewMenuItem.submenu = viewMenu

        let zoomInItem = NSMenuItem(
            title: "放大文字",
            action: #selector(zoomFontIn),
            keyEquivalent: "+"
        )
        zoomInItem.target = self
        viewMenu.addItem(zoomInItem)

        let zoomOutItem = NSMenuItem(
            title: "缩小文字",
            action: #selector(zoomFontOut),
            keyEquivalent: "-"
        )
        zoomOutItem.target = self
        viewMenu.addItem(zoomOutItem)

        let zoomResetItem = NSMenuItem(
            title: "还原文字大小",
            action: #selector(zoomFontReset),
            keyEquivalent: "0"
        )
        zoomResetItem.target = self
        viewMenu.addItem(zoomResetItem)

        // Window Menu
        let windowMenuItem = NSMenuItem()
        mainMenu.addItem(windowMenuItem)
        let windowMenu = NSMenu(title: "窗口")
        windowMenuItem.submenu = windowMenu
        windowMenu.addItem(NSMenuItem(title: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m"))
        windowMenu.addItem(NSMenuItem(title: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w"))

        NSApp.mainMenu = mainMenu
    }

    @objc private func openAuthSettings() {
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('tedcub:open-settings'));", completionHandler: nil)
    }

    @objc private func zoomFontIn() {
        webView.evaluateJavaScript(
            "window.dispatchEvent(new CustomEvent('tedcub:font-scale', { detail: { action: 'increase' } }));",
            completionHandler: nil
        )
    }

    @objc private func zoomFontOut() {
        webView.evaluateJavaScript(
            "window.dispatchEvent(new CustomEvent('tedcub:font-scale', { detail: { action: 'decrease' } }));",
            completionHandler: nil
        )
    }

    @objc private func zoomFontReset() {
        webView.evaluateJavaScript(
            "window.dispatchEvent(new CustomEvent('tedcub:font-scale', { detail: { action: 'reset' } }));",
            completionHandler: nil
        )
    }

    @objc private func checkForUpdatesFromMenu() {
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('tedcub:open-settings', { detail: { tab: 'about' } }));", completionHandler: nil)
        TedcubUpdater.shared.checkNow(manual: true) { _ in }
    }

    private func emitUpdateStateToWebView(_ state: [String: Any]) {
        guard let webView,
              let data = try? JSONSerialization.data(withJSONObject: state, options: []),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        webView.evaluateJavaScript(
            "window.dispatchEvent(new CustomEvent('tedcub:update-state', { detail: \(json) }));",
            completionHandler: nil
        )
    }

    @objc private func openDragGrantAssistantMenu() {
        _ = showPermissionAssistant(pane: .fullDiskAccess)
    }

    @objc private func reloadWebView() {
        if isEnsuringCore { return }
        if webView.url == nil || webView.url?.scheme == "about" {
            loadStartupSplash(subtitle: "正在连接本地核心服务…")
            ensureCoreAndLoad()
            return
        }
        fetchCoreHealth { [weak self] health in
            guard let self = self else { return }
            guard let health = health else {
                DispatchQueue.main.async {
                    self.loadStartupSplash(subtitle: "正在重新连接本地核心服务…")
                    self.ensureCoreAndLoad()
                }
                return
            }
            if let expectedRoot = self.findPrototypeRoot(),
               self.findNodeBinary() != nil,
               let staleReason = self.staleCoreReason(for: health, expectedRoot: expectedRoot) {
                self.resolveActiveTurnCount(health: health) { activeCount in
                    if activeCount == 0 {
                        NSLog("[Tedcub] Reload detected stale core (%@); restarting core cleanly.", staleReason)
                        DispatchQueue.main.async {
                            self.ensureCoreAndLoad()
                        }
                    } else {
                        NSLog("[Tedcub] Reload detected stale core (%@) with %d active turn(s); reloading UI only.", staleReason, activeCount)
                        DispatchQueue.main.async {
                            self.webView.reloadFromOrigin()
                        }
                    }
                }
                return
            }
            DispatchQueue.main.async {
                self.webView.reloadFromOrigin()
            }
        }
    }

    // MARK: - Window & WKWebView + Native Shell Bridge Injection

    private func setupWindow() {
        let contentController = WKUserContentController()
        contentController.add(self, name: "tedcubBridge")

        let initialSystemAppearance = currentSystemAppearance()
        lastReportedSystemAppearance = initialSystemAppearance

        let bridgeScript = """
        (() => {
          const applyDataset = () => {
            const root = document.documentElement;
            if (!root) return false;
            root.dataset.tedcubShell = 'macos';
            root.dataset.tedcubVibrancy = 'macos';
            root.dataset.tedcubSystemAppearance = '\(initialSystemAppearance)';
            return true;
          };
          if (!applyDataset()) {
            window.addEventListener('DOMContentLoaded', () => { applyDataset(); }, { once: true });
          }
          if (window.__tedcubNativeBridgeInstalled && window.TedcubNativeShell) return;
          const pending = new Map();
          let seq = 1;
          window.__tedcubBridgeResolve = (id, ok, payload) => {
            const entry = pending.get(id);
            if (!entry) return;
            pending.delete(id);
            if (ok) entry.resolve(payload);
            else entry.reject(new Error(String(payload || 'Native shell call failed')));
          };
          const invoke = (method, args = {}) => new Promise((resolve, reject) => {
            const id = seq++;
            pending.set(id, { resolve, reject });
            window.webkit.messageHandlers.tedcubBridge.postMessage({ id, method, args });
          });
          window.TedcubNativeShell = {
            getShellInfo: () => invoke('getShellInfo'),
            pickDirectory: (prompt) => invoke('pickDirectory', { prompt: prompt || '' }),
            pickLocalPaths: (prompt) => invoke('pickLocalPaths', { prompt: prompt || '' }),
            checkOsPermissions: () => invoke('checkOsPermissions'),
            requestFolderPermissions: () => invoke('requestFolderPermissions'),
            openPermissionAssistant: (pane) => invoke('openPermissionAssistant', { pane: pane || 'full_disk_access' }),
            guideFullDiskAccess: () => invoke('guideFullDiskAccess'),
            installToApplications: (relaunch) => invoke('installToApplications', { relaunch: Boolean(relaunch) }),
            openSystemPrivacy: (pane) => invoke('openSystemPrivacy', { pane }),
            revealInFileManager: (targetPath) => invoke('revealInFileManager', { targetPath }),
            revealAppBundle: () => invoke('revealAppBundle'),
            startWindowDrag: () => invoke('startWindowDrag'),
            toggleWindowZoom: () => invoke('toggleWindowZoom'),
            getSystemAppearance: () => invoke('getSystemAppearance'),
            setAppearance: (mode) => invoke('setAppearance', { mode: mode || 'system' }),
            getUpdateState: () => invoke('getUpdateState'),
            checkForUpdates: () => invoke('checkForUpdates'),
            installUpdate: () => invoke('installUpdate'),
            reloadApp: () => invoke('reloadApp'),
            playNotificationSound: (payload) => invoke('playNotificationSound', payload || {}),
          };
          window.__tedcubNativeBridgeInstalled = true;
        })();
        """
        contentController.addUserScript(
            WKUserScript(source: bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )

        let config = WKWebViewConfiguration()
        config.userContentController = contentController
        config.mediaTypesRequiringUserActionForPlayback = []
        if #available(macOS 12.3, *) {
            config.preferences.isElementFullscreenEnabled = true
        }
        if ProcessInfo.processInfo.environment["TEDCUB_DEVTOOLS"] == "1" {
            config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        }

        let frame = NSRect(x: 0, y: 0, width: 1220, height: 820)
        window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        // Critical: AppKit defaults NSWindow.isReleasedWhenClosed to true; keeping it true frees the
        // window on Cmd+W / red close button and causes EXC_BAD_ACCESS in applicationShouldHandleReopen.
        window.isReleasedWhenClosed = false
        window.title = "Tedcub"
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        if #available(macOS 11.0, *) {
            window.titlebarSeparatorStyle = .none
        }
        window.isMovableByWindowBackground = false
        window.isOpaque = false
        window.backgroundColor = .clear
        window.minSize = NSSize(width: 860, height: 600)
        window.center()
        window.setFrameAutosaveName("TedcubMainWindow")
        window.delegate = self

        // Layer 0: Full-bleed native Apple Liquid Glass baseplate (macOS 26+ NSGlassEffectView)
        // with graceful NSVisualEffectView (.hudWindow) fallback on macOS 13–15.
        webView = TedcubWebView(frame: frame, configuration: config)
        webView.setValue(false, forKey: "drawsBackground")
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.uiDelegate = self

        if #available(macOS 26.0, *) {
            // Host transparent WKWebView via official `contentView` contract so Apple's native
            // Liquid Glass material renders seamlessly behind the floating rounded white card.
            let glassView = NSGlassEffectView(frame: frame)
            glassView.autoresizingMask = [.width, .height]
            glassView.style = .regular
            glassView.contentView = webView
            window.contentView = glassView
        } else {
            let visualEffect = NSVisualEffectView(frame: frame)
            visualEffect.autoresizingMask = [.width, .height]
            visualEffect.blendingMode = .behindWindow
            visualEffect.material = .hudWindow
            visualEffect.state = .active
            visualEffect.addSubview(webView)
            window.contentView = visualEffect
        }
        repositionTrafficLights()
        window.makeKeyAndOrderFront(nil)
        DispatchQueue.main.async { [weak self] in
            self?.repositionTrafficLights()
        }
    }

    private func loadStartupSplash(subtitle: String = "正在连接本地核心服务…") {
        let escapedSub = subtitle
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
        let html = """
        <!doctype html>
        <html lang="zh-CN">
        <head>
          <meta charset="utf-8" />
          <style>
            html, body {
              margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center;
              font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
              background: transparent; color: #0f172a;
            }
            .box { text-align: center; }
            .title { font-size: 20px; font-weight: 600; letter-spacing: -0.02em; }
            .sub { margin-top: 8px; font-size: 13px; color: #475569; }
            @media (prefers-color-scheme: dark) {
              html, body { color: #f1f5f9; }
              .sub { color: #94a3b8; }
            }
          </style>
        </head>
        <body>
          <div class="box">
            <div class="title">Tedcub</div>
            <div class="sub">\(escapedSub)</div>
          </div>
        </body>
        </html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    // MARK: - Local Core Server Auto-Attach / Auto-Spawn / Stale Core Auto-Replace

    private struct CoreHealthSnapshot {
        let appName: String?
        let version: String?
        let build: String?
        let runtimePid: pid_t?
        let runtimeStartedAtMs: Double?
        let runtimePrototypeRoot: String?
        let runtimeCodeMtimeMs: Double?
        let activeTurnCount: Int?
    }

    private func ensureCoreAndLoad() {
        if isEnsuringCore { return }
        isEnsuringCore = true
        fetchCoreHealth { [weak self] health in
            guard let self = self else { return }
            if let health = health {
                if let expectedRoot = self.findPrototypeRoot(),
                   self.findNodeBinary() != nil,
                   let staleReason = self.staleCoreReason(for: health, expectedRoot: expectedRoot) {
                    self.resolveActiveTurnCount(health: health) { activeCount in
                        if activeCount > 0 {
                            NSLog("[Tedcub] Stale core (%@) has %d active turn(s); attaching without interrupting.", staleReason, activeCount)
                            self.isEnsuringCore = false
                            DispatchQueue.main.async {
                                self.webView.load(URLRequest(url: self.targetAppURL))
                            }
                            return
                        }
                        NSLog("[Tedcub] Stale core detected (%@); restarting local core service cleanly.", staleReason)
                        DispatchQueue.main.async {
                            self.loadStartupSplash(subtitle: "检测到内核更新，正在平滑重启本地核心服务…")
                        }
                        self.terminateStaleCoreProcess(pidHint: health.runtimePid)
                        self.waitForHealthDown(attemptsLeft: 16) { stopped in
                            if !stopped {
                                NSLog("[Tedcub] Stale core did not exit in time; attaching to existing core.")
                                self.isEnsuringCore = false
                                DispatchQueue.main.async {
                                    self.webView.load(URLRequest(url: self.targetAppURL))
                                }
                                return
                            }
                            self.spawnAndWaitForCore()
                        }
                    }
                    return
                }

                self.isEnsuringCore = false
                DispatchQueue.main.async {
                    self.webView.load(URLRequest(url: self.targetAppURL))
                }
                return
            }

            self.spawnAndWaitForCore()
        }
    }

    private func spawnAndWaitForCore(allowDistFallback: Bool = true) {
        if self.spawnLocalCoreServer() {
            self.waitForHealth(attemptsLeft: 40) { ready in
                if !ready, allowDistFallback, self.lastSpawnUsedTsx, let root = self.findPrototypeRoot(),
                   FileManager.default.fileExists(atPath: (root as NSString).appendingPathComponent("packages/server/dist/server.mjs")) {
                    // Brick guard: freshly edited source failed to boot via tsx → fall back to the last good bundle.
                    NSLog("[Tedcub] Core failed to boot from source; falling back to prebuilt dist bundle.")
                    if let proc = self.spawnedServerProcess, proc.isRunning {
                        self.terminateProcessTree(rootPid: proc.processIdentifier)
                    }
                    self.forceDistNextSpawn = true
                    DispatchQueue.global().asyncAfter(deadline: .now() + 1.0) {
                        self.spawnAndWaitForCore(allowDistFallback: false)
                    }
                    return
                }
                self.isEnsuringCore = false
                DispatchQueue.main.async {
                    if ready {
                        self.webView.load(URLRequest(url: self.targetAppURL))
                    } else {
                        self.showBootError("本地核心服务启动超时（端口 \(self.defaultPort)）。请检查 ~/Library/Logs/Tedcub/core.log 或先运行 npm run dev。")
                    }
                }
            }
        } else {
            self.isEnsuringCore = false
            let hasProto = self.findPrototypeRoot() != nil
            let unsupportedNode = self.lastUnsupportedNodeFound
            DispatchQueue.main.async {
                if !hasProto {
                    self.showBootError(
                        "应用包内缺少核心运行文件。请重新下载官方最新版 Tedcub-macOS.dmg 并将其拖入「应用程序」后重试。",
                        title: "未找到 Tedcub 本地核心文件",
                        showNodeGuide: false
                    )
                } else if let outdated = unsupportedNode {
                    self.showBootError(
                        "当前检测到 Node.js \(outdated.version)（\(outdated.path)），版本过低。Tedcub 依赖 Node.js 22.5 及以上版本内置的 SQLite 引擎，请升级后点击下方「重新检测」。",
                        title: "需要升级 Node.js 运行时（22.5+）",
                        showNodeGuide: true
                    )
                } else {
                    self.showBootError(
                        "Tedcub 本地核心需要 Node.js 22.5 或更高版本（同时支持 Apple Silicon 与 Intel Mac）。请安装后点击下方「重新检测」。",
                        title: "未检测到 Node.js 22.5+ 运行时",
                        showNodeGuide: true
                    )
                }
            }
        }
    }

    private func fetchCoreHealth(completion: @escaping (CoreHealthSnapshot?) -> Void) {
        var req = URLRequest(url: healthURL)
        req.timeoutInterval = 1.2
        URLSession.shared.dataTask(with: req) { data, response, error in
            guard error == nil,
                  let http = response as? HTTPURLResponse,
                  http.statusCode == 200,
                  let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                completion(nil)
                return
            }
            let appDict = json["app"] as? [String: Any]
            let runtimeDict = json["runtime"] as? [String: Any]
            let pidNum = runtimeDict?["pid"] as? NSNumber
            let startedNum = runtimeDict?["startedAtMs"] as? NSNumber
            let codeMtimeNum = runtimeDict?["codeMtimeMs"] as? NSNumber
            let activeTurnNum = runtimeDict?["activeTurnCount"] as? NSNumber
            completion(CoreHealthSnapshot(
                appName: appDict?["name"] as? String,
                version: appDict?["version"] as? String,
                build: appDict?["build"] as? String,
                runtimePid: pidNum.map { pid_t($0.intValue) },
                runtimeStartedAtMs: startedNum?.doubleValue,
                runtimePrototypeRoot: runtimeDict?["prototypeRoot"] as? String,
                runtimeCodeMtimeMs: codeMtimeNum?.doubleValue,
                activeTurnCount: activeTurnNum?.intValue
            ))
        }.resume()
    }

    private func checkHealth(completion: @escaping (Bool) -> Void) {
        var req = URLRequest(url: healthURL)
        req.timeoutInterval = 1.2
        URLSession.shared.dataTask(with: req) { _, response, error in
            if error == nil, let http = response as? HTTPURLResponse, http.statusCode == 200 {
                completion(true)
            } else {
                completion(false)
            }
        }.resume()
    }

    private func waitForHealth(attemptsLeft: Int, completion: @escaping (Bool) -> Void) {
        checkHealth { [weak self] ok in
            if ok {
                completion(true)
                return
            }
            if attemptsLeft <= 1 {
                completion(false)
                return
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.35) {
                self?.waitForHealth(attemptsLeft: attemptsLeft - 1, completion: completion)
            }
        }
    }

    private func waitForHealthDown(attemptsLeft: Int, completion: @escaping (Bool) -> Void) {
        checkHealth { [weak self] alive in
            if !alive {
                completion(true)
                return
            }
            if attemptsLeft <= 1 {
                completion(false)
                return
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.18) {
                self?.waitForHealthDown(attemptsLeft: attemptsLeft - 1, completion: completion)
            }
        }
    }

    private func resolveActiveTurnCount(health: CoreHealthSnapshot, completion: @escaping (Int) -> Void) {
        if let count = health.activeTurnCount {
            completion(count)
            return
        }
        guard let url = URL(string: "http://127.0.0.1:\(defaultPort)/api/rooms/active-turns") else {
            completion(0)
            return
        }
        var req = URLRequest(url: url)
        req.timeoutInterval = 1.0
        URLSession.shared.dataTask(with: req) { data, response, error in
            guard error == nil,
                  let http = response as? HTTPURLResponse,
                  http.statusCode == 200,
                  let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let running = json["runningRoomIds"] as? [Any] else {
                completion(0)
                return
            }
            completion(running.count)
        }.resume()
    }

    private func readExpectedVersionMeta(expectedRoot: String) -> (version: String, build: String) {
        var ver = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.1"
        var bld = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "001"
        let pkgPath = (expectedRoot as NSString).appendingPathComponent("package.json")
        if let data = FileManager.default.contents(atPath: pkgPath),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if let v = json["version"] as? String, !v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                ver = v.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if let b = json["tedcubBuild"] as? String, !b.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                bld = b.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return (ver, bld)
    }

    private func computeExpectedBackendSourceMtimeMs(rootDir: String) -> Double {
        let fm = FileManager.default
        var latestMs: Double = 0
        func record(_ path: String) {
            if let attrs = try? fm.attributesOfItem(atPath: path),
               let date = attrs[.modificationDate] as? Date {
                let ms = date.timeIntervalSince1970 * 1000.0
                if ms > latestMs { latestMs = ms }
            }
        }
        func walk(_ dir: String) {
            guard let entries = try? fm.contentsOfDirectory(atPath: dir) else { return }
            for name in entries {
                if name.hasPrefix(".") || name == "node_modules" || name == "dist" { continue }
                let full = (dir as NSString).appendingPathComponent(name)
                var isDir: ObjCBool = false
                guard fm.fileExists(atPath: full, isDirectory: &isDir) else { continue }
                if isDir.boolValue {
                    walk(full)
                } else if !name.hasPrefix("verify-") && !name.hasPrefix("bench-") &&
                          (name.hasSuffix(".ts") || name.hasSuffix(".mts") || name.hasSuffix(".mjs") || name.hasSuffix(".json")) {
                    record(full)
                }
            }
        }
        record((rootDir as NSString).appendingPathComponent("package.json"))
        for pkg in ["sop-kernel", "harness-auth", "provider-plugins", "harness-pi", "server"] {
            walk((rootDir as NSString).appendingPathComponent("packages/\(pkg)/src"))
        }
        return latestMs
    }

    private func computeExpectedBackendCodeMtimeMs(rootDir: String) -> Double {
        var latestMs = computeExpectedBackendSourceMtimeMs(rootDir: rootDir)
        let distPath = (rootDir as NSString).appendingPathComponent("packages/server/dist/server.mjs")
        if let attrs = try? FileManager.default.attributesOfItem(atPath: distPath),
           let date = attrs[.modificationDate] as? Date {
            let ms = date.timeIntervalSince1970 * 1000.0
            if ms > latestMs { latestMs = ms }
        }
        return latestMs
    }

    private func staleCoreReason(for health: CoreHealthSnapshot, expectedRoot: String) -> String? {
        guard health.appName == "Tedcub" else { return nil }
        guard health.runtimeStartedAtMs != nil else {
            return "missing_runtime_fingerprint"
        }
        let expectedMeta = readExpectedVersionMeta(expectedRoot: expectedRoot)
        if health.version != expectedMeta.version || health.build != expectedMeta.build {
            return "version_mismatch(\(health.version ?? "?"):\(health.build ?? "?") != \(expectedMeta.version):\(expectedMeta.build))"
        }
        let stdExpectedRoot = URL(fileURLWithPath: expectedRoot).standardizedFileURL.resolvingSymlinksInPath().path
        if let runningRoot = health.runtimePrototypeRoot {
            let stdRunningRoot = URL(fileURLWithPath: runningRoot).standardizedFileURL.resolvingSymlinksInPath().path
            if stdRunningRoot != stdExpectedRoot {
                return "prototype_root_mismatch"
            }
        }
        if let runningMtime = health.runtimeCodeMtimeMs {
            let expectedMtime = computeExpectedBackendCodeMtimeMs(rootDir: expectedRoot)
            if expectedMtime > runningMtime + 1500.0 {
                return "backend_code_updated"
            }
        }
        return nil
    }

    private func findListeningPid(port: Int) -> pid_t? {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
        proc.arguments = ["-nP", "-t", "-iTCP:\(port)", "-sTCP:LISTEN"]
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = FileHandle.nullDevice
        guard (try? proc.run()) != nil else { return nil }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()
        guard let text = String(data: data, encoding: .utf8) else { return nil }
        for line in text.split(separator: "\n") {
            if let pid = pid_t(line.trimmingCharacters(in: .whitespacesAndNewlines)), pid > 1 {
                return pid
            }
        }
        return nil
    }

    private func readProcessInfo(pid: pid_t) -> (ppid: pid_t?, command: String) {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/ps")
        proc.arguments = ["-p", "\(pid)", "-o", "ppid=,command="]
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = FileHandle.nullDevice
        guard (try? proc.run()) != nil else { return (nil, "") }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()
        let line = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if line.isEmpty { return (nil, "") }
        let parts = line.split(maxSplits: 1, whereSeparator: { $0.isWhitespace })
        let ppid = parts.first.flatMap { pid_t($0) }
        let cmd = parts.count > 1 ? String(parts[1]) : ""
        return (ppid, cmd)
    }

    private func terminateStaleCoreProcess(pidHint: pid_t?) {
        guard let targetPid = pidHint ?? findListeningPid(port: defaultPort), targetPid > 1 else {
            return
        }
        var rootPid = targetPid
        let info = readProcessInfo(pid: targetPid)
        if let ppid = info.ppid, ppid > 1 {
            let parentInfo = readProcessInfo(pid: ppid)
            if parentInfo.command.contains("tsx") && parentInfo.command.contains("packages/server/src/index.ts") {
                rootPid = ppid
            }
        }
        terminateProcessTree(rootPid: rootPid)
    }

    private func hasServerEntry(atRoot root: String) -> Bool {
        let fm = FileManager.default
        return fm.fileExists(atPath: (root as NSString).appendingPathComponent("packages/server/dist/server.mjs")) ||
               fm.fileExists(atPath: (root as NSString).appendingPathComponent("packages/server/src/index.ts"))
    }

    private func findPrototypeRoot() -> String? {
        if let envRoot = ProcessInfo.processInfo.environment["TEDCUB_PROTOTYPE_DIR"],
           hasServerEntry(atRoot: envRoot) {
            return envRoot
        }
        // Standalone bundled server inside Tedcub.app/Contents/Resources/prototype (works outside source tree / DMG)
        if let resPath = Bundle.main.resourcePath {
            let embeddedRoot = (resPath as NSString).appendingPathComponent("prototype")
            if hasServerEntry(atRoot: embeddedRoot) {
                return embeddedRoot
            }
        }
        if let plistRoot = Bundle.main.object(forInfoDictionaryKey: "TedcubPrototypePath") as? String,
           !plistRoot.isEmpty,
           hasServerEntry(atRoot: plistRoot) {
            return plistRoot
        }
        // Check ancestor directories of .app bundle (e.g., prototype/dist/macos/Tedcub.app)
        var cursor = (Bundle.main.bundlePath as NSString).deletingLastPathComponent
        for _ in 0..<5 {
            if hasServerEntry(atRoot: cursor) {
                return cursor
            }
            cursor = (cursor as NSString).deletingLastPathComponent
        }
        return nil
    }

    private static func probeNodeVersion(atPath nodePath: String) -> (raw: String, major: Int, minor: Int)? {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodePath)
        proc.arguments = ["-v"]
        let outPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
        } catch {
            return nil
        }
        proc.waitUntilExit()
        guard proc.terminationStatus == 0 else { return nil }
        let data = outPipe.fileHandleForReading.readDataToEndOfFile()
        guard let raw = String(data: data, encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        let cleaned = raw.hasPrefix("v") || raw.hasPrefix("V") ? String(raw.dropFirst()) : raw
        let parts = cleaned.split(separator: ".")
        guard let major = parts.first.flatMap({ Int($0.prefix { $0.isNumber }) }) else {
            return nil
        }
        let minor = parts.count > 1 ? (Int(parts[1].prefix { $0.isNumber }) ?? 0) : 0
        return (raw: raw, major: major, minor: minor)
    }

    private static func isSupportedNodeVersion(major: Int, minor: Int) -> Bool {
        return major > 22 || (major == 22 && minor >= 5)
    }

    static func resolveNodeBinary(
        onUnsupportedFound: ((String, String) -> Void)? = nil
    ) -> (path: String, version: String?)? {
        let fm = FileManager.default
        let home = NSHomeDirectory()
        var candidates: [String] = []

        if let envNode = ProcessInfo.processInfo.environment["TEDCUB_NODE_BIN"]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !envNode.isEmpty {
            candidates.append(envNode)
        }

        // Cover both Apple Silicon Homebrew (/opt/homebrew) and Intel Homebrew / nodejs.org pkg (/usr/local)
        candidates.append(contentsOf: [
            "/opt/homebrew/bin/node",
            "/opt/homebrew/opt/node/bin/node",
            "/opt/homebrew/opt/node@22/bin/node",
            "/usr/local/bin/node",
            "/usr/local/opt/node/bin/node",
            "/usr/local/opt/node@22/bin/node",
            "\(home)/.volta/bin/node",
            "\(home)/.local/share/mise/shims/node",
            "\(home)/.asdf/shims/node",
            "\(home)/.fnm/current/bin/node",
            "/opt/local/bin/node",
            "/usr/bin/node",
        ])

        // Scan nvm / fnm / mise / asdf versioned installations (highest semver first so Node 22.5+ is picked first)
        let versionedDirs: [(root: String, suffix: String)] = [
            ("\(home)/.nvm/versions/node", "bin/node"),
            ("\(home)/.fnm/node-versions", "installation/bin/node"),
            ("\(home)/.local/share/mise/installs/node", "bin/node"),
            ("\(home)/.asdf/installs/nodejs", "bin/node"),
        ]
        for entry in versionedDirs {
            if let versions = try? fm.contentsOfDirectory(atPath: entry.root) {
                let sorted = versions.sorted { $0.compare($1, options: .numeric) == .orderedDescending }
                for ver in sorted {
                    candidates.append("\(entry.root)/\(ver)/\(entry.suffix)")
                }
            }
        }

        // Also ask user's login shell (zsh first, then bash for older Intel setups) where node lives
        for shellPath in ["/bin/zsh", "/bin/bash"] where fm.isExecutableFile(atPath: shellPath) {
            let probe = Process()
            probe.executableURL = URL(fileURLWithPath: shellPath)
            probe.arguments = ["-lc", "command -v node"]
            let outPipe = Pipe()
            probe.standardOutput = outPipe
            probe.standardError = FileHandle.nullDevice
            if (try? probe.run()) != nil {
                probe.waitUntilExit()
                if probe.terminationStatus == 0 {
                    let data = outPipe.fileHandleForReading.readDataToEndOfFile()
                    if let resolved = String(data: data, encoding: .utf8)?
                        .trimmingCharacters(in: .whitespacesAndNewlines),
                       !resolved.isEmpty {
                        candidates.append(resolved)
                    }
                }
            }
        }

        var seenRealPaths = Set<String>()
        var highestOutdated: (path: String, raw: String, major: Int, minor: Int)? = nil

        for rawPath in candidates {
            guard fm.isExecutableFile(atPath: rawPath) else { continue }
            let realPath = URL(fileURLWithPath: rawPath).standardizedFileURL.resolvingSymlinksInPath().path
            if seenRealPaths.contains(realPath) { continue }
            seenRealPaths.insert(realPath)

            if let info = probeNodeVersion(atPath: rawPath) {
                if isSupportedNodeVersion(major: info.major, minor: info.minor) {
                    return (path: rawPath, version: info.raw)
                }
                if highestOutdated == nil ||
                    info.major > highestOutdated!.major ||
                    (info.major == highestOutdated!.major && info.minor > highestOutdated!.minor) {
                    highestOutdated = (path: rawPath, raw: info.raw, major: info.major, minor: info.minor)
                }
            }
        }

        if let outdated = highestOutdated {
            onUnsupportedFound?(outdated.path, outdated.raw)
        }
        return nil
    }

    private func findNodeBinary() -> String? {
        lastUnsupportedNodeFound = nil
        return TedcubAppDelegate.resolveNodeBinary(onUnsupportedFound: { [weak self] path, ver in
            self?.lastUnsupportedNodeFound = (path: path, version: ver)
        })?.path
    }

    /// Canonical user data directory on macOS (strictly decoupled from the .app program bundle
    /// so in-place app updates or switching between dev/release builds never lose chat history or settings).
    private func resolvedUserDataDir() -> String {
        if let override = ProcessInfo.processInfo.environment["TEDCUB_DATA_DIR"]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !override.isEmpty {
            return override
        }
        return (NSHomeDirectory() as NSString)
            .appendingPathComponent("Library/Application Support/Tedcub/data")
    }

    /// One-time non-destructive migration helper when upgrading from a legacy source-tree build
    /// whose data lived in `<prototypeRoot>/../data` into `~/Library/Application Support/Tedcub/data`.
    private func migrateLegacyDevDataIfNeeded(prototypeRoot: String, targetDataDir: String) {
        let fm = FileManager.default
        let targetDb = (targetDataDir as NSString).appendingPathComponent("chat.db")
        if fm.fileExists(atPath: targetDb) {
            return
        }
        let legacyDataDir = ((prototypeRoot as NSString).deletingLastPathComponent as NSString)
            .appendingPathComponent("data")
        guard legacyDataDir != targetDataDir else { return }
        let legacyDb = (legacyDataDir as NSString).appendingPathComponent("chat.db")
        guard fm.fileExists(atPath: legacyDb) else { return }

        let skipNames: Set<String> = ["safe-monkey-sandbox", "managed-services", ".DS_Store"]
        if let items = try? fm.contentsOfDirectory(atPath: legacyDataDir) {
            for item in items where !skipNames.contains(item) {
                let src = (legacyDataDir as NSString).appendingPathComponent(item)
                let dst = (targetDataDir as NSString).appendingPathComponent(item)
                if !fm.fileExists(atPath: dst) {
                    try? fm.copyItem(atPath: src, toPath: dst)
                }
            }
        }
        let legacyEnv = (prototypeRoot as NSString).appendingPathComponent(".env")
        let targetEnv = (targetDataDir as NSString).appendingPathComponent(".env")
        if fm.fileExists(atPath: legacyEnv), !fm.fileExists(atPath: targetEnv) {
            try? fm.copyItem(atPath: legacyEnv, toPath: targetEnv)
            try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: targetEnv)
        }
    }

    private func spawnLocalCoreServer() -> Bool {
        guard let root = findPrototypeRoot(), let nodeBin = findNodeBinary() else {
            return false
        }
        let fm = FileManager.default
        let serverDist = (root as NSString).appendingPathComponent("packages/server/dist/server.mjs")
        let tsxCli = (root as NSString).appendingPathComponent("node_modules/tsx/dist/cli.mjs")
        let serverEntry = (root as NSString).appendingPathComponent("packages/server/src/index.ts")
        let isEmbeddedRoot = Bundle.main.resourcePath.map { root.hasPrefix($0) } ?? false
        let distExists = fm.fileExists(atPath: serverDist)
        let distMtimeMs: Double = {
            guard distExists,
                  let attrs = try? fm.attributesOfItem(atPath: serverDist),
                  let date = attrs[.modificationDate] as? Date else {
                return 0
            }
            return date.timeIntervalSince1970 * 1000.0
        }()
        let sourceMtimeMs = computeExpectedBackendSourceMtimeMs(rootDir: root)
        let canUsePrebuiltDist = distExists && (
            forceDistNextSpawn ||
            isEmbeddedRoot ||
            !fm.fileExists(atPath: tsxCli) ||
            distMtimeMs + 1000.0 >= sourceMtimeMs
        )
        forceDistNextSpawn = false
        lastSpawnUsedTsx = !canUsePrebuiltDist

        let launchArgs: [String]
        if canUsePrebuiltDist {
            launchArgs = [serverDist]
        } else if fm.fileExists(atPath: tsxCli), fm.fileExists(atPath: serverEntry) {
            launchArgs = [tsxCli, serverEntry]
        } else {
            return false
        }

        let logDir = (NSHomeDirectory() as NSString).appendingPathComponent("Library/Logs/Tedcub")
        try? fm.createDirectory(atPath: logDir, withIntermediateDirectories: true)
        let logFile = (logDir as NSString).appendingPathComponent("core.log")
        // Append, never truncate: crash evidence from the previous core run must survive respawns.
        if !fm.fileExists(atPath: logFile) {
            fm.createFile(atPath: logFile, contents: nil)
        }
        let logHandle = FileHandle(forWritingAtPath: logFile)
        logHandle?.seekToEndOfFile()

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        proc.arguments = launchArgs
        proc.currentDirectoryURL = URL(fileURLWithPath: root)

        var env = ProcessInfo.processInfo.environment
        let home = NSHomeDirectory()
        let nodeDir = (nodeBin as NSString).deletingLastPathComponent
        let extraPaths = [
            nodeDir,
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "\(home)/.local/bin",
            "\(home)/.volta/bin",
            "\(home)/.npm-global/bin",
            "\(home)/.bun/bin",
            "\(home)/.cargo/bin",
        ].joined(separator: ":")
        env["PATH"] = "\(extraPaths):\(env["PATH"] ?? "/usr/bin:/bin")"
        env["PORT"] = "\(defaultPort)"
        // Always store user data in the canonical user data directory (~/Library/Application Support/Tedcub/data
        // unless TEDCUB_DATA_DIR is explicitly overridden), completely decoupled from .app bundle updates.
        let appSupportData = resolvedUserDataDir()
        try? FileManager.default.createDirectory(atPath: appSupportData, withIntermediateDirectories: true)
        if !isEmbeddedRoot {
            migrateLegacyDevDataIfNeeded(prototypeRoot: root, targetDataDir: appSupportData)
        }
        env["TEDCUB_DATA_DIR"] = appSupportData
        // Lets the core offer the self-iteration `tedcub_restart_core` tool (exit 75 → shell respawns it).
        env["TEDCUB_SHELL_SUPERVISED"] = "1"
        if (env["TEDCUB_USER_DOCUMENTS_DIR"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           let docsUrl = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first {
            env["TEDCUB_USER_DOCUMENTS_DIR"] = docsUrl.path
        }
        proc.environment = env

        if let handle = logHandle {
            proc.standardOutput = handle
            proc.standardError = handle
        }

        proc.terminationHandler = { [weak self] finished in
            guard let self = self else { return }
            // Exit code 75 = core asked for a deferred self-restart after all rooms went idle.
            guard finished.terminationStatus == 75, !self.isAppTerminating else { return }
            NSLog("[Tedcub] Core requested self-restart (exit 75); respawning.")
            DispatchQueue.main.async {
                self.loadStartupSplash(subtitle: "内核已更新，正在重启本地核心服务…")
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.8) {
                self.spawnAndWaitForCore()
            }
        }

        do {
            try proc.run()
            spawnedServerProcess = proc
            return true
        } catch {
            return false
        }
    }

    private func showBootError(_ message: String, title: String = "无法连接 Tedcub 本地核心", showNodeGuide: Bool = false) {
        let escapedTitle = title
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
        let escaped = message
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
        let nodeGuideHtml = showNodeGuide ? """
          <div class="steps">
            <div>1. 前往 <a href="https://nodejs.org/">nodejs.org</a> 下载安装 <strong>Node.js 22 LTS</strong>（macOS 通用安装包），或在终端执行 <code>brew install node</code>。</div>
            <div>2. 安装完成后点击下方按钮重新检测，无需重装 Tedcub。</div>
          </div>
          <div class="actions">
            <a class="btn primary" href="https://nodejs.org/">下载 Node.js 22+</a>
            <a class="btn" href="tedcub-retry://boot">重新检测</a>
          </div>
        """ : """
          <div class="actions">
            <a class="btn primary" href="tedcub-retry://boot">重试连接</a>
          </div>
        """
        let html = """
        <!doctype html>
        <html lang="zh-CN">
        <head><meta charset="utf-8" />
        <style>
          body { margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center;
                 font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
                 background: transparent; color: #0f172a; padding: 24px; box-sizing: border-box; }
          .card { max-width: 480px; background: rgba(255,255,255,0.92); border: 1px solid #e2e8f0;
                  border-radius: 16px; padding: 24px; box-shadow: 0 10px 30px rgba(15,23,42,0.08); }
          h2 { margin: 0 0 8px; font-size: 16px; }
          p { margin: 0; font-size: 13px; color: #475569; line-height: 1.6; }
          .steps { margin-top: 14px; padding: 12px; border-radius: 10px; background: #f8fafc;
                   font-size: 12.5px; color: #334155; line-height: 1.7; }
          .steps code { background: #e2e8f0; padding: 1px 6px; border-radius: 5px; font-size: 12px; }
          .steps a { color: #0284c7; text-decoration: none; font-weight: 500; }
          .actions { margin-top: 16px; display: flex; gap: 10px; }
          .btn { display: inline-block; padding: 8px 14px; border-radius: 9px; font-size: 12.5px;
                 font-weight: 500; text-decoration: none; border: 1px solid #cbd5e1; color: #0f172a; background: #fff; }
          .btn.primary { background: #0f172a; color: #fff; border-color: #0f172a; }
          @media (prefers-color-scheme: dark) {
            body { color: #f1f5f9; }
            .card { background: rgba(28,31,38,0.94); border-color: #334155; }
            p { color: #94a3b8; }
            .steps { background: #0f172a; color: #cbd5e1; }
            .steps code { background: #1e293b; color: #e2e8f0; }
            .btn { background: #1e293b; border-color: #475569; color: #f1f5f9; }
            .btn.primary { background: #38bdf8; border-color: #38bdf8; color: #0f172a; }
          }
        </style></head>
        <body><div class="card"><h2>\(escapedTitle)</h2><p>\(escaped)</p>\(nodeGuideHtml)</div></body>
        </html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    // MARK: - Open External Links in Default Browser

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pushSystemAppearanceToWeb(force: true)
        pushWindowOcclusionToWeb(force: true)
        emitUpdateStateToWebView(TedcubUpdater.shared.snapshot())
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
            return
        }
        NSLog("[Tedcub] Provisional navigation failed: %@", error.localizedDescription)
        recoverCoreIfDisconnected()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
            return
        }
        NSLog("[Tedcub] Navigation failed: %@", error.localizedDescription)
        recoverCoreIfDisconnected()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        NSLog("[Tedcub] WKWebView content process terminated; reloading UI.")
        recoverCoreIfDisconnected()
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if let url = navigationAction.request.url,
           let scheme = url.scheme?.lowercased() {
            if scheme == "tedcub-retry" {
                decisionHandler(.cancel)
                loadStartupSplash(subtitle: "正在重新检测本地运行时与核心服务…")
                ensureCoreAndLoad()
                return
            }
            if (scheme == "http" || scheme == "https"),
               url.host != "127.0.0.1" && url.host != "localhost" {
                NSWorkspace.shared.open(url)
                decisionHandler(.cancel)
                return
            }
        }
        decisionHandler(.allow)
    }

    // MARK: - Native Shell Bridge (`window.TedcubNativeShell`)

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let id = body["id"] as? Int,
              let method = body["method"] as? String else {
            return
        }
        let args = body["args"] as? [String: Any] ?? [:]

        switch method {
        case "getShellInfo":
            let bundlePath = Bundle.main.bundlePath
            let existsInApps = FileManager.default.fileExists(atPath: MacOsAppInstaller.applicationsAppURL.path)
            let shellVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.1"
            let shellBuild = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "001"
            let protoRoot = findPrototypeRoot()
            let isEmbeddedProto = protoRoot.flatMap { root in
                Bundle.main.resourcePath.map { root.hasPrefix($0) }
            } ?? false
            let isDevMode = protoRoot != nil && !isEmbeddedProto
            let effectiveMeta: (version: String, build: String) = {
                if let root = protoRoot, isDevMode {
                    return readExpectedVersionMeta(expectedRoot: root)
                }
                return (shellVersion, shellBuild)
            }()
            let info: [String: Any] = [
                "platform": "macos",
                "isNativeDesktop": true,
                "framelessTitlebar": true,
                "appVersion": effectiveMeta.version,
                "appBuild": effectiveMeta.build,
                "shellVersion": shellVersion,
                "shellBuild": shellBuild,
                "isDevMode": isDevMode,
                "bundleId": Bundle.main.bundleIdentifier ?? "com.hooosberg.tedcub",
                "appPath": bundlePath,
                "isInApplications": bundlePath.hasPrefix("/Applications/"),
                "installedInApplications": existsInApps,
            ]
            resolveBridge(id: id, ok: true, payload: info)

        case "reloadApp":
            DispatchQueue.main.async { [weak self] in
                self?.reloadWebView()
                self?.resolveBridge(id: id, ok: true, payload: true)
            }

        case "startWindowDrag":
            DispatchQueue.main.async { [weak self] in
                if let event = NSApp.currentEvent {
                    self?.window.performDrag(with: event)
                }
                self?.resolveBridge(id: id, ok: true, payload: true)
            }

        case "toggleWindowZoom":
            DispatchQueue.main.async { [weak self] in
                self?.window.performZoom(nil)
                self?.resolveBridge(id: id, ok: true, payload: true)
            }

        case "getSystemAppearance":
            DispatchQueue.main.async { [weak self] in
                let appearance = self?.currentSystemAppearance() ?? "light"
                self?.resolveBridge(id: id, ok: true, payload: appearance)
            }

        case "setAppearance":
            let mode = args["mode"] as? String ?? "system"
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                let resolved = self.applyNativeAppearance(mode: mode)
                self.resolveBridge(id: id, ok: true, payload: resolved)
            }

        case "getUpdateState":
            resolveBridge(id: id, ok: true, payload: TedcubUpdater.shared.snapshot())

        case "checkForUpdates":
            TedcubUpdater.shared.checkNow(manual: true) { [weak self] state in
                self?.resolveBridge(id: id, ok: true, payload: state)
            }

        case "installUpdate":
            TedcubUpdater.shared.installAvailableUpdate { [weak self] state in
                self?.resolveBridge(id: id, ok: true, payload: state)
            }

        case "playNotificationSound":
            let soundId = (args["soundId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let relUrl = (args["url"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let volume = (args["volume"] as? NSNumber)?.doubleValue ?? 0.72
            let isPreview = args["isPreview"] as? Bool ?? false
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                let played = self.playNativeNotificationSound(
                    soundId: soundId,
                    relativeUrl: relUrl,
                    volume: volume,
                    isPreview: isPreview
                )
                self.resolveBridge(id: id, ok: true, payload: played)
            }

        case "pickDirectory":
            let promptText = args["prompt"] as? String ?? "选择要授权的文件夹"
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                let panel = NSOpenPanel()
                panel.canChooseFiles = false
                panel.canChooseDirectories = true
                panel.allowsMultipleSelection = false
                panel.canCreateDirectories = true
                panel.prompt = "授权此文件夹"
                if !promptText.isEmpty {
                    panel.message = promptText
                }
                panel.beginSheetModal(for: self.window) { response in
                    if response == .OK, let path = panel.url?.path {
                        self.resolveBridge(id: id, ok: true, payload: path)
                    } else {
                        self.resolveBridge(id: id, ok: true, payload: NSNull())
                    }
                }
            }

        case "pickLocalPaths":
            let promptText = args["prompt"] as? String ?? "选择文件、图片或文件夹（仅传本地路径，零上传）"
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                let panel = NSOpenPanel()
                panel.canChooseFiles = true
                panel.canChooseDirectories = true
                panel.allowsMultipleSelection = true
                panel.resolvesAliases = true
                panel.prompt = "添加"
                if !promptText.isEmpty {
                    panel.message = promptText
                }
                panel.beginSheetModal(for: self.window) { response in
                    if response == .OK {
                        let items = TedcubWebView.buildLocalPathItems(from: panel.urls)
                        self.resolveBridge(id: id, ok: true, payload: items)
                    } else {
                        self.resolveBridge(id: id, ok: true, payload: [])
                    }
                }
            }

        case "checkOsPermissions":
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self = self else { return }
                let items = self.probeMacOsPermissions()
                self.resolveBridge(id: id, ok: true, payload: items)
            }

        case "requestFolderPermissions":
            // Explicitly probes Desktop/Documents/Downloads on a background queue so macOS presents
            // native TCC "Allow" prompts and registers Tedcub under Privacy -> Files & Folders.
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self = self else { return }
                let fm = FileManager.default
                let home = NSHomeDirectory()
                for rel in ["Documents", "Desktop", "Downloads"] {
                    let full = (home as NSString).appendingPathComponent(rel)
                    _ = try? fm.contentsOfDirectory(atPath: full)
                }
                let items = self.probeMacOsPermissions()
                self.resolveBridge(id: id, ok: true, payload: items)
            }

        case "openPermissionAssistant", "guideFullDiskAccess":
            // Proven LeanTake-style UX: open macOS System Settings directly AND float a native
            // always-on-top card with a real NSDraggingSource Tedcub.app icon right beside it!
            let paneRaw = args["pane"] as? String ?? "full_disk_access"
            let pane = MacOsPrivacyPane(rawValue: paneRaw) ?? .fullDiskAccess
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                let openedSettings = self.showPermissionAssistant(pane: pane)
                self.resolveBridge(id: id, ok: true, payload: [
                    "openedSettings": openedSettings,
                    "revealedApp": true,
                    "appPath": Bundle.main.bundlePath,
                ])
            }

        case "installToApplications":
            let relaunch = args["relaunch"] as? Bool ?? false
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self = self else { return }
                let result = MacOsAppInstaller.installToApplications(relaunch: relaunch)
                DispatchQueue.main.async {
                    self.permissionPanel.refreshStatusIfVisible()
                }
                self.resolveBridge(id: id, ok: true, payload: result)
            }

        case "revealAppBundle":
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
                self.resolveBridge(id: id, ok: true, payload: true)
            }

        case "openSystemPrivacy":
            let pane = args["pane"] as? String ?? "full_disk_access"
            let urlMap: [String: String] = [
                "full_disk_access": "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
                "files_and_folders": "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders",
                "accessibility": "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
                "screen_recording": "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
                "automation": "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
            ]
            let target = urlMap[pane] ?? urlMap["full_disk_access"]!
            let opened = URL(string: target).map { NSWorkspace.shared.open($0) } ?? false
            resolveBridge(id: id, ok: true, payload: opened)

        case "revealInFileManager":
            let rawPath = (args["targetPath"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !rawPath.isEmpty else {
                resolveBridge(id: id, ok: true, payload: false)
                return
            }
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                let opened = self.revealPathInFinder(rawPath)
                self.resolveBridge(id: id, ok: true, payload: opened)
            }

        default:
            resolveBridge(id: id, ok: false, payload: "Unknown bridge method: \(method)")
        }
    }

    private func runOpenCommand(_ arguments: [String]) -> Bool {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        proc.arguments = arguments
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            proc.waitUntilExit()
            return proc.terminationStatus == 0
        } catch {
            return false
        }
    }

    private func revealPathInFinder(_ rawInput: String) -> Bool {
        var cleaned = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty { return false }

        // Web-relative upload URLs, HTTP URLs, or relative paths must fall back to the local Core server
        // which knows how to map /api/uploads/* and workspace-relative paths to disk.
        if cleaned.hasPrefix("/api/uploads/") ||
            cleaned.hasPrefix("http://") ||
            cleaned.hasPrefix("https://") {
            return false
        }

        if cleaned.hasPrefix("file://") {
            if let parsed = URL(string: cleaned), parsed.isFileURL {
                cleaned = parsed.path
            } else {
                let stripped = String(cleaned.dropFirst("file://".count))
                cleaned = stripped.removingPercentEncoding ?? stripped
            }
        }

        if !cleaned.hasPrefix("/") && !cleaned.hasPrefix("~") {
            return false
        }

        let expanded = (cleaned as NSString).expandingTildeInPath
        let fm = FileManager.default
        var isDir: ObjCBool = false

        if fm.fileExists(atPath: expanded, isDirectory: &isDir) {
            let resolvedURL = URL(fileURLWithPath: expanded).standardizedFileURL.resolvingSymlinksInPath()
            let isPackage = NSWorkspace.shared.isFilePackage(atPath: resolvedURL.path)
            if isDir.boolValue && !isPackage {
                if NSWorkspace.shared.open(resolvedURL) {
                    return true
                }
                return runOpenCommand([resolvedURL.path])
            } else {
                // Select files and macOS package bundles (.app, .xcodeproj, etc.) in Finder instead of launching them.
                // Prefer selectFile(_:inFileViewerRootedAtPath:) over activateFileViewerSelecting(_:)
                // because it returns a real Bool and avoids CFPasteboard sandbox extension failures on macOS 26.
                if NSWorkspace.shared.selectFile(resolvedURL.path, inFileViewerRootedAtPath: "") {
                    NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.finder").first?.activate(options: [])
                    return true
                }
                return runOpenCommand(["-R", resolvedURL.path])
            }
        }

        // Target file was deleted or moved: walk up to the nearest existing ancestor directory (never blindly open "/").
        var cursor = (expanded as NSString).deletingLastPathComponent
        while !cursor.isEmpty && cursor != "/" {
            var parentIsDir: ObjCBool = false
            if fm.fileExists(atPath: cursor, isDirectory: &parentIsDir), parentIsDir.boolValue {
                let dirURL = URL(fileURLWithPath: cursor).standardizedFileURL.resolvingSymlinksInPath()
                if NSWorkspace.shared.isFilePackage(atPath: dirURL.path) {
                    if NSWorkspace.shared.selectFile(dirURL.path, inFileViewerRootedAtPath: "") {
                        NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.finder").first?.activate(options: [])
                        return true
                    }
                    return runOpenCommand(["-R", dirURL.path])
                }
                if NSWorkspace.shared.open(dirURL) {
                    return true
                }
                return runOpenCommand([dirURL.path])
            }
            let next = (cursor as NSString).deletingLastPathComponent
            if next == cursor { break }
            cursor = next
        }

        return false
    }

    private func hasFullDiskAccess() -> Bool {
        let fm = FileManager.default
        let home = NSHomeDirectory()
        let fdaPaths = [
            (home as NSString).appendingPathComponent("Library/Application Support/com.apple.TCC/TCC.db"),
            (home as NSString).appendingPathComponent("Library/Safari"),
        ]
        for p in fdaPaths {
            if fm.isReadableFile(atPath: p) {
                return true
            }
        }
        return false
    }

    @discardableResult
    private func showPermissionAssistant(pane: MacOsPrivacyPane) -> Bool {
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(Bundle.main.bundlePath, forType: .string)

        let openedSettings = URL(string: pane.settingsURLString).map { NSWorkspace.shared.open($0) } ?? false

        permissionPanel.show(
            pane: pane,
            anchorWindow: window,
            probeFdaStatus: { [weak self] in
                self?.hasFullDiskAccess() ?? false
            },
            onExternalStatusRefresh: { [weak self] in
                self?.webView?.evaluateJavaScript(
                    "window.dispatchEvent(new CustomEvent('tedcub:window-focus'));",
                    completionHandler: nil
                )
            }
        )
        return openedSettings
    }

    private func probeMacOsPermissions() -> [[String: Any]] {
        let fm = FileManager.default
        let home = NSHomeDirectory()

        func probeDir(_ rel: String) -> Bool {
            let full = (home as NSString).appendingPathComponent(rel)
            return (try? fm.contentsOfDirectory(atPath: full)) != nil
        }

        let hasFda = hasFullDiskAccess()
        let hasAccessibility = AXIsProcessTrusted()
        let hasScreenRecording = CGPreflightScreenCaptureAccess()

        let docsOk = probeDir("Documents")
        let desktopOk = probeDir("Desktop")
        let downloadsOk = probeDir("Downloads")

        return [
            [
                "id": "documents",
                "label": "文稿目录 (~/Documents)",
                "status": docsOk ? "granted" : "denied",
                "detail": docsOk ? "可读取文稿目录" : "受 macOS 隐私保护，需在「文件和文件夹」中授权",
                "privacyPane": "files_and_folders",
            ],
            [
                "id": "desktop",
                "label": "桌面目录 (~/Desktop)",
                "status": desktopOk ? "granted" : "denied",
                "detail": desktopOk ? "可读取桌面目录" : "受 macOS 隐私保护，需在「文件和文件夹」中授权",
                "privacyPane": "files_and_folders",
            ],
            [
                "id": "downloads",
                "label": "下载目录 (~/Downloads)",
                "status": downloadsOk ? "granted" : "denied",
                "detail": downloadsOk ? "可读取下载目录" : "受 macOS 隐私保护，需在「文件和文件夹」中授权",
                "privacyPane": "files_and_folders",
            ],
            [
                "id": "full_disk_access",
                "label": "完全磁盘访问权限 (Full Disk Access)",
                "status": hasFda ? "granted" : "denied",
                "detail": hasFda ? "已授予，可无障碍访问已授权目录与本地文件" : "如需跨目录检索或访问受保护路径，建议在系统设置中勾选 Tedcub",
                "privacyPane": "full_disk_access",
            ],
            [
                "id": "accessibility",
                "label": "辅助功能 (Accessibility)",
                "status": hasAccessibility ? "granted" : "denied",
                "detail": hasAccessibility ? "已授予，AI 可执行窗口读取与鼠键控制" : "开启 AI 操控本机桌面应用时需要此权限",
                "privacyPane": "accessibility",
            ],
            [
                "id": "screen_recording",
                "label": "屏幕录制 (Screen Recording)",
                "status": hasScreenRecording ? "granted" : "denied",
                "detail": hasScreenRecording ? "已授予，AI 可查看屏幕画面并定位界面元素" : "开启 AI 识别屏幕与桌面截图时需要此权限（首次开启需重开应用）",
                "privacyPane": "screen_recording",
            ],
        ]
    }

    // MARK: - WKUIDelegate (Native <input type="file"> Open Panel & target="_blank" links)

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.resolvesAliases = true
        panel.prompt = "选择"
        panel.message = parameters.allowsMultipleSelection ? "选择要添加到对话的文件或图片" : "选择要添加的文件"

        let handleResponse: (NSApplication.ModalResponse) -> Void = { response in
            if response == .OK {
                completionHandler(panel.urls)
            } else {
                completionHandler(nil)
            }
        }

        if let win = self.window {
            panel.beginSheetModal(for: win, completionHandler: handleResponse)
        } else {
            handleResponse(panel.runModal())
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if url.scheme == "http" || url.scheme == "https" {
                NSWorkspace.shared.open(url)
            }
        }
        return nil
    }

    // MARK: - Native Notification Sound Playback (`NSSound`)

    private func resolveSoundFileURL(soundId: String, relativeUrl: String) -> URL? {
        let rawName: String
        if !relativeUrl.isEmpty,
           let parsed = URL(string: relativeUrl),
           !parsed.lastPathComponent.isEmpty {
            rawName = parsed.lastPathComponent
        } else if !soundId.isEmpty {
            rawName = "\(soundId).mp3"
        } else {
            return nil
        }

        let safeName = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !safeName.isEmpty,
              !safeName.contains(".."),
              !safeName.contains("/"),
              !safeName.contains("\\") else {
            return nil
        }
        let ext = (safeName as NSString).pathExtension.lowercased()
        guard ["mp3", "wav", "m4a", "aac", "aiff"].contains(ext) else {
            return nil
        }

        let fm = FileManager.default
        var candidates: [URL] = []
        if let resURL = Bundle.main.resourceURL {
            candidates.append(resURL.appendingPathComponent("sounds/\(safeName)"))
            candidates.append(resURL.appendingPathComponent("prototype/packages/web-chat/dist/sounds/\(safeName)"))
        }
        if let root = findPrototypeRoot() {
            let rootURL = URL(fileURLWithPath: root, isDirectory: true)
            candidates.append(rootURL.appendingPathComponent("packages/web-chat/public/sounds/\(safeName)"))
            candidates.append(rootURL.appendingPathComponent("packages/web-chat/dist/sounds/\(safeName)"))
        }
        for url in candidates {
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue {
                return url
            }
        }
        return nil
    }

    private func playNativeNotificationSound(
        soundId: String,
        relativeUrl: String,
        volume: Double,
        isPreview: Bool
    ) -> Bool {
        let clampedVol = min(1.0, max(0.0, volume))
        if clampedVol <= 0.005 {
            return true
        }
        guard let fileURL = resolveSoundFileURL(soundId: soundId, relativeUrl: relativeUrl),
              let sound = NSSound(contentsOf: fileURL, byReference: true) else {
            return false
        }
        if isPreview, let prev = activePreviewSound {
            prev.stop()
            activeNotificationSounds.removeValue(forKey: ObjectIdentifier(prev))
            activePreviewSound = nil
        }
        sound.volume = Float(clampedVol)
        sound.delegate = self
        let key = ObjectIdentifier(sound)
        activeNotificationSounds[key] = sound
        if isPreview {
            activePreviewSound = sound
        }
        if !sound.play() {
            activeNotificationSounds.removeValue(forKey: key)
            if activePreviewSound === sound {
                activePreviewSound = nil
            }
            return false
        }
        return true
    }

    func sound(_ sound: NSSound, didFinishPlaying flag: Bool) {
        let key = ObjectIdentifier(sound)
        activeNotificationSounds.removeValue(forKey: key)
        if activePreviewSound === sound {
            activePreviewSound = nil
        }
    }

    private func resolveBridge(id: Int, ok: Bool, payload: Any) {
        let jsonStr: String
        if payload is NSNull {
            jsonStr = "null"
        } else if let str = payload as? String {
            if let data = try? JSONSerialization.data(withJSONObject: [str]),
               let arr = String(data: data, encoding: .utf8), arr.count >= 2 {
                jsonStr = String(arr.dropFirst().dropLast())
            } else {
                jsonStr = "\"\""
            }
        } else if let b = payload as? Bool {
            jsonStr = b ? "true" : "false"
        } else if JSONSerialization.isValidJSONObject(payload),
                  let data = try? JSONSerialization.data(withJSONObject: payload),
                  let str = String(data: data, encoding: .utf8) {
            jsonStr = str
        } else {
            jsonStr = "null"
        }

        let js = "window.__tedcubBridgeResolve(\(id), \(ok ? "true" : "false"), \(jsonStr));"
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }
    func runHeadlessSelfCheck() -> Never {
        let arch: String
        #if arch(arm64)
        arch = "arm64"
        #elseif arch(x86_64)
        arch = "x86_64"
        #else
        arch = "unknown"
        #endif
        let osVer = ProcessInfo.processInfo.operatingSystemVersion
        let osStr = "\(osVer.majorVersion).\(osVer.minorVersion).\(osVer.patchVersion)"
        let protoRoot = findPrototypeRoot()
        let isEmbedded = protoRoot.flatMap { root in
            Bundle.main.resourcePath.map { root.hasPrefix($0) }
        } ?? false
        let serverDistExists = protoRoot.map {
            FileManager.default.fileExists(atPath: ($0 as NSString).appendingPathComponent("packages/server/dist/server.mjs"))
        } ?? false
        var outdatedInfo: (path: String, version: String)? = nil
        let nodeInfo = TedcubAppDelegate.resolveNodeBinary(onUnsupportedFound: { path, ver in
            outdatedInfo = (path: path, version: ver)
        })
        let payload: [String: Any] = [
            "ok": protoRoot != nil && serverDistExists && nodeInfo != nil,
            "arch": arch,
            "osVersion": osStr,
            "minSystemVersion": Bundle.main.object(forInfoDictionaryKey: "LSMinimumSystemVersion") as? String ?? "",
            "bundleVersion": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "",
            "bundleBuild": Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "",
            "prototypeRoot": protoRoot ?? "",
            "isEmbeddedRoot": isEmbedded,
            "serverDistExists": serverDistExists,
            "nodeBin": nodeInfo?.path ?? "",
            "nodeVersion": nodeInfo?.version ?? "",
            "nodeSupported": nodeInfo != nil,
            "outdatedNode": outdatedInfo.map { "\($0.version) (\($0.path))" } ?? "",
        ]
        if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
           let str = String(data: data, encoding: .utf8) {
            print(str)
        }
        exit(0)
    }
}

let delegate = TedcubAppDelegate()
if CommandLine.arguments.contains("--self-check") {
    delegate.runHeadlessSelfCheck()
}

let app = NSApplication.shared
app.delegate = delegate
app.run()
