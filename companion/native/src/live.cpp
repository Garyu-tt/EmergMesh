#include "emergmesh/live.hpp"
#include "internal.hpp"

#include <atomic>
#include <condition_variable>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <utility>

namespace emergmesh {
GatewayCredential::GatewayCredential(std::span<const std::uint8_t> value) : bytes(value.begin(), value.end()) {}
GatewayCredential::~GatewayCredential() { clear(); }
GatewayCredential::GatewayCredential(GatewayCredential&& other) noexcept : bytes(std::move(other.bytes)) {}
GatewayCredential& GatewayCredential::operator=(GatewayCredential&& other) noexcept {
    if (this != &other) { clear(); bytes = std::move(other.bytes); } return *this;
}
void GatewayCredential::clear() noexcept {
    volatile std::uint8_t* data = bytes.data();
    for (std::size_t i = 0; i < bytes.size(); ++i) data[i] = 0;
    bytes.clear();
}
namespace {
// The channel contract permits only fixed local diagnostic codes. Enforce
// that boundary here too: a future adapter must not reflect remote text or
// credential material into the published snapshot.
std::string_view safeDiagnostic(std::string_view value) noexcept {
    for (const std::string_view known : {
            std::string_view("read_only_transport"), std::string_view("cancelled"),
            std::string_view("credential_unavailable"), std::string_view("network_unavailable"),
            std::string_view("tls_unavailable"), std::string_view("secure_options_unavailable"),
            std::string_view("invalid_http_response"), std::string_view("redirect_refused"),
            std::string_view("http_refused"), std::string_view("invalid_content_type"),
            std::string_view("response_too_large"), std::string_view("request_timeout")}) {
        if (value == known) return known;
    }
    return "unavailable";
}
class R05Transport final : public ITransport {
public:
    R05Transport(LiveConfig config, std::shared_ptr<IGatewayChannel> channel, Clock clock)
        : config_(std::move(config)), channel_(std::move(channel)), wallClock_(std::move(clock)) {
        if (!channel_ || config_.endpoint.empty() || config_.endpoint.size() > 2048 ||
            config_.pollIntervalMs < 100 || config_.pollIntervalMs > 60000 ||
            config_.freshnessMs < config_.pollIntervalMs || config_.freshnessMs > 120000)
            throw std::invalid_argument("Invalid bounded Live configuration");
        if (!wallClock_) wallClock_ = detail::systemMilliseconds;
        state_.mode = Mode::Live; state_.instanceId = "r05-" + detail::newInstanceId();
        state_.sourceContract = "R05 workspace.list v1"; state_.sourceIsolatedLab = config_.isolatedLab;
        state_.persona.id = "r05-read-only-projection";
        state_.persona.name = "R05 · только чтение"; state_.persona.role = Role::Employee;
        state_.persona.scopeLabel = "Область определяет сервис; профиль пользователя не предоставлен";
        state_.sources = {{"workspaces", false, "Ожидание ответа R05"},
            {"devices", false, "Контракт реестра устройств ещё не предоставлен"},
            {"telemetry", false, "Нет источника наблюдаемого состояния и измерений"},
            {"organizations", false, "R05 не предоставляет организации и подразделения"},
            {"identity", false, "R05 не предоставляет профили пользователей и роли"},
            {"notifications", false, "Контракт уведомлений ещё не предоставлен"}};
        state_.message = "Подключение к R05. Получение только разрешённого списка рабочих пространств.";
        worker_ = std::jthread([this](std::stop_token stop) { run(stop); });
    }
    ~R05Transport() override { stop(); }
    Snapshot snapshot(Role) override {
        std::lock_guard lock(mutex_);
        if (state_.connected && std::chrono::steady_clock::now() - received_ > std::chrono::milliseconds(config_.freshnessMs))
            invalidate("stale", "Данные устарели. Рабочие пространства скрыты до нового подтверждённого ответа.");
        return state_;
    }
    Result execute(Role role, const Command&) override {
        Result result; result.error = "read_only_transport";
        result.message = "R05 подключён только для чтения. Команда не отправлялась.";
        result.snapshot = snapshot(role); return result;
    }
    bool can(Role, std::string_view, std::string_view) const override { return false; }
    void stop() noexcept override {
        {
            std::lock_guard lock(mutex_);
            if (!stopped_) { stopped_ = true; invalidate("disconnected", "Подключение остановлено локально."); }
        }
        worker_.request_stop(); condition_.notify_all(); channel_->cancel();
        // jthread joins in member destruction. The channel's cancel must unblock
        // its own request; no UI data can be republished after the gate above.
    }
private:
    void invalidate(std::string_view reason, std::string_view message) {
        state_.connected = false; state_.workspaces.clear(); state_.sourceObservedAt = 0;
        state_.message = std::string(message); state_.sources[0].available = false;
        state_.sources[0].message = std::string(reason); ++state_.revision;
    }
    void publish(const GatewayReply& reply) {
        const auto parsed = reply.status == 200 && reply.error.empty() ? decodeR05List(reply.body) : GatewayProjection{};
        std::lock_guard lock(mutex_); if (stopped_) return;
        if (reply.status != 200 || !reply.error.empty() || !parsed.ok) {
            const std::string_view reason = reply.status == 401 || reply.status == 403 ? "denied" : !reply.error.empty() ? safeDiagnostic(reply.error) : parsed.error.empty() ? "unavailable" : std::string_view(parsed.error);
            invalidate(reason, reason == "denied" ? "Сервис отказал в доступе. Ранее полученные строки скрыты." : "Нет подтверждённого ответа R05. Ранее полученные строки скрыты.");
            return;
        }
        std::size_t newIds = 0;
        for (const auto& item : parsed.workspaces) {
            const auto it = epochs_.find(item.id);
            if (it == epochs_.end()) ++newIds;
            if (it != epochs_.end() && (item.epoch < it->second.first || (item.epoch == it->second.first && item.desiredActive != it->second.second))) {
                invalidate("stale_epoch", "Сервис прислал несовместимую версию. Требуется новое подключение."); return;
            }
        }
        if (newIds > GatewayEpochHistoryLimit - epochs_.size()) {
            invalidate("epoch_history_limit", "Превышен предел истории версий. Для новых идентификаторов требуется новое подключение."); return;
        }
        // Keep history for the whole connection, even when an authorized list
        // temporarily omits an ID. Only the current list is visible/authorized.
        // Build a candidate before committing so a failed receipt is atomic.
        auto next = epochs_;
        for (const auto& item : parsed.workspaces) next.insert_or_assign(item.id, std::pair{item.epoch, item.desiredActive});
        const auto observedAt = wallClock_();
        state_.workspaces = parsed.workspaces;
        epochs_ = std::move(next);
        state_.connected = true; state_.sourceObservedAt = observedAt; received_ = std::chrono::steady_clock::now();
        state_.sources[0] = {"workspaces", true, "Разрешённая R05 проекция; active — желаемое состояние"};
        state_.message = config_.isolatedLab ? "Изолированный стенд R05 · только чтение · реальные устройства не подключены" :
            "R05 · только чтение · наблюдаемое состояние устройств не предоставлено";
        ++state_.revision;
    }
    void run(std::stop_token stop) noexcept {
        while (!stop.stop_requested()) {
            try { publish(channel_->request(R05ListRequest, stop)); }
            catch (...) {
                std::lock_guard lock(mutex_); if (!stopped_) invalidate("unavailable", "Транспорт недоступен. Данные скрыты.");
            }
            std::unique_lock lock(waitMutex_);
            condition_.wait_for(lock, stop, std::chrono::milliseconds(config_.pollIntervalMs), [] { return false; });
        }
    }
    LiveConfig config_; std::shared_ptr<IGatewayChannel> channel_; Clock wallClock_;
    std::mutex mutex_, waitMutex_; std::condition_variable_any condition_;
    Snapshot state_; bool stopped_ = false;
    std::chrono::steady_clock::time_point received_{};
    std::map<std::string, std::pair<std::uint64_t, bool>> epochs_;
    // Must be last: join before destruction of state used by its callback.
    std::jthread worker_;
};
}
std::unique_ptr<ITransport> makeR05Transport(LiveConfig config, std::shared_ptr<IGatewayChannel> channel, Clock clock) {
    return std::make_unique<R05Transport>(std::move(config), std::move(channel), std::move(clock));
}
}
