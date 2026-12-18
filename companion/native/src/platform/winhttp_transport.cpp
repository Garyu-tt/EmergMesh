#include "emergmesh/live.hpp"

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <winhttp.h>
#include <algorithm>
#include <array>
#include <mutex>
#include <stdexcept>
#include <utility>

namespace emergmesh {
namespace {
struct InternetHandle {
    HINTERNET value = nullptr;
    ~InternetHandle() { if (value) WinHttpCloseHandle(value); }
    InternetHandle() = default;
    InternetHandle(const InternetHandle&) = delete;
    InternetHandle& operator=(const InternetHandle&) = delete;
};
struct SecretHeader {
    std::wstring value;
    ~SecretHeader() { if (!value.empty()) SecureZeroMemory(value.data(), value.size() * sizeof(wchar_t)); }
};
std::wstring wide(std::string_view text) {
    if (text.empty() || text.size() > 2048) throw std::invalid_argument("Invalid gateway endpoint");
    const auto length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr, 0);
    if (!length) throw std::invalid_argument("Invalid gateway endpoint");
    std::wstring result(static_cast<std::size_t>(length), L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), result.data(), length);
    return result;
}
class WinHttpGateway final : public IGatewayChannel {
public:
    WinHttpGateway(std::string endpoint, CredentialProvider provider, bool allowLoopback)
        : provider_(std::move(provider)) {
        if (!provider_) throw std::invalid_argument("Credential provider is required");
        auto url = wide(endpoint);
        if (std::any_of(url.begin(), url.end(), [](wchar_t c) { return c <= 0x20 || c == 0x7f || c == L'\\'; }))
            throw std::invalid_argument("Invalid gateway endpoint");
        URL_COMPONENTS parts{}; parts.dwStructSize = sizeof(parts);
        parts.dwHostNameLength = parts.dwUserNameLength = parts.dwPasswordLength = parts.dwUrlPathLength = parts.dwExtraInfoLength = static_cast<DWORD>(-1);
        if (!WinHttpCrackUrl(url.c_str(), static_cast<DWORD>(url.size()), 0, &parts) || !parts.dwHostNameLength ||
            parts.dwUserNameLength || parts.dwPasswordLength || parts.dwExtraInfoLength)
            throw std::invalid_argument("Gateway URL must not contain credentials, query or fragment");
        host_.assign(parts.lpszHostName, parts.dwHostNameLength); port_ = parts.nPort;
        secure_ = parts.nScheme == INTERNET_SCHEME_HTTPS;
        const bool loopback = host_ == L"127.0.0.1" || host_ == L"::1" || host_ == L"[::1]";
        if (!secure_ && !(parts.nScheme == INTERNET_SCHEME_HTTP && allowLoopback && loopback))
            throw std::invalid_argument("HTTPS required; HTTP is limited to the explicit loopback lab");
        path_ = parts.dwUrlPathLength ? std::wstring(parts.lpszUrlPath, parts.dwUrlPathLength) : L"/";
    }
    ~WinHttpGateway() override { cancel(); }
    GatewayReply request(std::string_view envelope, std::stop_token stop) override {
        if (envelope != R05ListRequest) return {0, {}, "read_only_transport"};
        if (stop.stop_requested()) return {0, {}, "cancelled"};
        auto credential = provider_();
        if (credential.bytes.size() < 16 || credential.bytes.size() > 2048 ||
            !std::all_of(credential.bytes.begin(), credential.bytes.end(), [](std::uint8_t c) {
                return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
                    c == '-' || c == '.' || c == '_' || c == '~' || c == '+' || c == '/' || c == '=';
            })) return {0, {}, "credential_unavailable"};
        SecretHeader authorization;
        // Reserve before inserting secret bytes so string growth cannot leave
        // freed allocations containing partial bearer values.
        authorization.value.reserve(credential.bytes.size() + 128);
        authorization.value = L"Authorization: Bearer ";
        for (auto c : credential.bytes) authorization.value.push_back(static_cast<wchar_t>(c));
        authorization.value += L"\r\nContent-Type: application/json\r\nAccept: application/json\r\n";
        credential.clear();
        InternetHandle session, connection;
        session.value = WinHttpOpen(L"EmergMesh-Companion/0.6 R05-read-only", WINHTTP_ACCESS_TYPE_NO_PROXY,
                                   WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
        if (!session.value || !WinHttpSetTimeouts(session.value, 1200, 1200, 1200, 1200)) return {0, {}, "network_unavailable"};
        DWORD protocols = WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_2;
#ifdef WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_3
        protocols |= WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_3;
#endif
        if (secure_ && !WinHttpSetOption(session.value, WINHTTP_OPTION_SECURE_PROTOCOLS, &protocols, sizeof(protocols))) return {0, {}, "tls_unavailable"};
        connection.value = WinHttpConnect(session.value, host_.c_str(), port_, 0);
        if (!connection.value) return {0, {}, "network_unavailable"};
        HINTERNET requestHandle = WinHttpOpenRequest(connection.value, L"POST", path_.c_str(), nullptr,
            WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, secure_ ? WINHTTP_FLAG_SECURE : 0);
        if (!requestHandle) return {0, {}, "network_unavailable"};
        {
            std::lock_guard lock(mutex_);
            if (cancelled_ || stop.stop_requested() || current_) { WinHttpCloseHandle(requestHandle); return {0, {}, "cancelled"}; }
            current_ = requestHandle;
        }
        struct RequestGuard {
            WinHttpGateway& owner; HINTERNET handle;
            ~RequestGuard() { std::lock_guard lock(owner.mutex_); if (owner.current_ == handle) { owner.current_ = nullptr; WinHttpCloseHandle(handle); } }
        } guard{*this, requestHandle};
        std::stop_callback cancelOnStop(stop, [this] { cancel(); });
        DWORD disabled = WINHTTP_DISABLE_REDIRECTS | WINHTTP_DISABLE_AUTHENTICATION;
        DWORD redirect = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
        DWORD autologon = WINHTTP_AUTOLOGON_SECURITY_LEVEL_HIGH;
        if (!WinHttpSetOption(requestHandle, WINHTTP_OPTION_DISABLE_FEATURE, &disabled, sizeof(disabled)) ||
            !WinHttpSetOption(requestHandle, WINHTTP_OPTION_REDIRECT_POLICY, &redirect, sizeof(redirect)) ||
            !WinHttpSetOption(requestHandle, WINHTTP_OPTION_AUTOLOGON_POLICY, &autologon, sizeof(autologon)))
            return {0, {}, "secure_options_unavailable"};
        if (!WinHttpSendRequest(requestHandle, authorization.value.c_str(), static_cast<DWORD>(authorization.value.size()),
                const_cast<char*>(envelope.data()), static_cast<DWORD>(envelope.size()), static_cast<DWORD>(envelope.size()), 0) ||
            !WinHttpReceiveResponse(requestHandle, nullptr))
            return {0, {}, stop.stop_requested() ? "cancelled" : "network_unavailable"};
        DWORD status = 0, bytes = sizeof(status);
        if (!WinHttpQueryHeaders(requestHandle, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &status, &bytes, WINHTTP_NO_HEADER_INDEX))
            return {0, {}, "invalid_http_response"};
        if (status != 200) return {status, {}, status >= 300 && status < 400 ? "redirect_refused" : "http_refused"};
        wchar_t contentType[128]{}; bytes = sizeof(contentType);
        if (!WinHttpQueryHeaders(requestHandle, WINHTTP_QUERY_CONTENT_TYPE, WINHTTP_HEADER_NAME_BY_INDEX, contentType, &bytes, WINHTTP_NO_HEADER_INDEX))
            return {status, {}, "invalid_content_type"};
        std::wstring_view type(contentType);
        if (type != L"application/json" && type != L"application/json; charset=utf-8") return {status, {}, "invalid_content_type"};
        DWORD length = 0; bytes = sizeof(length);
        if (WinHttpQueryHeaders(requestHandle, WINHTTP_QUERY_CONTENT_LENGTH | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &length, &bytes, WINHTTP_NO_HEADER_INDEX) && length > GatewayBodyLimit)
            return {status, {}, "response_too_large"};
        GatewayReply reply; reply.status = status;
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(4);
        std::array<char, 4096> buffer{};
        for (;;) {
            if (stop.stop_requested()) return {0, {}, "cancelled"};
            if (std::chrono::steady_clock::now() > deadline) return {0, {}, "request_timeout"};
            DWORD got = 0;
            if (!WinHttpReadData(requestHandle, buffer.data(), static_cast<DWORD>(buffer.size()), &got)) return {0, {}, "network_unavailable"};
            if (!got) break;
            if (reply.body.size() + got > GatewayBodyLimit) return {status, {}, "response_too_large"};
            reply.body.append(buffer.data(), got);
        }
        return reply;
    }
    void cancel() noexcept override {
        std::lock_guard lock(mutex_); cancelled_ = true;
        if (current_) { auto handle = std::exchange(current_, nullptr); WinHttpCloseHandle(handle); }
    }
private:
    CredentialProvider provider_; std::wstring host_, path_; INTERNET_PORT port_{}; bool secure_ = true;
    std::mutex mutex_; HINTERNET current_ = nullptr; bool cancelled_ = false;
};
}
std::shared_ptr<IGatewayChannel> makeWinHttpGateway(std::string endpoint, CredentialProvider credentials, bool allowLoopback) {
    return std::make_shared<WinHttpGateway>(std::move(endpoint), std::move(credentials), allowLoopback);
}
}
