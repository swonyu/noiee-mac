import AppKit
import WebKit

private let home = URL(string: "http://127.0.0.1:48371/")!

private struct Runtime: Decodable {
    let executable: String
    let netFlag: Bool
}

private enum StartupFailure: Error {
    case runtime, directory, listener
}

// Only the bundled chat service can receive the launch key. Neither the process
// command line nor the URL contains it. Closing the pipe ends its lifetime.
@MainActor
private final class ChatService {
    let session = (UUID().uuidString + UUID().uuidString)
        .replacingOccurrences(of: "-", with: "").lowercased()
    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()

    func start(onExit: @escaping @MainActor () -> Void) throws {
        guard let resources = Bundle.main.resourceURL else { throw StartupFailure.runtime }
        let runtime = try JSONDecoder().decode(
            Runtime.self, from: Data(contentsOf: resources.appendingPathComponent("runtime.json"))
        )
        let app = resources.appendingPathComponent("app", isDirectory: true).resolvingSymlinksInPath()
        let files = FileManager.default
        let support = try files.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                    appropriateFor: nil, create: true).resolvingSymlinksInPath()
        let directory = support.appendingPathComponent("Noiee Local Chat", isDirectory: true)
        try files.createDirectory(at: directory, withIntermediateDirectories: true,
                                  attributes: [.posixPermissions: 0o700])
        let info = try files.attributesOfItem(atPath: directory.path)
        guard directory.resolvingSymlinksInPath().path == directory.path,
              (info[.ownerAccountID] as? NSNumber)?.uint32Value == getuid(),
              (info[.posixPermissions] as? NSNumber)?.intValue == 0o700,
              !directory.path.contains("*"), !app.path.contains("*") else {
            throw StartupFailure.directory
        }

        let model = ProcessInfo.processInfo.environment["NOIEE_MODEL_ORIGIN"] ?? ""
        let config = try JSONSerialization.data(withJSONObject: [
            "directory": directory.path, "session": session, "modelOrigin": model
        ])
        process.executableURL = URL(fileURLWithPath: runtime.executable)
        process.currentDirectoryURL = app
        process.arguments = [
            "--permission", "--allow-fs-read=\(app.path)",
            "--allow-fs-read=\(directory.path)", "--allow-fs-write=\(directory.path)"
        ] + (runtime.netFlag ? ["--allow-net"] : []) + [app.appendingPathComponent("launch.mjs").path]
        process.environment = ["LANG": "en_US.UTF-8"]
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        process.terminationHandler = { _ in Task { @MainActor in onExit() } }
        try process.run()
        try input.fileHandleForWriting.write(contentsOf: config + Data([0x0a]))
        let reader = output.fileHandleForReading
        var ready = pollfd(fd: reader.fileDescriptor, events: Int16(POLLIN), revents: 0)
        guard Darwin.poll(&ready, 1, 6000) == 1,
              try reader.read(upToCount: 6) == Data("ready\n".utf8),
              process.isRunning else { throw StartupFailure.listener }
    }

    func stop() {
        try? input.fileHandleForWriting.close()
    }
}

@MainActor
private final class Noiee: NSObject, NSApplicationDelegate, NSWindowDelegate,
                           WKUIDelegate, WKNavigationDelegate, WKDownloadDelegate {
    private let service = ChatService()
    private var window: NSWindow!
    private var page: WKWebView?
    private var hasLoaded = false
    private var shuttingDown = false
    private var initialNavigation = true

    func applicationDidFinishLaunching(_ notification: Notification) {
        prepareMenu()
        NSApp.applicationIconImage = NSImage(size: NSSize(width: 1024, height: 1024), flipped: false) { _ in
            NSColor(calibratedRed: 0.14, green: 0.17, blue: 0.16, alpha: 1).setFill()
            NSBezierPath(roundedRect: NSRect(x: 35, y: 35, width: 954, height: 954), xRadius: 220, yRadius: 220).fill()
            ("N" as NSString).draw(in: NSRect(x: 205, y: 115, width: 690, height: 775), withAttributes: [.font: NSFont(name: "Georgia-Italic", size: 690) ?? NSFont.systemFont(ofSize: 690), .foregroundColor: NSColor(calibratedRed: 0.76, green: 0.84, blue: 0.78, alpha: 1)])
            return true
        }
        do {
            try service.start { [weak self] in
                guard let self, !self.shuttingDown else { return }
                self.fail("The local chat service stopped. Reopen Noiee to inspect your saved chats.")
            }
        } catch StartupFailure.directory {
            fail("The local chat directory must be private and owned by your account.")
            return
        } catch {
            fail("Check the installed Node executable, model endpoint and availability of loopback port 48371.")
            return
        }

        let configuration = WKWebViewConfiguration()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.allowsAirPlayForMediaPlayback = false
        let browser = WKWebView(frame: .zero, configuration: configuration)
        browser.navigationDelegate = self
        browser.uiDelegate = self
        page = browser
        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1190, height: 810),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false
        )
        window.title = "Noiee"
        window.minSize = NSSize(width: 790, height: 620)
        window.delegate = self
        window.contentView = browser
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        var request = URLRequest(url: home)
        request.setValue(service.session, forHTTPHeaderField: "X-Noiee-Session")
        browser.load(request)
    }

    private func prepareMenu() {
        let bar = NSMenu()
        let app = NSMenu(title: "Noiee")
        let appMenuItem = NSMenuItem()
        appMenuItem.submenu = app
        bar.addItem(appMenuItem)
        app.addItem(withTitle: "Quit Noiee", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let edit = NSMenu(title: "Edit")
        let editMenuItem = NSMenuItem()
        editMenuItem.submenu = edit
        bar.addItem(editMenuItem)
        for (title, action, key) in [
            ("Undo", "undo:", "z"), ("Redo", "redo:", "Z"),
            ("Cut", "cut:", "x"), ("Copy", "copy:", "c"),
            ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")
        ] {
            edit.addItem(withTitle: title, action: NSSelectorFromString(action), keyEquivalent: key)
        }
        let windows = NSMenu(title: "Window")
        let windowsMenuItem = NSMenuItem()
        windowsMenuItem.submenu = windows
        bar.addItem(windowsMenuItem)
        windows.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windows.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        NSApp.mainMenu = bar
    }

    private func fail(_ explanation: String) {
        guard !shuttingDown else { return }
        shuttingDown = true
        service.stop()
        let alert = NSAlert()
        alert.messageText = "Noiee can’t open this session"
        alert.informativeText = explanation
        alert.runModal()
        NSApp.terminate(nil)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        NSApp.terminate(nil)
        return false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !shuttingDown, hasLoaded, let page else { return .terminateNow }
        shuttingDown = true
        page.callAsyncJavaScript("return await window.noieeSaveBeforeLeave?.()",
                                 arguments: [:], in: nil, in: .page) { [weak self] result in
            var quit = (try? result.get() as? Bool) == true
            if !quit {
                let alert = NSAlert()
                alert.messageText = "Saving the latest changes could not be confirmed."
                alert.addButton(withTitle: "Stay")
                alert.addButton(withTitle: "Quit Anyway")
                quit = alert.runModal() == .alertSecondButtonReturn
            }
            self?.shuttingDown = quit
            sender.reply(toApplicationShouldTerminate: quit)
        }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        shuttingDown = true
        service.stop()
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload && action.request.url?.scheme == "blob" {
            decisionHandler(.download)
        } else if initialNavigation && action.targetFrame?.isMainFrame == true && action.request.url == home {
            initialNavigation = false
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        hasLoaded = true
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: Error) {
        fail("The local chat window could not load.")
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert(); alert.messageText = "Noiee"; alert.informativeText = message
        alert.addButton(withTitle: "Cancel"); alert.addButton(withTitle: "Continue")
        completionHandler(alert.runModal() == .alertSecondButtonReturn)
    }
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel(); panel.canChooseDirectories = false; panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.message = "Choose text or PNG/JPEG attachments, or a Noiee chat backup to restore."
        completionHandler(panel.runModal() == .OK ? panel.urls : nil)
    }
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        guard (error as NSError).code != NSURLErrorCancelled else { return }
        let alert = NSAlert()
        alert.messageText = "The backup could not be saved."
        alert.informativeText = "Check that the destination is writable and try exporting again."
        alert.runModal()
    }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel(); panel.nameFieldStringValue = suggestedFilename; panel.allowedContentTypes = [.json]
        panel.message = "Save a backup of your Noiee conversations."
        completionHandler(panel.runModal() == .OK ? panel.url : nil)
    }
}

@main
private struct Desktop {
    @MainActor static func main() {
        let app = NSApplication.shared
        let delegate = Noiee()
        app.setActivationPolicy(.regular)
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}
