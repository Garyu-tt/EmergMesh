#include "emergmesh/core.hpp"
#include "../src/internal.hpp"

#include <algorithm>
#include <atomic>
#include <cstdlib>
#include <functional>
#include <iostream>
#include <limits>
#include <set>
#include <stdexcept>
#include <thread>
#include <utility>

using namespace emergmesh;
namespace {
std::size_t cases = 0, checks = 0;
void require(bool condition, const char* message) { ++checks; if (!condition) throw std::runtime_error(message); }
void test(const char* name, const std::function<void()>& run) { run(); ++cases; std::cout << "PASS " << name << '\n'; }
template<class T> const T& byId(const std::vector<T>& values, const std::string& id) {
    const auto found = std::find_if(values.begin(), values.end(), [&](const T& value) { return value.id == id; });
    if (found == values.end()) throw std::runtime_error("test resource missing: " + id);
    return *found;
}
bool includes(const std::vector<std::string>& values, const std::string& value) { return std::find(values.begin(), values.end(), value) != values.end(); }
Command command(Core& core, std::string action, std::string target = {}, std::map<std::string, std::string> input = {}, std::string requestId = {}) {
    Command result; result.action = std::move(action); result.target = std::move(target); result.input = std::move(input); result.requestId = std::move(requestId);
    const auto state = core.snapshot(); result.expectedInstanceId = state.instanceId;
    for (const auto& device : state.devices) if (device.id == result.target) result.expectedVersion = device.version;
    for (const auto& task : state.tasks) if (task.id == result.target) result.expectedVersion = task.version;
    for (const auto& request : state.requests) if (request.id == result.target) result.expectedVersion = request.version;
    for (const auto& policy : state.policies) if (policy.id == result.target) result.expectedVersion = policy.version;
    return result;
}
const detail::ReadAdapter noRead = [](const Principal&, const Device&, const Command&, std::int64_t) { Result result; result.ok = true; return result; };
}
int main() {
    try {
        test("fixture completeness and detached projections", [] {
            Core core; auto snapshot = core.snapshot();
            require(snapshot.mode == Mode::Demo && snapshot.connected, "demo connection");
            require(snapshot.devices.size() == 15 && snapshot.people.size() == 9, "fixture counts");
            require(snapshot.organizations.size() == 2 && snapshot.departments.size() == 4, "organization counts");
            require(snapshot.connections.size() == 14 && snapshot.tasks.size() == 7, "graph and tasks");
            require(snapshot.requests.size() == 4 && snapshot.policies.size() == 6, "requests policies");
            require(snapshot.reports.size() == 4 && snapshot.integrations.size() == 8, "reports adapters");
            require(snapshot.personas.size() == 4 && !snapshot.instanceId.empty(), "scenario choices");
            for (const auto& persona : snapshot.personas) require(persona.grants.empty(), "scenario choice must not carry authority");
            snapshot.devices.front().name = "Changed outside service";
            require(core.snapshot().devices.front().name != "Changed outside service", "projection is a copy");
            require(byId(snapshot.devices, "ws-anna").allowedTabs.size() == 9, "admin has all nine supported tabs");
            require(byId(snapshot.devices, "ipmi-node").cpu == -1, "unknown metrics are not zero");
        });
        test("all four role projections", [] {
            Core core;
            for (const auto& [role, count] : {std::pair{Role::Admin, 15u}, {Role::Manager, 13u}, {Role::Lead, 7u}, {Role::Employee, 3u}}) {
                core.setRole(role); const auto snapshot = core.snapshot(); require(snapshot.devices.size() == count, "role-scoped device count");
                std::set<std::string> ids; for (const auto& device : snapshot.devices) ids.insert(device.id);
                for (const auto& link : snapshot.connections) require(ids.contains(link.source) && ids.contains(link.target), "no graph endpoint leaks");
            }
            const auto employee = core.snapshot(); require(employee.people.size() == 3, "employee sees permitted colleagues");
            require(employee.tasks.size() == 2 && employee.requests.size() == 1, "employee private task/request projection");
            require(employee.reports.size() == 1 && employee.connections.size() == 2, "employee private reports and graph");
            for (const auto& device : employee.devices) require(device.address.empty(), "employee address redaction");
        });
        test("permission and scope remain paired", [] {
            Principal p; p.id = "one"; p.organizationId = "a";
            Scope orgA; orgA.kind = ScopeKind::Organization; orgA.organizationId = "a";
            Scope orgB = orgA; orgB.organizationId = "b";
            p.grants = {{"device.read", orgA}, {"device.manage", orgB}};
            Device a; a.id = "a-device"; a.organizationId = "a"; a.capabilities = {"settings"};
            require(permitted(p, "device.read", a), "read allowed in A");
            require(!permitted(p, "device.manage", a), "B manage cannot mix with A scope");
            require(!deviceActionAllowed(p, "device.update", a), "capability does not confer authority");
            Scope resource; resource.kind = ScopeKind::Resource; resource.resourceId = a.id;
            p.grants.push_back({"device.manage", resource}); require(deviceActionAllowed(p, "device.update", a), "resource grant works");
        });
        test("owner grants require a known organization", [] {
            Principal principal; principal.id = "owner";
            Scope scope; scope.kind = ScopeKind::Owner; scope.ownerId = principal.id;
            principal.grants = {{"device.read", scope}, {"device.manage", scope}};
            Device device; device.id = "device"; device.ownerId = principal.id;
            device.capabilities = {"settings"};
            require(!permitted(principal, "device.read", device), "missing organization cannot match owner scope");
            require(!deviceActionAllowed(principal, "device.update", device), "missing tenant cannot authorize management");
            principal.organizationId = "tenant-a";
            require(!permitted(principal, "device.read", device), "missing resource organization refused");
            device.organizationId = "tenant-b";
            require(!permitted(principal, "device.read", device), "foreign tenant refused");
            device.organizationId = principal.organizationId;
            require(deviceActionAllowed(principal, "device.update", device), "known matching owner tenant allowed");
            device.ownerId = "other"; device.assignedTo = {principal.id};
            require(deviceActionAllowed(principal, "device.update", device), "known matching assignee tenant allowed");
            principal.organizationId.clear(); device.organizationId.clear();
            require(!permitted(principal, "device.read", device), "missing organization cannot match assigned owner scope");
        });
        test("manager and lead do not inherit technical privileges", [] {
            Core core(Mode::Demo, Role::Manager);
            require(!core.can("terminal.run", "pve-core"), "manager not infrastructure operator");
            require(!core.can("session.request", "ws-anna"), "manager cannot screen staff by title");
            core.setRole(Role::Lead); require(!core.can("terminal.run", "ws-anna"), "lead cannot terminal other owner");
            require(core.can("terminal.run", "ws-daniel"), "lead can own workstation");
            require(!core.can("request.resolve", "req-3"), "lead denied other department");
            require(core.can("request.resolve", "req-1"), "lead may manage team request");
            core.setRole(Role::Employee); require(!core.can("terminal.run", "ws-eva"), "cross-tenant denied");
        });
        test("technical capabilities intersect with grants", [] {
            Core core; auto snapshot = core.snapshot();
            require(!includes(byId(snapshot.devices, "lxc-dev").allowedTabs, "desktop"), "container has no desktop");
            require(!core.can("session.request", "lxc-dev"), "unsupported remote command refused");
            require(!core.can("terminal.run", "phone-anna"), "Android has no terminal capability");
            core.setRole(Role::Employee); snapshot = core.snapshot();
            require(!includes(byId(snapshot.devices, "ws-anna").allowedTabs, "settings"), "employee settings hidden by service");
            require(byId(snapshot.devices, "ws-anna").services.empty(), "unauthorized service projection removed");
        });
        test("versioned rename and exact authorized replay", [] {
            Core core; auto update = command(core, "device.update", "ws-anna", {{"name", "Рабочее место Ω"}}, "rename-1");
            const auto first = core.execute(update); require(first.ok && !first.replayed, "first rename");
            require(byId(first.snapshot.devices, "ws-anna").name == "Рабочее место Ω", "unicode name retained");
            const auto replay = core.execute(update); require(replay.ok && replay.replayed, "exact replay");
            require(first.snapshot.revision == replay.snapshot.revision, "replay no additional mutation");
            update.input["name"] = "Different"; require(!core.execute(update).ok, "same ID changed payload denied");
            update.requestId = "rename-2"; require(!core.execute(update).ok, "new ID stale version denied");
        });
        test("historical versioned receipt returns current state without rewinding", [] {
            Core core;
            auto first = command(core, "device.update", "ws-anna", {{"name", "First name"}}, "rename-history-1");
            const auto accepted = core.execute(first);
            require(accepted.ok && !accepted.replayed, "first rename accepted");
            auto second = command(core, "device.update", "ws-anna", {{"name", "Second name"}}, "rename-history-2");
            const auto current = core.execute(second);
            require(current.ok && !current.replayed, "second rename accepted");
            require(byId(current.snapshot.devices, "ws-anna").version == 3, "two mutations committed");
            const auto replay = core.execute(first);
            require(replay.ok && replay.replayed, "historical receipt acknowledged");
            require(replay.snapshot.revision == current.snapshot.revision &&
                    byId(replay.snapshot.devices, "ws-anna").version == 3 &&
                    byId(replay.snapshot.devices, "ws-anna").name == "Second name",
                    "historical receipt projects current state");
            auto changed = first; changed.expectedVersion = 3;
            const auto conflict = core.execute(changed);
            require(!conflict.ok && !conflict.replayed && conflict.error == "conflict",
                    "receipt cannot be repurposed with a current version");
            require(core.execute(first).replayed, "original receipt retained");
            auto stale = first; stale.requestId = "rename-history-fresh";
            require(!core.execute(stale).ok, "new receipt cannot bypass version gate");
            const auto after = core.snapshot();
            require(after.revision == current.snapshot.revision &&
                    byId(after.devices, "ws-anna").version == 3 &&
                    byId(after.devices, "ws-anna").name == "Second name",
                    "replays and refusals preserve latest mutation");
            auto third = command(core, "device.update", "ws-anna", {{"name", "Third name"}}, "rename-history-3");
            const auto latest = core.execute(third);
            require(latest.ok && !latest.replayed, "fresh current-version mutation after conflict");
            require(byId(latest.snapshot.devices, "ws-anna").version == 4, "third mutation increments version once");
            for (const auto& previous : {first, second, third}) {
                const auto historical = core.execute(previous);
                require(historical.ok && historical.replayed, "each original receipt remains replayable");
                require(historical.snapshot.revision == latest.snapshot.revision &&
                        byId(historical.snapshot.devices, "ws-anna").version == 4 &&
                        byId(historical.snapshot.devices, "ws-anna").name == "Third name",
                        "replay cannot rewind third mutation");
            }
        });
        test("mutation requires version and invalid text is atomic", [] {
            Core core; auto request = command(core, "device.update", "ws-anna", {{"name", "Valid name"}});
            const auto before = core.snapshot(); request.expectedVersion.reset(); require(!core.execute(request).ok, "missing version refused");
            request.expectedVersion = 1; request.input["name"] = std::string("\xc0\xaf", 2); require(!core.execute(request).ok, "malformed UTF8 refused");
            request.input["name"] = " "; require(!core.execute(request).ok, "blank text refused");
            require(core.snapshot().revision == before.revision && byId(core.snapshot().devices, "ws-anna").version == 1, "invalid command has no write");
        });
        test("concurrent same-version writes have one winner", [] {
            Core core;
            auto a = command(core, "device.update", "ws-anna", {{"name", "First title"}}, "concurrent-a");
            auto b = a; b.requestId = "concurrent-b"; b.input["name"] = "Second title";
            Result ra, rb; std::thread ta([&] { ra = core.execute(a); }); std::thread tb([&] { rb = core.execute(b); }); ta.join(); tb.join();
            require(ra.ok != rb.ok, "one CAS winner");
            require(byId(core.snapshot().devices, "ws-anna").version == 2, "single increment");
            const auto winner = ra.ok ? a : b;
            auto loser = ra.ok ? b : a;
            const auto won = core.snapshot();
            require(byId(won.devices, "ws-anna").name == winner.input.at("name"), "winner payload committed");
            loser.expectedVersion = byId(won.devices, "ws-anna").version;
            const auto retried = core.execute(loser);
            require(retried.ok && !retried.replayed, "losing CAS ID remains available for corrected retry");
            require(byId(retried.snapshot.devices, "ws-anna").version == 3 &&
                    byId(retried.snapshot.devices, "ws-anna").name == loser.input.at("name"),
                    "corrected retry commits exactly once");
            const auto repeated = core.execute(loser);
            const auto historical = core.execute(winner);
            require(repeated.ok && repeated.replayed && historical.ok && historical.replayed,
                    "both successful receipts replay");
            require(historical.snapshot.revision == retried.snapshot.revision &&
                    byId(historical.snapshot.devices, "ws-anna").version == 3 &&
                    byId(historical.snapshot.devices, "ws-anna").name == loser.input.at("name"),
                    "historical winner does not rewind corrected retry");
        });
        test("concurrent conflicting receipt ID binds exactly one payload", [] {
            Core core;
            const auto before = core.snapshot();
            auto a = command(core, "device.update", "ws-anna", {{"name", "Receipt A"}}, "concurrent-shared");
            auto b = a; b.input["name"] = "Receipt B";
            Result ra, rb;
            std::thread ta([&] { ra = core.execute(a); });
            std::thread tb([&] { rb = core.execute(b); });
            ta.join(); tb.join();
            require(ra.ok != rb.ok && !ra.replayed && !rb.replayed, "one shared-ID payload wins");
            const auto& winner = ra.ok ? a : b;
            auto loser = ra.ok ? b : a;
            require((ra.ok ? rb : ra).error == "conflict", "conflicting ID refused");
            const auto committed = core.snapshot();
            require(committed.revision == before.revision + 1 &&
                    byId(committed.devices, "ws-anna").version == 2 &&
                    byId(committed.devices, "ws-anna").name == winner.input.at("name"),
                    "one payload committed");
            loser.expectedVersion = 2;
            require(!core.execute(loser).ok, "correct version cannot repurpose committed ID");
            Result r1, r2;
            std::thread t1([&] { r1 = core.execute(winner); });
            std::thread t2([&] { r2 = core.execute(winner); });
            t1.join(); t2.join();
            require(r1.ok && r1.replayed && r2.ok && r2.replayed, "concurrent exact replays both acknowledged");
            const auto after = core.snapshot();
            require(after.revision == committed.revision &&
                    byId(after.devices, "ws-anna").version == 2 &&
                    byId(after.devices, "ws-anna").name == winner.input.at("name"),
                    "conflict and exact replays cannot mutate committed payload");
        });
        test("authorization checked before replay after grant revocation", [] {
            auto model = detail::demoModel(); Command request; request.action = "device.update"; request.target = "ws-anna"; request.input["name"] = "Authorized"; request.requestId = "grant-replay"; request.expectedVersion = 1;
            require(detail::dispatch(model, Role::Admin, request, 1000, noRead).ok, "initial authorized command");
            const auto grants = model.principals.at(Role::Admin).grants; model.principals.at(Role::Admin).grants.clear();
            const auto denied = detail::dispatch(model, Role::Admin, request, 1000, noRead); require(!denied.ok && denied.error == "denied", "old receipt is not a grant");
            model.principals.at(Role::Admin).grants = grants; const auto replay = detail::dispatch(model, Role::Admin, request, 1000, noRead); require(replay.ok && replay.replayed, "fresh authority permits exact replay");
        });
        test("session receipts require current authority and endpoint availability", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna"; request.requestId = "auth-request";
            const auto pending = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(pending.ok, "initial request");
            Command consent; consent.action = "session.consent"; consent.target = pending.sessionId;
            consent.requestId = "auth-consent"; consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            const auto accepted = detail::dispatch(model, Role::Employee, consent, 1001, noRead);
            require(accepted.ok, "initial consent");
            const auto expiry = byId(accepted.snapshot.sessions, pending.sessionId).expiresAt;
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto receipts = model.receipts.size();
            const auto grants = model.principals.at(Role::Employee).grants;
            model.principals.at(Role::Employee).grants.clear();
            for (const auto& cmd : {request, consent}) {
                const auto denied = detail::dispatch(model, Role::Employee, cmd, 1002, noRead);
                require(!denied.ok && !denied.replayed && denied.error == "denied", "receipt does not restore revoked grant");
            }
            model.principals.at(Role::Employee).grants = grants;
            for (auto& device : model.state.devices) if (device.id == "ws-anna") device.status = "offline";
            for (const auto& cmd : {request, consent}) {
                const auto unavailable = detail::dispatch(model, Role::Employee, cmd, 1003, noRead);
                require(!unavailable.ok && !unavailable.replayed && unavailable.error == "unavailable", "receipt cannot bypass offline gate");
            }
            require(model.state.revision == revision && model.sequence == sequence &&
                    model.receipts.size() == receipts, "rejected replays do not mutate model");
            for (auto& device : model.state.devices) if (device.id == "ws-anna") device.status = "online";
            for (const auto& cmd : {request, consent}) {
                const auto restored = detail::dispatch(model, Role::Employee, cmd, 1003, noRead);
                require(restored.ok && restored.replayed && restored.sessionId == pending.sessionId,
                        "restored authority and availability permit original receipt");
                const auto& session = byId(restored.snapshot.sessions, pending.sessionId);
                require(session.status == "active" && session.expiresAt == expiry,
                        "restored receipt cannot renew active consent");
            }
            require(model.state.revision == revision && model.sequence == sequence &&
                    model.receipts.size() == receipts, "restored replays preserve counters and journal");
            for (auto& device : model.state.devices) if (device.id == "ws-anna") device.status = "offline";
            Command stop; stop.action = "session.stop"; stop.target = "ws-anna"; stop.requestId = "auth-stop";
            const auto stopped = detail::dispatch(model, Role::Employee, stop, 1004, noRead);
            require(stopped.ok && byId(stopped.snapshot.sessions, pending.sessionId).status == "stopped", "offline endpoint remains revocable");
            const auto replayed = detail::dispatch(model, Role::Employee, stop, 1005, noRead);
            require(replayed.ok && replayed.replayed && replayed.snapshot.revision == stopped.snapshot.revision, "offline stop receipt remains idempotent");
            for (auto& device : model.state.devices) if (device.id == "ws-anna") device.status = "online";
            const auto staleRequest = detail::dispatch(model, Role::Employee, request, 1006, noRead);
            const auto staleConsent = detail::dispatch(model, Role::Employee, consent, 1006, noRead);
            require(!staleRequest.ok && !staleConsent.ok && !staleRequest.replayed && !staleConsent.replayed,
                    "restored availability cannot revive stopped session");
            require(byId(staleRequest.snapshot.sessions, pending.sessionId).expiresAt == expiry &&
                    byId(staleRequest.snapshot.sessions, pending.sessionId).status == "stopped",
                    "original deadline and stopped state retained");
        });
        test("receipt identities are unambiguous across principals", [] {
            auto model = detail::demoModel();
            model.principals.at(Role::Admin).id = "tenant:anna";
            model.principals.at(Role::Employee).id = "tenant";
            Command admin; admin.action = "session.request"; admin.target = "ws-anna"; admin.requestId = "op";
            Command employee = admin; employee.requestId = "anna:op";
            const auto first = detail::dispatch(model, Role::Admin, admin, 1000, noRead);
            require(first.ok && !first.replayed, "first principal creates receipt");
            const auto second = detail::dispatch(model, Role::Employee, employee, 1001, noRead);
            require(second.ok && !second.replayed && second.sessionId != first.sessionId,
                    "distinct principal/request pairs cannot share a receipt");
            require(model.receipts.size() == 2, "both receipts retained");
            const auto firstReplay = detail::dispatch(model, Role::Admin, admin, 1002, noRead);
            const auto secondReplay = detail::dispatch(model, Role::Employee, employee, 1002, noRead);
            require(firstReplay.ok && firstReplay.replayed && firstReplay.sessionId == first.sessionId,
                    "first principal replays only own receipt");
            require(secondReplay.ok && secondReplay.replayed && secondReplay.sessionId == second.sessionId,
                    "second principal replays only own receipt");
        });
        test("colliding legacy stop keys cannot suppress a fresh revocation", [] {
            auto model = detail::demoModel();
            model.principals.at(Role::Admin).id = "tenant:anna";
            model.principals.at(Role::Employee).id = "tenant";
            Command admin; admin.action = "session.stop"; admin.target = "ws-anna"; admin.requestId = "stop";
            const auto first = detail::dispatch(model, Role::Admin, admin, 1000, noRead);
            require(first.ok && !first.replayed, "first principal stops device");
            Command request; request.action = "session.request"; request.target = "ws-anna"; request.requestId = "new-session";
            const auto pending = detail::dispatch(model, Role::Employee, request, 1001, noRead);
            require(pending.ok && byId(pending.snapshot.sessions, pending.sessionId).status == "pending", "fresh pending session");
            auto employee = admin; employee.requestId = "anna:stop";
            const auto before = model.generations.at("ws-anna");
            const auto revoked = detail::dispatch(model, Role::Employee, employee, 1002, noRead);
            require(revoked.ok && !revoked.replayed && byId(revoked.snapshot.sessions, pending.sessionId).status == "stopped", "independent stop must revoke fresh session");
            require(model.generations.at("ws-anna") == before + 1 && model.receipts.size() == 3, "independent stop recorded exactly once");
            const auto replay = detail::dispatch(model, Role::Employee, employee, 1003, noRead);
            require(replay.ok && replay.replayed && model.generations.at("ws-anna") == before + 1, "own stop replays without changing generation");
        });
        test("receipt key cannot be reused across session actions", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna"; request.requestId = "cross-action";
            const auto pending = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(pending.ok && !pending.replayed, "initial request recorded");
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto count = model.receipts.size();
            const auto generation = model.generations.at("ws-anna");
            Command consent; consent.action = "session.consent"; consent.target = pending.sessionId;
            consent.requestId = request.requestId; consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            Command stop; stop.action = "session.stop"; stop.target = "ws-anna"; stop.requestId = request.requestId;
            for (const auto& changed : {consent, stop}) {
                const auto refused = detail::dispatch(model, Role::Employee, changed, 1001, noRead);
                require(!refused.ok && !refused.replayed && refused.error == "conflict", "cross-action key reuse refused");
                require(model.state.revision == revision && model.sequence == sequence &&
                        model.receipts.size() == count && model.generations.at("ws-anna") == generation &&
                        byId(refused.snapshot.sessions, pending.sessionId).status == "pending", "conflict preserves pending state");
            }
            const auto replay = detail::dispatch(model, Role::Employee, request, 1002, noRead);
            require(replay.ok && replay.replayed && replay.sessionId == pending.sessionId, "original request receipt survives");
            consent.requestId = "cross-action-consent";
            require(detail::dispatch(model, Role::Employee, consent, 1003, noRead).ok, "fresh consent succeeds");
            stop.requestId = "cross-action-stop";
            const auto stopped = detail::dispatch(model, Role::Employee, stop, 1004, noRead);
            require(stopped.ok && !stopped.replayed && byId(stopped.snapshot.sessions, pending.sessionId).status == "stopped", "fresh stop revokes consent");
            require(!detail::dispatch(model, Role::Employee, request, 1005, noRead).ok, "old request cannot resurrect stopped session");
        });
        test("explicit remote consent and stop generation", [] {
            std::int64_t now = 100000; Core core(Mode::Demo, Role::Employee, [&] { return now; });
            auto request = command(core, "session.request", "ws-anna", {}, "session-request"); const auto pending = core.execute(request); require(pending.ok, "request accepted");
            const auto& pendingSession = byId(pending.snapshot.sessions, pending.sessionId); require(pendingSession.status == "pending", "does not auto connect");
            auto consent = command(core, "session.consent", pending.sessionId, {{"approved", "true"}}, "consent"); require(!core.execute(consent).ok, "missing modeled owner consent refused");
            consent.input["demoOwnerConsent"] = "true"; const auto accepted = core.execute(consent); require(accepted.ok && byId(accepted.snapshot.sessions, pending.sessionId).status == "active", "explicit grant connects");
            const auto replay = core.execute(consent); require(replay.ok && replay.replayed, "active consent replay is authorized and idempotent");
            const auto stop = core.execute(command(core, "session.stop", "ws-anna", {{"local", "true"}}, "stop")); require(stop.ok, "local stop accepted");
            require(byId(stop.snapshot.sessions, pending.sessionId).status == "stopped", "endpoint stopped");
            require(!core.execute(request).ok && !core.execute(consent).ok, "old request/consent cannot revive");
            const auto next = core.execute(command(core, "session.request", "ws-anna", {}, "new-session")); require(next.ok && next.sessionId != pending.sessionId, "new request created");
            require(byId(next.snapshot.sessions, next.sessionId).status == "pending" && byId(next.snapshot.sessions, next.sessionId).generation == 1, "fresh generation requires consent");
        });
        test("old stop receipt cannot acknowledge a newly authorized session", [] {
            Core core(Mode::Demo, Role::Employee);
            const auto first = core.execute(command(core, "session.request", "ws-anna", {}, "first"));
            require(first.ok, "first request");
            auto stop = command(core, "session.stop", "ws-anna", {{"local", "true"}}, "old-stop");
            require(core.execute(stop).ok, "initial stop");
            const auto replay = core.execute(stop);
            require(replay.ok && replay.replayed, "exact replay while endpoint remains stopped");
            const auto second = core.execute(command(core, "session.request", "ws-anna", {}, "second"));
            require(second.ok && second.sessionId != first.sessionId, "new generation");
            const auto pendingRevision = core.snapshot().revision;
            const auto stalePending = core.execute(stop);
            require(!stalePending.ok && stalePending.error == "conflict", "old stop cannot acknowledge pending session");
            require(stalePending.snapshot.revision == pendingRevision, "old stop does not mutate new generation");
            auto consent = command(core, "session.consent", second.sessionId, {{"approved", "true"}, {"demoOwnerConsent", "true"}});
            require(core.execute(consent).ok, "new explicit consent");
            const auto activeRevision = core.snapshot().revision;
            const auto staleActive = core.execute(stop);
            require(!staleActive.ok && staleActive.error == "conflict", "old stop cannot acknowledge active session");
            require(staleActive.snapshot.revision == activeRevision &&
                    byId(staleActive.snapshot.sessions, second.sessionId).status == "active", "old receipt does not mutate active session");
            const auto fresh = core.execute(command(core, "session.stop", "ws-anna", {{"local", "true"}}, "fresh-stop"));
            require(fresh.ok && !fresh.replayed &&
                    byId(fresh.snapshot.sessions, second.sessionId).status == "stopped", "fresh stop revokes new generation");
        });
        test("historical stop replay is bounded by exact session expiry", [] {
            std::int64_t now = 100000;
            Core core(Mode::Demo, Role::Employee, [&] { return now; });
            const auto first = core.execute(command(core, "session.request", "ws-anna", {}, "expiry-first"));
            require(first.ok, "first request");
            auto stop = command(core, "session.stop", "ws-anna", {{"local", "true"}}, "expiry-stop");
            require(core.execute(stop).ok, "initial stop");
            const auto second = core.execute(command(core, "session.request", "ws-anna", {}, "expiry-second"));
            require(second.ok, "second request");
            now += 299999;
            const auto before = core.execute(stop);
            require(!before.ok && before.error == "conflict", "live pending generation blocks replay");
            ++now;
            const auto expired = core.execute(stop);
            require(expired.ok && expired.replayed, "replay when no live generation remains");
            require(byId(expired.snapshot.sessions, second.sessionId).status == "stopped", "expired generation remains stopped");
            const auto third = core.execute(command(core, "session.request", "ws-anna", {}, "expiry-third"));
            require(third.ok && third.sessionId != second.sessionId, "fresh request after expiry");
            const auto stale = core.execute(stop);
            require(!stale.ok && stale.error == "conflict", "historical stop cannot acknowledge third session");
            require(stale.snapshot.revision == third.snapshot.revision &&
                    byId(stale.snapshot.sessions, third.sessionId).status == "pending", "fresh generation unchanged");
        });
        test("historical stop replay respects active consent deadline", [] {
            std::int64_t now = 100000;
            Core core(Mode::Demo, Role::Employee, [&] { return now; });
            const auto first = core.execute(command(core, "session.request", "ws-anna", {}, "active-expiry-first"));
            require(first.ok, "first request");
            auto stop = command(core, "session.stop", "ws-anna", {{"local", "true"}}, "active-expiry-stop");
            require(core.execute(stop).ok, "initial stop");
            const auto second = core.execute(command(core, "session.request", "ws-anna", {}, "active-expiry-second"));
            require(second.ok, "second request");
            now += 12345;
            const auto consent = core.execute(command(core, "session.consent", second.sessionId,
                {{"approved", "true"}, {"demoOwnerConsent", "true"}}, "active-expiry-consent"));
            require(consent.ok, "explicit consent");
            const auto& active = byId(consent.snapshot.sessions, second.sessionId);
            require(active.status == "active" && active.expiresAt == now + 3600000, "deadline starts at consent");
            now = active.expiresAt - 1;
            const auto stale = core.execute(stop);
            require(!stale.ok && stale.error == "conflict", "active generation blocks replay until deadline");
            require(stale.snapshot.revision == consent.snapshot.revision &&
                    byId(stale.snapshot.sessions, second.sessionId).status == "active", "active session unchanged");
            ++now;
            const auto expired = core.execute(stop);
            require(expired.ok && expired.replayed, "historical stop may replay after active expiry");
            require(byId(expired.snapshot.sessions, second.sessionId).status == "stopped", "expired active session stays stopped");
        });
        test("session-target stop receipt resolves to device", [] {
            Core core(Mode::Demo, Role::Employee);
            const auto first = core.execute(command(core, "session.request", "ws-anna", {}, "first-target"));
            require(first.ok, "first pending");
            auto stop = command(core, "session.stop", first.sessionId, {{"local", "true"}}, "target-stop");
            const auto stopped = core.execute(stop);
            require(stopped.ok && stopped.resourceId == "ws-anna", "canonical device ID");
            const auto replay = core.execute(stop);
            require(replay.ok && replay.replayed && replay.snapshot.revision == stopped.snapshot.revision, "exact replay");
            const auto next = core.execute(command(core, "session.request", "ws-anna", {}, "next-target"));
            require(next.ok && next.sessionId != first.sessionId, "new generation");
            const auto stale = core.execute(stop);
            require(!stale.ok && !stale.replayed && stale.error == "conflict", "old session target cannot acknowledge stop");
            require(stale.snapshot.revision == next.snapshot.revision &&
                    byId(stale.snapshot.sessions, next.sessionId).status == "pending", "new session unchanged");
            const auto fresh = core.execute(command(core, "session.stop", next.sessionId, {{"local", "true"}}, "fresh-target"));
            require(fresh.ok && !fresh.replayed && byId(fresh.snapshot.sessions, next.sessionId).status == "stopped", "fresh stop works");
        });
        test("historical stop receipt requires current stop authority", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna"; request.requestId = "stop-auth-first";
            const auto first = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(first.ok, "first request");
            Command stop; stop.action = "session.stop"; stop.target = "ws-anna"; stop.requestId = "stop-auth-old";
            require(detail::dispatch(model, Role::Employee, stop, 1001, noRead).ok, "first stop");
            const auto grants = model.principals.at(Role::Employee).grants;
            const auto revoke = [&] {
                auto& current = model.principals.at(Role::Employee).grants;
                current.erase(std::remove_if(current.begin(), current.end(), [](const Grant& grant) {
                    return grant.permission == "session.stop";
                }), current.end());
            };
            revoke();
            const auto revision = model.state.revision;
            const auto denied = detail::dispatch(model, Role::Employee, stop, 1002, noRead);
            require(!denied.ok && !denied.replayed && denied.error == "denied" &&
                    model.state.revision == revision, "stopped endpoint does not bypass revoked authority");
            model.principals.at(Role::Employee).grants = grants;
            const auto replay = detail::dispatch(model, Role::Employee, stop, 1003, noRead);
            require(replay.ok && replay.replayed, "authorized historical stop may replay");
            request.requestId = "stop-auth-new";
            const auto second = detail::dispatch(model, Role::Employee, request, 1004, noRead);
            require(second.ok && second.sessionId != first.sessionId, "new generation");
            revoke();
            const auto deniedNew = detail::dispatch(model, Role::Employee, stop, 1005, noRead);
            require(!deniedNew.ok && !deniedNew.replayed && deniedNew.error == "denied", "authorization precedes stale receipt conflict");
            model.principals.at(Role::Employee).grants = grants;
            const auto stale = detail::dispatch(model, Role::Employee, stop, 1006, noRead);
            require(!stale.ok && !stale.replayed && stale.error == "conflict" &&
                    stale.snapshot.revision == second.snapshot.revision &&
                    byId(stale.snapshot.sessions, second.sessionId).status == "pending", "restored grant cannot acknowledge new generation using old receipt");
            stop.requestId = "stop-auth-fresh";
            const auto fresh = detail::dispatch(model, Role::Employee, stop, 1007, noRead);
            require(fresh.ok && !fresh.replayed && byId(fresh.snapshot.sessions, second.sessionId).status == "stopped", "fresh authorized stop succeeds");
        });
        test("stop receipt rejects changed payload without losing original receipt", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna"; request.requestId = "payload-request";
            const auto pending = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(pending.ok, "pending session");
            Command stop; stop.action = "session.stop"; stop.target = "ws-anna"; stop.requestId = "payload-stop"; stop.input["local"] = "true";
            const auto stopped = detail::dispatch(model, Role::Employee, stop, 1001, noRead);
            require(stopped.ok && !stopped.replayed, "initial stop");
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto receipts = model.receipts.size(), generation = model.generations.at("ws-anna");
            auto changed = stop; changed.input["local"] = "false";
            const auto conflict = detail::dispatch(model, Role::Employee, changed, 1002, noRead);
            require(!conflict.ok && !conflict.replayed && conflict.error == "conflict", "different payload cannot replay");
            require(model.state.revision == revision && model.sequence == sequence &&
                    model.receipts.size() == receipts && model.generations.at("ws-anna") == generation, "conflict is atomic");
            const auto exact = detail::dispatch(model, Role::Employee, stop, 1003, noRead);
            require(exact.ok && exact.replayed && exact.snapshot.revision == revision, "original receipt retained");
            request.requestId = "payload-next";
            const auto next = detail::dispatch(model, Role::Employee, request, 1004, noRead);
            require(next.ok && next.sessionId != pending.sessionId, "fresh pending session");
            for (const auto& cmd : {stop, changed}) {
                const auto stale = detail::dispatch(model, Role::Employee, cmd, 1005, noRead);
                require(!stale.ok && !stale.replayed && stale.error == "conflict" &&
                        stale.snapshot.revision == next.snapshot.revision &&
                        byId(stale.snapshot.sessions, next.sessionId).status == "pending", "neither payload acknowledges new session");
            }
            stop.requestId = "payload-fresh";
            const auto fresh = detail::dispatch(model, Role::Employee, stop, 1006, noRead);
            require(fresh.ok && !fresh.replayed && byId(fresh.snapshot.sessions, next.sessionId).status == "stopped", "fresh stop succeeds");
        });
        test("consent receipt rejects changed decision and cannot revive stopped session", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna"; request.requestId = "decision-request";
            const auto pending = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(pending.ok, "pending session");
            Command consent; consent.action = "session.consent"; consent.target = pending.sessionId;
            consent.requestId = "decision-consent"; consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            const auto active = detail::dispatch(model, Role::Employee, consent, 1001, noRead);
            require(active.ok && byId(active.snapshot.sessions, pending.sessionId).status == "active", "accepted consent");
            const auto deadline = byId(active.snapshot.sessions, pending.sessionId).expiresAt;
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto receipts = model.receipts.size();
            auto changed = consent; changed.input["approved"] = "false";
            const auto conflict = detail::dispatch(model, Role::Employee, changed, 1002, noRead);
            require(!conflict.ok && !conflict.replayed && conflict.error == "conflict", "changed consent decision cannot replay");
            require(model.state.revision == revision && model.sequence == sequence && model.receipts.size() == receipts, "changed decision atomic");
            const auto replay = detail::dispatch(model, Role::Employee, consent, 1003, noRead);
            require(replay.ok && replay.replayed && byId(replay.snapshot.sessions, pending.sessionId).expiresAt == deadline, "original consent replay retains deadline");
            Command stop; stop.action = "session.stop"; stop.target = pending.sessionId; stop.requestId = "decision-stop";
            const auto stopped = detail::dispatch(model, Role::Employee, stop, 1004, noRead);
            require(stopped.ok, "fresh stop");
            for (const auto& cmd : {consent, changed}) {
                const auto stale = detail::dispatch(model, Role::Employee, cmd, 1005, noRead);
                require(!stale.ok && !stale.replayed && stale.snapshot.revision == stopped.snapshot.revision &&
                        byId(stale.snapshot.sessions, pending.sessionId).status == "stopped", "neither decision revives stopped session");
            }
        });
        test("decline and expiry fail closed", [] {
            std::int64_t now = 100000; Core core(Mode::Demo, Role::Employee, [&] { return now; });
            auto request = core.execute(command(core, "session.request", "ws-anna"));
            auto denied = core.execute(command(core, "session.consent", request.sessionId, {{"approved", "false"}, {"demoOwnerConsent", "true"}})); require(denied.ok, "decline records decision");
            require(byId(denied.snapshot.sessions, request.sessionId).status == "stopped", "declined session never active");
            request = core.execute(command(core, "session.request", "ws-anna")); now += 300001;
            require(byId(core.snapshot().sessions, request.sessionId).status == "stopped", "expired pending is projected stopped");
            require(!core.execute(command(core, "session.consent", request.sessionId, {{"approved", "true"}, {"demoOwnerConsent", "true"}})).ok, "expired consent refused");
        });
        test("permission query expires pending consent without a snapshot", [] {
            std::int64_t now = 1000; Core core(Mode::Demo, Role::Employee, [&] { return now; });
            const auto request = core.execute(command(core, "session.request", "ws-anna"));
            require(request.ok, "pending request");
            const auto deadline = byId(request.snapshot.sessions, request.sessionId).expiresAt;
            const auto revision = request.snapshot.revision;
            now = deadline - 1;
            require(core.can("session.consent", request.sessionId), "consent available before deadline");
            now = deadline;
            require(!core.can("session.consent", request.sessionId), "consent query expires exactly at deadline");
            now = deadline - 1;
            require(!core.can("session.consent", request.sessionId), "clock rollback does not revive expired consent");
            const auto projected = core.snapshot();
            require(projected.revision == revision + 1 &&
                    byId(projected.sessions, request.sessionId).status == "stopped" &&
                    byId(projected.sessions, request.sessionId).allowedActions.empty(),
                    "query publishes one durable revocation");
            require(core.can("session.stop", request.sessionId), "emergency stop remains authorized");
            require(core.snapshot().revision == projected.revision, "repeated queries do not increment revision");
        });
        test("unrelated permission query commits active expiry without reviving receipts", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna";
            const auto ws = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            request.target = "vm-anna";
            const auto vm = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(ws.ok && vm.ok, "two pending sessions");
            Command a; a.action = "session.consent"; a.target = ws.sessionId; a.requestId = "can-expiry-a";
            a.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            auto b = a; b.target = vm.sessionId; b.requestId = "can-expiry-b";
            const auto first = detail::dispatch(model, Role::Employee, a, 1001, noRead);
            const auto second = detail::dispatch(model, Role::Employee, b, 1002, noRead);
            require(first.ok && second.ok, "both active");
            const auto early = byId(first.snapshot.sessions, ws.sessionId).expiresAt;
            const auto late = byId(second.snapshot.sessions, vm.sessionId).expiresAt;
            const auto rev = model.state.revision;
            const auto receipts = model.receipts.size();
            require(!detail::modelCan(model, Role::Employee, "unknown.action", "", early - 1),
                    "unrelated query denied before deadline");
            require(model.state.revision == rev, "no early expiry");
            require(!detail::modelCan(model, Role::Employee, "unknown.action", "", early),
                    "unrelated query denied at deadline");
            require(model.state.revision == rev + 1 && model.receipts.size() == receipts,
                    "query commits exactly one expiry without changing receipts");
            require(!detail::modelCan(model, Role::Employee, "session.consent", ws.sessionId, early - 1),
                    "clock rollback cannot revive expired authority");
            const auto old = detail::dispatch(model, Role::Employee, a, early - 1, noRead);
            require(!old.ok && !old.replayed, "expired receipt cannot revive authority");
            const auto peer = detail::dispatch(model, Role::Employee, b, early, noRead);
            require(peer.ok && peer.replayed && byId(peer.snapshot.sessions, vm.sessionId).expiresAt == late &&
                    model.state.revision == rev + 1, "peer receipt remains valid without renewal");
            require(!detail::modelCan(model, Role::Employee, "unknown.action", "", late) &&
                    model.state.revision == rev + 2 && model.receipts.size() == receipts,
                    "second expiry independently committed");
        });
        test("missing consent generation revokes only affected authority", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna";
            request.requestId = "missing-generation-request";
            const auto ws = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            request.target = "vm-anna"; request.requestId = "missing-generation-peer";
            const auto vm = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(ws.ok && vm.ok, "two pending sessions");
            Command a; a.action = "session.consent"; a.target = ws.sessionId; a.requestId = "missing-generation-consent";
            a.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            auto b = a; b.target = vm.sessionId; b.requestId = "missing-generation-peer-consent";
            const auto peer = detail::dispatch(model, Role::Employee, b, 1001, noRead);
            require(peer.ok, "peer active");
            for (bool approve : {false, true}) for (int trigger = 0; trigger < 4; ++trigger) {
                auto copy = model;
                if (approve) require(detail::dispatch(copy, Role::Employee, a, 1001, noRead).ok, "affected session active");
                require(copy.generations.at("ws-anna") == 0, "initial generation zero");
                copy.generations.erase("ws-anna");
                const auto revision = copy.state.revision, sequence = copy.sequence;
                const auto receipts = copy.receipts.size();
                // Each entry point must independently fail closed, not rely on
                // a preceding snapshot or permission query to revoke authority.
                if (trigger == 0) {
                    require(!detail::modelCan(copy, Role::Employee, "session.consent", ws.sessionId, 1002),
                            "missing generation must not authorize consent");
                } else if (trigger == 1) {
                    const auto rejected = detail::dispatch(copy, Role::Employee, a, 1002, noRead);
                    require(!rejected.ok && !rejected.replayed, "direct consent fails closed");
                } else if (trigger == 2) {
                    auto historicalRequest = request;
                    historicalRequest.target = "ws-anna";
                    historicalRequest.requestId = "missing-generation-request";
                    const auto rejected = detail::dispatch(copy, Role::Employee, historicalRequest, 1002, noRead);
                    require(!rejected.ok && !rejected.replayed, "direct historical request fails closed");
                } else {
                    const auto snapshot = detail::project(copy, Role::Employee, 1002);
                    require(byId(snapshot.sessions, ws.sessionId).status == "stopped", "direct snapshot revokes authority");
                }
                require(!copy.generations.contains("ws-anna"), "entry point must not recreate generation");
                require(byId(copy.state.sessions, ws.sessionId).status == "stopped" &&
                        byId(copy.state.sessions, vm.sessionId).status == "active" &&
                        copy.state.revision == revision + 1, "only affected session revoked");
                const auto stale = detail::dispatch(copy, Role::Employee, a, 1002, noRead);
                require(!stale.ok && !stale.replayed, "missing generation rejects stale consent");
                const auto replay = detail::dispatch(copy, Role::Employee, b, 1002, noRead);
                require(replay.ok && replay.replayed &&
                        byId(replay.snapshot.sessions, vm.sessionId).expiresAt == byId(peer.snapshot.sessions, vm.sessionId).expiresAt &&
                        copy.receipts.size() == receipts && copy.sequence == sequence &&
                        copy.state.revision == revision + 1, "peer replay and counters unchanged");
                Command fresh; fresh.action = "session.request"; fresh.target = "ws-anna";
                fresh.requestId = "missing-generation-new";
                const auto refused = detail::dispatch(copy, Role::Employee, fresh, 1002, noRead);
                require(!refused.ok && refused.error == "exhausted" && !copy.generations.contains("ws-anna") &&
                        copy.state.revision == revision + 1 && copy.receipts.size() == receipts,
                        "new request cannot silently reinitialize authority");
                fresh.requestId = "missing-generation-request";
                const auto historical = detail::dispatch(copy, Role::Employee, fresh, 1002, noRead);
                require(!historical.ok && !historical.replayed, "old request cannot revive authority");
                Command stop; stop.action = "session.stop"; stop.target = "ws-anna";
                const auto stopped = detail::dispatch(copy, Role::Employee, stop, 1002, noRead);
                require(stopped.ok && !copy.generations.contains("ws-anna") &&
                        byId(stopped.snapshot.sessions, vm.sessionId).status == "active",
                        "emergency stop remains possible without restoring missing generation");

            }
        });
        test("missing generation at full receipt capacity preserves emergency stop", [] {
            auto model = detail::demoModel();
            Command req; req.action = "session.request"; req.target = "ws-anna"; req.requestId = "missing-full-ws";
            const auto ws = detail::dispatch(model, Role::Employee, req, 1000, noRead);
            req.target = "vm-anna"; req.requestId = "missing-full-vm";
            const auto vm = detail::dispatch(model, Role::Employee, req, 1000, noRead);
            require(ws.ok && vm.ok, "two sessions");
            Command consent; consent.action = "session.consent"; consent.target = ws.sessionId;
            consent.requestId = "missing-full-ca"; consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            auto peer = consent; peer.target = vm.sessionId; peer.requestId = "missing-full-cb";
            require(detail::dispatch(model, Role::Employee, consent, 1001, noRead).ok, "workstation active");
            const auto approved = detail::dispatch(model, Role::Employee, peer, 1001, noRead);
            require(approved.ok, "peer active");
            const auto deadline = byId(approved.snapshot.sessions, vm.sessionId).expiresAt;
            Command read; read.action = "terminal.run"; read.target = "pve-core"; read.input["command"] = "help";
            unsigned calls = 0;
            const detail::ReadAdapter adapter = [&](const Principal&, const Device&, const Command& cmd, std::int64_t) {
                ++calls; Result r; r.ok = true; r.output = cmd.requestId; return r;
            };
            for (int i = 0; i < 252; ++i) {
                read.requestId = "missing-full-fill-" + std::to_string(i);
                require(detail::dispatch(model, Role::Admin, read, 1001, adapter).ok, "fill receipt store");
            }
            require(model.receipts.size() == 256 && calls == 252, "full store");
            model.generations.erase("ws-anna");
            const auto revision = model.state.revision, sequence = model.sequence;
            auto copy = model;
            auto overflow = read; overflow.requestId = "missing-full-overflow";
            const auto refused = detail::dispatch(copy, Role::Admin, overflow, 1002, adapter);
            require(!refused.ok && refused.error == "demo_limit" && calls == 252 &&
                    copy.state.revision == revision + 1, "full-store refusal still revokes missing authority");
            require(byId(copy.state.sessions, ws.sessionId).status == "stopped" &&
                    byId(copy.state.sessions, vm.sessionId).status == "active", "only affected session revoked");
            const auto stale = detail::dispatch(copy, Role::Employee, consent, 1001, adapter);
            require(!stale.ok && !stale.replayed, "old consent cannot restore authority");
            const auto replay = detail::dispatch(copy, Role::Admin, read, 1001, adapter);
            require(replay.ok && replay.replayed && replay.output == read.requestId && calls == 252 &&
                    copy.state.revision == revision + 1 && copy.sequence == sequence &&
                    copy.receipts.size() == 256 && !copy.generations.contains("ws-anna"), "history unchanged");
            // Stop is independently permitted at capacity, even before any other expiry trigger.
            Command stop; stop.action = "session.stop"; stop.target = "ws-anna"; stop.requestId = "missing-full-stop";
            const auto stopped = detail::dispatch(model, Role::Employee, stop, 1002, adapter);
            require(stopped.ok && !model.generations.contains("ws-anna") &&
                    byId(stopped.snapshot.sessions, ws.sessionId).status == "stopped" &&
                    model.receipts.size() == 256, "stop succeeds without recreating generation or reserving receipt");
            const auto peerReplay = detail::dispatch(model, Role::Employee, peer, 1002, adapter);
            require(peerReplay.ok && peerReplay.replayed &&
                    byId(peerReplay.snapshot.sessions, vm.sessionId).expiresAt == deadline &&
                    byId(peerReplay.snapshot.sessions, vm.sessionId).status == "active" && calls == 252,
                    "peer authority and deadline survive stop");
        });
        test("request receipt cannot change negotiated media options", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna"; request.requestId = "media-receipt";
            request.input = {{"quality", "performance"}, {"audio", "true"}};
            const auto pending = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(pending.ok, "initial media request");
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto receipts = model.receipts.size();
            const auto deadline = byId(pending.snapshot.sessions, pending.sessionId).expiresAt;
            auto changed = request; changed.input["audio"] = "false";
            const auto conflict = detail::dispatch(model, Role::Employee, changed, 1001, noRead);
            require(!conflict.ok && !conflict.replayed && conflict.error == "conflict", "changed audio cannot reuse request receipt");
            changed = request; changed.input["quality"] = "balanced";
            const auto qualityConflict = detail::dispatch(model, Role::Employee, changed, 1002, noRead);
            require(!qualityConflict.ok && !qualityConflict.replayed && qualityConflict.error == "conflict",
                    "changed quality cannot reuse request receipt");
            const auto replay = detail::dispatch(model, Role::Employee, request, 1003, noRead);
            require(replay.ok && replay.replayed && replay.sessionId == pending.sessionId, "original media receipt remains valid");
            const auto& session = byId(replay.snapshot.sessions, pending.sessionId);
            require(session.status == "pending" && session.audio && session.quality == "performance" && session.expiresAt == deadline,
                    "receipt retains original media options and deadline without consent");
            require(model.state.revision == revision && model.sequence == sequence && model.receipts.size() == receipts,
                    "conflict and replay preserve model counters");
            Command consent; consent.action = "session.consent"; consent.target = pending.sessionId;
            consent.requestId = "media-consent";
            consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            const auto active = detail::dispatch(model, Role::Employee, consent, 1004, noRead);
            require(active.ok, "explicit media consent");
            const auto activeDeadline = byId(active.snapshot.sessions, pending.sessionId).expiresAt;
            const auto activeRevision = model.state.revision, activeSequence = model.sequence;
            const auto activeReceipts = model.receipts.size();
            for (const auto& field : {std::pair{"audio", "false"}, std::pair{"quality", "balanced"}}) {
                auto altered = request; altered.input[field.first] = field.second;
                const auto refused = detail::dispatch(model, Role::Employee, altered, 1005, noRead);
                require(!refused.ok && !refused.replayed && refused.error == "conflict",
                        "active consent cannot authorize altered media options");
                const auto& current = byId(refused.snapshot.sessions, pending.sessionId);
                require(current.status == "active" && current.audio && current.quality == "performance" &&
                        current.expiresAt == activeDeadline, "active media settings and consent deadline unchanged");
            }
            for (const auto& originalCommand : {request, consent}) {
                const auto original = detail::dispatch(model, Role::Employee, originalCommand, 1006, noRead);
                require(original.ok && original.replayed && original.sessionId == pending.sessionId,
                        "original media request and consent remain valid");
                const auto& current = byId(original.snapshot.sessions, pending.sessionId);
                require(current.status == "active" && current.audio && current.quality == "performance" &&
                        current.expiresAt == activeDeadline, "original receipts retain active media and deadline");
            }
            require(model.state.revision == activeRevision && model.sequence == activeSequence &&
                    model.receipts.size() == activeReceipts, "active conflicts and replay preserve counters");
            Command stop; stop.action = "session.stop"; stop.target = pending.sessionId;
            stop.requestId = "media-stop";
            require(detail::dispatch(model, Role::Employee, stop, 1007, noRead).ok,
                    "stop original media session");
            auto freshRequest = request;
            freshRequest.requestId = "media-receipt-next";
            freshRequest.input["audio"] = "false";
            freshRequest.input["quality"] = "balanced";
            const auto fresh = detail::dispatch(model, Role::Employee, freshRequest, 1008, noRead);
            require(fresh.ok && fresh.sessionId != pending.sessionId, "fresh media generation");
            const auto freshRevision = model.state.revision, freshSequence = model.sequence;
            const auto freshReceipts = model.receipts.size();
            const auto freshDeadline = byId(fresh.snapshot.sessions, fresh.sessionId).expiresAt;
            for (const auto& old : {request, consent}) {
                const auto refused = detail::dispatch(model, Role::Employee, old, 1009, noRead);
                require(!refused.ok && !refused.replayed, "old media authority cannot replay");
                const auto& current = byId(refused.snapshot.sessions, fresh.sessionId);
                require(current.status == "pending" && !current.audio && current.quality == "balanced" &&
                        current.expiresAt == freshDeadline, "new generation retains its own unapproved media options");
                require(model.state.revision == freshRevision && model.sequence == freshSequence &&
                        model.receipts.size() == freshReceipts, "stale media replay is atomic");
            }
            auto freshConsent = consent;
            freshConsent.target = fresh.sessionId;
            freshConsent.requestId = "media-consent-next";
            const auto freshActive = detail::dispatch(model, Role::Employee, freshConsent, 1010, noRead);
            require(freshActive.ok && !freshActive.replayed, "fresh generation requires and accepts its own consent");
            const auto& negotiated = byId(freshActive.snapshot.sessions, fresh.sessionId);
            require(negotiated.status == "active" && !negotiated.audio && negotiated.quality == "balanced",
                    "fresh consent activates only the newly requested options");
            const auto negotiatedDeadline = negotiated.expiresAt;
            const auto negotiatedRevision = model.state.revision, negotiatedSequence = model.sequence;
            const auto negotiatedReceipts = model.receipts.size();
            for (const auto& old : {request, consent}) {
                const auto refused = detail::dispatch(model, Role::Employee, old, 1011, noRead);
                require(!refused.ok && !refused.replayed, "old receipt cannot affect fresh active media");
                const auto& current = byId(refused.snapshot.sessions, fresh.sessionId);
                require(current.status == "active" && !current.audio && current.quality == "balanced" &&
                        current.expiresAt == negotiatedDeadline, "fresh active negotiation remains intact");
                require(model.state.revision == negotiatedRevision && model.sequence == negotiatedSequence &&
                        model.receipts.size() == negotiatedReceipts, "old active replay is atomic");
            }
            const auto valid = detail::dispatch(model, Role::Employee, freshConsent, 1012, noRead);
            require(valid.ok && valid.replayed && valid.sessionId == fresh.sessionId &&
                    byId(valid.snapshot.sessions, fresh.sessionId).expiresAt == negotiatedDeadline,
                    "fresh consent remains replayable without extending authority");
            auto changedConsent = freshConsent;
            changedConsent.input["approved"] = "false";
            const auto refusedConsent = detail::dispatch(model, Role::Employee, changedConsent, 1013, noRead);
            require(!refusedConsent.ok && !refusedConsent.replayed && refusedConsent.error == "conflict",
                    "fresh consent receipt cannot be reused for a different decision");
            const auto freshRequestReplay = detail::dispatch(model, Role::Employee, freshRequest, 1014, noRead);
            require(freshRequestReplay.ok && freshRequestReplay.replayed &&
                    freshRequestReplay.sessionId == fresh.sessionId, "fresh request receipt survives changed consent refusal");
            const auto& preserved = byId(freshRequestReplay.snapshot.sessions, fresh.sessionId);
            require(preserved.status == "active" && !preserved.audio && preserved.quality == "balanced" &&
                    preserved.expiresAt == negotiatedDeadline, "fresh request replay preserves negotiated media and deadline");
            require(model.state.revision == negotiatedRevision && model.sequence == negotiatedSequence &&
                    model.receipts.size() == negotiatedReceipts, "fresh conflicts and valid replays preserve counters");
            const auto consentAfterConflict = detail::dispatch(model, Role::Employee, freshConsent, 1015, noRead);
            require(consentAfterConflict.ok && consentAfterConflict.replayed &&
                    consentAfterConflict.sessionId == fresh.sessionId,
                    "original consent remains replayable after conflicting consent reuse");
            const auto& current = byId(consentAfterConflict.snapshot.sessions, fresh.sessionId);
            require(current.status == "active" && !current.audio && current.quality == "balanced" &&
                    current.expiresAt == negotiatedDeadline, "consent replay retains negotiated authority");
            require(model.state.revision == negotiatedRevision && model.sequence == negotiatedSequence &&
                    model.receipts.size() == negotiatedReceipts, "consent replay after conflict preserves counters");
            const auto lastValid = detail::dispatch(model, Role::Employee, freshConsent, negotiatedDeadline - 1, noRead);
            require(lastValid.ok && lastValid.replayed &&
                    byId(lastValid.snapshot.sessions, fresh.sessionId).expiresAt == negotiatedDeadline,
                    "fresh media consent replay at last valid tick cannot renew authority");
            require(model.state.revision == negotiatedRevision && model.sequence == negotiatedSequence &&
                    model.receipts.size() == negotiatedReceipts, "last valid replay preserves counters");
            const auto expired = detail::dispatch(model, Role::Employee, freshConsent, negotiatedDeadline, noRead);
            require(!expired.ok && !expired.replayed && expired.error == "denied" &&
                    byId(expired.snapshot.sessions, fresh.sessionId).status == "stopped",
                    "negotiated media consent expires at its original deadline");
            const auto expiredRevision = model.state.revision, expiredSequence = model.sequence;
            const auto expiredReceipts = model.receipts.size();
            for (const auto& old : {freshRequest, freshConsent}) {
                const auto refused = detail::dispatch(model, Role::Employee, old, negotiatedDeadline, noRead);
                require(!refused.ok && !refused.replayed &&
                        byId(refused.snapshot.sessions, fresh.sessionId).status == "stopped",
                        "expired negotiated media receipt cannot revive session");
                require(model.state.revision == expiredRevision && model.sequence == expiredSequence &&
                        model.receipts.size() == expiredReceipts, "expired media receipt refusal is atomic");
            }
            auto thirdRequest = request;
            thirdRequest.requestId = "media-receipt-third";
            const auto third = detail::dispatch(model, Role::Employee, thirdRequest, negotiatedDeadline + 1, noRead);
            require(third.ok && !third.replayed && third.sessionId != fresh.sessionId &&
                    third.sessionId != pending.sessionId, "new media generation after expiry");
            const auto thirdDeadline = byId(third.snapshot.sessions, third.sessionId).expiresAt;
            const auto thirdRevision = model.state.revision, thirdSequence = model.sequence;
            const auto thirdReceipts = model.receipts.size();
            for (const auto& old : {request, consent, freshRequest, freshConsent}) {
                const auto refused = detail::dispatch(model, Role::Employee, old, negotiatedDeadline + 2, noRead);
                require(!refused.ok && !refused.replayed, "both prior media generations remain refused");
                const auto& latest = byId(refused.snapshot.sessions, third.sessionId);
                require(latest.status == "pending" && latest.audio && latest.quality == "performance" &&
                        latest.expiresAt == thirdDeadline, "third generation requires its own consent");
                require(model.state.revision == thirdRevision && model.sequence == thirdSequence &&
                        model.receipts.size() == thirdReceipts, "historical media refusals preserve new generation");
            }
            // A fresh consent is necessary even after both historical generations have expired.
            auto thirdConsent = consent;
            thirdConsent.target = third.sessionId;
            thirdConsent.requestId = "media-consent-third";
            const auto thirdActive = detail::dispatch(model, Role::Employee, thirdConsent, negotiatedDeadline + 3, noRead);
            require(thirdActive.ok && !thirdActive.replayed && thirdActive.sessionId == third.sessionId,
                    "third media generation accepts its own explicit consent");
            const auto& thirdSession = byId(thirdActive.snapshot.sessions, third.sessionId);
            require(thirdSession.status == "active" && thirdSession.audio && thirdSession.quality == "performance",
                    "third consent activates only third-generation media");
            const auto thirdActiveDeadline = thirdSession.expiresAt;
            const auto thirdActiveRevision = model.state.revision, thirdActiveSequence = model.sequence;
            const auto thirdActiveReceipts = model.receipts.size();
            for (const auto& old : {request, consent, freshRequest, freshConsent}) {
                const auto rejected = detail::dispatch(model, Role::Employee, old, negotiatedDeadline + 4, noRead);
                require(!rejected.ok && !rejected.replayed, "old media authority remains denied after third consent");
                const auto& latest = byId(rejected.snapshot.sessions, third.sessionId);
                require(latest.status == "active" && latest.audio && latest.quality == "performance" &&
                        latest.expiresAt == thirdActiveDeadline, "old receipts cannot affect active third media");
            }
            const auto thirdReplay = detail::dispatch(model, Role::Employee, thirdConsent, negotiatedDeadline + 5, noRead);
            require(thirdReplay.ok && thirdReplay.replayed && thirdReplay.sessionId == third.sessionId &&
                    byId(thirdReplay.snapshot.sessions, third.sessionId).expiresAt == thirdActiveDeadline,
                    "third consent remains replayable without renewal");
            require(model.state.revision == thirdActiveRevision && model.sequence == thirdActiveSequence &&
                    model.receipts.size() == thirdActiveReceipts, "third active receipt checks preserve counters");
        });
        test("session quality and audio are validated and retained", [] {
            Core core(Mode::Demo, Role::Employee);
            const auto first = core.execute(command(core, "session.request", "ws-anna"));
            require(first.ok && !byId(first.snapshot.sessions, first.sessionId).audio, "audio defaults off");
            require(core.execute(command(core, "session.stop", "ws-anna")).ok, "stop before changed next-session options");
            const auto before = core.snapshot().revision;
            const auto invalid = core.execute(command(core, "session.request", "ws-anna", {{"audio", "yes"}}));
            require(!invalid.ok && invalid.error == "invalid_request" && invalid.snapshot.revision == before, "invalid audio refused atomically");
            const auto next = core.execute(command(core, "session.request", "ws-anna", {{"audio", "true"}, {"quality", "performance"}}));
            const auto& session = byId(next.snapshot.sessions, next.sessionId);
            require(next.ok && session.audio && session.quality == "performance", "next session stores requested quality and audio");
            require(session.status == "pending", "media options never imply consent");
        });
        test("session actions are scoped to requester and endpoint owner", [] {
            Core core(Mode::Demo, Role::Employee); const auto pending = core.execute(command(core, "session.request", "ws-anna"));
            core.setRole(Role::Admin); const auto view = core.snapshot(); const auto& foreign = byId(view.sessions, pending.sessionId);
            require(!includes(foreign.allowedActions, "session.consent"), "admin cannot impersonate endpoint decision");
            require(includes(foreign.allowedActions, "session.stop"), "admin may terminate visible endpoint session");
            require(!core.execute(command(core, "session.consent", pending.sessionId, {{"approved", "true"}, {"demoOwnerConsent", "true"}})).ok, "foreign consent denied in service");
            const auto own = core.execute(command(core, "session.request", "ws-anna")); require(own.ok && own.sessionId != pending.sessionId, "admin own session independent");
            require(includes(byId(own.snapshot.sessions, own.sessionId).allowedActions, "session.consent"), "own modeled consent allowed");
            core.setRole(Role::Employee); const auto stop = core.execute(command(core, "session.stop", "ws-anna")); require(stop.ok, "owner stops all endpoint sessions");
            for (const auto& session : stop.snapshot.sessions) if (session.deviceId == "ws-anna") require(session.status == "stopped", "all sessions stopped");
        });
        test("endpoint revocation invalidates receipts of every requester", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna"; request.requestId = "multi-request";
            const auto employee = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            const auto admin = detail::dispatch(model, Role::Admin, request, 1001, noRead);
            require(employee.ok && admin.ok && employee.sessionId != admin.sessionId, "two requesters have independent receipts");
            Command consent; consent.action = "session.consent"; consent.target = employee.sessionId;
            consent.requestId = "multi-consent"; consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            const auto accepted = detail::dispatch(model, Role::Employee, consent, 1002, noRead);
            require(accepted.ok && byId(accepted.snapshot.sessions, employee.sessionId).status == "active", "employee active before stop");
            Command stop; stop.action = "session.stop"; stop.target = admin.sessionId; stop.requestId = "multi-stop";
            const auto stopped = detail::dispatch(model, Role::Admin, stop, 1003, noRead);
            require(stopped.ok && stopped.resourceId == "ws-anna", "session-addressed stop resolves endpoint");
            require(byId(model.state.sessions, employee.sessionId).status == "stopped" &&
                    byId(model.state.sessions, admin.sessionId).status == "stopped", "both generations revoked");
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto receipts = model.receipts.size();
            const auto generation = model.generations.at("ws-anna");
            for (const auto role : {Role::Employee, Role::Admin}) {
                const auto stale = detail::dispatch(model, role, request, 1004, noRead);
                require(!stale.ok && !stale.replayed && stale.error == "conflict", "old request cannot revive either requester");
            }
            const auto staleConsent = detail::dispatch(model, Role::Employee, consent, 1004, noRead);
            require(!staleConsent.ok && !staleConsent.replayed, "old consent cannot revive stopped session");
            require(model.state.revision == revision && model.sequence == sequence && model.receipts.size() == receipts &&
                    model.generations.at("ws-anna") == generation, "all refused replays preserve state");
            request.requestId = "multi-fresh";
            const auto fresh = detail::dispatch(model, Role::Admin, request, 1005, noRead);
            require(fresh.ok && byId(fresh.snapshot.sessions, fresh.sessionId).status == "pending" &&
                    byId(fresh.snapshot.sessions, fresh.sessionId).generation == generation, "new request needs fresh consent");
            const auto oldStop = detail::dispatch(model, Role::Admin, stop, 1006, noRead);
            require(!oldStop.ok && !oldStop.replayed && oldStop.error == "conflict" &&
                    oldStop.snapshot.revision == fresh.snapshot.revision, "historical stop does not acknowledge fresh request");
        });
        test("endpoint revocation isolates another active device and its receipts", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna"; request.requestId = "isolated-ws";
            const auto ws = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            request.target = "vm-anna"; request.requestId = "isolated-vm";
            const auto vm = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(ws.ok && vm.ok && ws.sessionId != vm.sessionId, "two independent endpoints");
            Command consent; consent.action = "session.consent"; consent.target = vm.sessionId;
            consent.requestId = "isolated-vm-consent"; consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            const auto approved = detail::dispatch(model, Role::Employee, consent, 1001, noRead);
            require(approved.ok && byId(approved.snapshot.sessions, vm.sessionId).status == "active", "VM consent active");
            const auto generation = model.generations.at("vm-anna");
            const auto deadline = byId(approved.snapshot.sessions, vm.sessionId).expiresAt;
            Command stop; stop.action = "session.stop"; stop.target = ws.sessionId; stop.requestId = "isolated-ws-stop";
            const auto stopped = detail::dispatch(model, Role::Employee, stop, 1002, noRead);
            require(stopped.ok && stopped.resourceId == "ws-anna" && byId(stopped.snapshot.sessions, ws.sessionId).status == "stopped", "session-target stop revokes workstation");
            require(byId(stopped.snapshot.sessions, vm.sessionId).status == "active" &&
                    byId(stopped.snapshot.sessions, vm.sessionId).expiresAt == deadline &&
                    model.generations.at("vm-anna") == generation, "other endpoint untouched");
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto receipts = model.receipts.size();
            const auto replay = detail::dispatch(model, Role::Employee, stop, 1003, noRead);
            require(replay.ok && replay.replayed, "other active endpoint cannot block stop replay");
            const auto vmReplay = detail::dispatch(model, Role::Employee, consent, 1003, noRead);
            require(vmReplay.ok && vmReplay.replayed && byId(vmReplay.snapshot.sessions, vm.sessionId).expiresAt == deadline, "other consent receipt survives without renewal");
            require(model.state.revision == revision && model.sequence == sequence && model.receipts.size() == receipts, "both replays preserve counters and journal");
            const auto expired = detail::dispatch(model, Role::Employee, consent, deadline, noRead);
            require(!expired.ok && !expired.replayed && byId(expired.snapshot.sessions, vm.sessionId).status == "stopped", "peer consent expires at original deadline");
            const auto replayAfterExpiry = detail::dispatch(model, Role::Employee, stop, deadline, noRead);
            require(replayAfterExpiry.ok && replayAfterExpiry.replayed && model.state.revision == revision + 1 &&
                    model.sequence == sequence && model.receipts.size() == receipts, "peer expiry does not invalidate workstation stop receipt");
            request.requestId = "isolated-vm-next";
            const auto next = detail::dispatch(model, Role::Employee, request, deadline, noRead);
            require(next.ok && next.sessionId != vm.sessionId &&
                    byId(next.snapshot.sessions, next.sessionId).status == "pending", "peer can start a new generation after expiry");
            const auto oldConsent = detail::dispatch(model, Role::Employee, consent, deadline, noRead);
            require(!oldConsent.ok && !oldConsent.replayed &&
                    oldConsent.snapshot.revision == next.snapshot.revision &&
                    byId(oldConsent.snapshot.sessions, next.sessionId).status == "pending", "expired peer receipt cannot authorize new generation");
            const auto wsAgain = detail::dispatch(model, Role::Employee, stop, deadline, noRead);
            require(wsAgain.ok && wsAgain.replayed && wsAgain.snapshot.revision == next.snapshot.revision, "new peer generation cannot invalidate workstation receipt");
        });
        test("generation invalidation precedes receipt replay on one endpoint", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna";
            request.requestId = "generation-ws-request";
            const auto ws = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            request.target = "vm-anna"; request.requestId = "generation-vm-request";
            const auto vm = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(ws.ok && vm.ok, "two pending endpoints");
            Command consent; consent.action = "session.consent"; consent.target = ws.sessionId;
            consent.requestId = "generation-ws-consent"; consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            const auto activeWs = detail::dispatch(model, Role::Employee, consent, 1001, noRead);
            require(activeWs.ok, "workstation active");
            auto peerConsent = consent; peerConsent.target = vm.sessionId; peerConsent.requestId = "generation-vm-consent";
            const auto activeVm = detail::dispatch(model, Role::Employee, peerConsent, 1001, noRead);
            require(activeVm.ok, "VM active");
            const auto peerDeadline = byId(activeVm.snapshot.sessions, vm.sessionId).expiresAt;
            Command read; read.action = "terminal.run"; read.target = "pve-core"; read.input["command"] = "help";
            unsigned calls = 0;
            const detail::ReadAdapter adapter = [&](const Principal&, const Device&, const Command& cmd, std::int64_t) {
                ++calls; Result r; r.ok = true; r.output = cmd.requestId; return r;
            };
            for (int i = 0; i < 252; ++i) {
                read.requestId = "generation-fill-" + std::to_string(i);
                require(detail::dispatch(model, Role::Admin, read, 1001, adapter).ok, "fill receipt journal");
            }
            require(model.receipts.size() == 256 && calls == 252, "full receipt journal");
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto receipts = model.receipts.size();
            ++model.generations.at("ws-anna"); // Simulate an external authority generation change.
            // Independently trigger generation revocation via an unrelated historical receipt.
            auto copy = model;
            const auto history = detail::dispatch(copy, Role::Admin, read, 1002, adapter);
            require(history.ok && history.replayed && history.output == read.requestId && calls == 252,
                    "historical receipt survives generation change without adapter replay");
            require(byId(history.snapshot.sessions, ws.sessionId).status == "stopped" &&
                    byId(history.snapshot.sessions, vm.sessionId).status == "active" &&
                    byId(history.snapshot.sessions, vm.sessionId).expiresAt == peerDeadline &&
                    copy.state.revision == revision + 1 && copy.sequence == sequence && copy.receipts.size() == receipts,
                    "historical replay atomically revokes stale generation at capacity");
            // A conflicting historical read must revoke stale authority before returning conflict.
            auto conflicted = model;
            auto collision = read; collision.input["command"] = "status";
            const auto rejected = detail::dispatch(conflicted, Role::Admin, collision, 1002, adapter);
            require(!rejected.ok && !rejected.replayed && rejected.error == "conflict" && calls == 252,
                    "conflicting historical read cannot invoke adapter");
            require(byId(rejected.snapshot.sessions, ws.sessionId).status == "stopped" &&
                    byId(rejected.snapshot.sessions, vm.sessionId).status == "active" &&
                    byId(rejected.snapshot.sessions, vm.sessionId).expiresAt == peerDeadline &&
                    conflicted.state.revision == revision + 1 && conflicted.sequence == sequence &&
                    conflicted.receipts.size() == receipts, "conflict revokes only stale generation");
            const auto recovered = detail::dispatch(conflicted, Role::Admin, read, 1003, adapter);
            require(recovered.ok && recovered.replayed && recovered.output == read.requestId &&
                    calls == 252 && conflicted.state.revision == revision + 1,
                    "original receipt survives generation-conflict trigger");
            const auto refused = detail::dispatch(model, Role::Employee, consent, 1002, noRead);
            require(!refused.ok && !refused.replayed, "stale generation cannot replay approval");
            require(byId(refused.snapshot.sessions, ws.sessionId).status == "stopped" &&
                    byId(refused.snapshot.sessions, vm.sessionId).status == "active", "only stale generation revoked");
            const auto peer = detail::dispatch(model, Role::Employee, peerConsent, 1003, noRead);
            require(peer.ok && peer.replayed && byId(peer.snapshot.sessions, vm.sessionId).expiresAt == peerDeadline,
                    "unaffected approval replays without renewal");
            const auto repeated = detail::dispatch(model, Role::Employee, consent, 1004, noRead);
            require(!repeated.ok && !repeated.replayed && model.state.revision == revision + 1 &&
                    model.sequence == sequence && model.receipts.size() == receipts, "revocation published exactly once");
        });
        test("active sessions expire independently", [] {
            auto model = detail::demoModel();
            Command req; req.action = "session.request"; req.target = "ws-anna";
            auto ws = detail::dispatch(model, Role::Employee, req, 1000, noRead);
            req.target = "vm-anna";
            auto vm = detail::dispatch(model, Role::Employee, req, 1000, noRead);
            require(ws.ok && vm.ok, "two pending sessions");
            Command a; a.action = "session.consent"; a.target = ws.sessionId; a.requestId = "expiry-a";
            a.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            auto b = a; b.target = vm.sessionId; b.requestId = "expiry-b";
            auto x = detail::dispatch(model, Role::Employee, a, 1001, noRead);
            auto y = detail::dispatch(model, Role::Employee, b, 1002, noRead);
            require(x.ok && y.ok, "both active");
            auto early = byId(x.snapshot.sessions, ws.sessionId).expiresAt;
            auto late = byId(y.snapshot.sessions, vm.sessionId).expiresAt;
            require(early < late, "distinct deadlines");
            auto expired = detail::dispatch(model, Role::Employee, a, early, noRead);
            require(!expired.ok && byId(expired.snapshot.sessions, ws.sessionId).status == "stopped", "first expired");
            auto rev = model.state.revision;
            auto peer = detail::dispatch(model, Role::Employee, b, early, noRead);
            require(peer.ok && peer.replayed && byId(peer.snapshot.sessions, vm.sessionId).expiresAt == late && model.state.revision == rev, "peer unchanged");
            auto last = detail::dispatch(model, Role::Employee, b, late, noRead);
            require(!last.ok && byId(last.snapshot.sessions, vm.sessionId).status == "stopped", "second expired");
        });
        test("staggered active expiry at receipt capacity preserves peer authority", [] {
            auto model = detail::demoModel();
            Command req; req.action = "session.request"; req.target = "ws-anna"; req.requestId = "stagger-ws";
            const auto ws = detail::dispatch(model, Role::Employee, req, 1000, noRead);
            req.target = "vm-anna"; req.requestId = "stagger-vm";
            const auto vm = detail::dispatch(model, Role::Employee, req, 1000, noRead);
            require(ws.ok && vm.ok, "two pending sessions");
            Command a; a.action = "session.consent"; a.target = ws.sessionId; a.requestId = "stagger-ca";
            a.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            auto b = a; b.target = vm.sessionId; b.requestId = "stagger-cb";
            const auto x = detail::dispatch(model, Role::Employee, a, 1001, noRead);
            const auto y = detail::dispatch(model, Role::Employee, b, 1002, noRead);
            require(x.ok && y.ok, "both sessions active");
            const auto early = byId(y.snapshot.sessions, ws.sessionId).expiresAt;
            const auto late = byId(y.snapshot.sessions, vm.sessionId).expiresAt;
            require(early < late, "distinct deadlines");
            Command read; read.action = "terminal.run"; read.target = "pve-core"; read.input["command"] = "help";
            unsigned calls = 0;
            const detail::ReadAdapter adapter = [&](const Principal&, const Device&, const Command& cmd, std::int64_t) {
                ++calls; Result r; r.ok = true; r.output = cmd.requestId; return r;
            };
            for (int i = 0; i < 252; ++i) {
                read.requestId = "stagger-fill-" + std::to_string(i);
                require(detail::dispatch(model, Role::Admin, read, 1003, adapter).ok, "fill receipt store");
            }
            const auto rev = model.state.revision, seq = model.sequence;
            require(model.receipts.size() == 256 && calls == 252, "full store");
            const auto peer = detail::dispatch(model, Role::Employee, b, early, adapter);
            require(peer.ok && peer.replayed && byId(peer.snapshot.sessions, ws.sessionId).status == "stopped" &&
                    byId(peer.snapshot.sessions, vm.sessionId).status == "active" &&
                    byId(peer.snapshot.sessions, vm.sessionId).expiresAt == late &&
                    model.state.revision == rev + 1 && model.sequence == seq, "peer replay expires only first session");
            const auto stale = detail::dispatch(model, Role::Employee, a, early, adapter);
            require(!stale.ok && !stale.replayed && model.state.revision == rev + 1, "first authority stays revoked");
            const auto history = detail::dispatch(model, Role::Admin, read, late, adapter);
            require(history.ok && history.replayed && history.output == read.requestId && calls == 252 &&
                    byId(history.snapshot.sessions, vm.sessionId).status == "stopped" &&
                    model.state.revision == rev + 2 && model.sequence == seq &&
                    model.receipts.size() == 256, "historical read expires second session without rerun");
            const auto last = detail::dispatch(model, Role::Employee, b, late, adapter);
            require(!last.ok && !last.replayed && model.state.revision == rev + 2 &&
                    model.sequence == seq && model.receipts.size() == 256 && calls == 252,
                    "second authority stays revoked");
        });
        test("simultaneous session expiry publishes one revision at receipt capacity", [] {
            auto model = detail::demoModel();
            Command a; a.action = "session.request"; a.target = "ws-anna"; a.requestId = "same-deadline-ws";
            auto b = a; b.target = "vm-anna"; b.requestId = "same-deadline-vm";
            const auto ws = detail::dispatch(model, Role::Employee, a, 1000, noRead);
            const auto vm = detail::dispatch(model, Role::Employee, b, 1000, noRead);
            require(ws.ok && vm.ok && ws.sessionId != vm.sessionId, "distinct pending sessions");
            Command ca; ca.action = "session.consent"; ca.target = ws.sessionId; ca.requestId = "same-deadline-ca";
            ca.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            auto cb = ca; cb.target = vm.sessionId; cb.requestId = "same-deadline-cb";
            const auto x = detail::dispatch(model, Role::Employee, ca, 1001, noRead);
            const auto y = detail::dispatch(model, Role::Employee, cb, 1001, noRead);
            require(x.ok && y.ok, "both sessions active");
            const auto deadline = byId(y.snapshot.sessions, ws.sessionId).expiresAt;
            require(deadline == byId(y.snapshot.sessions, vm.sessionId).expiresAt, "identical deadlines");
            Command read; read.action = "terminal.run"; read.target = "pve-core"; read.input["command"] = "help";
            for (int i = 0; i < 252; ++i) {
                read.requestId = "same-deadline-fill-" + std::to_string(i);
                require(detail::dispatch(model, Role::Admin, read, 1002, noRead).ok, "fill receipt store");
            }
            const auto rev = model.state.revision, seq = model.sequence;
            require(model.receipts.size() == 256, "receipt capacity");
            auto overflow = read; overflow.requestId = "same-deadline-overflow";
            const auto lastValid = detail::dispatch(model, Role::Employee, cb, deadline - 1, noRead);
            require(lastValid.ok && lastValid.replayed && model.state.revision == rev, "last valid replay");
            // A denied permission-only query must publish both expiries even
            // when no new receipt can be reserved.
            {
                auto copy = model;
                require(!detail::modelCan(copy, Role::Employee, "unknown.action", "", deadline),
                        "denied query triggers simultaneous expiry");
                require(copy.state.revision == rev + 1 && copy.sequence == seq &&
                        copy.receipts.size() == 256, "permission query publishes one revision without receipt");
                for (const auto& cmd : {ca, cb}) {
                    require(!detail::modelCan(copy, Role::Employee, "session.consent", cmd.target, deadline - 1),
                            "clock rollback cannot restore consent");
                    const auto stale = detail::dispatch(copy, Role::Employee, cmd, deadline - 1, noRead);
                    require(!stale.ok && !stale.replayed &&
                            byId(stale.snapshot.sessions, cmd.target).status == "stopped",
                            "historical consent remains revoked");
                }
                require(copy.state.revision == rev + 1 && copy.sequence == seq &&
                        copy.receipts.size() == 256, "repeated queries preserve revision and receipts");
            }
            // A successful historical read can itself publish both revocations.
            {
                auto copy = model;
                unsigned calls = 0;
                const detail::ReadAdapter adapter = [&](const Principal&, const Device&, const Command&, std::int64_t) {
                    ++calls; Result r; r.ok = true; return r;
                };
                const auto replay = detail::dispatch(copy, Role::Admin, read, deadline, adapter);
                require(replay.ok && replay.replayed && calls == 0 &&
                        replay.snapshot.revision == rev + 1 && copy.state.revision == rev + 1 &&
                        copy.sequence == seq && copy.receipts.size() == 256 &&
                        byId(replay.snapshot.sessions, ws.sessionId).status == "stopped" &&
                        byId(replay.snapshot.sessions, vm.sessionId).status == "stopped",
                        "historical read publishes both simultaneous expiries without adapter");
                for (const auto& cmd : {ca, cb}) {
                    const auto stale = detail::dispatch(copy, Role::Employee, cmd, deadline + 1, adapter);
                    require(!stale.ok && !stale.replayed && calls == 0 &&
                            copy.state.revision == rev + 1 && copy.sequence == seq &&
                            copy.receipts.size() == 256, "neither consent can resurrect authority");
                }
            }
            // Conflicting historical payloads must also publish both revocations.
            {
                auto copy = model;
                auto conflict = read;
                conflict.input["command"] = "hostname";
                unsigned calls = 0;
                const detail::ReadAdapter adapter = [&](const Principal&, const Device&, const Command&, std::int64_t) {
                    ++calls; Result r; r.ok = true; return r;
                };
                const auto rejected = detail::dispatch(copy, Role::Admin, conflict, deadline, adapter);
                require(!rejected.ok && !rejected.replayed && rejected.error == "conflict" &&
                        calls == 0 && rejected.snapshot.revision == rev + 1 &&
                        byId(rejected.snapshot.sessions, ws.sessionId).status == "stopped" &&
                        byId(rejected.snapshot.sessions, vm.sessionId).status == "stopped",
                        "historical conflict publishes both simultaneous expiries");
                for (const auto& cmd : {a, b, ca, cb}) {
                    const auto stale = detail::dispatch(copy, Role::Employee, cmd, deadline + 1, adapter);
                    require(!stale.ok && !stale.replayed, "neither historical session can resume");
                }
                const auto replay = detail::dispatch(copy, Role::Admin, read, deadline + 1, adapter);
                require(replay.ok && replay.replayed && calls == 0 &&
                        copy.state.revision == rev + 1 && copy.sequence == seq &&
                        copy.receipts.size() == 256, "historical conflict retains original receipt");
            }
            // Revoked diagnostic authority must not delay either expiry.
            {
                auto copy = model;
                const auto grants = copy.principals.at(Role::Admin).grants;
                copy.principals.at(Role::Admin).grants.clear();
                unsigned calls = 0;
                const detail::ReadAdapter adapter = [&](const Principal&, const Device&, const Command&, std::int64_t) {
                    ++calls; Result r; r.ok = true; return r;
                };
                const auto denied = detail::dispatch(copy, Role::Admin, read, deadline, adapter);
                require(!denied.ok && !denied.replayed && denied.error == "denied" && calls == 0 &&
                        copy.state.revision == rev + 1 && copy.sequence == seq && copy.receipts.size() == 256 &&
                        denied.snapshot.sessions.empty() &&
                        byId(copy.state.sessions, ws.sessionId).status == "stopped" &&
                        byId(copy.state.sessions, vm.sessionId).status == "stopped",
                        "revoked read authority still publishes both expiries");
                copy.principals.at(Role::Admin).grants = grants;
                const auto restored = detail::dispatch(copy, Role::Admin, read, deadline + 1, adapter);
                require(restored.ok && restored.replayed && calls == 0 &&
                        restored.snapshot.revision == rev + 1 && copy.sequence == seq && copy.receipts.size() == 256 &&
                        byId(restored.snapshot.sessions, ws.sessionId).status == "stopped" &&
                        byId(restored.snapshot.sessions, vm.sessionId).status == "stopped",
                        "restored read grants replay receipt but cannot revive either session");
            }
            // A historical replay at the deadline while its target is offline
            // must publish both expiries, without calling the diagnostic adapter.
            {
                auto copy = model;
                for (auto& device : copy.state.devices)
                    if (device.id == read.target) device.status = "offline";
                unsigned calls = 0;
                const detail::ReadAdapter adapter = [&](const Principal&, const Device&, const Command&, std::int64_t) {
                    ++calls; Result r; r.ok = true; return r;
                };
                const auto unavailable = detail::dispatch(copy, Role::Admin, read, deadline, adapter);
                require(!unavailable.ok && !unavailable.replayed && unavailable.error == "unavailable" && calls == 0 &&
                        copy.state.revision == rev + 1 && copy.sequence == seq && copy.receipts.size() == 256 &&
                        byId(unavailable.snapshot.sessions, ws.sessionId).status == "stopped" &&
                        byId(unavailable.snapshot.sessions, vm.sessionId).status == "stopped",
                        "offline historical read still publishes both expiries");
                for (auto& device : copy.state.devices)
                    if (device.id == read.target) device.status = "online";
                const auto restored = detail::dispatch(copy, Role::Admin, read, deadline + 1, adapter);
                require(restored.ok && restored.replayed && calls == 0 &&
                        restored.snapshot.revision == rev + 1 && copy.sequence == seq && copy.receipts.size() == 256 &&
                        byId(restored.snapshot.sessions, ws.sessionId).status == "stopped" &&
                        byId(restored.snapshot.sessions, vm.sessionId).status == "stopped",
                        "restored endpoint replays receipt but cannot revive either session");
            }
            // Early validation must publish both expiries before rejecting the command.
            for (bool wrongInstance : {false, true}) {
                auto copy = model;
                auto trigger = read;
                if (wrongInstance) trigger.expectedInstanceId = "different-demo-instance";
                else trigger.requestId = "invalid request id";
                unsigned calls = 0;
                const detail::ReadAdapter adapter = [&](const Principal&, const Device&, const Command&, std::int64_t) {
                    ++calls; Result r; r.ok = true; return r;
                };
                for (int i = 0; i < 2; ++i) {
                    const auto rejected = detail::dispatch(copy, Role::Admin, trigger, deadline + i, adapter);
                    require(!rejected.ok && !rejected.replayed && calls == 0 &&
                            rejected.error == (wrongInstance ? "conflict" : "invalid_request") &&
                            rejected.snapshot.revision == rev + 1 && copy.state.revision == rev + 1 &&
                            copy.sequence == seq && copy.receipts.size() == 256 &&
                            byId(rejected.snapshot.sessions, ws.sessionId).status == "stopped" &&
                            byId(rejected.snapshot.sessions, vm.sessionId).status == "stopped",
                            "early validation failure publishes both expiries exactly once");
                }
                for (const auto& cmd : {a, b, ca, cb}) {
                    const auto stale = detail::dispatch(copy, Role::Employee, cmd, deadline + 2, adapter);
                    require(!stale.ok && !stale.replayed, "neither expired session can resume");
                }
                const auto historical = detail::dispatch(copy, Role::Admin, read, deadline + 2, adapter);
                require(historical.ok && historical.replayed && calls == 0 &&
                        copy.state.revision == rev + 1 && copy.sequence == seq &&
                        copy.receipts.size() == 256, "early validation preserves historical read");
            }
            const auto refused = detail::dispatch(model, Role::Admin, overflow, deadline, noRead);
            require(!refused.ok && refused.error == "demo_limit" && model.state.revision == rev + 1 &&
                    byId(refused.snapshot.sessions, ws.sessionId).status == "stopped" &&
                    byId(refused.snapshot.sessions, vm.sessionId).status == "stopped",
                    "one revision publishes both revocations despite refusal");
            for (const auto& cmd : {a, b, ca, cb}) {
                const auto stale = detail::dispatch(model, Role::Employee, cmd, deadline + 1, noRead);
                require(!stale.ok && !stale.replayed && model.state.revision == rev + 1 &&
                        model.sequence == seq && model.receipts.size() == 256,
                        "no historical authority survives simultaneous expiry");
            }
            const auto historical = detail::dispatch(model, Role::Admin, read, deadline + 1, noRead);
            require(historical.ok && historical.replayed && model.state.revision == rev + 1 &&
                    model.sequence == seq && model.receipts.size() == 256, "historical read remains replayable");
        });
        test("local stop independent of endpoint online status", [] {
            auto model = detail::demoModel(); Command request; request.action = "session.request"; request.target = "ws-anna";
            const auto result = detail::dispatch(model, Role::Employee, request, 1000, noRead); require(result.ok, "initial request");
            for (auto& device : model.state.devices) if (device.id == "ws-anna") device.status = "offline";
            Command stop; stop.action = "session.stop"; stop.target = "ws-anna";
            require(detail::dispatch(model, Role::Employee, stop, 1000, noRead).ok, "offline does not gate local stop");
            require(!detail::dispatch(model, Role::Employee, request, 1000, noRead).ok, "offline prevents new request");
        });
        test("session deadlines refuse unrepresentable timestamps atomically", [] {
            const auto max = std::numeric_limits<std::int64_t>::max();
            constexpr std::int64_t pendingMs = 300000, activeMs = 3600000;
            for (const auto now : {max - pendingMs + 1, max}) {
                auto model = detail::demoModel();
                Command request; request.action = "session.request"; request.target = "ws-anna"; request.requestId = "overflow";
                const auto revision = model.state.revision, sequence = model.sequence;
                const auto refused = detail::dispatch(model, Role::Employee, request, now, noRead);
                require(!refused.ok && refused.error == "exhausted", "unrepresentable request deadline");
                require(model.state.sessions.empty() && model.receipts.empty() &&
                        model.state.revision == revision && model.sequence == sequence, "refusal has no side effects");
            }
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna";
            auto pending = detail::dispatch(model, Role::Employee, request, max - pendingMs, noRead);
            require(pending.ok && byId(pending.snapshot.sessions, pending.sessionId).expiresAt == max, "exact pending boundary");
            Command consent; consent.action = "session.consent"; consent.target = pending.sessionId;
            consent.requestId = "consent-overflow"; consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            const auto revision = model.state.revision, sequence = model.sequence;
            auto refused = detail::dispatch(model, Role::Employee, consent, max - pendingMs, noRead);
            require(!refused.ok && refused.error == "exhausted", "unrepresentable consent deadline");
            require(model.receipts.empty() && model.state.revision == revision && model.sequence == sequence &&
                    byId(refused.snapshot.sessions, pending.sessionId).status == "pending", "consent refusal is atomic");
            auto pendingBoundary = detail::demoModel();
            const auto boundary = detail::dispatch(pendingBoundary, Role::Employee, request, max - pendingMs, noRead);
            require(boundary.ok, "pending boundary request");
            Command duplicate = request;
            duplicate.requestId = "pending-at-limit";
            const auto reused = detail::dispatch(pendingBoundary, Role::Employee, duplicate, max - 1, noRead);
            require(reused.ok && reused.sessionId == boundary.sessionId &&
                    byId(reused.snapshot.sessions, boundary.sessionId).expiresAt == max,
                    "existing pending request does not extend deadline or overflow");
            const auto replayedPending = detail::dispatch(pendingBoundary, Role::Employee, duplicate, max - 1, noRead);
            require(replayedPending.ok && replayedPending.replayed &&
                    replayedPending.sessionId == boundary.sessionId &&
                    byId(replayedPending.snapshot.sessions, boundary.sessionId).expiresAt == max,
                    "pending reuse receipt preserves the original deadline");
            const auto beforeExpiry = detail::project(pendingBoundary, Role::Employee, max - 1);
            require(byId(beforeExpiry.sessions, boundary.sessionId).status == "pending", "pending survives until maximum deadline");
            const auto atExpiry = detail::project(pendingBoundary, Role::Employee, max);
            require(byId(atExpiry.sessions, boundary.sessionId).status == "stopped", "pending expires at maximum timestamp");
            const auto expiredRevision = pendingBoundary.state.revision;
            const auto expiredSequence = pendingBoundary.sequence;
            const auto expiredReceipts = pendingBoundary.receipts.size();
            for (int attempt = 0; attempt < 2; ++attempt) {
                const auto expiredPending = detail::dispatch(pendingBoundary, Role::Employee, duplicate, max, noRead);
                require(!expiredPending.ok && expiredPending.error == "conflict" && !expiredPending.replayed &&
                        byId(expiredPending.snapshot.sessions, boundary.sessionId).status == "stopped",
                        "expired pending reuse receipt is refused repeatedly");
                require(pendingBoundary.state.revision == expiredRevision &&
                        pendingBoundary.sequence == expiredSequence &&
                        pendingBoundary.receipts.size() == expiredReceipts &&
                        pendingBoundary.state.sessions.size() == 1,
                        "expired replay cannot mutate the model");
            }
            consent.input["approved"] = "false";
            require(detail::dispatch(model, Role::Employee, consent, max - pendingMs, noRead).ok, "decline still permitted");

            auto exact = detail::demoModel();
            pending = detail::dispatch(exact, Role::Employee, request, max - activeMs, noRead);
            require(pending.ok, "request before exact consent boundary");
            consent.target = pending.sessionId; consent.input["approved"] = "true";
            const auto accepted = detail::dispatch(exact, Role::Employee, consent, max - activeMs, noRead);
            require(accepted.ok && byId(accepted.snapshot.sessions, pending.sessionId).expiresAt == max, "exact active boundary");
            duplicate.requestId = "active-at-limit";
            const auto reusedActive = detail::dispatch(exact, Role::Employee, duplicate, max - 1, noRead);
            require(reusedActive.ok && reusedActive.sessionId == pending.sessionId &&
                    byId(reusedActive.snapshot.sessions, pending.sessionId).status == "active" &&
                    byId(reusedActive.snapshot.sessions, pending.sessionId).expiresAt == max,
                    "existing active request does not extend deadline or overflow");
            const auto replayedActive = detail::dispatch(exact, Role::Employee, duplicate, max - 1, noRead);
            require(replayedActive.ok && replayedActive.replayed &&
                    replayedActive.sessionId == pending.sessionId, "active reuse receipt is idempotent");
            const auto stillActive = detail::project(exact, Role::Employee, max - 1);
            require(byId(stillActive.sessions, pending.sessionId).status == "active", "active survives until maximum deadline");
            const auto expired = detail::project(exact, Role::Employee, max);
            require(byId(expired.sessions, pending.sessionId).status == "stopped", "expires at maximum timestamp");
            const auto expiredReplay = detail::dispatch(exact, Role::Employee, duplicate, max, noRead);
            require(!expiredReplay.ok && expiredReplay.error == "conflict",
                    "active reuse receipt cannot resurrect expired session");
        });
        test("unrepresentable approval does not prevent explicit refusal", [] {
            auto model = detail::demoModel();
            const auto max = std::numeric_limits<std::int64_t>::max();
            Command request; request.action = "session.request"; request.target = "ws-anna"; request.requestId = "owner-refusal-request";
            const auto pending = detail::dispatch(model, Role::Employee, request, max - 300000, noRead);
            require(pending.ok, "pending at boundary");
            Command consent; consent.action = "session.consent"; consent.target = pending.sessionId;
            consent.requestId = "owner-refusal-decision"; consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto receipts = model.receipts.size();
            const auto refused = detail::dispatch(model, Role::Employee, consent, max - 1, noRead);
            require(!refused.ok && refused.error == "exhausted" && !refused.replayed, "approval duration not representable");
            require(model.state.revision == revision && model.sequence == sequence && model.receipts.size() == receipts, "failed approval not recorded");
            const auto& unchanged = byId(refused.snapshot.sessions, pending.sessionId);
            require(unchanged.status == "pending" && unchanged.expiresAt == max, "failed approval preserves pending deadline");
            consent.input["approved"] = "false";
            const auto rejected = detail::dispatch(model, Role::Employee, consent, max - 1, noRead);
            require(rejected.ok && !rejected.replayed && byId(rejected.snapshot.sessions, pending.sessionId).status == "stopped", "explicit refusal remains available with same unused operation ID");
            require(model.receipts.size() == receipts + 1, "only explicit refusal recorded");
            consent.input["approved"] = "true";
            const auto stale = detail::dispatch(model, Role::Employee, consent, max - 1, noRead);
            require(!stale.ok && !stale.replayed && byId(stale.snapshot.sessions, pending.sessionId).status == "stopped", "late approval cannot reopen refused session");
        });
        test("active consent receipt cannot renew maximum deadline", [] {
            const auto max = std::numeric_limits<std::int64_t>::max();
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna";
            const auto pending = detail::dispatch(model, Role::Employee, request, max - 3600000, noRead);
            require(pending.ok, "pending session exists");
            Command consent; consent.action = "session.consent"; consent.target = pending.sessionId;
            consent.requestId = "max-active-consent";
            consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            const auto first = detail::dispatch(model, Role::Employee, consent, max - 3600000, noRead);
            require(first.ok && byId(first.snapshot.sessions, pending.sessionId).expiresAt == max, "maximum active deadline");
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto receipts = model.receipts.size();
            const auto replay = detail::dispatch(model, Role::Employee, consent, max - 1, noRead);
            require(replay.ok && replay.replayed && replay.sessionId == pending.sessionId, "authorized active receipt replays");
            require(byId(replay.snapshot.sessions, pending.sessionId).expiresAt == max, "replay does not renew active deadline");
            auto fresh = consent; fresh.requestId = "fresh-active-consent";
            const auto refused = detail::dispatch(model, Role::Employee, fresh, max - 1, noRead);
            require(!refused.ok && refused.error == "conflict", "fresh consent cannot renew active session");
            require(model.state.revision == revision && model.sequence == sequence &&
                    model.receipts.size() == receipts, "replay and refusal leave counters and journal intact");
            const auto expired = detail::dispatch(model, Role::Employee, consent, max, noRead);
            require(!expired.ok && !expired.replayed &&
                    byId(expired.snapshot.sessions, pending.sessionId).status == "stopped", "expired active receipt cannot revive session");
            require(model.state.revision == revision + 1 && model.sequence == sequence &&
                    model.receipts.size() == receipts, "only expiry mutates revision");
            const auto again = detail::dispatch(model, Role::Employee, consent, max, noRead);
            require(!again.ok && !again.replayed &&
                    byId(again.snapshot.sessions, pending.sessionId).status == "stopped", "repeated expired consent still refused");
            require(model.state.revision == revision + 1 && model.sequence == sequence &&
                    model.receipts.size() == receipts, "repeated expiry cannot mutate counters");
        });
        test("generation exhaustion forbids new connections", [] {
            auto model = detail::demoModel(); model.generations["ws-anna"] = std::numeric_limits<std::uint64_t>::max();
            Command request; request.action = "session.request"; request.target = "ws-anna";
            const auto result = detail::dispatch(model, Role::Employee, request, 1000, noRead); require(!result.ok && result.error == "exhausted", "no generation wraparound");
            require(model.state.sessions.empty(), "no partial session created");
        });
        test("endpoint generation exhaustion does not revoke another endpoint", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "vm-anna";
            request.requestId = "exhaustion-peer-request";
            const auto peer = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(peer.ok, "peer pending");
            Command consent; consent.action = "session.consent"; consent.target = peer.sessionId;
            consent.requestId = "exhaustion-peer-consent";
            consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            const auto active = detail::dispatch(model, Role::Employee, consent, 1001, noRead);
            require(active.ok && byId(active.snapshot.sessions, peer.sessionId).status == "active", "peer active");
            const auto deadline = byId(active.snapshot.sessions, peer.sessionId).expiresAt;
            const auto generation = model.generations.at("vm-anna");
            const auto max = std::numeric_limits<std::uint64_t>::max();
            model.generations["ws-anna"] = max;
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto receipts = model.receipts.size();
            Command blocked = request; blocked.target = "ws-anna"; blocked.requestId = "exhausted-ws";
            for (unsigned attempt = 0; attempt < 2; ++attempt) {
                const auto denied = detail::dispatch(model, Role::Employee, blocked, 1002, noRead);
                require(!denied.ok && !denied.replayed && denied.error == "exhausted", "exhausted endpoint refuses request");
                require(model.state.revision == revision && model.sequence == sequence &&
                        model.receipts.size() == receipts && model.generations.at("ws-anna") == max &&
                        model.generations.at("vm-anna") == generation, "refusal leaves both endpoint generations and counters intact");
            }
            const auto replay = detail::dispatch(model, Role::Employee, consent, 1003, noRead);
            require(replay.ok && replay.replayed && byId(replay.snapshot.sessions, peer.sessionId).status == "active" &&
                    byId(replay.snapshot.sessions, peer.sessionId).expiresAt == deadline, "peer authority retains original deadline");
            require(model.state.revision == revision && model.sequence == sequence && model.receipts.size() == receipts,
                    "peer replay does not renew authority");
            Command stop; stop.action = "session.stop"; stop.target = peer.sessionId;
            stop.requestId = "exhaustion-peer-stop";
            const auto stopped = detail::dispatch(model, Role::Employee, stop, 1004, noRead);
            require(stopped.ok && byId(stopped.snapshot.sessions, peer.sessionId).status == "stopped" &&
                    model.generations.at("vm-anna") == generation + 1 &&
                    model.generations.at("ws-anna") == max, "peer remains independently revocable");
        });
        test("device commands cannot use a session identifier as a device target", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna";
            const auto pending = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(pending.ok, "pending session created");
            unsigned calls = 0;
            const detail::ReadAdapter adapter = [&](const Principal&, const Device&, const Command&, std::int64_t) {
                ++calls; Result result; result.ok = true; return result;
            };
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto receipts = model.receipts.size();
            Command read; read.action = "terminal.run"; read.target = pending.sessionId;
            read.requestId = "wrong-target-kind"; read.input["command"] = "whoami";
            require(!detail::modelCan(model, Role::Employee, read.action, read.target, 1001),
                    "device permission query refuses session ID");
            const auto rejected = detail::dispatch(model, Role::Employee, read, 1001, adapter);
            require(!rejected.ok && rejected.error == "denied" && calls == 0,
                    "wrong target kind never calls read adapter");
            require(model.state.revision == revision && model.sequence == sequence &&
                    model.receipts.size() == receipts, "wrong target kind leaves counters and receipts intact");
            // Exercise each supported device command for a principal actually
            // authorized to use it on this device, not merely a denied role.
            unsigned qualified = 0;
            for (const auto* action : {"terminal.run", "files.list", "files.open", "device.restart",
                                       "device.update", "service.toggle", "network.diagnose"}) {
                for (const auto role : {Role::Employee, Role::Admin}) {
                    if (!detail::modelCan(model, role, action, "ws-anna", 1001)) continue;
                    ++qualified;
                    Command wrong; wrong.action = action; wrong.target = pending.sessionId;
                    wrong.requestId = "wrong-kind-matrix";
                    require(!detail::modelCan(model, role, action, wrong.target, 1001),
                            "authorized device action rejects session identifier");
                    const auto result = detail::dispatch(model, role, wrong, 1001, adapter);
                    require(!result.ok && result.error == "denied", "wrong target rejected before version or adapter");
                    require(calls == 0 && model.state.revision == revision && model.sequence == sequence &&
                            model.receipts.size() == receipts, "wrong target has no side effects");
                }
            }
            require(qualified >= 7, "exercise supported device command matrix");
            read.target = "ws-anna";
            require(detail::dispatch(model, Role::Employee, read, 1001, adapter).ok && calls == 1,
                    "same unused receipt ID works with correct device target");
            Command stop; stop.action = "session.stop"; stop.target = pending.sessionId;
            require(detail::dispatch(model, Role::Employee, stop, 1002, noRead).ok,
                    "session-target stop remains supported");
        });
        test("support creation requires a device or empty target", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna";
            const auto pending = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(pending.ok, "pending session created");
            Command create; create.action = "request.create"; create.target = pending.sessionId;
            create.requestId = "support-target-kind"; create.input["title"] = "Support ticket";
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto receipts = model.receipts.size(), requests = model.state.requests.size();
            require(detail::modelCan(model, Role::Employee, create.action, "ws-anna", 1001),
                    "employee can create a device-targeted ticket");
            require(!detail::modelCan(model, Role::Employee, create.action, create.target, 1001),
                    "support permission rejects session target");
            const auto denied = detail::dispatch(model, Role::Employee, create, 1001, noRead);
            require(!denied.ok && denied.error == "denied", "session-target support request denied");
            require(model.state.revision == revision && model.sequence == sequence &&
                    model.receipts.size() == receipts && model.state.requests.size() == requests,
                    "denial preserves ticket state and idempotency key");
            create.target = "ws-anna";
            require(detail::dispatch(model, Role::Employee, create, 1001, noRead).ok,
                    "valid device target works with unused request ID");
            create.target.clear(); create.requestId = "support-empty-target";
            require(detail::dispatch(model, Role::Employee, create, 1002, noRead).ok,
                    "targetless ticket remains supported");
        });
        test("support alias rejects expired session target without consuming receipt", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna";
            const auto pending = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(pending.ok, "pending session created");
            Command create; create.action = "support.create"; create.target = pending.sessionId;
            create.requestId = "expired-support-alias"; create.input["title"] = "Support ticket";
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto receipts = model.receipts.size(), requests = model.state.requests.size();
            const auto expiry = byId(pending.snapshot.sessions, pending.sessionId).expiresAt;
            for (const auto now : {expiry, expiry - 1}) {
                const auto denied = detail::dispatch(model, Role::Employee, create, now, noRead);
                require(!denied.ok && denied.error == "denied" &&
                        byId(denied.snapshot.sessions, pending.sessionId).status == "stopped",
                        "alias rejects expired session and cannot restore authority");
                require(model.state.revision == revision + 1 && model.sequence == sequence &&
                        model.receipts.size() == receipts && model.state.requests.size() == requests,
                        "only expiry changes state; receipt ID remains unused");
            }
            create.target = "ws-anna";
            const auto accepted = detail::dispatch(model, Role::Employee, create, expiry, noRead);
            require(accepted.ok && model.state.requests.size() == requests + 1 &&
                    model.receipts.size() == receipts + 1, "same receipt works for a device");
            const auto acceptedRevision = model.state.revision;
            create.action = "request.create";
            const auto replay = detail::dispatch(model, Role::Employee, create, expiry, noRead);
            require(replay.ok && replay.replayed && model.state.revision == acceptedRevision &&
                    model.state.requests.size() == requests + 1 && model.receipts.size() == receipts + 1,
                    "canonical action replays alias receipt without duplicate ticket");
        });
        test("terminal allowlist contains no OS execution", [] {
            Core core(Mode::Demo, Role::Employee);
            auto result = core.execute(command(core, "terminal.run", "vm-anna", {{"command", "whoami"}})); require(result.ok && result.output == "Анна Мельник", "synthetic actor");
            result = core.execute(command(core, "terminal.execute", "vm-anna", {{"command", "help"}})); require(result.ok && result.output.find("Демонстрационный") != std::string::npos, "alias contract");
            result = core.execute(command(core, "terminal.run", "vm-anna", {{"command", "clear"}})); require(result.ok && result.clear, "clear is typed behavior");
            for (const auto& input : {"rm -rf /", "help; whoami", "pwd\nwhoami", "$(whoami)", "cmd.exe"}) require(!core.execute(command(core, "terminal.run", "vm-anna", {{"command", input}})).ok, "non-allowlisted text denied");
        });
        test("synthetic files are bounded and path-scoped", [] {
            Core core(Mode::Demo, Role::Employee);
            auto result = core.execute(command(core, "files.list", "ws-anna", {{"path", "/workspace"}})); require(result.ok && result.files.size() == 4, "root directory");
            result = core.execute(command(core, "files.list", "ws-anna", {{"path", "/workspace/Проекты/EmergMesh Companion"}})); require(result.ok && result.files.size() == 1, "nested folder supported");
            result = core.execute(command(core, "files.open", "ws-anna", {{"path", result.files.front().path}})); require(result.ok && result.output.find("демонстрационный") != std::string::npos, "nested file content");
            for (const auto& path : {"/etc/passwd", "C:\\Users", "/workspace/../secrets", "/workspace/%2e%2e"}) require(!core.execute(command(core, "files.open", "ws-anna", {{"path", path}})).ok, "unknown path refused");
            require(!core.execute(command(core, "files.list", "ws-eva", {{"path", "/workspace"}})).ok, "foreign tenant file read denied");
        });
        test("service toggles persist and respect capability", [] {
            Core core; auto toggle = command(core, "service.toggle", "pve-core", {{"serviceId", "ssh"}, {"enabled", "false"}}, "service");
            auto result = core.execute(toggle); require(result.ok, "service toggle");
            require(!byId(byId(result.snapshot.devices, "pve-core").services, "ssh").enabled, "service state persisted");
            require(core.execute(toggle).replayed, "service replay no duplicate");
            core.setRole(Role::Employee); require(!core.execute(command(core, "service.toggle", "ws-anna", {{"serviceId", "ssh"}, {"enabled", "false"}})).ok, "employee cannot manage services");
        });
        test("task and request management preserve decisions", [] {
            Core core(Mode::Demo, Role::Employee);
            require(core.execute(command(core, "task.toggle", "task-1")).ok, "employee can own task");
            require(!core.execute(command(core, "task.toggle", "task-2")).ok, "employee cannot teammate task");
            auto created = core.execute(command(core, "request.create", {}, {{"title", "Новая рабочая среда"}, {"description", "Демонстрационный запрос"}}, "create-request")); require(created.ok, "employee request");
            require(byId(created.snapshot.requests, created.resourceId).ownerId == "anna", "server owns assignment");
            core.setRole(Role::Lead); auto resolved = core.execute(command(core, "request.resolve", created.resourceId, {{"decision", "rejected"}})); require(resolved.ok, "lead resolves own department");
            require(byId(resolved.snapshot.requests, created.resourceId).decision == "rejected", "decision history retained");
            require(!core.execute(command(core, "request.resolve", "req-3", {{"decision", "approved"}})).ok, "cross department refusal");
        });
        test("policy inheritance and scoped versions", [] {
            Core core(Mode::Demo, Role::Lead); const auto snapshot = core.snapshot();
            require(!byId(snapshot.policies, "policy-consent").editable, "mandatory consent immutable");
            require(byId(snapshot.policies, "policy-eng-help").editable, "department policy editable");
            require(!byId(snapshot.policies, "policy-orion-timeout").editable, "lead cannot company policy");
            auto update = command(core, "policy.update", "policy-eng-help", {{"value", "false"}}); require(core.execute(update).ok, "scoped bool update");
            require(!core.execute(update).ok, "stale policy rejected");
            core.setRole(Role::Manager); require(!core.execute(command(core, "policy.update", "policy-orion-timeout", {{"value", "31"}})).ok, "timeout bounds");
            require(core.execute(command(core, "policy.update", "policy-orion-timeout", {{"value", "10"}})).ok, "valid timeout");
        });
        test("unknown fields cannot inject authority", [] {
            Core core(Mode::Demo, Role::Employee);
            for (const auto& key : {"role", "grants", "tenant", "ownerId", "organizationId"}) require(!core.execute(command(core, "request.create", {}, {{"title", "New request"}, {key, "admin"}})).ok, "authority input refused");
            auto request = command(core, "session.request", "ws-anna"); request.requestId = "bad/id"; require(!core.execute(request).ok, "unsafe operation ID refused");
        });
        test("offline and unsupported network diagnostics", [] {
            Core core; require(!core.execute(command(core, "network.diagnose", "vm-stage", {{"kind", "ping"}})).ok, "offline diagnostics unavailable");
            auto result = core.execute(command(core, "network.diagnose", "pve-core", {{"kind", "ping"}})); require(result.ok && result.output.find("не отправлялись") != std::string::npos, "diagnostic truthfulness");
            require(!core.execute(command(core, "network.diagnose", "pve-core", {{"kind", "scan-all"}})).ok, "unsupported diagnostic refused");
            core.setRole(Role::Employee); require(core.execute(command(core, "network.diagnose", "ws-anna", {{"kind", "ping"}})).ok, "employee may diagnose own endpoint");
            core.setRole(Role::Manager); require(!core.execute(command(core, "network.diagnose", "ws-anna", {{"kind", "ping"}})).ok, "inventory scope alone does not grant diagnostics");
        });
        test("stale snapshot revision and instance refusal", [] {
            Core core; auto first = core.snapshot(); auto older = first; older.revision = 0;
            require(!snapshotMayReplace(first, older), "older same-instance snapshot rejected");
            auto newer = first; ++newer.revision; require(snapshotMayReplace(first, newer), "newer revision accepted");
            auto foreignRole = newer; foreignRole.persona.id = "foreign"; require(!snapshotMayReplace(first, foreignRole), "different persona rejected");
            auto foreignInstance = newer; foreignInstance.instanceId = "other"; require(!snapshotMayReplace(first, foreignInstance), "unexpected instance rejected");
            require(snapshotMayReplace(first, foreignInstance, true), "explicit reconnection accepts new instance");
            auto update = command(core, "device.update", "ws-anna", {{"name", "Stale instance"}}); update.expectedInstanceId = "other"; require(!core.execute(update).ok, "old instance cannot mutate");
        });
        test("live transport is disconnected and never falls back to fixtures", [] {
            Core core(Mode::Live); const auto live = core.snapshot();
            require(!live.connected && live.mode == Mode::Live, "live explicitly disconnected");
            require(live.devices.empty() && live.people.empty() && live.personas.empty(), "no synthetic inventory in live mode");
            require(!core.can("device.update", "ws-anna"), "no live authority");
            Command operation; operation.action = "device.update"; operation.target = "ws-anna";
            const auto result = core.execute(operation); require(!result.ok && result.error == "disconnected", "live command fails closed");
            core.setMode(Mode::Demo); const auto demo = core.snapshot(); require(demo.devices.size() == 15 && demo.instanceId != live.instanceId, "explicit demo mode only");
            core.setMode(Mode::Live); core.setMode(Mode::Demo); require(core.snapshot().instanceId != demo.instanceId, "new demo instance invalidates old snapshot");
        });
        test("bounded receipts do not silently forget duplicate protection", [] {
            auto model = detail::demoModel(); Command request; request.action = "terminal.run"; request.target = "pve-core"; request.input["command"] = "help";
            for (int index = 0; index < 256; ++index) { request.requestId = "receipt-" + std::to_string(index); require(detail::dispatch(model, Role::Admin, request, 1000, noRead).ok, "bounded accepted receipt"); }
            request.requestId = "overflow"; const auto overflow = detail::dispatch(model, Role::Admin, request, 1000, noRead); require(!overflow.ok && overflow.error == "demo_limit", "capacity fail closed");
            request.requestId = "receipt-0"; require(detail::dispatch(model, Role::Admin, request, 1000, noRead).replayed, "oldest receipt retained");
        });
        test("failed read adapter leaves final receipt slot available for retry", [] {
            auto model = detail::demoModel();
            Command read; read.action = "terminal.run"; read.target = "pve-core"; read.input["command"] = "help";
            for (int i = 0; i < 255; ++i) {
                read.requestId = "adapter-fill-" + std::to_string(i);
                require(detail::dispatch(model, Role::Admin, read, 1000, noRead).ok, "fill all but last receipt");
            }
            const auto revision = model.state.revision, sequence = model.sequence;
            read.requestId = "adapter-retry-final";
            unsigned calls = 0;
            const detail::ReadAdapter flaky = [&](const Principal&, const Device&, const Command&, std::int64_t) {
                Result result; ++calls;
                result.ok = calls == 2;
                if (result.ok) result.output = "successful retry";
                else result.error = "unavailable";
                return result;
            };
            const auto failed = detail::dispatch(model, Role::Admin, read, 1001, flaky);
            require(!failed.ok && !failed.replayed && failed.error == "unavailable" && calls == 1,
                    "adapter error is not acknowledged");
            require(model.receipts.size() == 255 && model.state.revision == revision && model.sequence == sequence,
                    "failed read preserves final slot and counters");
            const auto success = detail::dispatch(model, Role::Admin, read, 1002, flaky);
            require(success.ok && !success.replayed && success.output == "successful retry" && calls == 2 &&
                    model.receipts.size() == 256, "retry claims last slot exactly once");
            const auto replay = detail::dispatch(model, Role::Admin, read, 1003, flaky);
            require(replay.ok && replay.replayed && replay.output == success.output && calls == 2,
                    "historical retry output is preserved without adapter");
            read.requestId = "adapter-fresh-overflow";
            const auto full = detail::dispatch(model, Role::Admin, read, 1004, flaky);
            require(!full.ok && full.error == "demo_limit" && calls == 2 &&
                    model.receipts.size() == 256 && model.state.revision == revision && model.sequence == sequence,
                    "capacity refusal does not call adapter or change model");
        });
        test("failed final-slot read at consent expiry preserves revocation and retry", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna";
            request.requestId = "adapter-expiry-request";
            const auto pending = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(pending.ok, "pending before failed read");
            Command consent; consent.action = "session.consent"; consent.target = pending.sessionId;
            consent.requestId = "adapter-expiry-consent";
            consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            const auto accepted = detail::dispatch(model, Role::Employee, consent, 1001, noRead);
            require(accepted.ok, "active before failed read");
            const auto deadline = byId(accepted.snapshot.sessions, pending.sessionId).expiresAt;
            Command read; read.action = "terminal.run"; read.target = "pve-core"; read.input["command"] = "help";
            for (int i = 0; i < 253; ++i) {
                read.requestId = "adapter-expiry-fill-" + std::to_string(i);
                require(detail::dispatch(model, Role::Admin, read, 1002, noRead).ok, "fill before expiry");
            }
            require(model.receipts.size() == 255, "one receipt remains");
            const auto revision = model.state.revision, sequence = model.sequence;
            read.requestId = "adapter-expiry-final";
            unsigned calls = 0;
            const detail::ReadAdapter flaky = [&](const Principal&, const Device&, const Command&, std::int64_t) {
                Result result; result.ok = ++calls == 2;
                if (result.ok) result.output = "retry after expiry";
                else result.error = "unavailable";
                return result;
            };
            const auto failed = detail::dispatch(model, Role::Admin, read, deadline, flaky);
            require(!failed.ok && !failed.replayed && failed.error == "unavailable" && calls == 1 &&
                    model.receipts.size() == 255 && model.state.revision == revision + 1 &&
                    model.sequence == sequence && byId(failed.snapshot.sessions, pending.sessionId).status == "stopped",
                    "adapter failure cannot undo revocation or consume final receipt");
            const auto success = detail::dispatch(model, Role::Admin, read, deadline + 1, flaky);
            require(success.ok && !success.replayed && calls == 2 && model.receipts.size() == 256 &&
                    model.state.revision == revision + 1 && model.sequence == sequence &&
                    byId(success.snapshot.sessions, pending.sessionId).status == "stopped",
                    "retry consumes final receipt without another revocation");
            const auto replay = detail::dispatch(model, Role::Admin, read, deadline + 2, flaky);
            require(replay.ok && replay.replayed && replay.output == success.output && calls == 2 &&
                    model.receipts.size() == 256 && model.state.revision == revision + 1 &&
                    model.sequence == sequence && byId(replay.snapshot.sessions, pending.sessionId).status == "stopped",
                    "replay preserves output and stopped projection");
        });
        test("concurrent writes contend for the final receipt slot", [] {
            Core core(Mode::Demo, Role::Admin);
            for (int i = 0; i < 255; ++i) {
                const auto fill = command(core, "terminal.run", "pve-core", {{"command", "help"}}, "capacity-fill-" + std::to_string(i));
                require(core.execute(fill).ok, "fill all but final receipt slot");
            }
            const auto before = core.snapshot();
            auto a = command(core, "device.update", "ws-anna", {{"name", "Final A"}}, "capacity-a");
            auto b = command(core, "device.update", "ws-anna", {{"name", "Final B"}}, "capacity-b");
            Result ra, rb;
            std::thread ta([&] { ra = core.execute(a); });
            std::thread tb([&] { rb = core.execute(b); });
            ta.join(); tb.join();
            require(ra.ok != rb.ok && !ra.replayed && !rb.replayed, "exactly one final receipt accepted");
            require((ra.ok ? rb : ra).error == "demo_limit", "loser refused at capacity");
            const auto& winner = ra.ok ? a : b;
            auto loser = ra.ok ? b : a;
            const auto after = core.snapshot();
            require(after.revision == before.revision + 1 &&
                    byId(after.devices, "ws-anna").version == byId(before.devices, "ws-anna").version + 1 &&
                    byId(after.devices, "ws-anna").name == winner.input.at("name"),
                    "only final slot winner changes state");
            loser.expectedVersion = byId(after.devices, "ws-anna").version;
            const auto denied = core.execute(loser);
            require(!denied.ok && denied.error == "demo_limit", "corrected loser cannot overfill store");
            const auto replay = core.execute(winner);
            require(replay.ok && replay.replayed, "final receipt remains replayable at capacity");
            auto conflict = winner; conflict.input["name"] = "Changed";
            const auto refused = core.execute(conflict);
            require(!refused.ok && refused.error == "conflict", "full store still rejects changed receipt");
            const auto old = command(core, "terminal.run", "pve-core", {{"command", "help"}}, "capacity-fill-0");
            require(core.execute(old).replayed, "oldest receipt still retained");
            const auto end = core.snapshot();
            require(end.revision == after.revision &&
                    byId(end.devices, "ws-anna").version == byId(after.devices, "ws-anna").version &&
                    byId(end.devices, "ws-anna").name == winner.input.at("name"), "refusals and replays preserve final state");
        });
        test("concurrent identical requests share the final receipt slot", [] {
            Core core(Mode::Demo, Role::Admin);
            for (int i = 0; i < 255; ++i) {
                const auto fill = command(core, "terminal.run", "pve-core", {{"command", "help"}}, "duplicate-fill-" + std::to_string(i));
                require(core.execute(fill).ok, "fill all but final receipt slot");
            }
            const auto before = core.snapshot();
            const auto mutation = command(core, "device.update", "ws-anna", {{"name", "Final shared"}}, "duplicate-final");
            Result a, b;
            std::thread ta([&] { a = core.execute(mutation); });
            std::thread tb([&] { b = core.execute(mutation); });
            ta.join(); tb.join();
            require(a.ok && b.ok && a.replayed != b.replayed, "one original and one replay at capacity");
            const auto after = core.snapshot();
            require(after.revision == before.revision + 1 &&
                    byId(after.devices, "ws-anna").version == byId(before.devices, "ws-anna").version + 1 &&
                    byId(after.devices, "ws-anna").name == "Final shared", "exactly one state mutation");
            auto distinct = command(core, "device.update", "ws-anna", {{"name", "Denied"}}, "duplicate-overflow");
            const auto denied = core.execute(distinct);
            require(!denied.ok && denied.error == "demo_limit", "distinct request cannot exceed capacity");
            auto conflict = mutation; conflict.input["name"] = "Conflicting";
            const auto refused = core.execute(conflict);
            require(!refused.ok && !refused.replayed && refused.error == "conflict", "conflicting duplicate refused");
            const auto replay = core.execute(mutation);
            require(replay.ok && replay.replayed, "identical replay survives refusals");
            const auto oldest = command(core, "terminal.run", "pve-core", {{"command", "help"}}, "duplicate-fill-0");
            const auto newest = command(core, "terminal.run", "pve-core", {{"command", "help"}}, "duplicate-fill-254");
            const auto oldResult = core.execute(oldest), newResult = core.execute(newest);
            require(oldResult.ok && oldResult.replayed && newResult.ok && newResult.replayed,
                    "both historical boundary receipts survive duplicate contention");
            const auto end = core.snapshot();
            require(end.revision == after.revision &&
                    byId(end.devices, "ws-anna").version == byId(after.devices, "ws-anna").version &&
                    byId(end.devices, "ws-anna").name == "Final shared", "full receipt store preserves committed state");
        });
        test("conflicting payloads contend for the final shared receipt ID", [] {
            Core core(Mode::Demo, Role::Admin);
            for (int i = 0; i < 255; ++i) {
                const auto fill = command(core, "terminal.run", "pve-core", {{"command", "help"}}, "shared-final-fill-" + std::to_string(i));
                require(core.execute(fill).ok, "fill all but final receipt slot");
            }
            const auto before = core.snapshot();
            auto a = command(core, "device.update", "ws-anna", {{"name", "Shared final A"}}, "shared-final-id");
            auto b = a; b.input["name"] = "Shared final B";
            Result ra, rb;
            std::thread ta([&] { ra = core.execute(a); });
            std::thread tb([&] { rb = core.execute(b); });
            ta.join(); tb.join();
            require(ra.ok != rb.ok && !ra.replayed && !rb.replayed, "one conflicting payload wins the final slot");
            require((ra.ok ? rb : ra).error == "conflict", "receipt conflict takes precedence over capacity");
            const auto& winner = ra.ok ? a : b;
            const auto& loser = ra.ok ? b : a;
            const auto committed = core.snapshot();
            require(committed.revision == before.revision + 1 &&
                    byId(committed.devices, "ws-anna").version == byId(before.devices, "ws-anna").version + 1 &&
                    byId(committed.devices, "ws-anna").name == winner.input.at("name"), "exactly one winning mutation");
            const auto rejected = core.execute(loser);
            require(!rejected.ok && !rejected.replayed && rejected.error == "conflict", "loser remains a conflict at capacity");
            const auto replay = core.execute(winner);
            require(replay.ok && replay.replayed, "winner remains replayable at capacity");
            const auto overflow = command(core, "terminal.run", "pve-core", {{"command", "help"}}, "shared-final-overflow");
            const auto denied = core.execute(overflow);
            require(!denied.ok && denied.error == "demo_limit", "distinct request cannot overfill receipts");
            const auto after = core.snapshot();
            require(after.revision == committed.revision &&
                    byId(after.devices, "ws-anna").version == byId(committed.devices, "ws-anna").version &&
                    byId(after.devices, "ws-anna").name == winner.input.at("name"), "replays and refusals preserve the winner");
        });
        test("concurrent consent replay cannot undo emergency stop at receipt capacity", [] {
            // Exercise both serialized orders as well as the unconstrained race.
            for (int order = 0; order < 3; ++order) {
                Core core(Mode::Demo, Role::Employee);
                const auto request = command(core, "session.request", "ws-anna", {}, "full-race-request");
                const auto pending = core.execute(request);
                require(pending.ok, "request before capacity");
                const auto consent = command(core, "session.consent", pending.sessionId,
                                             {{"approved", "true"}, {"demoOwnerConsent", "true"}}, "full-race-consent");
                require(core.execute(consent).ok, "explicit consent before capacity");
                // Fill using owner-visible diagnostics, without changing the session.
                for (int i = 0; i < 254; ++i) {
                    const auto fill = command(core, "network.diagnose", "ws-anna", {{"kind", "ping"}}, "full-race-fill-" + std::to_string(i));
                    require(core.execute(fill).ok, "fill receipt capacity");
                }
                const auto overflow = command(core, "network.diagnose", "ws-anna", {{"kind", "ping"}}, "full-race-overflow");
                require(core.execute(overflow).error == "demo_limit", "store is full");
                const auto stop = command(core, "session.stop", "ws-anna", {{"local", "true"}}, "full-race-stop");
                Result stopped, replay;
                if (order == 0) {
                    const auto beforeReplay = core.snapshot();
                    replay = core.execute(consent);
                    require(replay.ok && replay.replayed, "active consent receipt replays before stop");
                    const auto afterReplay = core.snapshot();
                    require(afterReplay.revision == beforeReplay.revision &&
                            byId(afterReplay.sessions, pending.sessionId).expiresAt ==
                                byId(beforeReplay.sessions, pending.sessionId).expiresAt,
                            "replayed consent changes neither revision nor authority deadline");
                    stopped = core.execute(stop);
                } else if (order == 1) {
                    stopped = core.execute(stop);
                    const auto beforeReplay = core.snapshot();
                    replay = core.execute(consent);
                    require(!replay.ok && !replay.replayed, "consent replay is rejected after stop");
                    require(core.snapshot().revision == beforeReplay.revision,
                            "rejected consent replay cannot mutate stopped state");
                } else {
                    std::thread revoke([&] { stopped = core.execute(stop); });
                    std::thread duplicate([&] { replay = core.execute(consent); });
                    revoke.join(); duplicate.join();
                }
                require(stopped.ok, "local stop remains available at capacity");
                require(!replay.ok || replay.replayed, "concurrent consent cannot make a fresh grant");
                require(byId(core.snapshot().sessions, pending.sessionId).status == "stopped", "revocation wins final state");
                require(!core.execute(consent).ok && !core.execute(request).ok, "old authority cannot resurrect stopped session");
                const auto fresh = command(core, "session.request", "ws-anna", {}, "full-race-fresh");
                require(!core.execute(fresh).ok, "capacity still prevents a new session");
            }
        });
        test("receipt exhaustion cannot prevent emergency stop or bypass reconnect gate", [] {
            auto model = detail::demoModel(); Command request; request.action = "session.request"; request.target = "ws-anna";
            const auto pending = detail::dispatch(model, Role::Employee, request, 1000, noRead); require(pending.ok, "pending before limit");
            Command read; read.action = "terminal.run"; read.target = "pve-core"; read.input["command"] = "help";
            for (int index = 0; index < 256; ++index) { read.requestId = "full-" + std::to_string(index); require(detail::dispatch(model, Role::Admin, read, 1000, noRead).ok, "fill bounded receipts"); }
            Command stop; stop.action = "session.stop"; stop.target = "ws-anna"; stop.requestId = "safety-stop";
            const auto stopped = detail::dispatch(model, Role::Employee, stop, 1000, noRead); require(stopped.ok, "revocation survives receipt limit");
            require(byId(stopped.snapshot.sessions, pending.sessionId).status == "stopped", "endpoint visibly stopped");
            require(model.receipts.size() == 256, "safety stop does not grow receipt store");
            require(!detail::dispatch(model, Role::Employee, request, 1000, noRead).ok, "empty id cannot bypass exhausted reconnect gate");
        });
        test("evicted session receipts cannot acknowledge new sessions", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna"; request.requestId = "evicted-request";
            const auto original = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(original.ok, "initial request recorded");
            Command consent; consent.action = "session.consent"; consent.target = original.sessionId;
            consent.requestId = "evicted-consent"; consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            const auto approved = detail::dispatch(model, Role::Employee, consent, 1000, noRead);
            require(approved.ok && byId(approved.snapshot.sessions, original.sessionId).status == "active", "original explicitly authorized");
            Command stop; stop.action = "session.stop"; stop.target = "ws-anna"; stop.requestId = "evicted-stop";
            require(detail::dispatch(model, Role::Employee, stop, 1001, noRead).ok, "initial session revoked");
            Command churn = request; churn.requestId.clear();
            Command revoke = stop; revoke.requestId.clear();
            for (int i = 0; i < 128; ++i) {
                require(detail::dispatch(model, Role::Employee, churn, 1002, noRead).ok, "new bounded session");
                require(detail::dispatch(model, Role::Employee, revoke, 1003, noRead).ok, "revoke bounded session");
            }
            require(std::none_of(model.state.sessions.begin(), model.state.sessions.end(),
                    [&](const Session& s) { return s.id == original.sessionId; }), "original session evicted");
            require(model.receipts.size() == 3, "original receipts retained");
            const auto fresh = detail::dispatch(model, Role::Employee, churn, 1004, noRead);
            require(fresh.ok && fresh.sessionId != original.sessionId, "new generation pending");
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto staleRequest = detail::dispatch(model, Role::Employee, request, 1005, noRead);
            const auto staleConsent = detail::dispatch(model, Role::Employee, consent, 1005, noRead);
            require(!staleConsent.ok && !staleConsent.replayed, "evicted consent refused");
            const auto staleStop = detail::dispatch(model, Role::Employee, stop, 1005, noRead);
            require(!staleRequest.ok && !staleRequest.replayed && staleRequest.error == "conflict", "evicted request refused");
            require(!staleStop.ok && !staleStop.replayed && staleStop.error == "conflict", "historical stop refused");
            require(model.state.revision == revision && model.sequence == sequence && model.receipts.size() == 3 &&
                    byId(model.state.sessions, fresh.sessionId).status == "pending", "new session unaffected");
            auto currentConsent = consent; currentConsent.target = fresh.sessionId; currentConsent.requestId = "replacement-consent";
            const auto active = detail::dispatch(model, Role::Employee, currentConsent, 1006, noRead);
            require(active.ok && byId(active.snapshot.sessions, fresh.sessionId).status == "active", "fresh consent independently authorizes replacement");
            const auto activeRevision = model.state.revision, activeSequence = model.sequence;
            const auto lateConsent = detail::dispatch(model, Role::Employee, consent, 1007, noRead);
            require(!lateConsent.ok && !lateConsent.replayed && model.state.revision == activeRevision &&
                    model.sequence == activeSequence && model.receipts.size() == 4 &&
                    byId(lateConsent.snapshot.sessions, fresh.sessionId).expiresAt == byId(active.snapshot.sessions, fresh.sessionId).expiresAt,
                    "evicted consent cannot alter replacement deadline");
            const auto lateRequest = detail::dispatch(model, Role::Employee, request, 1007, noRead);
            const auto lateStop = detail::dispatch(model, Role::Employee, stop, 1007, noRead);
            require(!lateRequest.ok && !lateRequest.replayed && lateRequest.error == "conflict",
                    "evicted request cannot acknowledge an active replacement");
            require(!lateStop.ok && !lateStop.replayed && lateStop.error == "conflict",
                    "evicted stop cannot acknowledge an active replacement");
            const auto& replacement = byId(model.state.sessions, fresh.sessionId);
            require(replacement.status == "active" &&
                    replacement.generation == byId(active.snapshot.sessions, fresh.sessionId).generation &&
                    replacement.expiresAt == byId(active.snapshot.sessions, fresh.sessionId).expiresAt,
                    "historical receipts leave replacement authority intact");
            require(model.state.revision == activeRevision && model.sequence == activeSequence &&
                    model.receipts.size() == 4, "historical refusals preserve counters and receipts");
            const auto currentReplay = detail::dispatch(model, Role::Employee, currentConsent, 1007, noRead);
            require(currentReplay.ok && currentReplay.replayed && currentReplay.sessionId == fresh.sessionId &&
                    model.state.revision == activeRevision && model.sequence == activeSequence,
                    "current consent still replays without mutation");
            require(detail::dispatch(model, Role::Employee, revoke, 1008, noRead).ok, "fresh revocation remains available");
        });
        test("dispatch at exact expiry rejects old consent", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna"; request.requestId = "direct-expiry-request";
            const auto pending = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(pending.ok, "pending before expiry");
            Command consent; consent.action = "session.consent"; consent.target = pending.sessionId;
            consent.requestId = "direct-expiry-consent"; consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            const auto accepted = detail::dispatch(model, Role::Employee, consent, 1001, noRead);
            require(accepted.ok, "active before expiry");
            const auto deadline = byId(accepted.snapshot.sessions, pending.sessionId).expiresAt;
            // No polling between acceptance and expiry.
            const auto expired = detail::dispatch(model, Role::Employee, consent, deadline, noRead);
            require(!expired.ok && !expired.replayed && expired.error == "denied", "first expired consent refused");
            require(byId(expired.snapshot.sessions, pending.sessionId).status == "stopped", "expiry applied by dispatch");
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto receipts = model.receipts.size();
            for (const auto& cmd : {request, consent}) {
                const auto replay = detail::dispatch(model, Role::Employee, cmd, deadline, noRead);
                require(!replay.ok && !replay.replayed, "expired receipt cannot replay");
                require(model.state.revision == revision && model.sequence == sequence &&
                        model.receipts.size() == receipts, "repeat refusal is atomic");
            }
            request.requestId = "direct-expiry-fresh";
            const auto fresh = detail::dispatch(model, Role::Employee, request, deadline, noRead);
            require(fresh.ok && fresh.sessionId != pending.sessionId &&
                    byId(fresh.snapshot.sessions, fresh.sessionId).status == "pending", "fresh consent required");
        });
        test("exact consent expiry remains atomic at receipt capacity", [] {
            auto model = detail::demoModel();
            Command request; request.action = "session.request"; request.target = "ws-anna";
            request.requestId = "capacity-expiry-request";
            const auto pending = detail::dispatch(model, Role::Employee, request, 1000, noRead);
            require(pending.ok, "pending before capacity");
            Command consent; consent.action = "session.consent"; consent.target = pending.sessionId;
            consent.requestId = "capacity-expiry-consent";
            consent.input = {{"approved", "true"}, {"demoOwnerConsent", "true"}};
            const auto accepted = detail::dispatch(model, Role::Employee, consent, 1001, noRead);
            require(accepted.ok, "authorized before capacity");
            const auto deadline = byId(accepted.snapshot.sessions, pending.sessionId).expiresAt;
            Command read; read.action = "terminal.run"; read.target = "pve-core"; read.input["command"] = "help";
            const detail::ReadAdapter historicalAdapter = [](const Principal&, const Device&, const Command& command, std::int64_t) {
                Result result; result.ok = true; result.output = "receipt:" + command.requestId; return result;
            };
            for (int i = 0; i < 254; ++i) {
                read.requestId = "capacity-expiry-fill-" + std::to_string(i);
                require(detail::dispatch(model, Role::Admin, read, 1002, historicalAdapter).ok, "fill receipts before expiry");
            }
            const auto originalOutput = "receipt:" + read.requestId;
            require(model.receipts.size() == 256, "receipt store full");
            const auto revision = model.state.revision, sequence = model.sequence;
            const auto before = detail::dispatch(model, Role::Employee, consent, deadline - 1, noRead);
            require(before.ok && before.replayed && model.state.revision == revision &&
                    byId(before.snapshot.sessions, pending.sessionId).expiresAt == deadline,
                    "last valid replay does not extend authority");
            // Even a saturated revision/sequence must not block expiry or
            // discard an unrelated historical result.
            {
                auto copy = model;
                const auto limit = std::numeric_limits<std::uint64_t>::max();
                copy.state.revision = limit;
                copy.sequence = limit;
                unsigned adapterCalls = 0;
                const detail::ReadAdapter countRead = [&](const Principal&, const Device&, const Command&, std::int64_t) {
                    ++adapterCalls;
                    Result result; result.ok = true; return result;
                };
                const auto early = detail::dispatch(copy, Role::Admin, read, deadline - 1, countRead);
                require(early.ok && early.replayed && early.output == originalOutput &&
                        byId(early.snapshot.sessions, pending.sessionId).status == "active",
                        "saturated counters do not prematurely revoke consent");
                const auto late = detail::dispatch(copy, Role::Admin, read, deadline, countRead);
                require(late.ok && late.replayed && late.output == originalOutput &&
                        late.snapshot.revision == limit &&
                        byId(late.snapshot.sessions, pending.sessionId).status == "stopped",
                        "historical read expires consent even with saturated revision");
                const auto stale = detail::dispatch(copy, Role::Employee, consent, deadline, countRead);
                require(!stale.ok && !stale.replayed && adapterCalls == 0 &&
                        copy.state.revision == limit && copy.sequence == limit &&
                        copy.receipts.size() == 256 &&
                        byId(stale.snapshot.sessions, pending.sessionId).status == "stopped",
                        "saturated counters never wrap or resurrect consent");
            }
            // Expiry must not depend on replaying the consent itself.
            for (bool replayRead : {true, false}) {
                auto copy = model;
                auto trigger = read;
                if (!replayRead) trigger.requestId = "capacity-expiry-overflow";
                unsigned adapterCalls = 0;
                const detail::ReadAdapter countRead = [&](const Principal&, const Device&, const Command&, std::int64_t) {
                    ++adapterCalls;
                    Result result; result.ok = true; return result;
                };
                const auto result = detail::dispatch(copy, Role::Admin, trigger, deadline, countRead);
                require(adapterCalls == 0, "replay or capacity refusal must not run adapter");
                auto conflicting = read;
                conflicting.input["command"] = "uptime";
                const auto conflict = detail::dispatch(copy, Role::Admin, conflicting, deadline, countRead);
                require(!conflict.ok && !conflict.replayed && conflict.error == "conflict" &&
                        adapterCalls == 0, "conflicting historical read cannot run adapter at capacity");
                require(replayRead ? (result.ok && result.replayed) :
                        (!result.ok && result.error == "demo_limit" && !result.replayed),
                        "unrelated command triggers expiry");
                require(copy.state.revision == revision + 1 && copy.sequence == sequence &&
                        copy.receipts.size() == 256 &&
                        byId(copy.state.sessions, pending.sessionId).status == "stopped",
                        "unrelated command revokes expired consent once at capacity");
                const auto stale = detail::dispatch(copy, Role::Employee, consent, deadline, noRead);
                require(!stale.ok && !stale.replayed && copy.state.revision == revision + 1 &&
                        copy.sequence == sequence && copy.receipts.size() == 256,
                        "subsequent replay cannot resurrect expired authority");
            }
            // A payload collision as the *first* command at the deadline must
            // revoke independently, not just observe a prior command's expiry.
            {
                auto copy = model;
                auto collision = read;
                collision.input["command"] = "uptime";
                unsigned adapterCalls = 0;
                const detail::ReadAdapter countRead = [&](const Principal&, const Device&, const Command&, std::int64_t) {
                    ++adapterCalls;
                    Result result; result.ok = true; return result;
                };
                auto earlyCopy = model;
                const auto early = detail::dispatch(earlyCopy, Role::Admin, collision, deadline - 1, countRead);
                require(!early.ok && !early.replayed && early.error == "conflict" && adapterCalls == 0 &&
                        earlyCopy.state.revision == revision && earlyCopy.sequence == sequence && earlyCopy.receipts.size() == 256 &&
                        byId(early.snapshot.sessions, pending.sessionId).status == "active" &&
                        byId(early.snapshot.sessions, pending.sessionId).expiresAt == deadline,
                        "conflict before expiry neither revokes nor extends authority");
                const auto next = detail::dispatch(earlyCopy, Role::Admin, collision, deadline, countRead);
                require(!next.ok && !next.replayed && next.error == "conflict" && adapterCalls == 0 &&
                        earlyCopy.state.revision == revision + 1 && earlyCopy.sequence == sequence &&
                        earlyCopy.receipts.size() == 256 &&
                        byId(next.snapshot.sessions, pending.sessionId).status == "stopped",
                        "identical conflict at deadline revokes authority exactly once");
                const auto rejected = detail::dispatch(copy, Role::Admin, collision, deadline, countRead);
                require(!rejected.ok && !rejected.replayed && rejected.error == "conflict" && adapterCalls == 0,
                        "first conflicting historical read cannot invoke adapter");
                require(copy.state.revision == revision + 1 && copy.sequence == sequence &&
                        copy.receipts.size() == 256 &&
                        byId(rejected.snapshot.sessions, pending.sessionId).status == "stopped",
                        "conflict independently revokes expired authority at capacity");
                auto oldestRead = read; oldestRead.requestId = "capacity-expiry-fill-0";
                const auto oldest = detail::dispatch(copy, Role::Admin, oldestRead, deadline + 1, countRead);
                require(oldest.ok && oldest.replayed && oldest.output == "receipt:capacity-expiry-fill-0" &&
                        adapterCalls == 0 && oldest.snapshot.revision == revision + 1 &&
                        byId(oldest.snapshot.sessions, pending.sessionId).status == "stopped",
                        "oldest receipt retains distinct output and current revision");
                const auto historical = detail::dispatch(copy, Role::Admin, read, deadline + 1, countRead);
                require(historical.ok && historical.replayed && historical.output == originalOutput &&
                        historical.snapshot.revision == revision + 1 && adapterCalls == 0 &&
                        copy.state.revision == revision + 1 && copy.sequence == sequence &&
                        copy.receipts.size() == 256 &&
                        byId(historical.snapshot.sessions, pending.sessionId).status == "stopped",
                        "conflict preserves the original receipt and stopped projection");
            }
            // Current read authority and availability take precedence over
            // stored receipts, even when the same dispatch expires a session.
            for (bool offline : {false, true}) {
                auto copy = model;
                const auto grants = copy.principals.at(Role::Admin).grants;
                if (offline) {
                    for (auto& device : copy.state.devices)
                        if (device.id == read.target) device.status = "offline";
                } else copy.principals.at(Role::Admin).grants.clear();
                unsigned adapterCalls = 0;
                const detail::ReadAdapter countRead = [&](const Principal&, const Device&, const Command&, std::int64_t) {
                    ++adapterCalls;
                    Result result; result.ok = true; return result;
                };
                const auto refused = detail::dispatch(copy, Role::Admin, read, deadline, countRead);
                require(!refused.ok && !refused.replayed && adapterCalls == 0 &&
                        refused.error == (offline ? "unavailable" : "denied"),
                        "current permission and availability precede receipt replay");
                require(copy.state.revision == revision + 1 && copy.sequence == sequence &&
                        copy.receipts.size() == 256 &&
                        byId(copy.state.sessions, pending.sessionId).status == "stopped",
                        "refused historical read independently revokes expired consent");
                if (offline) {
                    for (auto& device : copy.state.devices)
                        if (device.id == read.target) device.status = "online";
                } else copy.principals.at(Role::Admin).grants = grants;
                const auto restored = detail::dispatch(copy, Role::Admin, read, deadline + 1, countRead);
                require(restored.ok && restored.replayed && restored.output == originalOutput &&
                        restored.snapshot.revision == revision + 1 && adapterCalls == 0 &&
                        copy.state.revision == revision + 1 && copy.sequence == sequence &&
                        copy.receipts.size() == 256 &&
                        byId(restored.snapshot.sessions, pending.sessionId).status == "stopped",
                        "restored read authority cannot restore expired session authority");
            }
            // Early validation failures must also publish an expired projection.
            for (bool wrongInstance : {false, true}) {
                auto copy = model;
                auto trigger = read;
                if (wrongInstance) trigger.expectedInstanceId = "different-demo-instance";
                else trigger.requestId = "invalid request id";
                const auto rejected = detail::dispatch(copy, Role::Admin, trigger, deadline, noRead);
                require(!rejected.ok && !rejected.replayed &&
                        rejected.error == (wrongInstance ? "conflict" : "invalid_request"),
                        "early rejection still applies expiry");
                require(copy.state.revision == revision + 1 && copy.sequence == sequence &&
                        copy.receipts.size() == 256 &&
                        byId(rejected.snapshot.sessions, pending.sessionId).status == "stopped",
                        "failure snapshot exposes revocation without changing receipts");
                const auto stale = detail::dispatch(copy, Role::Employee, consent, deadline, noRead);
                require(!stale.ok && !stale.replayed && copy.state.revision == revision + 1,
                        "early rejection cannot leave expired consent replayable");
                const auto repeated = detail::dispatch(copy, Role::Admin, trigger, deadline + 1, noRead);
                require(!repeated.ok && !repeated.replayed && repeated.error == rejected.error &&
                        copy.state.revision == revision + 1 && copy.sequence == sequence &&
                        copy.receipts.size() == 256 &&
                        byId(repeated.snapshot.sessions, pending.sessionId).status == "stopped",
                        "repeated early validation failure preserves revocation");
                unsigned adapterCalls = 0;
                const detail::ReadAdapter countRead = [&](const Principal&, const Device&, const Command&, std::int64_t) {
                    ++adapterCalls;
                    Result result; result.ok = true; return result;
                };
                const auto historicalRead = detail::dispatch(copy, Role::Admin, read, deadline + 1, countRead);
                require(historicalRead.ok && historicalRead.replayed && adapterCalls == 0 &&
                        copy.state.revision == revision + 1 && copy.sequence == sequence &&
                        copy.receipts.size() == 256 &&
                        byId(historicalRead.snapshot.sessions, pending.sessionId).status == "stopped",
                        "historical read does not rerun adapter or expose expired authority");
            }
            const auto expired = detail::dispatch(model, Role::Employee, consent, deadline, noRead);
            require(!expired.ok && !expired.replayed && model.state.revision == revision + 1 &&
                    byId(expired.snapshot.sessions, pending.sessionId).status == "stopped",
                    "exact deadline revokes once despite full store");
            for (const auto& cmd : {request, consent}) {
                const auto retry = detail::dispatch(model, Role::Employee, cmd, deadline, noRead);
                require(!retry.ok && !retry.replayed && model.state.revision == revision + 1 &&
                        model.sequence == sequence && model.receipts.size() == 256,
                        "expired historical authority remains refused without mutation");
            }
            request.requestId = "capacity-expiry-fresh";
            require(detail::dispatch(model, Role::Employee, request, deadline, noRead).error == "demo_limit",
                    "expiry does not free a receipt slot or allow reconnect");
            const auto historical = detail::dispatch(model, Role::Admin, read, deadline, noRead);
            require(historical.ok && historical.replayed && model.state.revision == revision + 1 &&
                    model.sequence == sequence && model.receipts.size() == 256,
                    "unrelated historical receipt remains available");
        });
        test("counter exhaustion preserves emergency revocation", [] {
            auto model = detail::demoModel(); Command request; request.action = "session.request"; request.target = "ws-anna";
            const auto pending = detail::dispatch(model, Role::Employee, request, 1000, noRead); require(pending.ok, "session before exhaustion");
            model.generations["ws-anna"] = std::numeric_limits<std::uint64_t>::max();
            model.state.sessions.back().generation = model.generations["ws-anna"];
            model.state.revision = std::numeric_limits<std::uint64_t>::max(); model.sequence = std::numeric_limits<std::uint64_t>::max();
            Command stop; stop.action = "session.stop"; stop.target = "ws-anna";
            const auto stopped = detail::dispatch(model, Role::Employee, stop, 1000, noRead);
            require(stopped.ok && byId(stopped.snapshot.sessions, pending.sessionId).status == "stopped", "all counter limits still permit stop");
            require(model.generations["ws-anna"] == std::numeric_limits<std::uint64_t>::max() && model.state.revision == std::numeric_limits<std::uint64_t>::max(), "counters never wrap");
            require(!detail::dispatch(model, Role::Employee, request, 1000, noRead).ok, "no reconnect after exhausted generation");
        });
        std::cout << "RESULT " << cases << " cases, " << checks << " assertions: PASS\n";
        return EXIT_SUCCESS;
    } catch (const std::exception& error) { std::cerr << "FAIL after " << cases << " cases: " << error.what() << '\n'; return EXIT_FAILURE; }
}
