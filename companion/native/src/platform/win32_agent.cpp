// SPDX-License-Identifier: GPL-2.0-only
// Settings, atomic replacement and tray conventions adapted from Exoboot Companion
// tools/exoboot/companion/src/platform.cpp and ui.cpp, reference commit 12c5ad8.
// Credential Manager and generated audio are independent native implementations.
#include "emergmesh/platform.hpp"

#include <bcrypt.h>
#include <mmsystem.h>
#include <shellapi.h>
#include <shlobj.h>
#include <wincred.h>
#include <winhttp.h>
#include <algorithm>
#include <array>
#include <charconv>
#include <climits>
#include <cmath>
#include <condition_variable>
#include <cstring>
#include <limits>
#include <map>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <utility>

namespace emergmesh::platform {
namespace {
constexpr std::size_t SettingsLimit = 65536;
constexpr wchar_t RunKey[] = L"Software\\Microsoft\\Windows\\CurrentVersion\\Run";
constexpr unsigned TrayId = 1;

void report(std::string* error, std::string message) { if (error) *error = std::move(message); }
void resetError(std::string* error) { if (error) error->clear(); }
std::string windowsError(DWORD code) {
    wchar_t* buffer{};
    const DWORD count = FormatMessageW(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM |
        FORMAT_MESSAGE_IGNORE_INSERTS, nullptr, code, 0, reinterpret_cast<LPWSTR>(&buffer), 0, nullptr);
    std::wstring text = count && buffer ? std::wstring(buffer, count) : L"Windows operation failed";
    if (buffer) LocalFree(buffer);
    while (!text.empty() && (text.back() == L'\r' || text.back() == L'\n' || text.back() == L' ')) text.pop_back();
    return wideToUtf8(text) + " (" + std::to_string(code) + ")";
}
struct Handle {
    HANDLE value{INVALID_HANDLE_VALUE};
    explicit Handle(HANDLE handle = INVALID_HANDLE_VALUE) : value(handle) {}
    ~Handle() { close(); }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    void close() noexcept { if (value != INVALID_HANDLE_VALUE && value) CloseHandle(value); value = INVALID_HANDLE_VALUE; }
};
struct RegKey { HKEY value{}; ~RegKey() { if (value) RegCloseKey(value); } };
struct CredBlock {
    PCREDENTIALW value{};
    ~CredBlock() { if (value) { if (value->CredentialBlob && value->CredentialBlobSize) SecureZeroMemory(value->CredentialBlob, value->CredentialBlobSize); CredFree(value); } }
};

std::wstring profileTag(const std::filesystem::path& path) {
    // Namespace discriminator only. Access control is the Windows user's credential store.
    std::uint64_t hash = 14695981039346656037ull;
    std::wstring normalized = path.lexically_normal().wstring();
    for (wchar_t ch : normalized) { if (ch >= L'A' && ch <= L'Z') ch += L'a' - L'A'; hash ^= static_cast<unsigned>(ch); hash *= 1099511628211ull; }
    std::wstring value(16, L'0');
    constexpr wchar_t hex[] = L"0123456789abcdef";
    for (int i = 15; i >= 0; --i) { value[i] = hex[hash & 15u]; hash >>= 4u; }
    return value;
}
std::filesystem::path defaultProfile() {
    PWSTR known{};
    const HRESULT hr = SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &known);
    if (FAILED(hr) || !known) throw std::runtime_error("Cannot locate Local AppData.");
    std::filesystem::path path(known); CoTaskMemFree(known);
    return path / L"EmergMesh" / L"Companion";
}
void validateDirectory(const std::filesystem::path& path, bool create) {
    if (create) std::filesystem::create_directories(path);
    const DWORD attributes = GetFileAttributesW(path.c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES) {
        const DWORD code = GetLastError();
        if (!create && (code == ERROR_FILE_NOT_FOUND || code == ERROR_PATH_NOT_FOUND)) return;
        throw std::runtime_error(windowsError(code));
    }
    if (!(attributes & FILE_ATTRIBUTE_DIRECTORY) || (attributes & FILE_ATTRIBUTE_REPARSE_POINT))
        throw std::runtime_error("Profile directory is invalid or redirected.");
}
std::string readSettingsFile(const std::filesystem::path& path, bool& missing) {
    missing = false;
    Handle file(CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, nullptr,
        OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    if (file.value == INVALID_HANDLE_VALUE) {
        const DWORD code = GetLastError();
        if (code == ERROR_FILE_NOT_FOUND || code == ERROR_PATH_NOT_FOUND) { missing = true; return {}; }
        throw std::runtime_error(windowsError(code));
    }
    BY_HANDLE_FILE_INFORMATION info{};
    if (!GetFileInformationByHandle(file.value, &info)) throw std::runtime_error(windowsError(GetLastError()));
    if (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) throw std::runtime_error("Settings file is redirected or not a regular file.");
    LARGE_INTEGER size{};
    if (!GetFileSizeEx(file.value, &size)) throw std::runtime_error(windowsError(GetLastError()));
    if (size.QuadPart < 0 || static_cast<unsigned long long>(size.QuadPart) > SettingsLimit) throw std::runtime_error("Settings file exceeds its size limit.");
    std::string result(static_cast<std::size_t>(size.QuadPart), '\0');
    DWORD got{};
    if ((!result.empty() && !ReadFile(file.value, result.data(), static_cast<DWORD>(result.size()), &got, nullptr)) || got != result.size())
        throw std::runtime_error("Settings file could not be read completely.");
    return result;
}
bool writeAtomic(const std::filesystem::path& target, std::string_view text, std::string* error) {
    if (text.size() > SettingsLimit) { report(error, "Settings exceed their size limit."); return false; }
    std::array<unsigned char, 8> random{};
    if (BCryptGenRandom(nullptr, random.data(), static_cast<ULONG>(random.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0) {
        report(error, "Cannot generate an atomic settings filename."); return false;
    }
    std::wstring suffix;
    constexpr wchar_t hex[] = L"0123456789abcdef";
    for (auto byte : random) { suffix += hex[byte >> 4]; suffix += hex[byte & 15]; }
    const auto temporary = target.wstring() + L".tmp-" + suffix;
    const auto backup = target.wstring() + L".bak-" + suffix;
    Handle file(CreateFileW(temporary.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_WRITE_THROUGH, nullptr));
    if (file.value == INVALID_HANDLE_VALUE) { report(error, windowsError(GetLastError())); return false; }
    DWORD written{};
    const bool wrote = text.empty() || (WriteFile(file.value, text.data(), static_cast<DWORD>(text.size()), &written, nullptr) && written == text.size());
    const DWORD writeError = wrote ? ERROR_SUCCESS : GetLastError();
    const bool flushed = wrote && FlushFileBuffers(file.value);
    const DWORD flushError = flushed ? ERROR_SUCCESS : GetLastError();
    file.close();
    if (!flushed) { DeleteFileW(temporary.c_str()); report(error, windowsError(wrote ? flushError : (writeError ? writeError : ERROR_WRITE_FAULT))); return false; }
    const DWORD attributes = GetFileAttributesW(target.c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES) {
        const DWORD code = GetLastError();
        if (code != ERROR_FILE_NOT_FOUND && code != ERROR_PATH_NOT_FOUND) { DeleteFileW(temporary.c_str()); report(error, windowsError(code)); return false; }
        if (!MoveFileExW(temporary.c_str(), target.c_str(), MOVEFILE_WRITE_THROUGH)) { const DWORD moveError = GetLastError(); DeleteFileW(temporary.c_str()); report(error, windowsError(moveError)); return false; }
        return true;
    }
    if (attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) { DeleteFileW(temporary.c_str()); report(error, "Refusing to replace redirected settings."); return false; }
    if (!ReplaceFileW(target.c_str(), temporary.c_str(), backup.c_str(), 0, nullptr, nullptr)) {
        // Some replacement errors move the original aside. Retain recovery siblings;
        // never retry an uncertain replacement and never silently delete the old file.
        report(error, "Settings replacement failed; recovery files retained. " + windowsError(GetLastError()));
        return false;
    }
    DeleteFileW(backup.c_str());
    return true;
}
std::string encode(std::string_view value) {
    constexpr char hex[] = "0123456789ABCDEF";
    std::string out;
    for (unsigned char ch : value) {
        if (ch == '%' || ch == '\r' || ch == '\n' || ch < 0x20 || ch == 0x7f) { out += '%'; out += hex[ch >> 4]; out += hex[ch & 15]; }
        else out += static_cast<char>(ch);
    }
    return out;
}
std::string decode(std::string_view value) {
    const auto digit = [](char ch)->int { if (ch >= '0' && ch <= '9') return ch - '0'; if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10; if (ch >= 'A' && ch <= 'F') return ch - 'A' + 10; return -1; };
    std::string out;
    for (std::size_t i = 0; i < value.size(); ++i) {
        if (value[i] != '%') { out += value[i]; continue; }
        if (i + 2 >= value.size()) throw std::runtime_error("Invalid settings escape.");
        const int hi = digit(value[i + 1]), lo = digit(value[i + 2]);
        if (hi < 0 || lo < 0) throw std::runtime_error("Invalid settings escape.");
        out += static_cast<char>((hi << 4) | lo); i += 2;
    }
    (void)utf8ToWide(out);
    return out;
}
bool validEndpoint(std::string_view endpoint) {
    if (endpoint.empty()) return true;
    if (endpoint.size() > 2048) return false;
    const auto wide = utf8ToWide(endpoint);
    if (wide.find_first_of(L"\r\n\t ") != std::wstring::npos) return false;
    URL_COMPONENTS parts{}; parts.dwStructSize = sizeof(parts);
    parts.dwSchemeLength = parts.dwHostNameLength = parts.dwUserNameLength = parts.dwPasswordLength = parts.dwUrlPathLength = parts.dwExtraInfoLength = static_cast<DWORD>(-1);
    if (!WinHttpCrackUrl(wide.c_str(), static_cast<DWORD>(wide.size()), 0, &parts) || !parts.dwHostNameLength || parts.dwUserNameLength || parts.dwPasswordLength || parts.dwExtraInfoLength) return false;
    if (parts.nScheme == INTERNET_SCHEME_HTTPS) return true;
    if (parts.nScheme != INTERNET_SCHEME_HTTP) return false;
    const std::wstring host(parts.lpszHostName, parts.dwHostNameLength);
    return _wcsicmp(host.c_str(), L"localhost") == 0 || host == L"127.0.0.1" || host == L"::1" || host == L"[::1]";
}
void validateSettings(const Settings& s) {
    if (s.theme != "dark" && s.theme != "light" && s.theme != "system") throw std::runtime_error("Invalid theme.");
    if (s.role != "admin" && s.role != "manager" && s.role != "lead" && s.role != "employee") throw std::runtime_error("Invalid demo role.");
    if (s.mode != "demo" && s.mode != "live" && s.mode != "local") throw std::runtime_error("Invalid mode.");
    if (s.contextWidth < 180 || s.contextWidth > 480) throw std::runtime_error("Context width must be 180..480 DIPs.");
    if (!std::isfinite(s.volume) || s.volume < 0 || s.volume > 1) throw std::runtime_error("Invalid sound volume.");
    if (!validEndpoint(s.endpoint)) throw std::runtime_error("Use an HTTPS endpoint without credentials, query or fragment; HTTP is limited to loopback.");
    const auto& p = s.windowplacement;
    if (p.valid && (p.x < -200000 || p.x > 200000 || p.y < -200000 || p.y > 200000 || p.width < 160 || p.width > 20000 || p.height < 120 || p.height > 20000 || p.dpi < 48 || p.dpi > 768)) throw std::runtime_error("Invalid saved window placement.");
}
std::string serialize(const Settings& s) {
    validateSettings(s);
    const auto b=[](bool value){return value ? "1" : "0";};
    std::string text = "# EmergMesh Companion preferences; never contains credentials\nformat=1\n";
    const auto add=[&](std::string_view key,std::string value){text += key; text += '='; text += encode(value); text += '\n';};
    add("theme",s.theme);add("role",s.role);add("mode",s.mode);add("contextWidth",std::to_string(s.contextWidth));
    add("contextCollapsed",b(s.contextCollapsed));add("compact",b(s.compact));add("reducedMotion",b(s.reducedMotion));add("notifications",b(s.notifications));add("sound",b(s.sound));
    add("volume",std::to_string(s.volume));add("dnd",b(s.dnd));add("autostart",b(s.autostart));add("minimizeToTray",b(s.minimizeToTray));add("endpoint",s.endpoint);
    const auto& p=s.windowplacement;add("window.valid",b(p.valid));add("window.x",std::to_string(p.x));add("window.y",std::to_string(p.y));add("window.width",std::to_string(p.width));add("window.height",std::to_string(p.height));add("window.dpi",std::to_string(p.dpi));add("window.maximized",b(p.maximized));
    return text;
}
Settings parse(std::string source) {
    if (source.starts_with("\xEF\xBB\xBF")) source.erase(0,3);
    (void)utf8ToWide(source);
    std::map<std::string,std::string> values;
    for (std::size_t offset=0;offset<source.size();) {
        const auto end=source.find('\n',offset),stop=end==std::string::npos?source.size():end;
        auto line=std::string_view(source).substr(offset,stop-offset);offset=stop+1;
        if (!line.empty()&&line.back()=='\r')line.remove_suffix(1);
        if(line.empty()||line.front()=='#')continue;
        const auto eq=line.find('=');
        if(eq==std::string_view::npos||eq==0)throw std::runtime_error("Invalid settings line.");
        const std::string key(line.substr(0,eq));
        if(!values.emplace(key,decode(line.substr(eq+1))).second)throw std::runtime_error("Duplicate settings key.");
    }
    if(values["format"]!="1")throw std::runtime_error("Unsupported settings format.");
    const auto str=[&](const char* key,const std::string& fallback){auto it=values.find(key);return it==values.end()?fallback:it->second;};
    const auto boolean=[&](const char* key,bool fallback){auto it=values.find(key);if(it==values.end())return fallback;if(it->second=="1")return true;if(it->second=="0")return false;throw std::runtime_error("Invalid boolean preference.");};
    const auto integer=[&](const char* key,int fallback){auto it=values.find(key);if(it==values.end())return fallback;int value{};const auto [end,error]=std::from_chars(it->second.data(),it->second.data()+it->second.size(),value);if(error!=std::errc{}||end!=it->second.data()+it->second.size())throw std::runtime_error("Invalid numeric preference.");return value;};
    Settings s;s.theme=str("theme",s.theme);s.role=str("role",s.role);s.mode=str("mode",s.mode);s.contextWidth=integer("contextWidth",s.contextWidth);s.contextCollapsed=boolean("contextCollapsed",s.contextCollapsed);s.compact=boolean("compact",s.compact);s.reducedMotion=boolean("reducedMotion",s.reducedMotion);s.notifications=boolean("notifications",s.notifications);s.sound=boolean("sound",s.sound);s.dnd=boolean("dnd",s.dnd);s.autostart=boolean("autostart",false);s.minimizeToTray=boolean("minimizeToTray",s.minimizeToTray);s.endpoint=str("endpoint",{});
    const auto volume=str("volume","0.28");const auto [end,error]=std::from_chars(volume.data(),volume.data()+volume.size(),s.volume);if(error!=std::errc{}||end!=volume.data()+volume.size())throw std::runtime_error("Invalid volume.");
    auto& p=s.windowplacement;p.valid=boolean("window.valid",false);p.x=integer("window.x",p.x);p.y=integer("window.y",p.y);p.width=integer("window.width",p.width);p.height=integer("window.height",p.height);p.dpi=static_cast<unsigned>(integer("window.dpi",96));p.maximized=boolean("window.maximized",false);
    validateSettings(s);return s;
}
template<std::size_t N> void copyWide(wchar_t (&out)[N],std::wstring_view value) {
    std::size_t count=std::min(N-1,value.size());if(count&&value[count-1]>=0xD800&&value[count-1]<=0xDBFF)--count;
    std::copy_n(value.data(),count,out);out[count]=0;
}
unsigned monitorDpi(HMONITOR monitor) noexcept {
    const HMODULE module=LoadLibraryExW(L"shcore.dll",nullptr,LOAD_LIBRARY_SEARCH_SYSTEM32);
    if(!module)return 96;
    using Fn=HRESULT(WINAPI*)(HMONITOR,int,UINT*,UINT*);
    const auto function=reinterpret_cast<Fn>(GetProcAddress(module,"GetDpiForMonitor"));
    UINT x=96,y=96;if(function&&FAILED(function(monitor,0,&x,&y)))x=96;
    FreeLibrary(module);return x>=48&&x<=768?x:96;
}
std::optional<std::wstring> readRunValue(const std::wstring& name,DWORD& error) {
    DWORD bytes{};error=RegGetValueW(HKEY_CURRENT_USER,RunKey,name.c_str(),RRF_RT_REG_SZ,nullptr,nullptr,&bytes);
    if(error==ERROR_FILE_NOT_FOUND)return std::nullopt;
    if(error!=ERROR_SUCCESS)return std::nullopt;
    if(bytes<sizeof(wchar_t)||bytes>131072||bytes%sizeof(wchar_t)){error=ERROR_INVALID_DATA;return std::nullopt;}
    std::vector<wchar_t> value(bytes/sizeof(wchar_t)+1,0);
    error=RegGetValueW(HKEY_CURRENT_USER,RunKey,name.c_str(),RRF_RT_REG_SZ,nullptr,value.data(),&bytes);
    if(error!=ERROR_SUCCESS)return std::nullopt;
    return std::wstring(value.data());
}
bool equalCommand(const std::wstring& left,const std::wstring& right) {return CompareStringOrdinal(left.c_str(),-1,right.c_str(),-1,TRUE)==CSTR_EQUAL;}
std::wstring quoteArgument(std::wstring_view value) {
    std::wstring result=L"\"";std::size_t slashes=0;
    for(wchar_t ch:value){if(ch==L'\\'){++slashes;continue;}result.append(ch==L'\"'?slashes*2+1:slashes,L'\\');slashes=0;result+=ch;}
    result.append(slashes*2,L'\\');result+=L'\"';return result;
}
} // namespace

std::wstring utf8ToWide(std::string_view text) {
    if(text.empty())return {};
    if(text.size()>static_cast<std::size_t>(INT_MAX)||text.find('\0')!=std::string_view::npos)throw std::invalid_argument("Invalid UTF-8 text.");
    const int count=MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,text.data(),static_cast<int>(text.size()),nullptr,0);
    if(!count)throw std::invalid_argument("Invalid UTF-8 text.");
    std::wstring result(count,L'\0');if(MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,text.data(),static_cast<int>(text.size()),result.data(),count)!=count)throw std::runtime_error("UTF-8 conversion failed.");return result;
}
std::string wideToUtf8(std::wstring_view text) {
    if(text.empty())return {};
    if(text.size()>static_cast<std::size_t>(INT_MAX)||text.find(L'\0')!=std::wstring_view::npos)throw std::invalid_argument("Invalid UTF-16 text.");
    const int count=WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,text.data(),static_cast<int>(text.size()),nullptr,0,nullptr,nullptr);
    if(!count)throw std::invalid_argument("Invalid UTF-16 text.");std::string result(count,'\0');
    if(WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,text.data(),static_cast<int>(text.size()),result.data(),count,nullptr,nullptr)!=count)throw std::runtime_error("UTF-16 conversion failed.");return result;
}
std::wstring executablePath() {
    std::wstring path(512,L'\0');for(;;){const DWORD count=GetModuleFileNameW(nullptr,path.data(),static_cast<DWORD>(path.size()));if(!count)throw std::runtime_error("Cannot locate executable.");if(count<path.size()){path.resize(count);return path;}if(path.size()>=32768)throw std::runtime_error("Executable path is too long.");path.resize(std::min<std::size_t>(32768,path.size()*2));}
}
Credential::~Credential(){clear();}
Credential::Credential(Credential&& other) noexcept:username(std::move(other.username)),secret(std::move(other.secret)){}
Credential& Credential::operator=(Credential&& other) noexcept {if(this!=&other){clear();username=std::move(other.username);secret=std::move(other.secret);}return *this;}
void Credential::clear() noexcept {if(!secret.empty())SecureZeroMemory(secret.data(),secret.size());secret.clear();username.clear();}

unsigned dpiForWindow(HWND window) noexcept {
    using Fn=UINT(WINAPI*)(HWND);const auto function=reinterpret_cast<Fn>(GetProcAddress(GetModuleHandleW(L"user32.dll"),"GetDpiForWindow"));
    const UINT dpi=function&&window?function(window):96;return dpi>=48&&dpi<=768?dpi:96;
}
WindowPlacement captureWindowPlacement(HWND window) noexcept {
    WindowPlacement result;WINDOWPLACEMENT p{};p.length=sizeof(p);if(!window||!GetWindowPlacement(window,&p))return result;
    RECT rect=p.rcNormalPosition;MONITORINFO info{};info.cbSize=sizeof(info);
    if(!(GetWindowLongPtrW(window,GWL_EXSTYLE)&WS_EX_TOOLWINDOW)&&GetMonitorInfoW(MonitorFromWindow(window,MONITOR_DEFAULTTONEAREST),&info))OffsetRect(&rect,info.rcWork.left-info.rcMonitor.left,info.rcWork.top-info.rcMonitor.top);
    result.valid=true;result.x=rect.left;result.y=rect.top;result.width=rect.right-rect.left;result.height=rect.bottom-rect.top;result.dpi=dpiForWindow(window);result.maximized=p.showCmd==SW_SHOWMAXIMIZED||(p.flags&WPF_RESTORETOMAXIMIZED);return result;
}
WindowPlacement clampWindowPlacement(WindowPlacement saved,const RECT& input,unsigned targetDpi) noexcept {
    RECT work=input;if(work.right<=work.left||work.bottom<=work.top)work={0,0,1280,820};
    targetDpi=targetDpi>=48&&targetDpi<=768?targetDpi:96;const unsigned oldDpi=saved.dpi>=48&&saved.dpi<=768?saved.dpi:96;
    const auto workWidth=static_cast<long long>(work.right)-work.left,workHeight=static_cast<long long>(work.bottom)-work.top;
    const auto scaledWidth=static_cast<long long>(std::clamp(saved.width,160,20000))*targetDpi/oldDpi,scaledHeight=static_cast<long long>(std::clamp(saved.height,120,20000))*targetDpi/oldDpi;
    saved.width=static_cast<int>(std::min(workWidth,std::max(640ll*targetDpi/96,scaledWidth)));saved.height=static_cast<int>(std::min(workHeight,std::max(420ll*targetDpi/96,scaledHeight)));
    saved.x=static_cast<int>(std::clamp(static_cast<long long>(saved.x),static_cast<long long>(work.left),static_cast<long long>(work.right)-saved.width));
    saved.y=static_cast<int>(std::clamp(static_cast<long long>(saved.y),static_cast<long long>(work.top),static_cast<long long>(work.bottom)-saved.height));saved.dpi=targetDpi;saved.valid=true;return saved;
}
bool restoreWindowPlacement(HWND window,const WindowPlacement& saved) noexcept {
    if(!window||!saved.valid)return false;
    RECT old{saved.x,saved.y,saved.x+std::clamp(saved.width,160,20000),saved.y+std::clamp(saved.height,120,20000)};
    const auto monitor=MonitorFromRect(&old,MONITOR_DEFAULTTONEAREST);MONITORINFO info{};info.cbSize=sizeof(info);if(!GetMonitorInfoW(monitor,&info))return false;
    const auto safe=clampWindowPlacement(saved,info.rcWork,monitorDpi(monitor));RECT normal{safe.x,safe.y,safe.x+safe.width,safe.y+safe.height};
    if(!(GetWindowLongPtrW(window,GWL_EXSTYLE)&WS_EX_TOOLWINDOW))OffsetRect(&normal,info.rcMonitor.left-info.rcWork.left,info.rcMonitor.top-info.rcWork.top);
    WINDOWPLACEMENT place{};place.length=sizeof(place);place.showCmd=safe.maximized?SW_SHOWMAXIMIZED:SW_SHOWNORMAL;place.rcNormalPosition=normal;
    return SetWindowPlacement(window,&place)!=FALSE;
}

std::vector<std::uint8_t> makeTone(Tone tone,double volume) {
    constexpr unsigned rate=22050;const double duration=tone==Tone::Complete?.09:.075;
    const unsigned samples=static_cast<unsigned>(rate*duration),bytes=samples*2;std::vector<std::uint8_t> wav(44+bytes,0);
    const auto u16=[&](std::size_t p,std::uint16_t v){wav[p]=v&255;wav[p+1]=(v>>8)&255;};const auto u32=[&](std::size_t p,std::uint32_t v){for(int i=0;i<4;i++)wav[p+i]=static_cast<std::uint8_t>((v>>(8*i))&255);};
    std::memcpy(wav.data(),"RIFF",4);u32(4,36+bytes);std::memcpy(wav.data()+8,"WAVEfmt ",8);u32(16,16);u16(20,1);u16(22,1);u32(24,rate);u32(28,rate*2);u16(32,2);u16(34,16);std::memcpy(wav.data()+36,"data",4);u32(40,bytes);
    volume=std::isfinite(volume)?std::clamp(volume,0.,1.):0.;const double start=tone==Tone::Complete?720:tone==Tone::Notify?540:440;
    constexpr double pi=3.14159265358979323846;double phase=0;
    for(unsigned i=0;i<samples;++i){const double t=static_cast<double>(i)/samples;const double envelope=std::sin(pi*t)*std::sin(pi*t)*std::exp(-2.0*t);phase+=2*pi*(start+220*t)/rate;const auto sample=static_cast<std::int16_t>(std::sin(phase)*envelope*volume*5500);u16(44+2*i,static_cast<std::uint16_t>(sample));}return wav;
}

struct Agent::Impl {
    std::filesystem::path profile;
    bool customProfile{};
    std::wstring tag;
    HWND window{};HINSTANCE instance{};HICON icon{};Callbacks callbacks;
    UINT taskbarCreated{};bool tray{};bool initialized{};
    Settings preferences;
    std::mutex audioMutex;std::condition_variable audioCondition;std::optional<std::pair<Tone,double>> queued;bool stopping{};std::thread audioThread;
    explicit Impl(std::filesystem::path path,bool custom):profile(path.empty()?defaultProfile():std::move(path)),customProfile(custom) {
        if(!profile.is_absolute())throw std::invalid_argument("Profile path must be absolute.");profile=profile.lexically_normal();tag=profileTag(profile);
    }
    std::wstring runName() const{return customProfile?L"EmergMeshCompanion.Profile."+tag:L"EmergMeshCompanion";}
    std::wstring startupCommand() const {std::wstring command=quoteArgument(executablePath())+L" --autostart";if(customProfile)command+=L" --profile "+quoteArgument(profile.wstring());return command;}
    void startAudio(){if(audioThread.joinable())return;stopping=false;audioThread=std::thread([this]{for(;;){std::optional<std::pair<Tone,double>> job;{std::unique_lock lock(audioMutex);audioCondition.wait(lock,[&]{return stopping||queued.has_value();});if(stopping)return;job=queued;queued.reset();}try{const auto wav=makeTone(job->first,job->second);PlaySoundW(reinterpret_cast<LPCWSTR>(wav.data()),nullptr,SND_MEMORY|SND_SYNC|SND_NODEFAULT);}catch(...){}}});}
    void stopAudio() noexcept {try{{std::lock_guard lock(audioMutex);stopping=true;queued.reset();}audioCondition.notify_all();if(audioThread.joinable()){PlaySoundW(nullptr,nullptr,0);audioThread.join();}}catch(...){}}
};

Agent::Agent(std::filesystem::path path){const bool custom=!path.empty();impl_=std::make_unique<Impl>(std::move(path),custom);}
Agent::~Agent(){shutdown();}
const std::filesystem::path& Agent::profilePath() const noexcept{return impl_->profile;}
bool Agent::initialize(HWND window,HINSTANCE instance,HICON icon,Callbacks callbacks,std::string* error) {
    resetError(error);if(!window||!IsWindow(window)){report(error,"A valid native owner window is required.");return false;}
    if(impl_->initialized){report(error,"Native agent is already initialized.");return false;}
    impl_->window=window;impl_->instance=instance;impl_->icon=icon?icon:LoadIconW(nullptr,IDI_APPLICATION);impl_->callbacks=std::move(callbacks);impl_->taskbarCreated=RegisterWindowMessageW(L"TaskbarCreated");impl_->initialized=true;
    return showTray(error);
}
void Agent::shutdown() noexcept {if(!impl_)return;hideTray();impl_->stopAudio();impl_->callbacks={};impl_->window=nullptr;impl_->initialized=false;}
Settings Agent::loadSettings(std::string* warning) const {
    resetError(warning);Settings result;
    try {validateDirectory(impl_->profile,false);bool missing{};auto text=readSettingsFile(impl_->profile/L"settings.ini",missing);if(!missing)result=parse(std::move(text));}
    catch(const std::exception& e){report(warning,e.what());result=Settings{};}
    result.autostart=autostartEnabled();return result;
}
bool Agent::saveSettings(const Settings& settings,std::string* error) const {
    resetError(error);try{const auto text=serialize(settings);validateDirectory(impl_->profile,true);return writeAtomic(impl_->profile/L"settings.ini",text,error);}catch(const std::exception& e){report(error,e.what());return false;}
}
void Agent::setPreferences(const Settings& settings){validateSettings(settings);std::lock_guard lock(impl_->audioMutex);impl_->preferences=settings;}
bool Agent::showTray(std::string* error) {
    resetError(error);if(impl_->tray)return true;if(!impl_->window){report(error,"The native window is unavailable.");return false;}
    NOTIFYICONDATAW data{};data.cbSize=sizeof(data);data.hWnd=impl_->window;data.uID=TrayId;data.uFlags=NIF_MESSAGE|NIF_ICON|NIF_TIP|NIF_SHOWTIP;data.uCallbackMessage=TrayMessage;data.hIcon=impl_->icon;copyWide(data.szTip,L"EmergMesh Companion");
    impl_->tray=Shell_NotifyIconW(NIM_ADD,&data)!=FALSE;if(!impl_->tray){report(error,"Windows notification area is unavailable.");return false;}data.uVersion=NOTIFYICON_VERSION_4;Shell_NotifyIconW(NIM_SETVERSION,&data);return true;
}
void Agent::hideTray() noexcept {if(!impl_||!impl_->tray)return;NOTIFYICONDATAW data{};data.cbSize=sizeof(data);data.hWnd=impl_->window;data.uID=TrayId;Shell_NotifyIconW(NIM_DELETE,&data);impl_->tray=false;}
bool Agent::trayVisible() const noexcept{return impl_->tray;}
bool Agent::hideToTray(){if(!showTray())return false;ShowWindow(impl_->window,SW_HIDE);return true;}
void Agent::showWindow(){if(!impl_->window)return;ShowWindow(impl_->window,IsIconic(impl_->window)?SW_RESTORE:IsZoomed(impl_->window)?SW_SHOWMAXIMIZED:SW_SHOWNORMAL);SetForegroundWindow(impl_->window);}
bool Agent::notify(std::string_view title,std::string_view message,NotificationKind kind) {
    try{Settings settings;{std::lock_guard lock(impl_->audioMutex);settings=impl_->preferences;}if(!settings.notifications||settings.dnd||!showTray())return false;
        NOTIFYICONDATAW data{};data.cbSize=sizeof(data);data.hWnd=impl_->window;data.uID=TrayId;data.uFlags=NIF_INFO;copyWide(data.szInfoTitle,utf8ToWide(title));copyWide(data.szInfo,utf8ToWide(message));data.dwInfoFlags=(kind==NotificationKind::Error?NIIF_ERROR:kind==NotificationKind::Warning?NIIF_WARNING:NIIF_INFO)|NIIF_NOSOUND;const bool sent=Shell_NotifyIconW(NIM_MODIFY,&data)!=FALSE;if(sent&&settings.sound)playTone(Tone::Notify);return sent;
    }catch(...){return false;}
}
void Agent::playTone(Tone tone) noexcept {
    try{std::lock_guard lock(impl_->audioMutex);if(!impl_->initialized||!impl_->preferences.sound||impl_->preferences.dnd||impl_->preferences.volume<=0)return;impl_->startAudio();impl_->queued=std::pair{tone,impl_->preferences.volume};impl_->audioCondition.notify_one();}catch(...){}
}
bool Agent::handleMessage(UINT message,WPARAM,LPARAM lParam,LRESULT& result) {
    if(impl_->taskbarCreated&&message==impl_->taskbarCreated){impl_->tray=false;showTray();result=0;return true;}
    if(message==WM_DESTROY){shutdown();return false;}
    if(message!=TrayMessage)return false;
    const UINT event=LOWORD(lParam);
    if(event==NIN_SELECT||event==NIN_KEYSELECT||event==WM_LBUTTONDBLCLK){auto callback=impl_->callbacks.open;if(callback)callback();else showWindow();result=0;return true;}
    if(event==WM_CONTEXTMENU||event==WM_RBUTTONUP){
        HMENU menu=CreatePopupMenu();if(!menu){result=0;return true;}
        AppendMenuW(menu,MF_STRING,1,L"Открыть EmergMesh");AppendMenuW(menu,MF_STRING,2,L"Открыть Zephyr");AppendMenuW(menu,MF_SEPARATOR,0,nullptr);AppendMenuW(menu,MF_STRING,3,L"Выход");
        POINT point{};GetCursorPos(&point);SetForegroundWindow(impl_->window);const UINT selected=TrackPopupMenuEx(menu,TPM_RETURNCMD|TPM_RIGHTBUTTON,point.x,point.y,impl_->window,nullptr);DestroyMenu(menu);PostMessageW(impl_->window,WM_NULL,0,0);
        auto callback=selected==1?impl_->callbacks.open:selected==2?impl_->callbacks.zephyr:selected==3?impl_->callbacks.exit:std::function<void()>{};
        if(callback)callback();else if(selected==1)showWindow();result=0;return true;
    }
    result=0;return true;
}
std::wstring Agent::autostartValueName() const{return impl_->runName();}
bool Agent::autostartEnabled() const noexcept {try{DWORD error{};const auto value=readRunValue(impl_->runName(),error);return value&&equalCommand(*value,impl_->startupCommand());}catch(...){return false;}}
bool Agent::setAutostart(bool enabled,std::string* error) {
    resetError(error);try{const auto name=impl_->runName(),command=impl_->startupCommand();DWORD code{};const auto existing=readRunValue(name,code);if(code!=ERROR_SUCCESS&&code!=ERROR_FILE_NOT_FOUND){report(error,windowsError(code));return false;}
        if(existing&&!equalCommand(*existing,command)){report(error,"A different startup command occupies this application's Run entry; it was not changed.");return false;}
        if(!enabled&&!existing)return true;RegKey key;LSTATUS status=enabled?RegCreateKeyExW(HKEY_CURRENT_USER,RunKey,0,nullptr,0,KEY_SET_VALUE,nullptr,&key.value,nullptr):RegOpenKeyExW(HKEY_CURRENT_USER,RunKey,0,KEY_SET_VALUE,&key.value);
        if(status!=ERROR_SUCCESS){report(error,windowsError(status));return false;}
        status=enabled?RegSetValueExW(key.value,name.c_str(),0,REG_SZ,reinterpret_cast<const BYTE*>(command.c_str()),static_cast<DWORD>((command.size()+1)*sizeof(wchar_t))):RegDeleteValueW(key.value,name.c_str());
        if(status!=ERROR_SUCCESS&&!(status==ERROR_FILE_NOT_FOUND&&!enabled)){report(error,windowsError(status));return false;}return autostartEnabled()==enabled;
    }catch(const std::exception& e){report(error,e.what());return false;}
}
std::wstring Agent::credentialTarget(std::string_view scope) const {
    if(scope.empty()||scope.size()>256)throw std::invalid_argument("Credential scope must contain 1..256 UTF-8 bytes.");
    const auto wide=utf8ToWide(scope);if(std::any_of(wide.begin(),wide.end(),[](wchar_t ch){return ch<0x20||ch==0x7f;}))throw std::invalid_argument("Invalid credential scope.");
    return L"EmergMesh.Companion/"+impl_->tag+L"/"+wide;
}
bool Agent::writeCredential(std::string_view scope,std::string_view username,std::span<const std::uint8_t> secret,std::string* error) const {
    resetError(error);try{if(secret.empty()||secret.size()>CRED_MAX_CREDENTIAL_BLOB_SIZE){report(error,"Credential size is invalid.");return false;}const auto target=credentialTarget(scope),user=utf8ToWide(username);if(user.size()>CRED_MAX_USERNAME_LENGTH){report(error,"Credential username is too long.");return false;}
        CREDENTIALW credential{};credential.Type=CRED_TYPE_GENERIC;credential.TargetName=const_cast<wchar_t*>(target.c_str());credential.UserName=const_cast<wchar_t*>(user.c_str());credential.CredentialBlob=const_cast<LPBYTE>(secret.data());credential.CredentialBlobSize=static_cast<DWORD>(secret.size());credential.Persist=CRED_PERSIST_LOCAL_MACHINE;
        if(!CredWriteW(&credential,0)){report(error,windowsError(GetLastError()));return false;}return true;
    }catch(const std::exception& e){report(error,e.what());return false;}
}
std::optional<Credential> Agent::readCredential(std::string_view scope,std::string* error) const {
    resetError(error);try{const auto target=credentialTarget(scope);CredBlock block;if(!CredReadW(target.c_str(),CRED_TYPE_GENERIC,0,&block.value)){const DWORD code=GetLastError();if(code!=ERROR_NOT_FOUND)report(error,windowsError(code));return std::nullopt;}
        if(block.value->Type!=CRED_TYPE_GENERIC||block.value->CredentialBlobSize>CRED_MAX_CREDENTIAL_BLOB_SIZE||(block.value->CredentialBlobSize&&!block.value->CredentialBlob)){report(error,"Stored credential is invalid.");return std::nullopt;}
        Credential result;result.username=block.value->UserName?wideToUtf8(block.value->UserName):std::string{};if(block.value->CredentialBlobSize)result.secret.assign(block.value->CredentialBlob,block.value->CredentialBlob+block.value->CredentialBlobSize);return result;
    }catch(const std::exception& e){report(error,e.what());return std::nullopt;}
}
bool Agent::eraseCredential(std::string_view scope,std::string* error) const {
    resetError(error);try{const auto target=credentialTarget(scope);if(CredDeleteW(target.c_str(),CRED_TYPE_GENERIC,0))return true;const DWORD code=GetLastError();if(code==ERROR_NOT_FOUND)return true;report(error,windowsError(code));return false;}catch(const std::exception& e){report(error,e.what());return false;}
}

} // namespace emergmesh::platform
