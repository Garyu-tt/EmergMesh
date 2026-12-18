#include "emergmesh/core.hpp"
#include "internal.hpp"

namespace emergmesh {
namespace {
// No socket, credential, process or filesystem API is used by this transport.
// The R05 read adapter is selected explicitly by the composition layer. Merely
// changing the UI mode never starts a connection or grants server authority.
class DisconnectedTransport final : public ITransport {
public:
    DisconnectedTransport() : instance_("disconnected-" + detail::newInstanceId()) {}
    Snapshot snapshot(Role) override {
        Snapshot result; result.mode = Mode::Live; result.connected = false; result.instanceId = instance_;
        result.persona.role = Role::Employee; result.persona.name = "Учётная запись не подключена"; result.persona.scopeLabel = "Нет подтверждённых полномочий";
        result.message = "Live отключён. Укажите адрес R05 и токен в интеграциях, затем явно подключите источник только для чтения.";
        return result;
    }
    Result execute(Role role, const Command&) override {
        Result result; result.error = "disconnected";
        result.message = "Нет подключения к рабочему backend. Операция не выполнялась.";
        result.snapshot = snapshot(role); return result;
    }
    bool can(Role, std::string_view, std::string_view) const override { return false; }
private:
    std::string instance_;
};
} // namespace
std::unique_ptr<ITransport> makeDisconnectedTransport() { return std::make_unique<DisconnectedTransport>(); }
} // namespace emergmesh
