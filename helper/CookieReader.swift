// Smart Video Downloader Cookies
//
// Reads one Chromium browser's cookies for a list of sites, after Touch ID,
// and writes them as a Netscape cookies file for yt-dlp.
//
// The Raycast extension launches this app with `open`, so macOS treats it as
// its own app: it alone needs Full Disk Access (to read the browser's folder)
// and the Keychain permission (for the browser's "Safe Storage" key). Raycast
// and yt-dlp need neither. Only rows for the requested sites are queried and
// decrypted; nothing else leaves the browser's database.
//
// Usage: open -W -n -g -a "Smart Video Downloader Cookies" --args \
//          --browser chrome --sites youtube.com,x.com \
//          --out /path/cookies.txt --status /path/status.json

import CommonCrypto
import Foundation
import LocalAuthentication
import Security
import SQLite3

let appName = "Smart Video Downloader Cookies"
let overallTimeout: TimeInterval = 110

struct Browser {
    let folder: String  // under ~/Library/Application Support
    let keychainName: String  // Keychain item is "<name> Safe Storage"
    let display: String
    let hasProfiles: Bool
}

let browsers: [String: Browser] = [
    "chrome": Browser(folder: "Google/Chrome", keychainName: "Chrome", display: "Chrome", hasProfiles: true),
    "brave": Browser(folder: "BraveSoftware/Brave-Browser", keychainName: "Brave", display: "Brave", hasProfiles: true),
    "chromium": Browser(folder: "Chromium", keychainName: "Chromium", display: "Chromium", hasProfiles: true),
    "edge": Browser(folder: "Microsoft Edge", keychainName: "Microsoft Edge", display: "Edge", hasProfiles: true),
    "opera": Browser(folder: "com.operasoftware.Opera", keychainName: "Opera", display: "Opera", hasProfiles: false),
    "vivaldi": Browser(folder: "Vivaldi", keychainName: "Vivaldi", display: "Vivaldi", hasProfiles: true),
    "whale": Browser(folder: "Naver/Whale", keychainName: "Whale", display: "Whale", hasProfiles: true),
]

// MARK: - Arguments and status

struct Options {
    var browser = ""
    var sites: [String] = []
    var out = ""
    var status = ""
    #if TEST_HOOKS
        // Test builds only: read a fake profile and skip Touch ID and Keychain.
        var testRoot: String?
        var testPassword: String?
    #endif
}

struct Status: Encodable {
    let ok: Bool
    let kind: String
    let message: String
    let count: Int
    let failed: Int
}

var statusPath = ""

func writePrivateFile(_ path: String, _ data: Data) -> Bool {
    FileManager.default.createFile(
        atPath: path, contents: data, attributes: [.posixPermissions: 0o600])
}

func finish(_ kind: String, _ message: String = "", count: Int = 0, failed: Int = 0) -> Never {
    let status = Status(ok: kind == "ok", kind: kind, message: message, count: count, failed: failed)
    if !statusPath.isEmpty, let data = try? JSONEncoder().encode(status) {
        _ = writePrivateFile(statusPath, data)
    }
    exit(kind == "ok" ? 0 : 1)
}

func parseOptions() -> Options {
    var o = Options()
    var args = CommandLine.arguments.dropFirst().makeIterator()
    while let flag = args.next() {
        guard let value = args.next() else { break }
        switch flag {
        case "--browser": o.browser = value.lowercased()
        case "--sites":
            o.sites = value.split(separator: ",")
                .map { $0.trimmingCharacters(in: .whitespaces).lowercased() }
                .filter { !$0.isEmpty }
        case "--out": o.out = value
        case "--status": o.status = value
        #if TEST_HOOKS
            case "--test-root": o.testRoot = value
            case "--test-password": o.testPassword = value
        #endif
        default: break
        }
    }
    return o
}

// MARK: - Finding the cookie database

enum FolderState { case readable, blocked, missing }

func folderState(_ path: String) -> FolderState {
    guard let dir = opendir(path) else {
        return (errno == EPERM || errno == EACCES) ? .blocked : .missing
    }
    closedir(dir)
    return .readable
}

/// Newest "Cookies" database in the browser folder or its profiles, as yt-dlp picks.
func newestCookieDatabase(root: String, hasProfiles: Bool) -> String? {
    let fm = FileManager.default
    var folders = [root]
    if hasProfiles, let entries = try? fm.contentsOfDirectory(atPath: root) {
        folders += entries.map { "\(root)/\($0)" }
    }
    var best: (path: String, date: Date)?
    for folder in folders {
        for candidate in ["\(folder)/Network/Cookies", "\(folder)/Cookies"] {
            guard let attrs = try? fm.attributesOfItem(atPath: candidate),
                attrs[.type] as? FileAttributeType == .typeRegular,
                let date = attrs[.modificationDate] as? Date
            else { continue }
            if best == nil || date > best!.date { best = (candidate, date) }
        }
    }
    return best?.path
}

// MARK: - Touch ID

func authenticate(reason: String) {
    let context = LAContext()
    var error: NSError?
    // Touch ID, falling back to the Mac password when Touch ID isn't available
    // (a closed lid, no enrolled finger).
    guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
        finish("auth-unavailable", error?.localizedDescription ?? "")
    }
    let done = DispatchSemaphore(value: 0)
    var allowed = false
    var failure: NSError?
    context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, err in
        allowed = ok
        failure = err as NSError?
        done.signal()
    }
    if done.wait(timeout: .now() + overallTimeout) == .timedOut {
        context.invalidate()
        finish("timeout", "Touch ID was not answered.")
    }
    if !allowed {
        let cancelled = [LAError.userCancel.rawValue, LAError.appCancel.rawValue, LAError.systemCancel.rawValue]
            .contains(failure?.code ?? 0)
        finish(cancelled ? "auth-cancelled" : "auth-failed", failure?.localizedDescription ?? "")
    }
}

// MARK: - Keychain and decryption

func safeStoragePassword(keychainName: String) -> Data {
    let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "\(keychainName) Safe Storage",
        kSecAttrAccount as String: keychainName,
        kSecReturnData as String: true,
        kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    switch status {
    case errSecSuccess:
        guard let data = result as? Data else { finish("keychain-denied", "Empty key.") }
        return data
    case errSecItemNotFound:
        finish("keychain-missing")
    default:
        let text = SecCopyErrorMessageString(status, nil) as String? ?? "OSStatus \(status)"
        finish("keychain-denied", text)
    }
}

/// Chrome on macOS: PBKDF2-SHA1(password, "saltysalt", 1003) → AES-128 key.
func deriveKey(password: Data) -> [UInt8] {
    var key = [UInt8](repeating: 0, count: 16)
    let salt = Array("saltysalt".utf8)
    let status = password.withUnsafeBytes { pw in
        CCKeyDerivationPBKDF(
            CCPBKDFAlgorithm(kCCPBKDF2),
            pw.baseAddress?.assumingMemoryBound(to: Int8.self), password.count,
            salt, salt.count,
            CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA1), 1003,
            &key, key.count)
    }
    if status != kCCSuccess { finish("error", "Key derivation failed.") }
    return key
}

/// "v10" + AES-128-CBC (IV of 16 spaces, PKCS#7). Databases from version 24
/// prefix the plaintext with SHA-256 of the host, which is dropped.
func decrypt(_ encrypted: [UInt8], key: [UInt8], hashPrefix: Bool) -> String? {
    guard encrypted.count > 3, Array(encrypted[0..<3]) == Array("v10".utf8) else {
        // Anything without the v10 prefix is stored as plaintext.
        return String(bytes: encrypted, encoding: .utf8)
    }
    let cipher = Array(encrypted[3...])
    let iv = [UInt8](repeating: 0x20, count: 16)
    var plain = [UInt8](repeating: 0, count: cipher.count + kCCBlockSizeAES128)
    var moved = 0
    let status = CCCrypt(
        CCOperation(kCCDecrypt), CCAlgorithm(kCCAlgorithmAES), CCOptions(kCCOptionPKCS7Padding),
        key, key.count, iv, cipher, cipher.count, &plain, plain.count, &moved)
    guard status == kCCSuccess else { return nil }
    var bytes = Array(plain[0..<moved])
    if hashPrefix {
        guard bytes.count >= 32 else { return nil }
        bytes.removeFirst(32)
    }
    return String(bytes: bytes, encoding: .utf8)
}

// MARK: - Reading rows

struct Row {
    let host: String
    let name: String
    let value: String
    let encrypted: [UInt8]
    let path: String
    let expiresUTC: Int64
    let secure: Bool
}

let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

func text(_ stmt: OpaquePointer?, _ col: Int32) -> String {
    guard let ptr = sqlite3_column_text(stmt, col) else { return "" }
    return String(cString: ptr)
}

func escapeLike(_ s: String) -> String {
    s.replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "%", with: "\\%")
        .replacingOccurrences(of: "_", with: "\\_")
}

/// Rows for the requested sites only: each site and its subdomains.
func readRows(database: String, sites: [String]) -> (rows: [Row], metaVersion: Int) {
    var db: OpaquePointer?
    guard sqlite3_open_v2(database, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else {
        finish("error", "Could not open the cookie database.")
    }
    defer { sqlite3_close(db) }

    var metaVersion = 0
    var stmt: OpaquePointer?
    if sqlite3_prepare_v2(db, "SELECT value FROM meta WHERE key = 'version'", -1, &stmt, nil) == SQLITE_OK,
        sqlite3_step(stmt) == SQLITE_ROW
    {
        metaVersion = Int(text(stmt, 0)) ?? 0
    }
    sqlite3_finalize(stmt)

    var columns = Set<String>()
    if sqlite3_prepare_v2(db, "PRAGMA table_info(cookies)", -1, &stmt, nil) == SQLITE_OK {
        while sqlite3_step(stmt) == SQLITE_ROW { columns.insert(text(stmt, 1)) }
    }
    sqlite3_finalize(stmt)
    let secureColumn = columns.contains("is_secure") ? "is_secure" : "secure"

    let sql = "SELECT host_key, name, value, encrypted_value, path, expires_utc, \(secureColumn) FROM cookies WHERE "
        + sites.map { _ in "(host_key = ? OR host_key = ? OR host_key LIKE ? ESCAPE '\\')" }
        .joined(separator: " OR ")
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
        finish("error", "Unexpected cookie database format.")
    }
    defer { sqlite3_finalize(stmt) }
    var index: Int32 = 1
    for site in sites {
        for value in [site, ".\(site)", "%.\(escapeLike(site))"] {
            sqlite3_bind_text(stmt, index, value, -1, SQLITE_TRANSIENT)
            index += 1
        }
    }

    var rows: [Row] = []
    while sqlite3_step(stmt) == SQLITE_ROW {
        var encrypted: [UInt8] = []
        if let blob = sqlite3_column_blob(stmt, 3) {
            let length = Int(sqlite3_column_bytes(stmt, 3))
            encrypted = Array(UnsafeBufferPointer(start: blob.assumingMemoryBound(to: UInt8.self), count: length))
        }
        rows.append(
            Row(
                host: text(stmt, 0), name: text(stmt, 1), value: text(stmt, 2), encrypted: encrypted,
                path: text(stmt, 4), expiresUTC: sqlite3_column_int64(stmt, 5),
                secure: sqlite3_column_int(stmt, 6) != 0))
    }
    return (rows, metaVersion)
}

// MARK: - Main

let options = parseOptions()
statusPath = options.status

guard !options.status.isEmpty, !options.out.isEmpty, !options.sites.isEmpty,
    let browser = browsers[options.browser]
else { finish("bad-args", "Needs --browser, --sites, --out and --status.") }

/// A site is a plain domain such as youtube.com: never "*" or a pattern. The
/// reader is for the few sites one download needs, not for whole profiles.
func isPlainDomain(_ site: String) -> Bool {
    let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyz0123456789.-")
    return site.contains(".") && !site.hasPrefix(".") && !site.hasSuffix(".")
        && site.unicodeScalars.allSatisfy { allowed.contains($0) }
}
guard options.sites.count <= 4, options.sites.allSatisfy(isPlainDomain) else {
    finish("bad-args", "--sites takes up to 4 domains, such as youtube.com.")
}

// Never hang: give up before the extension's own timeout.
DispatchQueue.global().asyncAfter(deadline: .now() + overallTimeout + 5) {
    finish("timeout", "The cookie reader took too long.")
}

var supportRoot = NSHomeDirectory() + "/Library/Application Support"
#if TEST_HOOKS
    if let root = options.testRoot { supportRoot = root }
#endif
let root = "\(supportRoot)/\(browser.folder)"

// 1. Check access before asking for Touch ID.
switch folderState(root) {
case .blocked: finish("blocked")
case .missing: finish("not-installed")
case .readable: break
}
guard let database = newestCookieDatabase(root: root, hasProfiles: browser.hasProfiles) else {
    finish("no-database")
}

// 2. Touch ID, naming what will be read.
let siteList: String = {
    if options.sites.count <= 2 { return options.sites.joined(separator: " and ") }
    return "\(options.sites[0]), \(options.sites[1]) and \(options.sites.count - 2) more sites"
}()
var skipAuth = false
#if TEST_HOOKS
    skipAuth = options.testPassword != nil
#endif
if !skipAuth { authenticate(reason: "read your \(browser.display) cookies for \(siteList)") }

// 3. Copy the database (the browser keeps it open) and read only the sites' rows.
let tempDir = NSTemporaryDirectory() + "svd-cookies-\(UUID().uuidString)"
do {
    try FileManager.default.createDirectory(
        atPath: tempDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try FileManager.default.copyItem(atPath: database, toPath: "\(tempDir)/Cookies")
} catch {
    try? FileManager.default.removeItem(atPath: tempDir)
    finish("error", "Could not copy the cookie database: \(error.localizedDescription)")
}
let (rows, metaVersion) = readRows(database: "\(tempDir)/Cookies", sites: options.sites)
try? FileManager.default.removeItem(atPath: tempDir)
if rows.isEmpty { finish("no-cookies") }

// 4. Keychain key, only if a row is encrypted.
var key: [UInt8] = []
if rows.contains(where: { $0.value.isEmpty && !$0.encrypted.isEmpty }) {
    var password: Data
    #if TEST_HOOKS
        if let test = options.testPassword {
            password = Data(test.utf8)
        } else {
            password = safeStoragePassword(keychainName: browser.keychainName)
        }
    #else
        password = safeStoragePassword(keychainName: browser.keychainName)
    #endif
    key = deriveKey(password: password)
    password.resetBytes(in: 0..<password.count)
}

// 5. Decrypt and write the Netscape cookies file.
var lines = ["# Netscape HTTP Cookie File", "# Written by \(appName). Do not edit.", ""]
var written = 0
var failed = 0
var encryptedCount = 0
var encryptedFailed = 0
for row in rows {
    let value: String?
    if !row.value.isEmpty || row.encrypted.isEmpty {
        value = row.value
    } else {
        encryptedCount += 1
        value = decrypt(row.encrypted, key: key, hashPrefix: metaVersion >= 24)
        if value == nil { encryptedFailed += 1 }
    }
    guard let value, !row.name.contains("\t"), !value.contains("\t"), !value.contains("\n") else {
        failed += 1
        continue
    }
    // Chrome stores microseconds since 1601; Netscape files use Unix seconds (0 = session).
    let expires = row.expiresUTC == 0 ? 0 : max(0, row.expiresUTC / 1_000_000 - 11_644_473_600)
    lines.append(
        [
            row.host, row.host.hasPrefix(".") ? "TRUE" : "FALSE", row.path.isEmpty ? "/" : row.path,
            row.secure ? "TRUE" : "FALSE", String(expires), row.name, value,
        ].joined(separator: "\t"))
    written += 1
}
for i in key.indices { key[i] = 0 }

// A wrong key fails every encrypted cookie; a file of only the plain ones is useless.
if written == 0 || (encryptedCount > 0 && encryptedFailed == encryptedCount) {
    finish("decrypt-failed", "None of the \(encryptedCount) encrypted cookies could be decrypted.", failed: failed)
}
guard writePrivateFile(options.out, Data((lines.joined(separator: "\n") + "\n").utf8)) else {
    finish("error", "Could not write the cookies file.")
}
finish("ok", count: written, failed: failed)
