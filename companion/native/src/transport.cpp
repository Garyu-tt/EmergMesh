#include "emergmesh/core.hpp"
#include "internal.hpp"

namespace emergmesh {
namespace {
// No socket, credential, process or filesystem API is used by this transport.
// A future authenticated adapter must implement ITransport independently.
class DisconnectedTransport final : public ITransport {
public:
    DisconnectedTransport() : instance_("disconnected-" + detail::newInstanceId()) {}
    Snapshot snapshot(Role role) override {
        Snapshot result; result.mode = Mode::Live; result.connected = false; result.instanceId = instance_;
        result.persona.role = role; result.persona.name = "Учётная запись не подключена"; result.persona.scopeLabel = "Нет подтверждённых полномочий";
        result.message = "Рабочий транспорт не подключён. Введите параметры проверенного сервиса в интеграциях после подключения адаптера.";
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
