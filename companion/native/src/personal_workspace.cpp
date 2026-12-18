// SPDX-License-Identifier: GPL-2.0-only
#include "emergmesh/personal_workspace.hpp"

#include <algorithm>

namespace emergmesh {

bool shouldResumePersonalSource(Mode savedMode, bool sourceConfigured,
    bool credentialPresent, bool automatedRun) noexcept {
    return savedMode == Mode::Live && sourceConfigured && credentialPresent && !automatedRun;
}

std::string_view personalWorkspaceStatusName(PersonalWorkspaceStatus status) {
    switch (status) {
    case PersonalWorkspaceStatus::NeedsSource: return "needs_source";
    case PersonalWorkspaceStatus::SignedOut: return "signed_out";
    case PersonalWorkspaceStatus::Checking: return "checking";
    case PersonalWorkspaceStatus::Empty: return "empty";
    case PersonalWorkspaceStatus::Single: return "single";
    case PersonalWorkspaceStatus::Multiple: return "multiple";
    case PersonalWorkspaceStatus::Denied: return "denied";
    case PersonalWorkspaceStatus::CredentialRequired: return "credential_required";
    case PersonalWorkspaceStatus::Unavailable: return "unavailable";
    }
    return "unavailable";
}

PersonalWorkspaceView personalWorkspaceView(const Snapshot& snapshot,
    bool sourceConfigured, bool connectionRequested) {
    PersonalWorkspaceView result;
    result.canStop = connectionRequested;
    if (!sourceConfigured) {
        result.status = PersonalWorkspaceStatus::NeedsSource;
        result.title = "Подключите своё рабочее пространство";
        result.message = "Укажите адрес доверенного сервиса и войдите со своим токеном.";
        return result;
    }
    if (!connectionRequested) {
        result.title = "Вход в рабочее пространство";
        result.message = "Войдите с сохранённым токеном. При необходимости приложение запросит новый.";
        return result;
    }
    const auto source = std::find_if(snapshot.sources.begin(), snapshot.sources.end(),
        [](const SourceAvailability& value) { return value.id == "workspaces"; });
    const bool knownSource = snapshot.mode == Mode::Live &&
        snapshot.sourceContract == "R05 workspace.list v1" && source != snapshot.sources.end();
    if (knownSource && snapshot.connected && source->available) {
        result.authorized = true;
        result.workspaces = snapshot.workspaces;
        if (result.workspaces.empty()) {
            result.status = PersonalWorkspaceStatus::Empty;
            result.title = "Рабочие пространства пока не назначены";
            result.message = "Вход подтверждён, но доступных рабочих пространств нет. Обратитесь к администратору.";
        } else if (result.workspaces.size() == 1) {
            result.status = PersonalWorkspaceStatus::Single;
            result.title = "Ваше рабочее пространство";
            result.message = "Сервис подтвердил доступ к вашему рабочему пространству.";
        } else {
            result.status = PersonalWorkspaceStatus::Multiple;
            result.title = "Ваши рабочие пространства";
            result.message = "Сервис подтвердил доступ к этим рабочим пространствам.";
        }
        return result;
    }
    // Failures never retain a previous authorized row, including a cancellation
    // racing a valid reply, a foreign source contract, or a Demo snapshot.
    if (knownSource && source->message == "denied") {
        result.status = PersonalWorkspaceStatus::Denied;
        result.title = "Доступ не подтверждён";
        result.message = "Сервис отказал в доступе. Обновите токен или обратитесь к администратору.";
    } else if (knownSource && source->message == "credential_unavailable") {
        result.status = PersonalWorkspaceStatus::CredentialRequired;
        result.title = "Нужен токен для входа";
        result.message = "Токен текущего источника отсутствует или непригоден. Введите действующий токен.";
    } else if (knownSource && !snapshot.connected && snapshot.revision == 0) {
        result.status = PersonalWorkspaceStatus::Checking;
        result.title = "Проверяем доступ";
        result.message = "Ожидаем ответ сервиса. Проверку можно отменить.";
    } else {
        result.status = PersonalWorkspaceStatus::Unavailable;
        result.title = "Сервис пока недоступен";
        result.message = "Нет свежего подтверждения доступа. Проверка повторится автоматически.";
    }
    return result;
}

} // namespace emergmesh
