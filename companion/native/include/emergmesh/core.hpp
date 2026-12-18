#pragma once

#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace emergmesh {

enum class Role { Admin, Manager, Lead, Employee };
enum class Mode { Demo, Live };
enum class ScopeKind { Global, Organization, Department, Owner, Resource };
std::string roleId(Role role);
std::string roleName(Role role);
std::string modeName(Mode mode);

struct Scope {
    ScopeKind kind = ScopeKind::Owner;
    std::string organizationId, departmentId, ownerId, resourceId;
};
struct Grant { std::string permission; Scope scope; };
struct Resource {
    std::string id, organizationId, departmentId, ownerId;
    std::vector<std::string> assignedTo;
    std::uint64_t version = 1;
};
struct Organization { std::string id, name, shortName, location, status; };
struct Department { std::string id, name, organizationId, leadId; };
struct Person : Resource {
    std::string name, initials, title, status, email, schedule, location;
    Role role = Role::Employee;
    std::vector<Role> roles;
};
struct Principal : Person { std::string scopeLabel; std::vector<Grant> grants; };
struct Service { std::string id, name, description; bool enabled = true; };
struct LogEntry { std::string id, time, level, message; };
struct Device : Resource {
    std::string name, kind, platform, status, address, location, uptime, adapter, model, osVersion, lastSeen;
    int cpu = -1, memory = -1, disk = -1, latency = -1; // -1 means unavailable, never zero.
    std::vector<std::string> tags, capabilities, allowedActions, allowedTabs;
    std::vector<Service> services;
    std::vector<LogEntry> logs;
};
struct Connection { std::string id, source, target, status, protocol; int latency = -1, bandwidth = 0; };
struct Task : Resource { std::string title, status, priority, due; };
struct Request : Resource { std::string title, description, status, priority, createdAt, decision; };
struct Report : Resource { std::string title, period, value, trend, description; };
struct Notification : Resource { std::string title, text, severity, time, resourceId; bool read = false; };
struct Policy : Resource {
    std::string key, label, description, value, valueType, scope, source;
    bool inherited = false, editable = false;
};
struct Integration { std::string id, name, description, status, capability, version; };
struct FileEntry { std::string id, name, path, type, size, modified; };
struct Session : Resource {
    std::string deviceId, userId, status, quality = "balanced";
    std::uint64_t generation = 0;
    std::int64_t createdAt = 0, expiresAt = 0; // milliseconds since Unix epoch
    bool audio = false;
    Mode mode = Mode::Demo;
    std::vector<std::string> allowedActions;
};
// R05 exposes control-plane intent only. A workspace is deliberately not a
// Device: `active` is desired state, not measured VM/agent reachability.
struct Workspace { std::string id; std::uint64_t epoch = 0; bool desiredActive = false; };
struct SourceAvailability { std::string id; bool available = false; std::string message; };
struct Snapshot {
    Mode mode = Mode::Demo;
    bool connected = false;
    std::string instanceId, message;
    std::uint64_t revision = 0;
    Principal persona;
    std::vector<Principal> personas; // synthetic scenario choices; empty in Live mode
    std::vector<Organization> organizations;
    std::vector<Department> departments;
    std::vector<Person> people;
    std::vector<Device> devices;
    std::vector<Connection> connections;
    std::vector<Task> tasks;
    std::vector<Request> requests;
    std::vector<Report> reports;
    std::vector<Notification> notifications;
    std::vector<Session> sessions;
    std::vector<Policy> policies;
    std::vector<Integration> integrations;
    std::vector<Workspace> workspaces;
    std::string sourceContract;
    bool sourceIsolatedLab = false;
    std::int64_t sourceObservedAt = 0; // Client receipt time, not a server measurement.
    std::vector<SourceAvailability> sources;
};
struct Command {
    std::string action, target;
    std::map<std::string, std::string> input; // exact action-specific keys, UTF-8; booleans are "true"/"false"
    std::string requestId, expectedInstanceId;
    std::optional<std::uint64_t> expectedVersion;
};
struct Result {
    bool ok = false, replayed = false, clear = false;
    std::string error, message, output, resourceId, sessionId;
    std::vector<FileEntry> files;
    Snapshot snapshot;
};

// Each permission stays bound to its own scope. These functions have no I/O.
bool scopeMatches(const Scope& scope, const Resource& resource, const Principal& principal);
bool permitted(const Principal& principal, std::string_view permission, const Resource& resource);
bool deviceActionAllowed(const Principal& principal, std::string_view action, const Device& device);
std::vector<std::string> deviceActions(const Principal& principal, const Device& device);
bool snapshotMayReplace(const Snapshot& current, const Snapshot& incoming, bool allowNewInstance = false);

// Service boundary. Native views receive only filtered snapshots and typed results.
class ITransport {
public:
    virtual ~ITransport() = default;
    virtual Snapshot snapshot(Role role) = 0;
    virtual Result execute(Role role, const Command& command) = 0;
    virtual bool can(Role role, std::string_view action, std::string_view target) const = 0;
    // Cancel I/O and close the publication gate before awaiting worker cleanup.
    virtual void stop() noexcept {}
};
using Clock = std::function<std::int64_t()>;
std::unique_ptr<ITransport> makeDemoTransport(Clock clock = {});
std::unique_ptr<ITransport> makeDisconnectedTransport();

class Core {
public:
    explicit Core(Mode mode = Mode::Demo, Role role = Role::Admin, Clock clock = {});
    ~Core();
    Core(Core&&) noexcept;
    Core& operator=(Core&&) noexcept;
    Core(const Core&) = delete;
    Core& operator=(const Core&) = delete;
    Snapshot snapshot();
    Result execute(const Command& command);
    bool can(std::string_view action, std::string_view target = {}) const;
    void setRole(Role role);
    void setMode(Mode mode);
    // The composition layer supplies an independently authenticated adapter.
    // UI demo roles never enter the gateway's identity or permission checks.
    void installLiveTransport(std::unique_ptr<ITransport> transport);
    void disconnectLive();
    Role role() const noexcept;
    Mode mode() const noexcept;
private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace emergmesh
