#include "emergmesh/core.hpp"
#include "internal.hpp"

#include <algorithm>
#include <atomic>
#include <charconv>
#include <chrono>
#include <cctype>
#include <limits>
#include <set>
#include <sstream>
#include <utility>

namespace emergmesh {
namespace {
bool has(const std::vector<std::string>& values, std::string_view value) {
    return std::find(values.begin(), values.end(), value) != values.end();
}
struct Requirement { const char* action; const char* permission; const char* capability; };
constexpr Requirement requirements[] = {
    {"session.request", "session.connect", "desktop"}, {"session.consent", "session.connect", "desktop"},
    {"session.stop", "session.stop", "desktop"}, {"terminal.run", "terminal.run", "terminal"},
    {"files.list", "files.read", "files"}, {"files.open", "files.read", "files"},
    {"device.restart", "device.manage", "settings"}, {"device.update", "device.manage", "settings"},
    {"service.toggle", "services.manage", "services"}, {"network.diagnose", "network.diagnose", "network"}
};
constexpr std::pair<const char*, const char*> tabs[] = {
    {"overview", "device.read"}, {"desktop", "session.connect"}, {"terminal", "terminal.run"},
    {"files", "files.read"}, {"resources", "device.read"}, {"services", "services.manage"},
    {"network", "network.read"}, {"journal", "device.read"}, {"settings", "device.manage"}
};
template<class T> T* find(std::vector<T>& values, std::string_view id) {
    auto item = std::find_if(values.begin(), values.end(), [&](const T& value) { return value.id == id; });
    return item == values.end() ? nullptr : &*item;
}
template<class T> const T* find(const std::vector<T>& values, std::string_view id) {
    auto item = std::find_if(values.begin(), values.end(), [&](const T& value) { return value.id == id; });
    return item == values.end() ? nullptr : &*item;
}
Result failure(std::string error, std::string message) {
    Result result; result.error = std::move(error); result.message = std::move(message); return result;
}
Result denied() { return failure("denied", "Объект недоступен или действие не разрешено в выбранной области."); }
Result conflict() { return failure("conflict", "Состояние изменилось. Обновите сведения и повторите действие."); }
bool active(const Session& session) { return session.status == "pending" || session.status == "active"; }
bool validId(std::string_view value, bool optional = false) {
    if (value.empty()) return optional;
    if (value.size() > 120) return false;
    return std::all_of(value.begin(), value.end(), [](unsigned char ch) { return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-' || ch == '.' || ch == ':'; });
}
std::string input(const Command& command, std::string_view key, std::string fallback = {}) {
    const auto item = command.input.find(std::string(key)); return item == command.input.end() ? fallback : item->second;
}
std::string trimmed(std::string value) {
    const auto first = value.find_first_not_of(" \t\r\n");
    if (first == std::string::npos) return {};
    return value.substr(first, value.find_last_not_of(" \t\r\n") - first + 1);
}
// Reject invalid, overlong, surrogate and out-of-range UTF-8 before storing labels.
std::optional<std::size_t> utf8Length(std::string_view value) {
    std::size_t count = 0;
    for (std::size_t index = 0; index < value.size();) {
        const auto first = static_cast<unsigned char>(value[index]);
        std::uint32_t point = 0; std::size_t length = 0;
        if (first < 0x80) { if (first == 0) return {}; point = first; length = 1; }
        else if (first >= 0xc2 && first <= 0xdf) { point = first & 0x1f; length = 2; }
        else if (first >= 0xe0 && first <= 0xef) { point = first & 0x0f; length = 3; }
        else if (first >= 0xf0 && first <= 0xf4) { point = first & 7; length = 4; }
        else return {};
        if (index + length > value.size()) return {};
        for (std::size_t offset = 1; offset < length; ++offset) {
            const auto part = static_cast<unsigned char>(value[index + offset]);
            if ((part & 0xc0) != 0x80) return {};
            point = (point << 6) | (part & 0x3f);
        }
        if ((length == 2 && point < 0x80) || (length == 3 && point < 0x800) || (length == 4 && point < 0x10000) || (point >= 0xd800 && point <= 0xdfff) || point > 0x10ffff) return {};
        index += length; ++count;
    }
    return count;
}
bool textSize(std::string_view value, std::size_t low, std::size_t high) {
    const auto size = utf8Length(value); return size && *size >= low && *size <= high;
}
bool readAction(std::string_view action) { return action == "terminal.run" || action == "files.list" || action == "files.open" || action == "network.diagnose"; }
bool requiresVersion(std::string_view action) { return action == "device.update" || action == "device.restart" || action == "service.toggle" || action == "task.toggle" || action == "request.resolve" || action == "policy.update"; }
const Requirement* requirement(std::string_view action) {
    for (const auto& entry : requirements) if (action == entry.action) return &entry;
    return nullptr;
}
bool fieldsValid(const Command& command) {
    static const std::map<std::string, std::set<std::string>> fields = {
        {"session.request", {"quality", "audio"}}, {"session.consent", {"approved", "demoOwnerConsent"}}, {"session.stop", {"local"}},
        {"terminal.run", {"command"}}, {"files.list", {"path"}}, {"files.open", {"path"}},
        {"device.restart", {}}, {"device.update", {"name"}}, {"service.toggle", {"serviceId", "enabled"}},
        {"network.diagnose", {"kind"}}, {"task.toggle", {}}, {"request.create", {"title", "description", "message", "priority"}},
        {"request.resolve", {"decision"}}, {"policy.update", {"value"}}
    };
    const auto found = fields.find(command.action);
    if (found == fields.end() || command.input.size() > found->second.size()) return false;
    for (const auto& [key, value] : command.input) if (!found->second.contains(key) || value.size() > 8192 || !utf8Length(value)) return false;
    return true;
}
std::string fingerprint(const Command& command) {
    std::string result;
    const auto add = [&](std::string_view value) { result += std::to_string(value.size()) + ":"; result += value; };
    add(command.action); add(command.target); add(command.expectedInstanceId);
    add(command.expectedVersion ? std::to_string(*command.expectedVersion) : "none");
    for (const auto& [key, value] : command.input) { add(key); add(value); }
    return result;
}
Device publicDevice(const Principal& principal, const Device& device) {
    auto result = device;
    result.allowedActions = deviceActions(principal, device); result.allowedTabs.clear();
    for (const auto& [tab, permission] : tabs) if (has(device.capabilities, tab) && permitted(principal, permission, device)) result.allowedTabs.emplace_back(tab);
    if (!has(result.allowedTabs, "services")) result.services.clear();
    if (!has(result.allowedTabs, "journal")) result.logs.clear();
    if (principal.role == Role::Employee) result.address.clear();
    return result;
}
void expire(detail::Model& model, std::int64_t now) {
    bool changed = false;
    for (auto& session : model.state.sessions) {
        if (!active(session)) continue;
        const auto generation = model.generations.find(session.deviceId);
        // Missing authority metadata is invalid, not an implicit generation zero.
        if (session.expiresAt <= now || generation == model.generations.end() ||
            generation->second != session.generation) {
            session.status = "stopped";
            changed = true;
        }
    }
    if (changed && model.state.revision < std::numeric_limits<std::uint64_t>::max()) ++model.state.revision;
}
}

std::string roleId(Role role) {
    switch (role) { case Role::Admin: return "admin"; case Role::Manager: return "manager"; case Role::Lead: return "lead"; case Role::Employee: return "employee"; }
    return {};
}
std::string roleName(Role role) {
    switch (role) { case Role::Admin: return "Глобальный администратор"; case Role::Manager: return "Руководитель компании"; case Role::Lead: return "Тимлидер"; case Role::Employee: return "Сотрудник"; }
    return "Неизвестный профиль";
}
std::string modeName(Mode mode) { return mode == Mode::Demo ? "Демонстрация" : "Рабочий режим · не подключено"; }
bool scopeMatches(const Scope& scope, const Resource& resource, const Principal& principal) {
    switch (scope.kind) {
    case ScopeKind::Global: return true;
    case ScopeKind::Organization: return !scope.organizationId.empty() && resource.organizationId == scope.organizationId;
    case ScopeKind::Department: return !scope.organizationId.empty() && !scope.departmentId.empty() && resource.organizationId == scope.organizationId && resource.departmentId == scope.departmentId;
    case ScopeKind::Owner: return !scope.ownerId.empty() && !principal.organizationId.empty() && resource.organizationId == principal.organizationId && (resource.ownerId == scope.ownerId || has(resource.assignedTo, scope.ownerId));
    case ScopeKind::Resource: return !scope.resourceId.empty() && resource.id == scope.resourceId;
    }
    return false;
}
bool permitted(const Principal& principal, std::string_view permission, const Resource& resource) {
    return std::any_of(principal.grants.begin(), principal.grants.end(), [&](const Grant& grant) { return (grant.permission == "*" || grant.permission == permission) && scopeMatches(grant.scope, resource, principal); });
}
bool deviceActionAllowed(const Principal& principal, std::string_view action, const Device& device) {
    const auto normalized = detail::normalizeAction(action); const auto entry = requirement(normalized);
    return entry && permitted(principal, "device.read", device) && permitted(principal, entry->permission, device) && has(device.capabilities, entry->capability);
}
std::vector<std::string> deviceActions(const Principal& principal, const Device& device) {
    std::vector<std::string> result;
    for (const auto& entry : requirements) if (deviceActionAllowed(principal, entry.action, device)) result.emplace_back(entry.action);
    return result;
}
bool snapshotMayReplace(const Snapshot& current, const Snapshot& incoming, bool allowNewInstance) {
    if (incoming.instanceId.empty()) return false;
    if (current.instanceId.empty()) return true;
    if (current.instanceId != incoming.instanceId) return allowNewInstance;
    return current.mode == incoming.mode && current.persona.id == incoming.persona.id && incoming.revision >= current.revision;
}

namespace detail {
std::int64_t systemMilliseconds() { return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count(); }
std::string newInstanceId() { static std::atomic<std::uint64_t> sequence{0}; return "native-demo-" + std::to_string(systemMilliseconds()) + "-" + std::to_string(++sequence); }
std::string normalizeAction(std::string_view action) {
    if (action == "terminal.execute") return "terminal.run";
    if (action == "files.read") return "files.open";
    if (action == "support.create") return "request.create";
    return std::string(action);
}
Snapshot project(Model& model, Role role, std::int64_t now) {
    expire(model, now);
    Snapshot result; result.mode = Mode::Demo; result.connected = true; result.instanceId = model.state.instanceId; result.revision = model.state.revision;
    result.message = "Демонстрационная среда. Реальные устройства не подключены.";
    const auto principal = model.principals.find(role);
    if (principal == model.principals.end()) { result.connected = false; result.message = "Неизвестный демонстрационный профиль."; return result; }
    result.persona = principal->second;
    const auto& p = result.persona;
    for (const auto& [unused, choice] : model.principals) { (void)unused; auto sanitized = choice; sanitized.grants.clear(); result.personas.push_back(std::move(sanitized)); }
    std::set<std::string> deviceIds, orgIds{p.organizationId}, departmentIds{p.departmentId};
    for (const auto& device : model.state.devices) if (permitted(p, "device.read", device)) {
        result.devices.push_back(publicDevice(p, device)); deviceIds.insert(device.id); orgIds.insert(device.organizationId); departmentIds.insert(device.departmentId);
    }
    for (const auto& person : model.state.people) if (person.id == p.id || permitted(p, "people.read", person)) { result.people.push_back(person); orgIds.insert(person.organizationId); departmentIds.insert(person.departmentId); }
    for (const auto& org : model.state.organizations) if (orgIds.contains(org.id)) result.organizations.push_back(org);
    for (const auto& department : model.state.departments) if (orgIds.contains(department.organizationId) && departmentIds.contains(department.id)) result.departments.push_back(department);
    for (const auto& edge : model.state.connections) if (deviceIds.contains(edge.source) && deviceIds.contains(edge.target)) result.connections.push_back(edge);
    for (const auto& value : model.state.tasks) if (permitted(p, "tasks.read", value)) result.tasks.push_back(value);
    for (const auto& value : model.state.requests) if (permitted(p, "requests.read", value)) result.requests.push_back(value);
    for (const auto& value : model.state.reports) if (permitted(p, "reports.read", value)) result.reports.push_back(value);
    for (const auto& value : model.state.notifications) if (permitted(p, "notifications.read", value) || deviceIds.contains(value.resourceId)) result.notifications.push_back(value);
    for (const auto& value : model.state.sessions) if (deviceIds.contains(value.deviceId) && permitted(p, "sessions.read", value)) {
        auto session = value; session.allowedActions.clear(); const auto* device = find(model.state.devices, session.deviceId);
        if (device && active(session) && deviceActionAllowed(p, "session.stop", *device)) session.allowedActions.emplace_back("session.stop");
        if (device && session.status == "pending" && deviceActionAllowed(p, "session.consent", *device) && (session.userId == p.id || session.ownerId == p.id)) session.allowedActions.emplace_back("session.consent");
        result.sessions.push_back(std::move(session));
    }
    for (const auto& value : model.state.policies) if (p.role == Role::Admin || value.scope == "global" || (value.organizationId == p.organizationId && (value.departmentId.empty() || value.departmentId == p.departmentId))) {
        auto policy = value; policy.editable = value.editable && permitted(p, "policy.update", value); policy.inherited = value.scope == "global" || !policy.editable; result.policies.push_back(std::move(policy));
    }
    for (const auto& value : model.state.integrations) if (p.role == Role::Admin || value.id == "windows" || value.id == "linux" || value.id == "android" || value.id == "emergmesh") result.integrations.push_back(value);
    return result;
}

bool modelCan(Model& model, Role role, std::string_view requestedAction, std::string_view target, std::int64_t now) {
    // Permission queries must observe and commit the same expiry as dispatch.
    expire(model, now);
    const auto foundPrincipal = model.principals.find(role); if (foundPrincipal == model.principals.end()) return false;
    const auto& principal = foundPrincipal->second; const auto action = normalizeAction(requestedAction);
    const auto* session = find(model.state.sessions, target);
    const auto* device = find(model.state.devices, session ? session->deviceId : target);
    if (requirement(action)) {
        if (!device || !deviceActionAllowed(principal, action, *device)) return false;
        if (action == "session.request") return target == device->id;
        if (action == "session.consent") return session && active(*session) && (session->userId == principal.id || session->ownerId == principal.id);
        // Only stop accepts either a session or a device identifier.
        return action == "session.stop" || target == device->id;
    }
    if (action == "task.toggle") { const auto* value = find(model.state.tasks, target); return value && permitted(principal, "tasks.manage", *value); }
    if (action == "request.resolve") { const auto* value = find(model.state.requests, target); return value && permitted(principal, "requests.manage", *value); }
    if (action == "policy.update") { const auto* value = find(model.state.policies, target); return value && value->editable && permitted(principal, "policy.update", *value); }
    if (action == "request.create") { Resource own; own.organizationId = principal.organizationId; own.departmentId = principal.departmentId; own.ownerId = principal.id; return permitted(principal, "requests.create", own) && (target.empty() || (device && target == device->id && permitted(principal, "device.read", *device))); }
    return false;
}

Result dispatch(Model& model, Role role, const Command& supplied, std::int64_t now, const ReadAdapter& adapter) {
    Command command = supplied; command.action = normalizeAction(command.action);
    const auto finish = [&](Result result) { result.snapshot = project(model, role, now); return result; };
    if (!validId(command.target, true) || !validId(command.requestId, true) || !fieldsValid(command)) return finish(failure("invalid_request", "Неверные или неподдерживаемые параметры действия."));
    if (!command.expectedInstanceId.empty() && command.expectedInstanceId != model.state.instanceId) return finish(conflict());
    // Expiry, permission and per-session ownership are checked before receipt replay.
    if (!modelCan(model, role, command.action, command.target, now)) return finish(denied());
    const auto& principal = model.principals.at(role);
    const auto* currentSession = find(model.state.sessions, command.target);
    const auto* currentDevice = find(model.state.devices, currentSession ? currentSession->deviceId : command.target);
    if (requirement(command.action) && currentDevice && currentDevice->status == "offline" && command.action != "session.stop") return finish(failure("unavailable", "Устройство недоступно в демонстрационной модели."));
    // Length-prefix the principal: both identity and request IDs may contain colons.
    const std::string receiptKey = std::to_string(principal.id.size()) + ":" + principal.id + command.requestId;
    const auto print = fingerprint(command);
    if (!command.requestId.empty()) {
        const auto receipt = model.receipts.find(receiptKey);
        if (receipt != model.receipts.end()) {
            if (receipt->second.fingerprint != print) return finish(conflict());
            if (command.action == "session.request" || command.action == "session.consent") {
                const auto* session = find(model.state.sessions, receipt->second.result.sessionId);
                if (!session || !active(*session) || session->generation != model.generations[session->deviceId] || session->expiresAt <= now) return finish(conflict());
            }
            // A historical stop is not proof that a newer consent generation is
            // stopped. Refuse the stale receipt without revoking the new session;
            // an intentional new stop must use a fresh request ID.
            if (command.action == "session.stop" &&
                std::any_of(model.state.sessions.begin(), model.state.sessions.end(), [&](const Session& item) {
                    return item.deviceId == receipt->second.result.resourceId && active(item);
                })) return finish(conflict());
            auto result = receipt->second.result; result.replayed = true; return finish(std::move(result));
        }
    }
    // Exhaustion must never block revocation. Once full, no fresh command can
    // establish a new session, even when it omits an idempotency key. A stop
    // may safely finish without adding another receipt to the bounded store.
    if (model.receipts.size() >= 256 && command.action != "session.stop") return finish(failure("demo_limit", "Достигнут лимит операций демонстрации. Откройте новую демонстрационную среду."));
    const Resource* versioned = currentDevice;
    if (command.action == "task.toggle") versioned = find(model.state.tasks, command.target);
    if (command.action == "request.resolve") versioned = find(model.state.requests, command.target);
    if (command.action == "policy.update") versioned = find(model.state.policies, command.target);
    if (requiresVersion(command.action) && (!command.expectedVersion || !versioned || *command.expectedVersion != versioned->version)) return finish(conflict());
    if (versioned && requiresVersion(command.action) && versioned->version == std::numeric_limits<std::uint64_t>::max()) return finish(failure("exhausted", "Версия объекта исчерпана."));
    if (command.action != "session.stop" && (model.state.revision == std::numeric_limits<std::uint64_t>::max() || (!readAction(command.action) && model.sequence > std::numeric_limits<std::uint64_t>::max() - 3))) return finish(failure("exhausted", "Версия демонстрационной среды исчерпана."));
    // Work on a copy: an invalid command cannot partly mutate the authoritative model.
    auto next = model;
    auto* session = find(next.state.sessions, command.target);
    auto* device = find(next.state.devices, session ? session->deviceId : command.target);
    Result result; result.ok = true; result.resourceId = command.target; result.message = "Демонстрационная операция завершена.";
    if (readAction(command.action)) {
        result = adapter(principal, *device, command, now);
        if (!result.ok) return finish(std::move(result));
    } else if (command.action == "session.request") {
        const auto generation = next.generations.find(device->id);
        if (generation == next.generations.end() || generation->second == std::numeric_limits<std::uint64_t>::max())
            return finish(failure("exhausted", "Поколение согласия недоступно или исчерпано; подключение запрещено."));
        const auto quality = input(command, "quality", "balanced");
        const auto audio = input(command, "audio", "false");
        if (quality != "balanced" && quality != "quality" && quality != "performance") return finish(failure("invalid_request", "Выберите существующий профиль качества."));
        if (audio != "true" && audio != "false") return finish(failure("invalid_request", "Для звука ожидается точное значение true или false."));
        const auto existing = std::find_if(next.state.sessions.begin(), next.state.sessions.end(), [&](const Session& item) { return item.deviceId == device->id && item.userId == principal.id && active(item) && item.expiresAt > now; });
        if (existing != next.state.sessions.end()) result.sessionId = existing->id;
        else {
            if (now > std::numeric_limits<std::int64_t>::max() - 5 * 60 * 1000)
                return finish(failure("exhausted", "Срок согласия выходит за допустимый диапазон времени."));
            while (next.state.sessions.size() >= 128) {
                const auto stopped = std::find_if(next.state.sessions.begin(), next.state.sessions.end(), [](const Session& item) { return item.status == "stopped"; });
                if (stopped == next.state.sessions.end()) return finish(failure("demo_limit", "Завершите один из действующих демонстрационных сеансов."));
                next.state.sessions.erase(stopped);
            }
            Session fresh; fresh.id = "demo-session-" + std::to_string(++next.sequence); fresh.deviceId = device->id; fresh.userId = principal.id; fresh.ownerId = device->ownerId; fresh.organizationId = device->organizationId; fresh.departmentId = device->departmentId; fresh.status = "pending"; fresh.generation = generation->second; fresh.createdAt = now; fresh.expiresAt = now + 5 * 60 * 1000; fresh.quality = quality; fresh.audio = audio == "true";
            result.sessionId = fresh.id; next.state.sessions.push_back(std::move(fresh));
        }
        result.message = "Демозапрос создан. Требуется явное согласие владельца.";
    } else if (command.action == "session.consent") {
        if (!session || session->status != "pending" || session->generation != next.generations[device->id] || session->expiresAt <= now) return finish(conflict());
        const auto approved = input(command, "approved");
        if (input(command, "demoOwnerConsent") != "true" || (approved != "true" && approved != "false")) return finish(failure("invalid_request", "Подтвердите моделирование явного решения владельца."));
        if (approved == "true" && now > std::numeric_limits<std::int64_t>::max() - 60 * 60 * 1000)
            return finish(failure("exhausted", "Срок согласия выходит за допустимый диапазон времени."));
        session->status = approved == "true" ? "active" : "stopped";
        if (approved == "true") session->expiresAt = now + 60 * 60 * 1000;
        result.sessionId = session->id; result.message = approved == "true" ? "Владелец разрешил демонстрационный сеанс." : "Владелец отклонил демонстрационный запрос.";
    } else if (command.action == "session.stop") {
        const auto generation = next.generations.find(device->id);
        for (auto& item : next.state.sessions) if (item.deviceId == device->id && active(item)) item.status = "stopped";
        if (generation != next.generations.end() && generation->second < std::numeric_limits<std::uint64_t>::max())
            ++generation->second;
        result.resourceId = device->id; result.message = "Все демосеансы устройства прекращены. Для нового подключения требуется новое согласие.";
    } else if (command.action == "device.update") {
        const auto name = trimmed(input(command, "name"));
        if (!textSize(name, 2, 80)) return finish(failure("invalid_request", "Имя должно содержать от 2 до 80 символов."));
        device->name = name; ++device->version; result.message = "Название демонстрационного устройства сохранено.";
    } else if (command.action == "device.restart") {
        ++device->version; result.message = "Перезагрузка смоделирована. Команда реальному устройству не отправлялась.";
    } else if (command.action == "service.toggle") {
        auto* service = find(device->services, input(command, "serviceId")); const auto enabled = input(command, "enabled");
        if (!service || (enabled != "true" && enabled != "false")) return finish(failure("invalid_request", "Укажите службу и точное состояние переключателя."));
        service->enabled = enabled == "true"; ++device->version; result.message = "Состояние демонстрационной службы изменено.";
    } else if (command.action == "task.toggle") {
        auto* task = find(next.state.tasks, command.target); task->status = task->status == "done" ? "todo" : "done"; ++task->version; result.message = "Статус демонстрационной задачи обновлён.";
    } else if (command.action == "request.create") {
        const auto title = trimmed(input(command, "title", input(command, "message"))); const auto description = trimmed(input(command, "description", input(command, "message")));
        if (!textSize(title, 3, 160) || !textSize(description, 0, 2000)) return finish(failure("invalid_request", "Проверьте длину заголовка и описания заявки."));
        if (next.state.requests.size() >= 200) return finish(failure("demo_limit", "Достигнут лимит 200 заявок демонстрации."));
        Request request; request.id = "req-demo-" + std::to_string(++next.sequence); request.title = title; request.description = description; request.ownerId = principal.id; request.organizationId = principal.organizationId; request.departmentId = principal.departmentId; request.status = "open"; request.priority = "Обычный"; request.createdAt = "Только что";
        result.resourceId = request.id; next.state.requests.insert(next.state.requests.begin(), std::move(request)); result.message = "Создана демонстрационная заявка в вашей области.";
    } else if (command.action == "request.resolve") {
        const auto decision = input(command, "decision", "resolved");
        if (decision != "approved" && decision != "rejected" && decision != "resolved") return finish(failure("invalid_request", "Выберите допустимое решение по заявке."));
        auto* request = find(next.state.requests, command.target); request->status = "resolved"; request->decision = decision; ++request->version; result.message = decision == "rejected" ? "Демонстрационная заявка отклонена." : "Демонстрационная заявка согласована.";
    } else if (command.action == "policy.update") {
        auto* policy = find(next.state.policies, command.target); const auto value = input(command, "value");
        if (policy->valueType == "boolean" && value != "true" && value != "false") return finish(failure("invalid_request", "Ожидается значение true или false."));
        if (policy->key == "sessionTimeout") {
            int number = 0; const auto [end, error] = std::from_chars(value.data(), value.data() + value.size(), number);
            if (error != std::errc{} || end != value.data() + value.size() || number < 1 || number > 30) return finish(failure("invalid_request", "Время ожидания должно быть от 1 до 30 минут."));
        }
        policy->value = value; ++policy->version; result.message = "Демонстрационная политика сохранена в указанной области.";
    } else return finish(failure("invalid_request", "Действие не реализовано транспортом."));
    if (!readAction(command.action)) {
        if (next.state.revision < std::numeric_limits<std::uint64_t>::max()) ++next.state.revision;
        if (device && next.sequence < std::numeric_limits<std::uint64_t>::max()) {
            device->logs.insert(device->logs.begin(), LogEntry{"event-" + std::to_string(++next.sequence), "Только что", "info", result.message});
            if (device->logs.size() > 40) device->logs.resize(40);
        }
    }
    if (!command.requestId.empty() && next.receipts.size() < 256) { auto receipt = result; receipt.snapshot = {}; next.receipts.emplace(receiptKey, Receipt{print, std::move(receipt)}); }
    model = std::move(next);
    return finish(std::move(result));
}
} // namespace detail
} // namespace emergmesh
