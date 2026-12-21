// SPDX-License-Identifier: GPL-2.0-only
#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <string_view>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <d2d1.h>
#endif

namespace emergmesh::shared {

// RGB values are copied from Exoboot's generated palette, not approximated.
struct Theme {
    std::uint32_t base, chrome, surface, border, active, accent;
    std::uint32_t text, muted, mint, warning, danger;
};
enum class Appearance : std::uint32_t { Obsidian = 0, Daylight = 1 };
Theme colors(std::uint32_t appearance = 0) noexcept;
inline Theme colors(Appearance appearance) noexcept {
    return colors(static_cast<std::uint32_t>(appearance));
}

struct Rect {
    float x{}, y{}, w{}, h{};
    constexpr float right() const noexcept { return x + w; }
    constexpr float bottom() const noexcept { return y + h; }
    constexpr bool contains(float px, float py) const noexcept {
        return w > 0 && h > 0 && px >= x && px < right() && py >= y && py < bottom();
    }
};

inline constexpr std::size_t root_count = 5;
inline constexpr float status_height = 48.f;
inline constexpr float footer_height = 28.f;
inline constexpr float navigation_width = 112.f;
inline constexpr float navigation_icon_size = 52.f;
inline constexpr float focus_width = 2.f;

// Input dimensions are client PIXELS. All returned rectangles are DIPs. Set
// the D2D target to the window DPI, and divide pointer coordinates by scale.
struct Layout {
    float width{}, height{}, scale{1.f};
    Rect top, rail, context, workspace, status, zephyr;
    std::array<Rect, root_count> navigation{};
    bool context_overlay{};
};
Layout compute_layout(float pixel_width, float pixel_height, float dpi = 96.f,
                      float context_width_dip = 266.f,
                      bool context_visible = true) noexcept;

// Navigation focus is deliberately separate from activation. Hover and arrows
// may update focused; only activate/select changes active.
struct FocusModel {
    std::size_t focused{}, active{};
    void move(int delta) noexcept;
    void hover(std::size_t index) noexcept;
    bool activate() noexcept;
    bool select(std::size_t index) noexcept;
};

enum class Root : std::uint8_t { Home, Devices, Connections, Organization, Settings };
enum class Icon : std::uint8_t {
    Home, Devices, Connections, Organization, Settings,
    Mesh, Device, Folder, Person, Network, Shield, Bell, Search,
    ChevronLeft, ChevronRight, ChevronDown, ChevronUp, Tray, Zephyr,
    Terminal, Remote, Files, Refresh, Close, Check, Add, More,
    Minimize, Maximize, Restore, Copy, Download, Upload, Power,
    Lock, Key, Activity, Help, Wifi, Bluetooth, Sun, Moon, Globe,
    Eye, Play, Stop, Clock, Cpu, Storage, Logout, Count
};
struct RootInfo {
    Root root;
    const char* route;
    const wchar_t* label_en;
    const wchar_t* label_ru;
    Icon icon;
};
const std::array<RootInfo, root_count>& roots() noexcept;

// Renderer-neutral Exoboot C registry/router, with a separate EmergMesh route
// catalog. No Switch/USB/hardware provider is registered by this adapter.
class Navigation final {
public:
    Navigation();
    ~Navigation();
    Navigation(const Navigation&) = delete;
    Navigation& operator=(const Navigation&) = delete;
    bool ready() const noexcept;
    bool open(Root root) noexcept;
    bool open(std::string_view route) noexcept;
    bool back() noexcept;
    Root active_root() const noexcept;
    const char* current_route() const noexcept;
    void set_scroll(float offset) noexcept;
    float scroll() const noexcept;
private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

#ifdef _WIN32
// Owns Exoboot's original cached Direct2D vector painter. Factory geometries
// survive render-target loss. The host owns brush/target/BeginDraw/EndDraw.
class IconPainter final {
public:
    IconPainter();
    ~IconPainter();
    IconPainter(const IconPainter&) = delete;
    IconPainter& operator=(const IconPainter&) = delete;
    HRESULT initialize(ID2D1Factory* factory) noexcept;
    HRESULT draw(ID2D1RenderTarget* target, Icon icon, Rect destination,
                 std::uint32_t rgb, ID2D1SolidColorBrush* brush,
                 float opacity = 1.f) noexcept;
    void reset() noexcept;
private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};
#endif

} // namespace emergmesh::shared
