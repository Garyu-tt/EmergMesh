#include "emergmesh/live.hpp"

#include <atomic>
#include <condition_variable>
#include <cstdlib>
#include <deque>
#include <fstream>
#include <functional>
#include <iostream>
#include <mutex>
#include <stdexcept>
#include <thread>

using namespace emergmesh;
namespace {
std::size_t checks = 0, cases = 0;
void require(bool condition, const char* text) { ++checks; if (!condition) throw std::runtime_error(text); }
void test(const char* text, const std::function<void()>& fn) { fn(); ++cases; std::cout << "PASS " << text << '\n'; }
std::string projection(unsigned epoch = 0, bool active = true) {
    return "{\"ok\":true,\"workspaces\":[{\"workspaceId\":\"ws-a\",\"epoch\":" + std::to_string(epoch) + ",\"active\":" + (active ? "true" : "false") + "}]}";
}
class TestChannel final : public IGatewayChannel {
public:
    GatewayReply request(std::string_view request, std::stop_token) override {
        std::unique_lock lock(mutex); requests.emplace_back(request); changed.notify_all();
        changed.wait(lock, [&] { return cancelled || !replies.empty(); });
        if (replies.empty()) return {0, {}, "cancelled"};
        auto reply = std::move(replies.front()); replies.pop_front(); return reply;
    }
    void cancel() noexcept override { std::lock_guard lock(mutex); cancelled = true; changed.notify_all(); }
    void send(GatewayReply reply) { std::lock_guard lock(mutex); replies.push_back(std::move(reply)); changed.notify_all(); }
    std::mutex mutex; std::condition_variable changed; std::deque<GatewayReply> replies;
    std::vector<std::string> requests; bool cancelled = false;
};
template<class Predicate> Snapshot waitFor(ITransport& transport, Predicate predicate) {
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(3);
    do { auto snapshot = transport.snapshot(Role::Admin); if (predicate(snapshot)) return snapshot; std::this_thread::sleep_for(std::chrono::milliseconds(2)); } while (std::chrono::steady_clock::now() < deadline);
    throw std::runtime_error("timed out waiting for transport publication");
}
LiveConfig config() { return {"https://gateway.invalid/r05", true, 100, 500}; }
}
int main(int argc, char** argv) {
    try {
        // The isolated upstream integration runner supplies a real R05 response
        // via a file, exercising the exact native decoder without a second model.
        if (argc == 3 && std::string(argv[1]) == "--decode") {
            std::ifstream input(argv[2], std::ios::binary);
            std::string text((std::istreambuf_iterator<char>(input)), {});
            auto result = decodeR05List(text);
            std::cout << "{\"ok\":" << (result.ok ? "true" : "false") << ",\"rows\":" << result.workspaces.size() << ",\"error\":\"" << result.error << "\"}\n";
            return result.ok ? 0 : result.error == "denied" ? 3 : 2;
        }
        test("strict R05 schema and desired-state projection", [] {
            auto parsed = decodeR05List(projection(41, false));
            require(parsed.ok && parsed.workspaces.size() == 1, "valid gateway result");
            require(parsed.workspaces[0].id == "ws-a" && parsed.workspaces[0].epoch == 41 && !parsed.workspaces[0].desiredActive, "exact desired state");
            require(decodeR05List(" { \"workspaces\":[], \"ok\":true } ").ok, "empty authenticated assignment set");
            require(decodeR05List(R"({"ok":true,"workspaces":[{"active":true,"epoch":9007199254740991,"workspaceId":"w\u0073-a"}]})").ok, "safe max epoch and escaped ASCII");
            require(decodeR05List(R"({"reason":"denied","ok":false})").error == "denied", "explicit denial");
        });
        test("malformed ambiguous and unauthorized responses fail closed", [] {
            const std::vector<std::string> invalid = {
                "", "null", "[]", "{}", "{\"ok\":true}", "{\"ok\":1,\"workspaces\":[]}",
                "{\"ok\":true,\"ok\":true,\"workspaces\":[]}", "{\"ok\":true,\"workspaces\":[],\"extra\":true}",
                "{\"ok\":true,\"workspaces\":[],\"reason\":\"denied\"}", "{\"ok\":false,\"reason\":\"unknown\"}",
                "{\"ok\":false,\"reason\":\"denied\",\"workspaces\":[]}", projection() + "{}",
                R"({"ok":true,"workspaces":[{"workspaceId":"ws-a","epoch":1,"active":true,"active":false}]})",
                R"({"ok":true,"workspaces":[{"workspaceId":"ws-a","epoch":1}]})",
                R"({"ok":true,"workspaces":[{"workspaceId":"ws-a","epoch":1.0,"active":true}]})",
                R"({"ok":true,"workspaces":[{"workspaceId":"ws-a","epoch":-1,"active":true}]})",
                R"({"ok":true,"workspaces":[{"workspaceId":"ws-a","epoch":01,"active":true}]})",
                R"({"ok":true,"workspaces":[{"workspaceId":"ws-a","epoch":9007199254740992,"active":true}]})",
                R"({"ok":true,"workspaces":[{"workspaceId":"ws-a","epoch":1e2,"active":true}]})",
                R"({"ok":true,"workspaces":[{"workspaceId":"ws-a","epoch":1,"active":0}]})",
                R"({"ok":true,"workspaces":[{"workspaceId":"../other","epoch":0,"active":true}]})",
                R"({"ok":true,"workspaces":[{"workspaceId":"ws\u0000-a","epoch":0,"active":true}]})",
                R"({"ok":true,"workspaces":[{"workspaceId":"ws\u0430","epoch":0,"active":true}]})",
                R"({"ok":true,"workspaces":[{"workspaceId":"ws-a","epoch":0,"active":true},{"workspaceId":"ws-a","epoch":0,"active":true}]})",
                R"({"ok":true,"workspaces":[{"workspaceId":"ws-b","epoch":0,"active":true},{"workspaceId":"ws-a","epoch":0,"active":true}]})",
                R"({"ok":true,"workspaces":[{"workspaceId":"ws-a","epoch":0,"active":true},]})",
                std::string(65537, ' ')
            };
            for (const auto& text : invalid) { const auto parsed = decodeR05List(text); require(!parsed.ok && parsed.workspaces.empty(), "refuse entire malformed projection"); }
        });
        test("bounded row and byte counts", [] {
            std::string rows = "{\"ok\":true,\"workspaces\":[";
            for (unsigned i = 0; i < 256; ++i) {
                if (i) rows += ',';
                rows += "{\"workspaceId\":\"w" + std::to_string(1000 + i) + "\",\"epoch\":0,\"active\":true}";
            }
            const auto valid = rows + "]}";
            require(decodeR05List(valid).workspaces.size() == 256, "maximum grant count supported");
            require(!decodeR05List(rows + ",{\"workspaceId\":\"w9999\",\"epoch\":0,\"active\":true}]}").ok, "257th workspace refused");
            require(decodeR05List(valid + std::string(65536 - valid.size(), ' ')).ok, "exact byte limit");
            require(!decodeR05List(valid + std::string(65537 - valid.size(), ' ')).ok, "byte limit overflow");
        });
        test("async gateway never populates devices or authority from UI roles", [] {
            auto channel = std::make_shared<TestChannel>(); auto transport = makeR05Transport(config(), channel, [] { return 123456; });
            auto first = transport->snapshot(Role::Admin); require(!first.connected && first.devices.empty() && first.workspaces.empty(), "initial disconnected has no demo");
            channel->send({200, projection(), {}});
            const auto snap = waitFor(*transport, [](const auto& s) { return s.connected; });
            require(snap.mode == Mode::Live && snap.workspaces.size() == 1 && snap.devices.empty(), "workspace is not a measured device");
            require(snap.organizations.empty() && snap.people.empty() && snap.connections.empty() && snap.personas.empty(), "no fabricated hierarchy or roles");
            require(snap.sourceObservedAt == 123456 && snap.sourceIsolatedLab, "receipt provenance explicit");
            require(snap.persona.grants.empty() && snap.persona.role == Role::Employee, "no inferred permissions");
            require(transport->snapshot(Role::Employee).persona.id == snap.persona.id, "UI persona cannot change service identity");
            require(!transport->can(Role::Admin, "workspace.freeze", "ws-a"), "all writes unsupported");
            Command cmd; cmd.action = "workspace.freeze"; cmd.target = "ws-a";
            require(!transport->execute(Role::Admin, cmd).ok, "mutation never sent");
            std::lock_guard lock(channel->mutex); require(channel->requests.size() == 1 && channel->requests[0] == R05ListRequest, "only exact documented list envelope");
        });
        test("revocation and invalid response clear previously visible rows", [] {
            auto channel = std::make_shared<TestChannel>(); auto transport = makeR05Transport(config(), channel);
            channel->send({200, projection(), {}}); auto snap = waitFor(*transport, [](const auto& s) { return s.connected; });
            auto revision = snap.revision; channel->send({403, "secret error must not be surfaced", {}});
            snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; });
            require(!snap.connected && snap.workspaces.empty() && snap.sourceObservedAt == 0, "revoked rows cleared");
            require(snap.message.find("secret") == std::string::npos, "server text not exposed");
            channel->send({200, projection(1, false), {}}); snap = waitFor(*transport, [](const auto& s) { return s.connected; });
            require(!snap.workspaces.front().desiredActive, "fresh scoped recovery");
            revision = snap.revision; channel->send({200, "{}", {}});
            snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; });
            require(!snap.connected && snap.workspaces.empty(), "invalid response has no stale visible data");
        });
        test("stale epochs and same-epoch state changes refused", [] {
            auto channel = std::make_shared<TestChannel>(); auto transport = makeR05Transport(config(), channel);
            channel->send({200, projection(9), {}}); auto snap = waitFor(*transport, [](const auto& s) { return s.connected; });
            auto revision = snap.revision; channel->send({200, projection(8), {}});
            snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; }); require(!snap.connected, "old epoch refused");
            revision = snap.revision; channel->send({200, projection(9, false), {}});
            snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; }); require(!snap.connected, "same epoch changed active refused");
            channel->send({200, projection(10, false), {}}); snap = waitFor(*transport, [](const auto& s) { return s.connected; }); require(snap.workspaces.front().epoch == 10, "new epoch recovers");
        });
        test("authenticated empty projection and HTTP status gate replace cached rows", [] {
            auto channel = std::make_shared<TestChannel>(); auto transport = makeR05Transport(config(), channel);
            channel->send({200, projection(11), {}});
            auto snap = waitFor(*transport, [](const auto& s) { return s.connected; });
            for (unsigned status : {201u, 204u, 302u, 401u, 403u, 500u}) {
                const auto revision = snap.revision;
                channel->send({status, projection(12), {}});
                snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; });
                require(!snap.connected && snap.workspaces.empty() && snap.sourceObservedAt == 0, "non-200 never publishes valid-looking body");
                require(!snap.sources.front().available, "source unavailable after non-200");
                require(snap.sources.front().message == ((status == 401 || status == 403) ? "denied" : "unavailable"), "fixed status classification");
                channel->send({200, projection(11), {}});
                snap = waitFor(*transport, [](const auto& s) { return s.connected; });
                require(snap.workspaces.size() == 1, "valid reply restores scope");
            }
            auto revision = snap.revision;
            channel->send({200, R"({"ok":true,"workspaces":[]})", {}});
            snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; });
            require(snap.connected && snap.workspaces.empty() && snap.sources.front().available, "authenticated empty scope replaces old rows");
            revision = snap.revision;
            channel->send({200, R"({"ok":false,"reason":"denied"})", {}});
            snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; });
            require(!snap.connected && snap.workspaces.empty() && !snap.sources.front().available, "application denial clears source");
            require(snap.sources.front().message == "denied", "application denial classified");
        });
        test("scope removal does not erase known epoch within a connection", [] {
            auto channel = std::make_shared<TestChannel>(); auto transport = makeR05Transport(config(), channel);
            channel->send({200, projection(9), {}});
            auto snap = waitFor(*transport, [](const auto& s) { return s.connected; });
            auto revision = snap.revision;
            channel->send({200, R"({"ok":true,"workspaces":[]})", {}});
            snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; });
            require(snap.connected && snap.workspaces.empty(), "scope reduction clears visible rows");
            revision = snap.revision; channel->send({200, projection(8), {}});
            snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; });
            require(!snap.connected && snap.workspaces.empty(), "known older epoch rejected after absence");
            revision = snap.revision; channel->send({200, projection(9, false), {}});
            snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; });
            require(!snap.connected && snap.workspaces.empty(), "same epoch changed state rejected after absence");
            channel->send({200, projection(10, false), {}});
            snap = waitFor(*transport, [](const auto& s) { return s.connected; });
            require(snap.workspaces.size() == 1 && snap.workspaces[0].epoch == 10 && !snap.workspaces[0].desiredActive,
                    "current authorized state recovers");
        });
        test("mixed stale receipt cannot advance any workspace epoch", [] {
            auto channel = std::make_shared<TestChannel>(); auto transport = makeR05Transport(config(), channel);
            channel->send({200, R"({"ok":true,"workspaces":[{"workspaceId":"ws-a","epoch":4,"active":true},{"workspaceId":"ws-b","epoch":9,"active":true}]})", {}});
            auto snap = waitFor(*transport, [](const auto& s) { return s.connected; });
            auto revision = snap.revision;
            channel->send({200, R"({"ok":true,"workspaces":[{"workspaceId":"ws-a","epoch":5,"active":false},{"workspaceId":"ws-b","epoch":8,"active":true}]})", {}});
            snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; });
            require(!snap.connected && snap.workspaces.empty() && snap.sourceObservedAt == 0, "mixed stale receipt entirely hidden");
            require(!snap.sources.front().available && snap.sources.front().message == "stale_epoch", "fixed stale reason");
            channel->send({200, R"({"ok":true,"workspaces":[{"workspaceId":"ws-a","epoch":4,"active":true},{"workspaceId":"ws-b","epoch":9,"active":true}]})", {}});
            snap = waitFor(*transport, [](const auto& s) { return s.connected; });
            require(snap.workspaces.size() == 2 && snap.workspaces[0].epoch == 4 && snap.workspaces[0].desiredActive, "rejected receipt did not advance first row");
            revision = snap.revision;
            channel->send({200, R"({"ok":true,"workspaces":[{"workspaceId":"ws-a","epoch":5,"active":false},{"workspaceId":"ws-b","epoch":10,"active":false}]})", {}});
            snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; });
            require(snap.connected && snap.workspaces.size() == 2 && snap.workspaces[0].epoch == 5 && snap.workspaces[1].epoch == 10 && !snap.workspaces[0].desiredActive && !snap.workspaces[1].desiredActive, "fresh complete receipt commits");
        });
        test("bounded epoch history rejects excess distinct IDs atomically", [] {
            auto channel = std::make_shared<TestChannel>(); auto transport = makeR05Transport(config(), channel);
            static_assert(GatewayEpochHistoryLimit % GatewayWorkspaceLimit == 0);
            auto snap = transport->snapshot(Role::Admin);
            for (std::size_t start = 0; start < GatewayEpochHistoryLimit; start += GatewayWorkspaceLimit) {
                std::string list = R"({"ok":true,"workspaces":[)";
                for (std::size_t i = start; i < start + GatewayWorkspaceLimit; ++i) {
                    if (i != start) list += ',';
                    list += R"({"workspaceId":"w)" + std::to_string(10000 + i) + R"(","epoch":1,"active":true})";
                }
                list += "]}";
                const auto revision = snap.revision; channel->send({200, std::move(list), {}});
                snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; });
                require(snap.connected && snap.workspaces.size() == GatewayWorkspaceLimit, "history accepts full bounded batches");
            }
            auto revision = snap.revision;
            channel->send({200, R"({"ok":true,"workspaces":[{"workspaceId":"w10000","epoch":2,"active":false},{"workspaceId":"z-new","epoch":0,"active":true}]})", {}});
            snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; });
            require(!snap.connected && snap.workspaces.empty() && snap.sources.front().message == "epoch_history_limit", "over-budget list hidden");
            revision = snap.revision;
            channel->send({200, R"({"ok":true,"workspaces":[{"workspaceId":"w10000","epoch":1,"active":true}]})", {}});
            snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; });
            require(snap.connected && snap.workspaces.size() == 1 && snap.workspaces[0].epoch == 1, "over-budget response did not advance known epoch");
        });
        test("monotonic freshness expires without socket completion", [] {
            auto channel = std::make_shared<TestChannel>(); auto options = config(); options.freshnessMs = 100;
            auto transport = makeR05Transport(options, channel); channel->send({200, projection(), {}});
            auto snap = waitFor(*transport, [](const auto& s) { return s.connected; }); const auto revision = snap.revision;
            snap = waitFor(*transport, [&](const auto& s) { return !s.connected && s.revision > revision; });
            require(snap.workspaces.empty() && snap.sources.front().message == "stale", "freshness independent of pending request");
        });
        test("stop and replacement fence late responses and preserve mode separation", [] {
            auto channel = std::make_shared<TestChannel>(); auto transport = makeR05Transport(config(), channel);
            transport->stop(); channel->send({200, projection(), {}});
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
            require(!transport->snapshot(Role::Admin).connected && transport->snapshot(Role::Admin).workspaces.empty(), "stopped transport cannot republish");
            Core core; require(core.snapshot().devices.size() == 15, "demo intact");
            core.installLiveTransport(std::move(transport)); require(core.mode() == Mode::Live && core.snapshot().devices.empty(), "live installation clears demo");
            core.disconnectLive(); require(!core.snapshot().connected && core.snapshot().workspaces.empty(), "disconnect is empty");
            bool refused = false; try { core.installLiveTransport(makeDemoTransport()); } catch (const std::invalid_argument&) { refused = true; }
            require(refused && core.mode() == Mode::Live && core.snapshot().devices.empty(), "demo cannot masquerade as Live");
            core.setMode(Mode::Demo); require(core.snapshot().devices.size() == 15, "explicit return to demo");
        });
        test("unexpected channel diagnostics never expose arbitrary text", [] {
            auto channel = std::make_shared<TestChannel>(); auto transport = makeR05Transport(config(), channel);
            channel->send({200, projection(), {}});
            auto snap = waitFor(*transport, [](const auto& s) { return s.connected; });
            auto revision = snap.revision;
            channel->send({0, {}, "synthetic-private-diagnostic"});
            snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; });
            require(!snap.connected && snap.workspaces.empty() && snap.sourceObservedAt == 0, "unexpected diagnostic fails closed");
            require(snap.sources.front().message == "unavailable", "arbitrary diagnostic not reflected");
            revision = snap.revision;
            channel->send({0, {}, "credential_unavailable"});
            snap = waitFor(*transport, [&](const auto& s) { return s.revision > revision; });
            require(snap.sources.front().message == "credential_unavailable", "known local diagnostic retained");
            channel->send({200, projection(1), {}});
            snap = waitFor(*transport, [](const auto& s) { return s.connected; });
            require(snap.workspaces.size() == 1, "valid response recovers");
        });
        test("credential moves and invalid configuration", [] {
            const std::uint8_t secret[] = {1,2,3}; GatewayCredential first(secret); GatewayCredential second(std::move(first));
            require(second.bytes.size() == 3 && first.bytes.empty(), "credential moved"); second.clear(); require(second.bytes.empty(), "credential clear");
            for (const auto& bad : {LiveConfig{"",false,100,100}, LiveConfig{"x",false,0,100}, LiveConfig{"x",false,200,100}}) {
                bool refused = false; try { auto transport = makeR05Transport(bad, std::make_shared<TestChannel>()); } catch (const std::invalid_argument&) { refused = true; }
                require(refused, "invalid bound refused");
            }
        });
        std::cout << "{\"cases\":" << cases << ",\"checks\":" << checks << ",\"ok\":true}\n"; return 0;
    } catch (const std::exception& error) { std::cerr << "FAIL " << error.what() << '\n'; return 1; }
}
