// SPDX-License-Identifier: GPL-2.0-only
#include "emergmesh/shared_ui.hpp"
#include "exoboot_ui/generated/tokens.h"
#include "exoboot_ui/shared/core.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>
#include <new>

#ifdef _WIN32
#include "exoboot_ui/windows/vector_d2d.hpp"
#endif

namespace emergmesh::shared {
namespace {

float dimension(float value) noexcept {
    return std::isfinite(value) ? std::clamp(value, 0.f, 10000000.f) : 0.f;
}

constexpr std::array<RootInfo, root_count> root_info{{
    {Root::Home, "emergmesh/home", L"Home", L"Главная", Icon::Home},
    {Root::Devices, "emergmesh/devices", L"Devices", L"Устройства", Icon::Devices},
    {Root::Connections, "emergmesh/connections", L"Network", L"Сеть", Icon::Connections},
    {Root::Organization, "emergmesh/organization", L"Organization", L"Организация", Icon::Organization},
    {Root::Settings, "emergmesh/settings", L"System", L"Система", Icon::Settings}
}};

// Only application routes are registered. No upstream firmware catalog or
// hardware provider is brought into EmergMesh by using the common router.
#define EM_ROUTE(id, parent, en, ru, flags, view) \
    {id, parent, "emergmesh", nullptr, nullptr, en, ru, 0, flags, -1, view}
const exui_route route_catalog[]{
    EM_ROUTE("emergmesh", nullptr, "EmergMesh", "EmergMesh", EXUI_ROUTE_CONTEXT | EXUI_ROUTE_FOLDER, 0),
    EM_ROUTE("emergmesh/home", "emergmesh", "Home", "Главная", EXUI_ROUTE_SECTION | EXUI_ROUTE_FOLDER, 1),
    EM_ROUTE("emergmesh/devices", "emergmesh", "Devices", "Устройства", EXUI_ROUTE_SECTION | EXUI_ROUTE_FOLDER, 2),
    EM_ROUTE("emergmesh/connections", "emergmesh", "Network", "Сеть", EXUI_ROUTE_SECTION | EXUI_ROUTE_FOLDER, 3),
    EM_ROUTE("emergmesh/organization", "emergmesh", "Organization", "Организация", EXUI_ROUTE_SECTION | EXUI_ROUTE_FOLDER, 4),
    EM_ROUTE("emergmesh/settings", "emergmesh", "System", "Система", EXUI_ROUTE_SECTION | EXUI_ROUTE_FOLDER, 5),
    EM_ROUTE("emergmesh/devices/list", "emergmesh/devices", "All devices", "Все устройства", 0, 6),
    EM_ROUTE("emergmesh/devices/groups", "emergmesh/devices", "Groups", "Группы", 0, 7),
    EM_ROUTE("emergmesh/devices/terminal", "emergmesh/devices", "Terminal", "Терминал", 0, 8),
    EM_ROUTE("emergmesh/devices/files", "emergmesh/devices", "Files", "Файлы", 0, 9),
    EM_ROUTE("emergmesh/devices/remote", "emergmesh/devices", "Remote desktop", "Удалённый экран", 0, 10),
    EM_ROUTE("emergmesh/connections/sessions", "emergmesh/connections", "Sessions", "Сеансы", 0, 11),
    EM_ROUTE("emergmesh/connections/topology", "emergmesh/connections", "Topology", "Топология", 0, 12),
    EM_ROUTE("emergmesh/connections/network", "emergmesh/connections", "Network", "Сеть", 0, 13),
    EM_ROUTE("emergmesh/organization/people", "emergmesh/organization", "People", "Участники", 0, 14),
    EM_ROUTE("emergmesh/organization/groups", "emergmesh/organization", "Groups", "Группы", 0, 15),
    EM_ROUTE("emergmesh/organization/policies", "emergmesh/organization", "Policies", "Политики", 0, 16),
    EM_ROUTE("emergmesh/organization/activity", "emergmesh/organization", "Activity", "События", 0, 17),
    EM_ROUTE("emergmesh/settings/appearance", "emergmesh/settings", "Appearance", "Оформление", 0, 18),
    EM_ROUTE("emergmesh/settings/profile", "emergmesh/settings", "Profile", "Профиль", 0, 19),
    EM_ROUTE("emergmesh/settings/security", "emergmesh/settings", "Security", "Безопасность", 0, 20),
    EM_ROUTE("emergmesh/settings/notifications", "emergmesh/settings", "Notifications", "Уведомления", 0, 21),
    EM_ROUTE("emergmesh/settings/about", "emergmesh/settings", "About", "О приложении", 0, 22)
};
#undef EM_ROUTE

const exui_module navigation_catalog{
    "emergmesh.desktop", nullptr, 0, route_catalog, std::size(route_catalog), nullptr, 0
};

} // namespace

Theme colors(std::uint32_t appearance) noexcept {
    const auto& p = appearance == static_cast<std::uint32_t>(Appearance::Daylight)
        ? exd_daylight : exd_obsidian;
    return {p.base, p.chrome, p.surface, p.border, p.active, p.accent,
            p.text, p.muted, p.mint, p.warning, p.danger};
}

Layout compute_layout(float pixel_width, float pixel_height, float dpi,
                      float context_width_dip, bool context_visible) noexcept {
    Layout result;
    result.scale = std::isfinite(dpi) && dpi > 0.f ? std::clamp(dpi, 48.f, 768.f) / 96.f : 1.f;
    result.width = dimension(pixel_width) / result.scale;
    result.height = dimension(pixel_height) / result.scale;
    const float top_height = std::min(status_height, result.height);
    const float bottom_height = std::min(footer_height, result.height - top_height);
    const float body_height = std::max(0.f, result.height - top_height - bottom_height);
    const float preferred_rail = result.width < 640.f ? 72.f : result.width < 1100.f ? 92.f : navigation_width;
    const float rail_width = std::min(preferred_rail, result.width);
    const float body_width = std::max(0.f, result.width - rail_width);
    result.top = {0.f, 0.f, result.width, top_height};
    result.status = {0.f, result.height - bottom_height, result.width, bottom_height};
    result.rail = {0.f, top_height, rail_width, body_height};
    for (std::size_t i = 0; i < root_count; ++i) {
        const float y = top_height + body_height * static_cast<float>(i) / static_cast<float>(root_count);
        const float next = top_height + body_height * static_cast<float>(i + 1) / static_cast<float>(root_count);
        result.navigation[i] = {0.f, y, rail_width, next - y};
    }
    const float requested_context = std::isfinite(context_width_dip)
        ? std::clamp(context_width_dip, 144.f, 360.f) : 266.f;
    result.context_overlay = context_visible && result.width < 900.f;
    const float context_width = context_visible ? std::min(requested_context, body_width) : 0.f;
    result.context = {rail_width, top_height, context_width, body_height};
    const float reserved_context = result.context_overlay ? 0.f : context_width;
    result.workspace = {rail_width + reserved_context, top_height,
                        std::max(0.f, body_width - reserved_context), body_height};
    const float drawer_width = std::min(body_width, std::clamp(body_width / 3.f, 360.f, 480.f));
    result.zephyr = {result.width - drawer_width, top_height, drawer_width, body_height};
    return result;
}

void FocusModel::move(int delta) noexcept {
    const auto current = static_cast<long long>(std::min(focused, root_count - 1));
    focused = static_cast<std::size_t>(std::clamp(current + static_cast<long long>(delta),
                                                0LL, static_cast<long long>(root_count - 1)));
}
void FocusModel::hover(std::size_t index) noexcept {
    if (index < root_count) focused = index;
}
bool FocusModel::activate() noexcept {
    if (focused >= root_count) return false;
    const bool changed = active != focused;
    active = focused;
    return changed;
}
bool FocusModel::select(std::size_t index) noexcept {
    if (index >= root_count) return false;
    focused = index;
    return activate();
}

const std::array<RootInfo, root_count>& roots() noexcept { return root_info; }

struct Navigation::Impl {
    exui_registry registry{};
    exui_router router{};
    bool initialized{};
    Impl() {
        exui_registry_init(&registry);
        exui_router_init(&router);
        initialized = exui_register(&registry, &navigation_catalog) == EXUI_OK &&
            exui_open(&router, &registry, root_info[0].route) == EXUI_OK;
    }
};
Navigation::Navigation() : impl_(std::make_unique<Impl>()) {}
Navigation::~Navigation() = default;
bool Navigation::ready() const noexcept { return impl_ && impl_->initialized; }
bool Navigation::open(Root root) noexcept {
    const auto index = static_cast<std::size_t>(root);
    return index < root_count && open(root_info[index].route);
}
bool Navigation::open(std::string_view route) noexcept {
    if (!ready() || route.empty() || route.size() > EXUI_MAX_ID || route.find('\0') != std::string_view::npos) return false;
    std::array<char, EXUI_MAX_ID + 1> id{};
    std::memcpy(id.data(), route.data(), route.size());
    return exui_open(&impl_->router, &impl_->registry, id.data()) == EXUI_OK;
}
bool Navigation::back() noexcept {
    return ready() && exui_back(&impl_->router, &impl_->registry) == EXUI_OK;
}
Root Navigation::active_root() const noexcept {
    const std::string_view current(current_route());
    for (const auto& entry : root_info) {
        const std::string_view route(entry.route);
        if (current == route || (current.size() > route.size() && current.starts_with(route) && current[route.size()] == '/')) return entry.root;
    }
    return Root::Home;
}
const char* Navigation::current_route() const noexcept {
    if (!ready()) return "";
    const auto* route = exui_current(&impl_->router, &impl_->registry);
    return route ? route->id : "";
}
void Navigation::set_scroll(float offset) noexcept {
    if (!ready()) return;
    if (auto* view = exui_current_view(&impl_->router)) {
        // The serialized registry uses signed integer DIPs. Avoid UB from
        // out-of-range floats; rendering may retain a fractional local offset.
        const double value = std::isfinite(offset) ? std::max(0., static_cast<double>(offset)) : 0.;
        view->scroll_y = static_cast<std::int32_t>(std::min(value, static_cast<double>(INT32_MAX)));
    }
}
float Navigation::scroll() const noexcept {
    if (!ready()) return 0.f;
    const auto* view = exui_current_view(&impl_->router);
    return view ? static_cast<float>(view->scroll_y) : 0.f;
}

#ifdef _WIN32
namespace {
exv_id vector_id(Icon icon) noexcept {
    switch (icon) {
    case Icon::Home: return EXV_HOME;
    case Icon::Devices: return EXV_COMPANION_DEVICES;
    case Icon::Connections: return EXV_CONNECTIONS;
    case Icon::Organization: return EXV_GUEST;
    case Icon::Settings: return EXV_SETTINGS;
    case Icon::Device: return EXV_DESKTOP;
    case Icon::Folder: return EXV_FOLDER;
    case Icon::Person: return EXV_GUEST;
    case Icon::Network: return EXV_ETHERNET;
    case Icon::Shield: return EXV_SECURITY;
    case Icon::Bell: return EXV_NOTIFICATIONS;
    case Icon::Search: return EXV_SEARCH;
    case Icon::ChevronLeft: return EXV_BACK;
    case Icon::ChevronRight: return EXV_CHEVRON_RIGHT;
    case Icon::ChevronDown: return EXV_CHEVRON_DOWN;
    case Icon::ChevronUp: return EXV_CHEVRON_UP;
    case Icon::Tray: return EXV_DRAWER;
    case Icon::Zephyr: return EXV_BRAND_ZEPHYR;
    case Icon::Terminal: return EXV_TERMINAL;
    case Icon::Remote: return EXV_REMOTE;
    case Icon::Files: return EXV_FILES;
    case Icon::Refresh: return EXV_REFRESH;
    case Icon::Close: return EXV_CLOSE;
    case Icon::Check: return EXV_CHECK;
    case Icon::Add: return EXV_ADD;
    case Icon::Copy: return EXV_SNAPSHOT;
    case Icon::Download: return EXV_DOWNLOAD;
    case Icon::Upload: return EXV_UPLOAD;
    case Icon::Power: return EXV_POWER;
    case Icon::Lock: return EXV_LOCK;
    case Icon::Key: return EXV_KEY;
    case Icon::Activity: return EXV_GRAPH;
    case Icon::Help: return EXV_INFO;
    case Icon::Wifi: return EXV_WIFI;
    case Icon::Bluetooth: return EXV_BLUETOOTH;
    case Icon::Sun: return EXV_BRIGHTNESS;
    case Icon::Moon: return EXV_THEME;
    case Icon::Globe: return EXV_LANGUAGE;
    case Icon::Eye: return EXV_DISPLAY;
    case Icon::Play: return EXV_PLAY;
    case Icon::Stop: return EXV_STOP;
    case Icon::Clock: return EXV_CLOCK;
    case Icon::Cpu: return EXV_CPU;
    case Icon::Storage: return EXV_STORAGE;
    case Icon::Logout: return EXV_EXIT;
    default: return EXV_COUNT;
    }
}
}

struct IconPainter::Impl { exv::D2dPainter painter; };
IconPainter::IconPainter() : impl_(std::make_unique<Impl>()) {}
IconPainter::~IconPainter() = default;
HRESULT IconPainter::initialize(ID2D1Factory* factory) noexcept {
    return impl_ ? impl_->painter.Initialize(factory) : E_OUTOFMEMORY;
}
void IconPainter::reset() noexcept { if (impl_) impl_->painter.Reset(); }
HRESULT IconPainter::draw(ID2D1RenderTarget* target, Icon icon, Rect destination,
                          std::uint32_t rgb, ID2D1SolidColorBrush* brush, float opacity) noexcept {
    if (!target || !brush) return E_POINTER;
    if (!std::isfinite(destination.x) || !std::isfinite(destination.y) ||
        !std::isfinite(destination.w) || !std::isfinite(destination.h) ||
        destination.w <= 0.f || destination.h <= 0.f || !std::isfinite(opacity)) return E_INVALIDARG;
    const auto ink = D2D1::ColorF(rgb & 0xFFFFFFu, std::clamp(opacity, 0.f, 1.f));
    const auto id = vector_id(icon);
    if (id != EXV_COUNT) return impl_ ? impl_->painter.Draw(target, id,
        D2D1::RectF(destination.x, destination.y, destination.right(), destination.bottom()), ink, brush) : E_OUTOFMEMORY;

    // Original EmergMesh mark and simple native window glyphs. The upstream
    // vector data and geometry cache remain byte-for-byte unchanged.
    if (icon != Icon::Mesh && icon != Icon::More && icon != Icon::Minimize &&
        icon != Icon::Maximize && icon != Icon::Restore) return E_INVALIDARG;
    const auto old_ink = brush->GetColor();
    D2D1::Matrix3x2F previous;
    target->GetTransform(&previous);
    const float scale = std::min(destination.w, destination.h) / 24.f;
    const auto place = D2D1::Matrix3x2F::Scale(scale, scale) * D2D1::Matrix3x2F::Translation(
        destination.x + (destination.w - 24.f * scale) / 2.f,
        destination.y + (destination.h - 24.f * scale) / 2.f);
    target->SetTransform(place * previous);
    brush->SetColor(ink);
    const auto line = [&](float x1, float y1, float x2, float y2) {
        target->DrawLine(D2D1::Point2F(x1, y1), D2D1::Point2F(x2, y2), brush, 1.85f);
    };
    if (icon == Icon::Mesh) {
        constexpr std::array<D2D1_POINT_2F, 5> nodes{{{5.f, 6.f}, {18.f, 4.f}, {12.f, 12.f}, {4.f, 19.f}, {20.f, 19.f}}};
        for (const auto edge : std::array<std::array<unsigned, 2>, 6>{{{{0, 1}}, {{0, 2}}, {{1, 2}}, {{2, 3}}, {{2, 4}}, {{3, 4}}}}) {
            const auto a = nodes[edge[0]], b = nodes[edge[1]];
            line(a.x, a.y, b.x, b.y);
        }
        for (const auto p : nodes) target->FillEllipse(D2D1::Ellipse(p, 2.15f, 2.15f), brush);
    } else if (icon == Icon::More) {
        for (float x : {5.f, 12.f, 19.f}) target->FillEllipse(D2D1::Ellipse(D2D1::Point2F(x, 12.f), 1.35f, 1.35f), brush);
    } else if (icon == Icon::Minimize) {
        line(6.f, 13.f, 18.f, 13.f);
    } else if (icon == Icon::Maximize) {
        target->DrawRectangle(D2D1::RectF(6.f, 6.f, 18.f, 18.f), brush, 1.5f);
    } else {
        target->DrawRectangle(D2D1::RectF(5.f, 9.f, 15.f, 19.f), brush, 1.5f);
        line(9.f, 9.f, 9.f, 5.f); line(9.f, 5.f, 19.f, 5.f);
        line(19.f, 5.f, 19.f, 15.f); line(19.f, 15.f, 15.f, 15.f);
    }
    target->SetTransform(previous);
    brush->SetColor(old_ink);
    return S_OK;
}
#endif

} // namespace emergmesh::shared
