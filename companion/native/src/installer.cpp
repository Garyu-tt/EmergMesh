// SPDX-License-Identifier: GPL-2.0-only
// Per-user native bootstrapper. No elevation, shell-script cleanup or framework.
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <aclapi.h>
#include <bcrypt.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <shellapi.h>

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdlib>
#include <cwchar>
#include <cstring>
#include <exception>
#include <limits>
#include <map>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace {
constexpr wchar_t product[] = L"EmergMesh Companion";
constexpr wchar_t application_file[] = L"EmergMeshCompanion.exe";
constexpr wchar_t uninstaller_file[] = L"Uninstall.exe";
constexpr wchar_t receipt_file[] = L".emergmesh-install-v1";
constexpr int setup_dialog = 1000, license_dialog = 1010;
constexpr int path_control = 1001, menu_control = 1002, desktop_control = 1003, license_button = 1004;
constexpr int license_text = 1011;
constexpr std::size_t maximum_file = 256u * 1024u * 1024u;
constexpr std::array<const wchar_t*, 6> payload_names{
    application_file, uninstaller_file, L"LICENSE.txt", L"NOTICE.md", L"Exoboot-artwork-LICENSES.md", L"LLVM-MinGW-runtime.txt"
};

struct Error { std::wstring message; DWORD code{}; };
[[noreturn]] void fail(const std::wstring& message, DWORD code = 0) { throw Error{message, code}; }
void check(bool value, const std::wstring& message) { if (!value) fail(message, GetLastError()); }

class Handle final {
public:
    Handle() = default;
    explicit Handle(HANDLE value) : value_(value) {}
    ~Handle() { reset(); }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    Handle(Handle&& other) noexcept : value_(std::exchange(other.value_, INVALID_HANDLE_VALUE)) {}
    Handle& operator=(Handle&& other) noexcept { if (this != &other) { reset(); value_ = std::exchange(other.value_, INVALID_HANDLE_VALUE); } return *this; }
    HANDLE get() const noexcept { return value_; }
    bool valid() const noexcept { return value_ && value_ != INVALID_HANDLE_VALUE; }
    void reset() noexcept { if (valid()) CloseHandle(value_); value_ = INVALID_HANDLE_VALUE; }
private:
    HANDLE value_{INVALID_HANDLE_VALUE};
};

std::string utf8(std::wstring_view value) {
    if (value.empty()) return {};
    const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
    if (!size) fail(L"Invalid Unicode path.");
    std::string result(static_cast<std::size_t>(size), '\0');
    check(WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()), result.data(), size, nullptr, nullptr) == size, L"Cannot encode path.");
    return result;
}
std::wstring wide(std::string_view value) {
    if (value.empty()) return {};
    const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()), nullptr, 0);
    if (!size) fail(L"Invalid installer receipt encoding.");
    std::wstring result(static_cast<std::size_t>(size), L'\0');
    check(MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()), result.data(), size) == size, L"Cannot decode path.");
    return result;
}
bool equal_path(std::wstring_view a, std::wstring_view b) noexcept {
    return a.size() == b.size() && CompareStringOrdinal(a.data(), static_cast<int>(a.size()), b.data(), static_cast<int>(b.size()), TRUE) == CSTR_EQUAL;
}
std::wstring parent_path(const std::wstring& path) { return path.substr(0, path.find_last_of(L'\\')); }
std::wstring filename(const std::wstring& path) { return path.substr(path.find_last_of(L'\\') + 1); }
std::wstring join(const std::wstring& path, const std::wstring& file) { return path + L"\\" + file; }

std::wstring normal_path(std::wstring value) {
    std::replace(value.begin(), value.end(), L'/', L'\\');
    if (value.size() < 3 || !((value[0] >= L'A' && value[0] <= L'Z') || (value[0] >= L'a' && value[0] <= L'z')) || value[1] != L':' || value[2] != L'\\')
        fail(L"Choose an absolute path on a local Windows drive. Relative, UNC and device paths are not accepted.");
    for (std::size_t i = 2; i < value.size(); ++i)
        if (value[i] < 32 || std::wstring_view(L"<>:\"|?*").find(value[i]) != std::wstring_view::npos) fail(L"The installation path contains an invalid character.");
    std::array<wchar_t, 32768> full{};
    const DWORD count = GetFullPathNameW(value.c_str(), static_cast<DWORD>(full.size()), full.data(), nullptr);
    if (!count || count >= full.size()) fail(L"The installation path is too long.", GetLastError());
    value.assign(full.data(), count);
    while (value.size() > 3 && value.back() == L'\\') value.pop_back();
    if (value.size() <= 3 || value.size() > 220) fail(L"Choose a folder below a local drive, with a path no longer than 220 characters.");
    for (std::size_t start = 3; start < value.size();) {
        const auto end = value.find(L'\\', start);
        const auto part = value.substr(start, end == std::wstring::npos ? std::wstring::npos : end - start);
        if (part.empty() || part.back() == L'.' || part.back() == L' ') fail(L"Path components cannot end with a space or dot.");
        if (end == std::wstring::npos) break;
        start = end + 1;
    }
    return value;
}
std::wstring own_executable() {
    std::array<wchar_t, 32768> buffer{};
    const DWORD size = GetModuleFileNameW(nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
    if (!size || size >= buffer.size()) fail(L"Cannot determine the setup executable path.", GetLastError());
    return normal_path(std::wstring(buffer.data(), size));
}
std::wstring known_folder(REFKNOWNFOLDERID id) {
    PWSTR path{};
    const HRESULT result = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, nullptr, &path);
    if (FAILED(result)) fail(L"Cannot locate a current-user Windows folder.", static_cast<DWORD>(result));
    std::wstring value(path); CoTaskMemFree(path);
    return normal_path(value);
}
std::wstring unique_id() {
    GUID value{};
    if (FAILED(CoCreateGuid(&value))) fail(L"Cannot generate an installation identifier.");
    std::array<wchar_t, 40> text{};
    StringFromGUID2(value, text.data(), static_cast<int>(text.size()));
    std::wstring result(text.data());
    result.erase(std::remove(result.begin(), result.end(), L'{'), result.end());
    result.erase(std::remove(result.begin(), result.end(), L'}'), result.end());
    return result;
}
DWORD attributes(const std::wstring& path) {
    const DWORD result = GetFileAttributesW(path.c_str());
    if (result == INVALID_FILE_ATTRIBUTES && GetLastError() != ERROR_FILE_NOT_FOUND && GetLastError() != ERROR_PATH_NOT_FOUND)
        fail(L"Cannot inspect " + path, GetLastError());
    return result;
}
bool exists(const std::wstring& path) { return attributes(path) != INVALID_FILE_ATTRIBUTES; }
void regular_file(const std::wstring& path) {
    const DWORD flags = attributes(path);
    if (flags == INVALID_FILE_ATTRIBUTES || (flags & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))) fail(L"Expected an ordinary owned file: " + path);
}

std::vector<std::uint8_t> read_file(const std::wstring& path, std::size_t limit = maximum_file) {
    regular_file(path);
    Handle file(CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_SEQUENTIAL_SCAN, nullptr));
    check(file.valid(), L"Cannot read " + path);
    BY_HANDLE_FILE_INFORMATION info{};
    check(GetFileInformationByHandle(file.get(), &info) != FALSE, L"Cannot inspect file identity.");
    if (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) fail(L"Reparse files are not allowed.");
    LARGE_INTEGER size{};
    check(GetFileSizeEx(file.get(), &size) != FALSE, L"Cannot measure file.");
    if (size.QuadPart < 0 || static_cast<unsigned long long>(size.QuadPart) > limit) fail(L"An installation file exceeds the supported size.");
    std::vector<std::uint8_t> bytes(static_cast<std::size_t>(size.QuadPart));
    std::size_t offset{};
    while (offset < bytes.size()) {
        DWORD got{};
        const DWORD wanted = static_cast<DWORD>(std::min<std::size_t>(bytes.size() - offset, 1024u * 1024u));
        check(ReadFile(file.get(), bytes.data() + offset, wanted, &got, nullptr) != FALSE && got != 0, L"Cannot read the complete installation file.");
        offset += got;
    }
    return bytes;
}
std::vector<std::uint8_t> resource_bytes(unsigned id, bool required = true) {
    const HRSRC resource = FindResourceW(nullptr, MAKEINTRESOURCEW(id), RT_RCDATA);
    if (!resource) { if (!required) return {}; fail(L"An embedded installer resource is missing."); }
    const DWORD size = SizeofResource(nullptr, resource);
    const auto* data = static_cast<const std::uint8_t*>(LockResource(LoadResource(nullptr, resource)));
    if (!data || !size || size > maximum_file) fail(L"An embedded installer resource is invalid.");
    return {data, data + size};
}
std::string digest(std::span<const std::uint8_t> bytes) {
    BCRYPT_ALG_HANDLE algorithm{};
    if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0) fail(L"Cannot initialize SHA-256.");
    struct Algorithm { BCRYPT_ALG_HANDLE value; ~Algorithm() { BCryptCloseAlgorithmProvider(value, 0); } } alg{algorithm};
    DWORD object_length{}, received{};
    if (BCryptGetProperty(algorithm, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&object_length), sizeof(object_length), &received, 0) < 0) fail(L"Cannot initialize SHA-256 storage.");
    std::vector<UCHAR> object(object_length);
    BCRYPT_HASH_HANDLE hash{};
    if (BCryptCreateHash(algorithm, &hash, object.data(), object_length, nullptr, 0, 0) < 0) fail(L"Cannot initialize SHA-256 state.");
    struct Hash { BCRYPT_HASH_HANDLE value; ~Hash() { BCryptDestroyHash(value); } } scoped{hash};
    if (BCryptHashData(hash, const_cast<PUCHAR>(bytes.data()), static_cast<ULONG>(bytes.size()), 0) < 0) fail(L"Cannot hash the installation file.");
    std::array<UCHAR, 32> result{};
    if (BCryptFinishHash(hash, result.data(), static_cast<ULONG>(result.size()), 0) < 0) fail(L"Cannot finish SHA-256.");
    constexpr char digits[] = "0123456789abcdef";
    std::string text; text.reserve(64);
    for (const auto value : result) { text += digits[value >> 4]; text += digits[value & 15]; }
    return text;
}
std::string file_digest(const std::wstring& path) { return digest(read_file(path)); }
std::vector<std::uint8_t> bytes_of(std::string_view text) { return {text.begin(), text.end()}; }
bool valid_instance(std::wstring_view value) {
    return !value.empty() && value.size() <= 40 && std::all_of(value.begin(), value.end(), [](wchar_t c) {
        return (c >= L'a' && c <= L'z') || (c >= L'0' && c <= L'9') || c == L'-';
    });
}
bool valid_hash(std::string_view value) {
    return value.size() == 64 && std::all_of(value.begin(), value.end(), [](char c) { return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'); });
}
void validate_application(std::span<const std::uint8_t> bytes) {
    if (bytes.size() < 64 || bytes[0] != 'M' || bytes[1] != 'Z') fail(L"The embedded application is not a Windows executable.");
    const std::uint32_t pe = static_cast<std::uint32_t>(bytes[60]) | (static_cast<std::uint32_t>(bytes[61]) << 8) |
        (static_cast<std::uint32_t>(bytes[62]) << 16) | (static_cast<std::uint32_t>(bytes[63]) << 24);
    if (pe > bytes.size() - 26 || bytes[pe] != 'P' || bytes[pe + 1] != 'E' || bytes[pe + 2] || bytes[pe + 3] ||
        bytes[pe + 4] != 0x64 || bytes[pe + 5] != 0x86 || bytes[pe + 24] != 0x0b || bytes[pe + 25] != 0x02)
        fail(L"The embedded application is not the expected Windows x64 PE32+ executable.");
}

// Directory handles prevent rename/delete of the inspected path components
// while install files are being staged. Reparse components are never followed.
class PathGuard final {
public:
    explicit PathGuard(const std::wstring& path, bool create) {
        for (std::size_t end = 3;;) {
            const std::wstring part = path.substr(0, end);
            DWORD flags = attributes(part);
            if (flags == INVALID_FILE_ATTRIBUTES) {
                if (!create) fail(L"The installation directory does not exist.");
                check(CreateDirectoryW(part.c_str(), nullptr) != FALSE, L"Cannot create " + part);
                flags = attributes(part);
            }
            if (!(flags & FILE_ATTRIBUTE_DIRECTORY) || (flags & FILE_ATTRIBUTE_REPARSE_POINT)) fail(L"Installation paths must not contain links, junctions or reparse points: " + part);
            Handle handle(CreateFileW(part.c_str(), FILE_READ_ATTRIBUTES | READ_CONTROL, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                                      OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
            check(handle.valid(), L"Cannot protect the installation directory.");
            BY_HANDLE_FILE_INFORMATION info{};
            check(GetFileInformationByHandle(handle.get(), &info) != FALSE, L"Cannot inspect the installation directory.");
            if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) fail(L"A directory became a reparse point.");
            handles_.push_back(std::move(handle));
            if (end >= path.size()) break;
            const auto next = path.find(L'\\', end + (end == 3 ? 0 : 1));
            end = next == std::wstring::npos ? path.size() : next;
        }
        // An existing directory must belong to this user (or the owner of the
        // current token). Merely being able to write another user's folder
        // does not establish installer ownership.
        PSID owner{}; PSECURITY_DESCRIPTOR descriptor{};
        const DWORD security = GetSecurityInfo(handles_.back().get(), SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION, &owner, nullptr, nullptr, nullptr, &descriptor);
        if (security != ERROR_SUCCESS) fail(L"Cannot verify directory ownership.", security);
        struct Local { PSECURITY_DESCRIPTOR value; ~Local() { LocalFree(value); } } local{descriptor};
        Handle token;
        HANDLE raw{};
        check(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw) != FALSE, L"Cannot inspect the current user."); token = Handle(raw);
        const auto info = [&](TOKEN_INFORMATION_CLASS kind) {
            DWORD size{}; GetTokenInformation(token.get(), kind, nullptr, 0, &size);
            std::vector<std::uint8_t> data(size);
            check(GetTokenInformation(token.get(), kind, data.data(), size, &size) != FALSE, L"Cannot inspect the current user identity.");
            return data;
        };
        const auto user = info(TokenUser), token_owner = info(TokenOwner);
        if (!owner || (!EqualSid(owner, reinterpret_cast<const TOKEN_USER*>(user.data())->User.Sid) &&
                       !EqualSid(owner, reinterpret_cast<const TOKEN_OWNER*>(token_owner.data())->Owner)))
            fail(L"The target directory belongs to another Windows user.");
    }
    void release() noexcept { handles_.clear(); }
private:
    std::vector<Handle> handles_;
};

bool empty_directory(const std::wstring& directory) {
    WIN32_FIND_DATAW entry{};
    HANDLE find = FindFirstFileW(join(directory, L"*").c_str(), &entry);
    if (find == INVALID_HANDLE_VALUE) { if (GetLastError() == ERROR_FILE_NOT_FOUND) return true; fail(L"Cannot enumerate the target directory.", GetLastError()); }
    bool empty = true;
    do { if (std::wstring_view(entry.cFileName) != L"." && std::wstring_view(entry.cFileName) != L"..") { empty = false; break; } } while (FindNextFileW(find, &entry));
    FindClose(find);
    return empty;
}

struct Receipt {
    std::wstring instance, directory, installation_id;
    std::map<std::wstring, std::string> files;
    std::string source_hash;
    bool start_menu{true}, desktop{};
};
Receipt load_receipt(const std::wstring& directory) {
    const auto bytes = read_file(join(directory, receipt_file), 16384);
    const std::string content(bytes.begin(), bytes.end());
    if (!content.starts_with("EmergMeshInstaller/1\n") || content.find('\0') != std::string::npos) fail(L"This directory has no valid EmergMesh installation receipt.");
    std::map<std::string, std::string> values;
    std::size_t offset = content.find('\n') + 1;
    while (offset < content.size()) {
        const auto end = content.find('\n', offset);
        if (end == std::string::npos) fail(L"Incomplete installation receipt.");
        const auto line = content.substr(offset, end - offset);
        const auto separator = line.find('=');
        if (separator == std::string::npos || !values.emplace(line.substr(0, separator), line.substr(separator + 1)).second) fail(L"Invalid installation receipt.");
        offset = end + 1;
    }
    Receipt receipt;
    receipt.instance = wide(values["instance"]);
    receipt.directory = normal_path(wide(values["directory"]));
    receipt.installation_id = wide(values["installation-id"]);
    if (!valid_instance(receipt.instance) || !equal_path(receipt.directory, directory) || receipt.installation_id.size() != 36) fail(L"The installation receipt belongs to a different directory.");
    for (wchar_t c : receipt.installation_id) if (!((c >= L'0' && c <= L'9') || (c >= L'A' && c <= L'F') || (c >= L'a' && c <= L'f') || c == L'-')) fail(L"Invalid installation identity.");
    if ((values["start-menu"] != "0" && values["start-menu"] != "1") || (values["desktop"] != "0" && values["desktop"] != "1")) fail(L"Invalid shortcut receipt.");
    receipt.start_menu = values["start-menu"] == "1"; receipt.desktop = values["desktop"] == "1";
    for (const auto* name : payload_names) {
        const auto found = values.find("file:" + utf8(name));
        if (found != values.end()) {
            if (!valid_hash(found->second)) fail(L"Invalid installed-file digest.");
            receipt.files.emplace(name, found->second);
        }
    }
    if (!receipt.files.contains(application_file) || !receipt.files.contains(uninstaller_file) || !receipt.files.contains(L"LICENSE.txt")) fail(L"The ownership receipt is incomplete.");
    if (values.size() != 5 + receipt.files.size()) fail(L"The installation receipt contains unsupported fields.");
    receipt.source_hash = digest(bytes);
    return receipt;
}
std::vector<std::uint8_t> encode_receipt(const Receipt& receipt) {
    std::string text = "EmergMeshInstaller/1\ninstance=" + utf8(receipt.instance) + "\ndirectory=" + utf8(receipt.directory) +
        "\ninstallation-id=" + utf8(receipt.installation_id) + "\nstart-menu=" + (receipt.start_menu ? "1" : "0") + "\ndesktop=" + (receipt.desktop ? "1" : "0") + "\n";
    for (const auto& [name, hash] : receipt.files) text += "file:" + utf8(name) + "=" + hash + "\n";
    return bytes_of(text);
}

std::wstring quote_argument(std::wstring_view value) {
    std::wstring result(1, L'\"'); std::size_t slashes{};
    for (wchar_t c : value) {
        if (c == L'\\') { ++slashes; continue; }
        if (c == L'\"') { result.append(slashes * 2 + 1, L'\\'); result += c; }
        else { result.append(slashes, L'\\'); result += c; }
        slashes = 0;
    }
    result.append(slashes * 2, L'\\'); result += L'\"'; return result;
}
std::wstring registry_path(const std::wstring& instance) {
    return L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\EmergMeshCompanion" + (instance == L"main" ? L"" : L"." + instance);
}
std::wstring display_name(const std::wstring& instance) {
    return std::wstring(product) + (instance == L"main" ? L"" : L" (" + instance + L")");
}
class Key final {
public:
    HKEY value{};
    ~Key() { if (value) RegCloseKey(value); }
    Key(const Key&) = delete; Key& operator=(const Key&) = delete;
    Key() = default;
};
std::wstring registry_string(HKEY key, const wchar_t* name) {
    DWORD type{}, size{};
    const LONG read = RegQueryValueExW(key, name, nullptr, &type, nullptr, &size);
    if (read == ERROR_FILE_NOT_FOUND) return {};
    if (read != ERROR_SUCCESS || type != REG_SZ || size < sizeof(wchar_t) || size > 65536 || size % sizeof(wchar_t)) fail(L"The existing application registration is invalid.");
    std::vector<wchar_t> text(size / sizeof(wchar_t));
    if (RegQueryValueExW(key, name, nullptr, &type, reinterpret_cast<LPBYTE>(text.data()), &size) != ERROR_SUCCESS || text.back() != 0) fail(L"Cannot read existing application registration.");
    if (std::find(text.begin(), text.end() - 1, L'\0') != text.end() - 1) fail(L"Malformed application registration.");
    return {text.data(), text.size() - 1};
}
bool registry_owned(const Receipt& receipt, bool reject_foreign) {
    Key key;
    const LONG result = RegOpenKeyExW(HKEY_CURRENT_USER, registry_path(receipt.instance).c_str(), 0, KEY_QUERY_VALUE, &key.value);
    if (result == ERROR_FILE_NOT_FOUND) return false;
    if (result != ERROR_SUCCESS) fail(L"Cannot inspect the per-user application registration.", result);
    const bool owned = equal_path(registry_string(key.value, L"InstallLocation"), receipt.directory) && registry_string(key.value, L"EmergMeshInstallId") == receipt.installation_id;
    if (!owned && reject_foreign) fail(L"This instance name is registered to another installation. Choose a separate --instance for QA.");
    return owned;
}
struct RegistryValue { const wchar_t* name{}; DWORD type{}; std::vector<BYTE> bytes; bool present{}; };
struct RegistrySnapshot { bool existed{}; std::vector<RegistryValue> values; };
RegistrySnapshot snapshot_registration(const Receipt& receipt) {
    RegistrySnapshot snapshot;
    Key key;
    const LONG opened = RegOpenKeyExW(HKEY_CURRENT_USER, registry_path(receipt.instance).c_str(), 0, KEY_QUERY_VALUE, &key.value);
    if (opened == ERROR_FILE_NOT_FOUND) return snapshot;
    if (opened != ERROR_SUCCESS) fail(L"Cannot snapshot the existing application registration.", opened);
    registry_owned(receipt, true);
    snapshot.existed = true;
    for (const wchar_t* name : {L"DisplayName", L"DisplayVersion", L"Publisher", L"InstallLocation", L"EmergMeshInstallId", L"DisplayIcon",
                                L"UninstallString", L"QuietUninstallString", L"NoModify", L"NoRepair", L"SystemComponent"}) {
        RegistryValue value; value.name = name;
        DWORD size{};
        LONG result = RegQueryValueExW(key.value, name, nullptr, &value.type, nullptr, &size);
        if (result != ERROR_FILE_NOT_FOUND) {
            if (result != ERROR_SUCCESS || size > 65536) fail(L"Cannot preserve the existing application registration.", result);
            value.bytes.resize(size);
            result = RegQueryValueExW(key.value, name, nullptr, &value.type, value.bytes.data(), &size);
            if (result != ERROR_SUCCESS) fail(L"Cannot preserve the existing application registration.", result);
            value.bytes.resize(size); value.present = true;
        }
        snapshot.values.push_back(std::move(value));
    }
    return snapshot;
}
void restore_registration(const Receipt& receipt, const RegistrySnapshot& snapshot) {
    if (!snapshot.existed) {
        if (registry_owned(receipt, false)) {
            const LONG result = RegDeleteTreeW(HKEY_CURRENT_USER, registry_path(receipt.instance).c_str());
            if (result != ERROR_SUCCESS && result != ERROR_FILE_NOT_FOUND) fail(L"Cannot restore the prior application registration.", result);
        }
        return;
    }
    registry_owned(receipt, true);
    Key key;
    const LONG created = RegCreateKeyExW(HKEY_CURRENT_USER, registry_path(receipt.instance).c_str(), 0, nullptr, 0, KEY_SET_VALUE, nullptr, &key.value, nullptr);
    if (created != ERROR_SUCCESS) fail(L"Cannot restore the prior application registration.", created);
    for (const auto& value : snapshot.values) {
        const LONG result = value.present ? RegSetValueExW(key.value, value.name, 0, value.type, value.bytes.data(), static_cast<DWORD>(value.bytes.size()))
                                          : RegDeleteValueW(key.value, value.name);
        if (result != ERROR_SUCCESS && !(result == ERROR_FILE_NOT_FOUND && !value.present)) fail(L"Cannot restore a registration value.", result);
    }
}
void register_application(const Receipt& receipt) {
    registry_owned(receipt, true);
    Key key;
    DWORD disposition{};
    const LONG created = RegCreateKeyExW(HKEY_CURRENT_USER, registry_path(receipt.instance).c_str(), 0, nullptr, 0, KEY_SET_VALUE | KEY_QUERY_VALUE, nullptr, &key.value, &disposition);
    if (created != ERROR_SUCCESS) fail(L"Cannot register the application for this Windows user.", created);
    if (disposition == REG_OPENED_EXISTING_KEY &&
        (!equal_path(registry_string(key.value, L"InstallLocation"), receipt.directory) || registry_string(key.value, L"EmergMeshInstallId") != receipt.installation_id))
        fail(L"A foreign registration appeared while setup was preparing this instance.");
    const auto put = [&](const wchar_t* name, const std::wstring& value) {
        const LONG status = RegSetValueExW(key.value, name, 0, REG_SZ, reinterpret_cast<const BYTE*>(value.c_str()), static_cast<DWORD>((value.size() + 1) * sizeof(wchar_t)));
        if (status != ERROR_SUCCESS) fail(L"Cannot write the application registration.", status);
    };
    const auto number = [&](const wchar_t* name, DWORD value) {
        const LONG status = RegSetValueExW(key.value, name, 0, REG_DWORD, reinterpret_cast<const BYTE*>(&value), sizeof(value));
        if (status != ERROR_SUCCESS) fail(L"Cannot write the application registration.", status);
    };
    const auto command = quote_argument(join(receipt.directory, uninstaller_file)) + L" --uninstall --install-dir " + quote_argument(receipt.directory) + L" --instance " + quote_argument(receipt.instance);
    try {
        // Establish ownership before optional display metadata. On a new-key
        // failure remove precisely the key created by this call, so a partial
        // DisplayName cannot become a foreign-looking orphan on the next run.
        put(L"InstallLocation", receipt.directory); put(L"EmergMeshInstallId", receipt.installation_id);
        put(L"DisplayName", display_name(receipt.instance)); put(L"DisplayVersion", L"0.5.0"); put(L"Publisher", L"EmergMesh");
        put(L"DisplayIcon", quote_argument(join(receipt.directory, application_file)) + L",0");
        put(L"UninstallString", command); put(L"QuietUninstallString", command + L" --silent");
        number(L"NoModify", 1); number(L"NoRepair", 1); number(L"SystemComponent", 0);
    } catch (...) {
        if (disposition == REG_CREATED_NEW_KEY) {
            RegCloseKey(key.value); key.value = nullptr;
            const LONG removed = RegDeleteTreeW(HKEY_CURRENT_USER, registry_path(receipt.instance).c_str());
            if (removed != ERROR_SUCCESS && removed != ERROR_FILE_NOT_FOUND) fail(L"Registration failed and its new partial key could not be removed. Retry setup after correcting the registry error.", removed);
        }
        throw;
    }
}
void unregister_application(const Receipt& receipt) {
    if (!registry_owned(receipt, false)) return;
    const LONG result = RegDeleteTreeW(HKEY_CURRENT_USER, registry_path(receipt.instance).c_str());
    if (result != ERROR_SUCCESS && result != ERROR_FILE_NOT_FOUND) fail(L"Cannot remove the per-user application registration.", result);
}

template<class T> struct Com { T* value{}; ~Com() { if (value) value->Release(); } };
std::wstring shortcut_path(const Receipt& receipt, bool desktop) {
    return join(known_folder(desktop ? FOLDERID_Desktop : FOLDERID_Programs), display_name(receipt.instance) + L".lnk");
}
bool shortcut_owned(const std::wstring& path, const Receipt& receipt) {
    if (!exists(path)) return false;
    regular_file(path);
    Com<IShellLinkW> link;
    if (FAILED(CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_IShellLinkW, reinterpret_cast<void**>(&link.value)))) fail(L"Cannot inspect a Windows shortcut.");
    Com<IPersistFile> persist;
    if (FAILED(link.value->QueryInterface(IID_IPersistFile, reinterpret_cast<void**>(&persist.value)))) fail(L"Cannot inspect a Windows shortcut.");
    if (FAILED(persist.value->Load(path.c_str(), STGM_READ))) return false;
    std::array<wchar_t, 32768> destination{};
    if (FAILED(link.value->GetPath(destination.data(), static_cast<int>(destination.size()), nullptr, SLGP_RAWPATH))) return false;
    return equal_path(destination.data(), join(receipt.directory, application_file));
}
void preflight_shortcut(const Receipt& receipt, bool desktop) {
    const auto path = shortcut_path(receipt, desktop);
    PathGuard guard(parent_path(path), false);
    if (exists(path) && !shortcut_owned(path, receipt)) fail(L"A shortcut with this name belongs to another application: " + path);
}
void create_shortcut(const Receipt& receipt, bool desktop) {
    const auto path = shortcut_path(receipt, desktop);
    PathGuard guard(parent_path(path), false);
    if (exists(path) && !shortcut_owned(path, receipt)) fail(L"Refusing to overwrite an unrelated Windows shortcut.");
    Com<IShellLinkW> link;
    if (FAILED(CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_IShellLinkW, reinterpret_cast<void**>(&link.value)))) fail(L"Cannot create a Windows shortcut.");
    check(SUCCEEDED(link.value->SetPath(join(receipt.directory, application_file).c_str())), L"Cannot set shortcut target.");
    check(SUCCEEDED(link.value->SetWorkingDirectory(receipt.directory.c_str())), L"Cannot set shortcut directory.");
    check(SUCCEEDED(link.value->SetDescription(display_name(receipt.instance).c_str())), L"Cannot set shortcut description.");
    check(SUCCEEDED(link.value->SetIconLocation(join(receipt.directory, application_file).c_str(), 0)), L"Cannot set shortcut icon.");
    Com<IPersistFile> persist;
    if (FAILED(link.value->QueryInterface(IID_IPersistFile, reinterpret_cast<void**>(&persist.value)))) fail(L"Cannot save a Windows shortcut.");
    const auto temporary = path + L".emergmesh-" + unique_id();
    check(SUCCEEDED(persist.value->Save(temporary.c_str(), TRUE)), L"Cannot save the Windows shortcut.");
    if (!MoveFileExW(temporary.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        const DWORD error = GetLastError(); DeleteFileW(temporary.c_str()); fail(L"Cannot publish the Windows shortcut.", error);
    }
}
void remove_shortcut(const Receipt& receipt, bool desktop) {
    const auto path = shortcut_path(receipt, desktop);
    PathGuard guard(parent_path(path), false);
    if (shortcut_owned(path, receipt)) check(DeleteFileW(path.c_str()) != FALSE, L"Cannot remove the application shortcut.");
}

struct Options {
    bool silent{}, uninstall{}, start_menu{true}, desktop{}, help{};
    bool path_explicit{}, instance_explicit{}, cleanup_helper{}, notify{};
    std::wstring directory, instance{L"main"};
    std::uintptr_t parent_handle{};
};
Options arguments() {
    int count{}; LPWSTR* raw = CommandLineToArgvW(GetCommandLineW(), &count);
    if (!raw) fail(L"Cannot parse the setup arguments.");
    struct Args { LPWSTR* value; ~Args() { LocalFree(value); } } args{raw};
    Options result;
    for (int i = 1; i < count; ++i) {
        const std::wstring_view item(raw[i]);
        const auto next = [&]() -> std::wstring { if (++i >= count) fail(L"An installer option requires a value."); return raw[i]; };
        if (item == L"--silent") result.silent = true;
        else if (item == L"--uninstall") result.uninstall = true;
        else if (item == L"--install") result.uninstall = false;
        else if (item == L"--desktop-shortcut") result.desktop = true;
        else if (item == L"--no-start-menu") result.start_menu = false;
        else if (item == L"--install-dir") { if (result.path_explicit) fail(L"Specify --install-dir only once."); result.directory = normal_path(next()); result.path_explicit = true; }
        else if (item == L"--instance") { if (result.instance_explicit) fail(L"Specify --instance only once."); result.instance = next(); result.instance_explicit = true; }
        else if (item == L"--help" || item == L"-h") result.help = true;
        else if (item == L"--cleanup-helper") result.cleanup_helper = true;
        else if (item == L"--notify") result.notify = true;
        else if (item == L"--wait-handle") {
            const auto value = next(); wchar_t* end{};
            const auto number = std::wcstoull(value.c_str(), &end, 10);
            if (value.empty() || !end || *end || !number || number > std::numeric_limits<std::uintptr_t>::max()) fail(L"Invalid cleanup process handle.");
            result.parent_handle = static_cast<std::uintptr_t>(number);
        } else fail(L"Unknown setup option: " + std::wstring(item));
    }
    if (!valid_instance(result.instance)) fail(L"Instance names contain 1-40 lowercase letters, digits or hyphens.");
    const auto self = own_executable();
    if (!result.path_explicit && equal_path(filename(self), uninstaller_file) && exists(join(parent_path(self), receipt_file))) {
        result.directory = parent_path(self); result.uninstall = true;
        const auto receipt = load_receipt(result.directory);
        if (!result.instance_explicit) result.instance = receipt.instance;
    }
    if (result.directory.empty()) result.directory = join(join(known_folder(FOLDERID_LocalAppData), L"Programs"), L"EmergMeshCompanion" + (result.instance == L"main" ? L"" : L"-" + result.instance));
    if (result.cleanup_helper != (result.parent_handle != 0) || (result.cleanup_helper && !result.uninstall) || (result.notify && !result.cleanup_helper)) fail(L"Invalid internal cleanup options.");
    return result;
}
bool silent_requested() noexcept {
    int count{};
    LPWSTR* values = CommandLineToArgvW(GetCommandLineW(), &count);
    if (!values) return false;
    bool silent{};
    for (int i = 1; i < count; ++i) if (std::wcscmp(values[i], L"--silent") == 0) silent = true;
    LocalFree(values);
    return silent;
}

INT_PTR CALLBACK license_proc(HWND dialog, UINT message, WPARAM wparam, LPARAM) {
    if (message == WM_INITDIALOG) {
        try { const auto bytes = resource_bytes(102); SetDlgItemTextW(dialog, license_text, wide(std::string(bytes.begin(), bytes.end())).c_str()); }
        catch (...) { SetDlgItemTextW(dialog, license_text, L"The GPL license is included as LICENSE.txt in the installation."); }
        return TRUE;
    }
    if (message == WM_COMMAND && (LOWORD(wparam) == IDOK || LOWORD(wparam) == IDCANCEL)) { EndDialog(dialog, IDOK); return TRUE; }
    return FALSE;
}
INT_PTR CALLBACK setup_proc(HWND dialog, UINT message, WPARAM wparam, LPARAM lparam) {
    auto* options = reinterpret_cast<Options*>(GetWindowLongPtrW(dialog, DWLP_USER));
    if (message == WM_INITDIALOG) {
        options = reinterpret_cast<Options*>(lparam); SetWindowLongPtrW(dialog, DWLP_USER, reinterpret_cast<LONG_PTR>(options));
        SetDlgItemTextW(dialog, path_control, options->directory.c_str());
        CheckDlgButton(dialog, menu_control, options->start_menu ? BST_CHECKED : BST_UNCHECKED);
        CheckDlgButton(dialog, desktop_control, options->desktop ? BST_CHECKED : BST_UNCHECKED);
        return TRUE;
    }
    if (message == WM_COMMAND && options) {
        if (LOWORD(wparam) == IDOK) {
            options->start_menu = IsDlgButtonChecked(dialog, menu_control) == BST_CHECKED;
            options->desktop = IsDlgButtonChecked(dialog, desktop_control) == BST_CHECKED;
            EndDialog(dialog, IDOK); return TRUE;
        }
        if (LOWORD(wparam) == IDCANCEL) { EndDialog(dialog, IDCANCEL); return TRUE; }
        if (LOWORD(wparam) == license_button) { DialogBoxParamW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(license_dialog), dialog, license_proc, 0); return TRUE; }
    }
    return FALSE;
}
bool confirm(Options& options) {
    if (options.silent || options.cleanup_helper) return true;
    if (options.uninstall) return MessageBoxW(nullptr,
        (L"Remove " + display_name(options.instance) + L" from:\n\n" + options.directory + L"\n\nOnly recorded installation files and this instance's shortcuts/registration are removed. Your profile, settings and unrelated files are kept.").c_str(),
        L"Uninstall EmergMesh Companion", MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2) == IDYES;
    const auto result = DialogBoxParamW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(setup_dialog), nullptr, setup_proc, reinterpret_cast<LPARAM>(&options));
    if (result == -1) fail(L"Cannot display the native setup window.", GetLastError());
    return result == IDOK;
}

void write_new(const std::wstring& path, std::span<const std::uint8_t> data, bool* created = nullptr) {
    Handle file(CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_WRITE_THROUGH, nullptr));
    check(file.valid(), L"Cannot create an installation staging file.");
    if (created) *created = true;
    std::size_t offset{};
    while (offset < data.size()) {
        DWORD written{};
        const DWORD amount = static_cast<DWORD>(std::min<std::size_t>(data.size() - offset, 1024u * 1024u));
        check(WriteFile(file.get(), data.data() + offset, amount, &written, nullptr) != FALSE && written != 0, L"Cannot write an installation staging file.");
        offset += written;
    }
    check(FlushFileBuffers(file.get()) != FALSE, L"Cannot flush the installation file.");
}
struct ShortcutSnapshot { bool watched{}, present{}, desktop{}; std::vector<std::uint8_t> bytes; };
ShortcutSnapshot snapshot_shortcut(const Receipt& receipt, bool desktop, bool touched, bool desired) {
    ShortcutSnapshot snapshot; snapshot.desktop = desktop;
    if (!touched) return snapshot;
    const auto path = shortcut_path(receipt, desktop);
    PathGuard guard(parent_path(path), false);
    if (exists(path)) {
        if (!shortcut_owned(path, receipt)) {
            if (desired) fail(L"A shortcut with this name belongs to another application: " + path);
            return snapshot; // A user-modified link is outside this transaction.
        }
        snapshot.bytes = read_file(path); snapshot.present = true;
    }
    snapshot.watched = true;
    return snapshot;
}
void restore_shortcut(const Receipt& receipt, const ShortcutSnapshot& snapshot) {
    if (!snapshot.watched) return;
    const auto path = shortcut_path(receipt, snapshot.desktop);
    PathGuard guard(parent_path(path), false);
    if (exists(path) && !shortcut_owned(path, receipt)) fail(L"A shortcut changed concurrently; its previous bytes were not written over the new file.");
    if (!snapshot.present) { if (exists(path)) check(DeleteFileW(path.c_str()) != FALSE, L"Cannot restore the previous shortcut state."); return; }
    const auto temporary = path + L".restore-" + unique_id();
    bool created{};
    try {
        write_new(temporary, snapshot.bytes, &created);
        check(MoveFileExW(temporary.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) != FALSE, L"Cannot restore the previous shortcut.");
    } catch (...) { if (created) DeleteFileW(temporary.c_str()); throw; }
}

struct FilePlan {
    std::wstring name, temporary, backup;
    std::vector<std::uint8_t> bytes;
    bool committed{}, old{}, staged{};
    std::string expected_hash{};
};
bool rollback_files(const std::wstring& directory, std::vector<FilePlan>& files) noexcept {
    bool complete = true;
    for (auto it = files.rbegin(); it != files.rend(); ++it) {
        try {
            const auto target = join(directory, it->name);
            // ReplaceFileW ERROR_UNABLE_TO_MOVE_REPLACEMENT_2 can move the old
            // target to the backup while returning FALSE. A backup, not only
            // committed=true, establishes that restoration is needed.
            if (it->old && !it->backup.empty() && exists(it->backup)) {
                if (file_digest(it->backup) != it->expected_hash) { complete = false; continue; }
                if (exists(target)) {
                    const auto current = file_digest(target);
                    if (current != digest(it->bytes) && current != it->expected_hash) { complete = false; continue; }
                }
                if (!MoveFileExW(it->backup.c_str(), target.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) complete = false;
            } else if (it->committed && !it->old && exists(target)) {
                if (file_digest(target) != digest(it->bytes) || !DeleteFileW(target.c_str())) complete = false;
            }
            if (it->staged && !it->temporary.empty() && exists(it->temporary) && !DeleteFileW(it->temporary.c_str())) complete = false;
        } catch (...) { complete = false; }
    }
    return complete;
}
bool discard_backups(std::vector<FilePlan>& files) noexcept {
    bool complete = true;
    for (auto& file : files) {
        try {
            if (file.old && !file.backup.empty() && exists(file.backup) &&
                (file_digest(file.backup) != file.expected_hash || !DeleteFileW(file.backup.c_str()))) complete = false;
        } catch (...) { complete = false; }
    }
    return complete;
}
void commit_files(const std::wstring& directory, std::vector<FilePlan>& files) {
    const auto suffix = L".emergmesh-stage-" + unique_id();
    try {
        for (auto& file : files) {
            file.temporary = join(directory, file.name + suffix); file.backup = file.temporary + L".old";
            write_new(file.temporary, file.bytes, &file.staged);
            if (file_digest(file.temporary) != digest(file.bytes)) fail(L"The staged file failed its integrity check.");
        }
        for (auto& file : files) {
            const auto target = join(directory, file.name);
            if (file.old) {
                regular_file(target);
                if (file.expected_hash.empty() || file_digest(target) != file.expected_hash) fail(L"An owned target changed after setup preflight: " + target);
                if (exists(file.backup)) fail(L"An unrelated backup path appeared during setup.");
                check(ReplaceFileW(target.c_str(), file.temporary.c_str(), file.backup.c_str(), 0, nullptr, nullptr) != FALSE,
                      L"Cannot replace an installed file. Close EmergMesh Companion and retry.");
            } else {
                // This was planned as absent. Never turn a later-arriving file
                // into a replacement target; MoveFileEx without REPLACE fails.
                check(MoveFileExW(file.temporary.c_str(), target.c_str(), MOVEFILE_WRITE_THROUGH) != FALSE,
                      L"Cannot publish an absent installation target. A concurrent file was preserved.");
            }
            file.committed = true;
        }
    } catch (...) {
        const auto error = std::current_exception();
        if (!rollback_files(directory, files)) fail(L"File publication failed and rollback could not finish. Original owned backups were retained in " + directory + L". Close applications using these files before recovery.");
        std::rethrow_exception(error);
    }
    // Keep old bytes until shortcut and registry publication also succeeds.
}

void install(const Options& options) {
    PathGuard directory(options.directory, true);
    const bool previously_installed = exists(join(options.directory, receipt_file));
    Receipt receipt;
    if (previously_installed) {
        receipt = load_receipt(options.directory);
        if (receipt.instance != options.instance) fail(L"This directory belongs to another installation instance.");
        for (const auto& [name, expected] : receipt.files) {
            const auto path = join(options.directory, name);
            if (exists(path) && file_digest(path) != expected) fail(L"An installed file was modified. Setup will not overwrite it: " + path);
        }
    } else {
        if (!empty_directory(options.directory)) fail(L"Choose an empty directory or an existing owned EmergMesh installation. Setup will not overwrite unrelated files.");
        receipt.instance = options.instance; receipt.directory = options.directory; receipt.installation_id = unique_id();
    }
    registry_owned(receipt, true);
    const auto registration_before = snapshot_registration(receipt);
    if (options.start_menu) preflight_shortcut(receipt, false);
    if (options.desktop) preflight_shortcut(receipt, true);
    std::vector<FilePlan> files;
    files.push_back({application_file, {}, {}, resource_bytes(101)});
    validate_application(files.front().bytes);
    files.push_back({uninstaller_file, {}, {}, read_file(own_executable())});
    files.push_back({L"LICENSE.txt", {}, {}, resource_bytes(102)});
    const auto notice = resource_bytes(103, false);
    if (!notice.empty()) files.push_back({L"NOTICE.md", {}, {}, notice});
    files.push_back({L"Exoboot-artwork-LICENSES.md", {}, {}, resource_bytes(104)});
    files.push_back({L"LLVM-MinGW-runtime.txt", {}, {}, resource_bytes(105)});
    const bool old_menu = receipt.start_menu, old_desktop = receipt.desktop;
    const auto previous_files = receipt.files;
    const auto previous_receipt_hash = receipt.source_hash;
    receipt.files.clear(); receipt.start_menu = options.start_menu; receipt.desktop = options.desktop;
    for (auto& file : files) {
        const auto target = join(options.directory, file.name);
        file.old = exists(target);
        if (file.old && (!previously_installed || !previous_files.contains(file.name))) fail(L"An unrelated file appeared in the target directory: " + target);
        if (file.old) file.expected_hash = previous_files.at(file.name);
        receipt.files.emplace(file.name, digest(file.bytes));
    }
    files.push_back({receipt_file, {}, {}, encode_receipt(receipt)});
    files.back().old = previously_installed;
    if (previously_installed) files.back().expected_hash = previous_receipt_hash;
    const auto menu_before = snapshot_shortcut(receipt, false, options.start_menu || (previously_installed && old_menu), options.start_menu);
    const auto desktop_before = snapshot_shortcut(receipt, true, options.desktop || (previously_installed && old_desktop), options.desktop);
    commit_files(options.directory, files);
    try {
        if (options.start_menu) create_shortcut(receipt, false); else if (previously_installed && old_menu) remove_shortcut(receipt, false);
        if (options.desktop) create_shortcut(receipt, true); else if (previously_installed && old_desktop) remove_shortcut(receipt, true);
        register_application(receipt);
    } catch (...) {
        const auto error = std::current_exception();
        bool restored = true;
        try { restore_registration(receipt, registration_before); } catch (...) { restored = false; }
        try { restore_shortcut(receipt, desktop_before); } catch (...) { restored = false; }
        try { restore_shortcut(receipt, menu_before); } catch (...) { restored = false; }
        if (!rollback_files(options.directory, files)) restored = false;
        if (!restored) fail(L"Installation publication failed and full rollback could not complete. Owned backups or registration require recovery at " + options.directory + L". Unrelated files and profile data were preserved.");
        std::rethrow_exception(error);
    }
    if (!discard_backups(files)) fail(L"The application was installed, but an owned rollback backup could not be removed from " + options.directory + L". Close applications using the backup before removing it.");
}

void validate_helper(const Options& options) {
    if (!options.cleanup_helper) return;
    std::array<wchar_t, 32768> buffer{};
    const DWORD size = GetTempPathW(static_cast<DWORD>(buffer.size()), buffer.data());
    if (!size || size >= buffer.size()) fail(L"Cannot validate the cleanup helper directory.");
    const auto temp = normal_path(buffer.data()), self = own_executable();
    if (!equal_path(parent_path(self), temp) || !filename(self).starts_with(L"EmergMesh-Cleanup-") || !filename(self).ends_with(L".exe")) fail(L"Cleanup must run from its isolated temporary executable.");
    const auto receipt = load_receipt(options.directory);
    if (receipt.instance != options.instance || file_digest(self) != receipt.files.at(uninstaller_file)) fail(L"Cleanup helper identity does not match the installation.");
    Handle parent(reinterpret_cast<HANDLE>(options.parent_handle));
    if (WaitForSingleObject(parent.get(), 30000) != WAIT_OBJECT_0) fail(L"The original uninstaller did not exit; installation files were retained.");
}
bool delegate_self_uninstall(const Options& options, const Receipt& receipt) {
    const auto self = own_executable();
    if (!equal_path(self, join(options.directory, uninstaller_file))) return false;
    std::array<wchar_t, 32768> buffer{};
    const DWORD size = GetTempPathW(static_cast<DWORD>(buffer.size()), buffer.data());
    if (!size || size >= buffer.size()) fail(L"Cannot find the per-user temporary directory.");
    const auto temp = normal_path(buffer.data());
    PathGuard guard(temp, false);
    const auto helper = join(temp, L"EmergMesh-Cleanup-" + unique_id() + L".exe");
    const auto bytes = read_file(self);
    if (digest(bytes) != receipt.files.at(uninstaller_file)) fail(L"The uninstaller was modified; refusing to run a cleanup copy.");
    write_new(helper, bytes);
    HANDLE wait{};
    if (!DuplicateHandle(GetCurrentProcess(), GetCurrentProcess(), GetCurrentProcess(), &wait, SYNCHRONIZE, TRUE, 0)) { DeleteFileW(helper.c_str()); fail(L"Cannot prepare the cleanup process.", GetLastError()); }
    Handle wait_handle(wait);
    std::wstring command = quote_argument(helper) + L" --uninstall --silent --cleanup-helper --install-dir " + quote_argument(options.directory) +
        L" --instance " + quote_argument(options.instance) + L" --wait-handle " + std::to_wstring(reinterpret_cast<std::uintptr_t>(wait));
    if (!options.silent) command += L" --notify";
    STARTUPINFOW startup{}; startup.cb = sizeof(startup);
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(helper.c_str(), command.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, temp.c_str(), &startup, &process)) {
        const DWORD error = GetLastError(); DeleteFileW(helper.c_str()); fail(L"Cannot start native uninstall cleanup.", error);
    }
    CloseHandle(process.hThread); CloseHandle(process.hProcess);
    return true;
}
struct Removal { bool delegated{}; unsigned retained{}; };
Removal uninstall(const Options& options) {
    PathGuard guard(options.directory, false);
    const auto receipt = load_receipt(options.directory);
    if (receipt.instance != options.instance) fail(L"This directory belongs to a different installation instance.");
    if (!options.cleanup_helper && delegate_self_uninstall(options, receipt)) return {true, 0};
    // Validate every planned input before deleting any file. Only known literal
    // basenames are admitted by the receipt parser. No directory recursion.
    std::vector<std::wstring> deletable;
    unsigned retained{};
    for (const auto* name : payload_names) {
        const auto recorded = receipt.files.find(name);
        if (recorded == receipt.files.end()) continue;
        const auto path = join(options.directory, name);
        if (!exists(path)) continue;
        if (file_digest(path) != recorded->second) { ++retained; continue; }
        deletable.push_back(path);
    }
    for (const auto& path : deletable) check(DeleteFileW(path.c_str()) != FALSE, L"Cannot remove an installed file. Close EmergMesh Companion and retry. File: " + path);
    if (receipt.start_menu) remove_shortcut(receipt, false);
    if (receipt.desktop) remove_shortcut(receipt, true);
    unregister_application(receipt);
    check(DeleteFileW(join(options.directory, receipt_file).c_str()) != FALSE, L"Cannot remove the installation receipt.");
    guard.release();
    if (!RemoveDirectoryW(options.directory.c_str())) {
        if (GetLastError() != ERROR_DIR_NOT_EMPTY) fail(L"Application files were removed, but the installation folder could not be removed.", GetLastError());
        ++retained;
    }
    return {false, retained};
}

class InstanceLock final {
public:
    explicit InstanceLock(const std::wstring& instance) {
        mutex_ = Handle(CreateMutexW(nullptr, FALSE, (L"Local\\EmergMeshCompanion-Setup-" + instance).c_str()));
        check(mutex_.valid(), L"Cannot serialize setup operations.");
        const DWORD result = WaitForSingleObject(mutex_.get(), 0);
        if (result != WAIT_OBJECT_0 && result != WAIT_ABANDONED) fail(L"Another setup operation for this instance is still running.");
        locked_ = true;
    }
    ~InstanceLock() { if (locked_) ReleaseMutex(mutex_.get()); }
private:
    Handle mutex_; bool locked_{};
};
void diagnostic(const std::wstring& text) noexcept {
    OutputDebugStringW((text + L"\n").c_str());
    try {
        const auto message = utf8(text + L"\r\n");
        const HANDLE stream = GetStdHandle(STD_ERROR_HANDLE);
        DWORD written{};
        if (stream && stream != INVALID_HANDLE_VALUE) WriteFile(stream, message.data(), static_cast<DWORD>(message.size()), &written, nullptr);
    } catch (...) {}
}

} // namespace

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    Options options;
    options.silent = silent_requested();
    const HRESULT com = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    if (FAILED(com)) return 1;
    struct Apartment { ~Apartment() { CoUninitialize(); } } apartment;
    try {
        options = arguments();
        if (options.help) {
            const std::wstring help = L"EmergMesh Companion native per-user setup\n\n--install | --uninstall\n--silent\n--install-dir C:\\absolute\\folder\n--instance main|qa-name\n--desktop-shortcut\n--no-start-menu\n\nUse a separate --instance for QA. No administrator permission or autostart is requested.";
            diagnostic(help); if (!options.silent) MessageBoxW(nullptr, help.c_str(), product, MB_OK | MB_ICONINFORMATION); return 0;
        }
        validate_helper(options);
        if (!confirm(options)) return 1602;
        InstanceLock lock(options.instance);
        if (options.uninstall) {
            const auto result = uninstall(options);
            if (result.delegated) return 0;
            const std::wstring message = result.retained ? L"EmergMesh Companion registration and unchanged installation files were removed. Modified or unrelated files were preserved in the installation folder. Your profile was kept." : L"EmergMesh Companion was removed. Your profile and settings were kept.";
            diagnostic(message);
            if (!options.silent || options.notify) MessageBoxW(nullptr, message.c_str(), product, MB_OK | MB_ICONINFORMATION);
            // Windows protects the running helper image. It lives only in the
            // current user's Temp directory, outside the removed application.
            // No elevated reboot queue, shell command or broad deletion is used.
            return result.retained ? 2 : 0;
        }
        install(options);
        diagnostic(L"Installed " + display_name(options.instance) + L" to " + options.directory);
        if (!options.silent) MessageBoxW(nullptr, (L"EmergMesh Companion is installed for your Windows user.\n\n" + options.directory + L"\n\nAutostart was not enabled.").c_str(), product, MB_OK | MB_ICONINFORMATION);
        return 0;
    } catch (const Error& error) {
        const auto message = error.message + (error.code ? L"\nWindows error: " + std::to_wstring(error.code) : L"");
        diagnostic(message);
        if (!options.silent || options.notify) MessageBoxW(nullptr, message.c_str(), product, MB_OK | MB_ICONERROR);
        return 1;
    } catch (...) {
        diagnostic(L"Setup could not complete because of an unexpected native error.");
        if (!options.silent || options.notify) MessageBoxW(nullptr, L"Setup could not complete. Existing profiles are not removed.", product, MB_OK | MB_ICONERROR);
        return 1;
    }
}
