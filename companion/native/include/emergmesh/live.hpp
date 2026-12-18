#pragma once

#include "emergmesh/core.hpp"
#include <chrono>
#include <span>
#include <stop_token>

namespace emergmesh {

inline constexpr std::string_view R05ListRequest = R"({"version":1,"kind":"workspace.list"})";
inline constexpr std::size_t GatewayBodyLimit = 65536;
inline constexpr std::size_t GatewayWorkspaceLimit = 256;
// Lifetime observation history, not cached authorization. A new connection resets it.
inline constexpr std::size_t GatewayEpochHistoryLimit = 4096;

struct GatewayReply {
    unsigned status = 0;
    std::string body;
    // Fixed local diagnostic only; response bodies/credentials are never logged.
    std::string error;
};
class IGatewayChannel {
public:
    virtual ~IGatewayChannel() = default;
    virtual GatewayReply request(std::string_view envelope, std::stop_token stop) = 0;
    virtual void cancel() noexcept = 0;
};
struct LiveConfig {
    std::string endpoint;
    bool isolatedLab = false;
    unsigned pollIntervalMs = 2000;
    unsigned freshnessMs = 10000;
};
struct GatewayProjection {
    bool ok = false;
    std::string error;
    std::vector<Workspace> workspaces;
};
// Bounded strict decoder for the existing R05 public response, not a generic
// reflection/model decoder. It rejects duplicate/unknown fields and IDs.
GatewayProjection decodeR05List(std::string_view json);

// snapshot() never does network I/O; one bounded worker publishes detached
// snapshots. A denial, timeout, malformed response or freshness expiry clears
// all rows. stop() fences late responses and cancels the channel immediately.
std::unique_ptr<ITransport> makeR05Transport(LiveConfig config,
                                           std::shared_ptr<IGatewayChannel> channel,
                                           Clock wallClock = {});

// Secret bytes are moved, never copied, and wiped before release. The provider
// is called on each request so removing/replacing a credential is effective.
struct GatewayCredential {
    std::vector<std::uint8_t> bytes;
    GatewayCredential() = default;
    explicit GatewayCredential(std::span<const std::uint8_t> value);
    ~GatewayCredential();
    GatewayCredential(const GatewayCredential&) = delete;
    GatewayCredential& operator=(const GatewayCredential&) = delete;
    GatewayCredential(GatewayCredential&&) noexcept;
    GatewayCredential& operator=(GatewayCredential&&) noexcept;
    void clear() noexcept;
};
using CredentialProvider = std::function<GatewayCredential()>;

#ifdef _WIN32
// System TLS verification stays enabled. No redirects, URI credentials, query,
// fragment, ambient authentication, or insecure fallback. HTTP is accepted only
// for literal loopback when the caller explicitly selects the isolated lab.
std::shared_ptr<IGatewayChannel> makeWinHttpGateway(std::string endpoint,
    CredentialProvider credentials, bool allowLoopback = false);
#endif

} // namespace emergmesh
