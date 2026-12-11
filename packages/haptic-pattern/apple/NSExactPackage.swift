// An ExactPackage implemented by the package's apple/native.ts. `nsx.mjs package` writes this file
// into the package with its class and package names filled in.
//
// Exact compiles each package as a Swift module of its own, which cannot import the bridge's
// C header, and links it against its package seam alone, so the bridge's entry points are looked up
// at run time in the app's modules library, which carries NSExact.xcframework and is already loaded
// when a package is. Every parameter is a pointer, an integer or a C function pointer, which Swift
// passes as C does.
import ExactPackage
import Foundation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

private typealias Text = UnsafePointer<CChar>?
private typealias ErrorOut = UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>?

// The modules library is a dylib beside this package's, or a framework in a wrapped iOS build.
private let nsxBridge: UnsafeMutableRawPointer? = dlopen("@rpath/libexact_modules.dylib", RTLD_NOW | RTLD_NOLOAD)
    ?? dlopen("@rpath/ExactModules.framework/ExactModules", RTLD_NOW | RTLD_NOLOAD)

private func nsx<T>(_ name: String, _ type: T.Type) -> T {
    guard let symbol = nsxBridge.flatMap({ dlsym($0, name) }) else { fatalError("the app's modules library has no \(name)") }
    return unsafeBitCast(symbol, to: type)
}

private let nsxAttach = nsx("nsx_attach_flat", (@convention(c) (UnsafePointer<CChar>, UnsafeMutableRawPointer?,
    @convention(c) (UnsafeMutableRawPointer?, Text) -> Void,
    @convention(c) (UnsafeMutableRawPointer?, Text) -> Void,
    @convention(c) (UnsafeMutableRawPointer?) -> Double,
    @convention(c) (UnsafeMutableRawPointer?, UInt64, Int32) -> Void,
    @convention(c) (UnsafeMutableRawPointer?, UInt64, Double) -> Void,
    @convention(c) (UnsafeMutableRawPointer?, UInt64) -> Void,
    @convention(c) (UnsafeMutableRawPointer?, UInt64, Int32, Text) -> Void,
    @convention(c) (UnsafeMutableRawPointer?, UInt64, UInt32, Text) -> Void,
    @convention(c) (UnsafeMutableRawPointer?, UInt64, Text, Text) -> Void,
    UInt32, ErrorOut) -> UInt64).self)
private let nsxDetach = nsx("nsx_detach", (@convention(c) (UInt64) -> Void).self)
private let nsxFree = nsx("nsx_free", (@convention(c) (UnsafeMutablePointer<CChar>?) -> Void).self)
private let nsxCall = nsx("nsx_call", (@convention(c) (UInt64, UnsafePointer<CChar>, ErrorOut) -> UnsafeMutablePointer<CChar>?).self)
private let nsxLater = nsx("nsx_later", (@convention(c) (UInt64, UnsafePointer<CChar>, UInt64) -> Void).self)
private let nsxViewCreate = nsx("nsx_view_create", (@convention(c) (UInt64, UInt64, UnsafePointer<CChar>, UnsafePointer<CChar>, ErrorOut) -> UnsafeMutableRawPointer?).self)
private let nsxViewSetProps = nsx("nsx_view_set_props", (@convention(c) (UInt64, UInt64, UnsafePointer<CChar>) -> Void).self)
private let nsxViewDestroy = nsx("nsx_view_destroy", (@convention(c) (UInt64, UInt64) -> Void).self)
private let nsxFireAfter = nsx("nsx_fire_after", (@convention(c) (UInt64, UInt64) -> Void).self)
private let nsxReloadIfChanged = nsx("nsx_reload_if_changed", (@convention(c) () -> Int32).self)
private let nsxDevBytecodePath = nsx("nsx_dev_bytecode_path", (@convention(c) () -> UnsafePointer<CChar>).self)

private func jsonText(_ value: Any) -> String {
    guard JSONSerialization.isValidJSONObject(value), let data = try? JSONSerialization.data(withJSONObject: value) else { return "{}" }
    return String(decoding: data, as: UTF8.self)
}

private func jsonObject(_ text: String) -> [String: Any] {
    (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] ?? ["error": "OperationError"]
}

private func taken(_ pointer: UnsafeMutablePointer<CChar>?) -> String {
    guard let pointer else { return "" }
    defer { nsxFree(pointer) }
    return String(cString: pointer)
}

private func string(_ text: Text) -> String { text.map { String(cString: $0) } ?? "" }

public final class HapticPatternPackage: ExactPackage {
    private static let name = "@ns-exact/haptic-pattern"
    let context: ExactPackageContext
    fileprivate var client: UInt64 = 0
    private var replies: [UInt64: ([String: Any]) -> Void] = [:]
    fileprivate var events: [UInt64: ExactPackageEvents] = [:]
    private var waits: [UInt64: () -> Void] = [:]
    private var nextToken: UInt64 = 1
    private var watcher: DispatchSourceTimer?
    private var startError = ""

    public init(context: ExactPackageContext) {
        self.context = context
        guard nsxBridge.flatMap({ dlsym($0, "nsx_attach_flat") }) != nil else {
            startError = "the app's modules library has no NativeScript bridge: build NSExact.xcframework with nsx.mjs build"
            context.log("NativeScript package \(Self.name) failed to start: \(startError)")
            return
        }
        var error: UnsafeMutablePointer<CChar>?
        client = nsxAttach(Self.name, Unmanaged.passUnretained(self).toOpaque(),
            { ctx, line in HapticPatternPackage.from(ctx).context.log(string(line)) },
            { ctx, topic in HapticPatternPackage.from(ctx).context.changed(string(topic)) },
            { ctx in HapticPatternPackage.from(ctx).context.now() },
            { ctx, _, _ in HapticPatternPackage.from(ctx).context.log("exact.frames is not available to a package") },
            { ctx, token, ms in HapticPatternPackage.from(ctx).after(token, ms) },
            { ctx, token in HapticPatternPackage.from(ctx).waits.removeValue(forKey: token)?() },
            { ctx, token, status, body in HapticPatternPackage.from(ctx).reply(token, status, string(body)) },
            { ctx, view, kind, text in HapticPatternPackage.from(ctx).event(view, kind, string(text)) },
            { _, _, _, _ in },
            context.agent ? 1 : 0,
            &error)
        if client == 0 {
            startError = taken(error)
            context.log("NativeScript package \(Self.name) failed to start: \(startError)")
        }
        watchDevelopmentBytecode()
    }

    private static func from(_ ctx: UnsafeMutableRawPointer?) -> HapticPatternPackage {
        Unmanaged<HapticPatternPackage>.fromOpaque(ctx!).takeUnretainedValue()
    }

    private func watchDevelopmentBytecode() {
        guard client != 0, nsxDevBytecodePath().pointee != 0 else { return }
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + 0.1, repeating: 0.05)
        timer.setEventHandler { if nsxReloadIfChanged() != 0 { self.context.log("reloaded native.ts") } }
        timer.resume()
        watcher = timer
    }

    fileprivate func token() -> UInt64 {
        defer { nextToken += 1 }
        return nextToken
    }

    private func after(_ token: UInt64, _ ms: Double) {
        waits[token] = context.after(ms) { [weak self] in
            guard let self, self.client != 0 else { return }
            self.waits[token] = nil
            nsxFireAfter(self.client, token)
        }
    }

    private func reply(_ token: UInt64, _ status: Int32, _ body: String) {
        guard let reply = replies.removeValue(forKey: token) else { return }
        if status == 200 { return reply(jsonObject(body)) }
        reply(["error": body.hasPrefix("TimeoutError") ? "TimeoutError" : "OperationError", "message": body])
    }

    private func event(_ view: UInt64, _ kind: UInt32, _ text: String) {
        guard let events = events[view] else { return }
        switch kind {
        case 0: events.press()
        case 1: events.change(text)
        case 7: events.load()
        case 8: events.message(text)
        case 9:
            let parts = text.split(separator: ",").compactMap { Double($0) }
            events.intrinsicSize(parts.count == 2 ? CGSize(width: parts[0], height: parts[1]) : nil)
        default: context.log("unknown view event \(kind)")
        }
    }

    public func later(_ name: String, _ args: [String: Any], preferred: Any?, reply: @escaping ([String: Any]) -> Void) {
        guard client != 0 else { return reply(["error": "NotSupportedError", "message": startError]) }
        let id = token()
        replies[id] = reply
        nsxLater(client, jsonText(["name": name, "args": args] as [String: Any]), id)
    }

    public func call(_ name: String, _ args: [String: Any]) throws -> [String: Any] {
        guard client != 0 else { return ["error": "NotSupportedError"] }
        var error: UnsafeMutablePointer<CChar>?
        guard let out = nsxCall(client, jsonText(["name": name, "args": args] as [String: Any]), &error) else {
            throw ExactPackageRefusal(taken(error))
        }
        return jsonObject(taken(out))
    }

    public func view(_ tag: String, id: String, props: [String: String], events: ExactPackageEvents) throws -> ExactPackageView {
        try NSExactPackageView(self, tag: tag, props: props, events: events)
    }

    public func destroy(_ done: @escaping () -> Void) {
        watcher?.cancel()
        waits.values.forEach { $0() }
        waits.removeAll()
        nsxDetach(client)
        client = 0
        done()
    }

    fileprivate final class NSExactPackageView: ExactPackageView {
        private let owner: HapticPatternPackage
        private let id: UInt64
        let view: ExactPackagePlatformView

        init(_ owner: HapticPatternPackage, tag: String, props: [String: String], events: ExactPackageEvents) throws {
            guard owner.client != 0 else { throw ExactPackageRefusal("NativeScript package is not running") }
            self.owner = owner
            id = owner.token()
            owner.events[id] = events
            var error: UnsafeMutablePointer<CChar>?
            guard let raw = nsxViewCreate(owner.client, id, tag, jsonText(props), &error) else {
                owner.events[id] = nil
                throw ExactPackageRefusal(taken(error))
            }
            view = Unmanaged<ExactPackagePlatformView>.fromOpaque(raw).takeUnretainedValue()
        }

        func setProps(_ props: [String: String]) throws {
            if owner.client != 0 { nsxViewSetProps(owner.client, id, jsonText(props)) }
        }

        func destroy() {
            if owner.client != 0 { nsxViewDestroy(owner.client, id) }
            owner.events[id] = nil
        }
    }
}
