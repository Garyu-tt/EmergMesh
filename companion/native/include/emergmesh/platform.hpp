// SPDX-License-Identifier: GPL-2.0-only
// Native platform boundary; follows Exoboot Companion's per-user settings/tray patterns.
#pragma once

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <cstdint>
#include <filesystem>
#include <functional>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace emergmesh::platform {

struct WindowPlacement {
    bool valid{false};
    int x{80}, y{80}, width{1280}, height{820}; // Normal outer rectangle, screen pixels.
    unsigned dpi{96};
    bool maximized{false};
};

struct Settings {
    std::string theme{"dark"};
    std::string role{"admin"};                 // Demo selection; never an authenticated role.
    std::string mode{"demo"};
    int contextWidth{266};                      // DIPs, independent from monitor DPI.
    bool contextCollapsed{false};
    bool compact{false};
    bool reducedMotion{false};
    bool notifications{true};
    bool sound{false};
    double volume{0.28};                        // Inclusive 0..1.
    bool dnd{false};
    bool autostart{false};                      // Actual HKCU Run value wins on load.
    bool minimizeToTray{true};
    WindowPlacement windowplacement;
    std::string endpoint;                       // Endpoint only: no userinfo/query/fragment/secrets.
};

enum class Tone { Navigate, Notify, Complete };
enum class NotificationKind { Info, Warning, Error };
struct Callbacks {
    std::function<void()> open;
    std::function<void()> zephyr;
    std::function<void()> exit;
};

// Move-only secret buffer, zeroed on destruction. Never serialize or log it.
struct Credential {
    std::string username;
    std::vector<std::uint8_t> secret;
    Credential() = default;
    ~Credential();
    Credential(const Credential&) = delete;
    Credential& operator=(const Credential&) = delete;
    Credential(Credential&&) noexcept;
    Credential& operator=(Credential&&) noexcept;
    void clear() noexcept;
};

std::wstring utf8ToWide(std::string_view text);
std::string wideToUtf8(std::wstring_view text);
std::wstring executablePath();
unsigned dpiForWindow(HWND window) noexcept;
WindowPlacement captureWindowPlacement(HWND window) noexcept;
// Pure clamp helper, also used by Windows tests. Bounds are physical work-area pixels.
WindowPlacement clampWindowPlacement(WindowPlacement saved, const RECT& workArea,
                                    unsigned targetDpi = 96) noexcept;
bool restoreWindowPlacement(HWND window, const WindowPlacement& saved) noexcept;
// Pure bounded WAV generator; no audio is played by this function.
std::vector<std::uint8_t> makeTone(Tone tone, double volume);

class Agent final {
public:
    static constexpr UINT TrayMessage = WM_APP + 0x34;
    // Empty path selects %LOCALAPPDATA%\EmergMesh\Companion. Explicit test profiles
    // are immutable absolute directories and receive separate credential/Run namespaces.
    explicit Agent(std::filesystem::path profilePath = {});
    ~Agent();
    Agent(const Agent&) = delete;
    Agent& operator=(const Agent&) = delete;

    bool initialize(HWND window, HINSTANCE instance, HICON icon, Callbacks callbacks,
                    std::string* error = nullptr);
    bool handleMessage(UINT message, WPARAM wParam, LPARAM lParam, LRESULT& result);
    void shutdown() noexcept;
    const std::filesystem::path& profilePath() const noexcept;

    // Missing/corrupt settings return defaults; warnings are reported, never rewritten on load.
    Settings loadSettings(std::string* warning = nullptr) const;
    bool saveSettings(const Settings& settings, std::string* error = nullptr) const;
    void setPreferences(const Settings& settings);
    bool showTray(std::string* error = nullptr);
    void hideTray() noexcept;
    bool trayVisible() const noexcept;
    bool hideToTray();                         // Does not hide the window if tray creation fails.
    void showWindow();
    bool notify(std::string_view title, std::string_view message,
                NotificationKind kind = NotificationKind::Info);
    void playTone(Tone tone = Tone::Navigate) noexcept;

    bool autostartEnabled() const noexcept;
    // Explicit user-toggle only. saveSettings/loadSettings never mutate Run.
    bool setAutostart(bool enabled, std::string* error = nullptr);
    std::wstring autostartValueName() const;

    bool writeCredential(std::string_view scope, std::string_view username,
                         std::span<const std::uint8_t> secret, std::string* error = nullptr) const;
    // nullopt + empty error means not found. Targets include a fixed app + profile namespace.
    std::optional<Credential> readCredential(std::string_view scope, std::string* error = nullptr) const;
    bool eraseCredential(std::string_view scope, std::string* error = nullptr) const;
    std::wstring credentialTarget(std::string_view scope) const;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace emergmesh::platform
