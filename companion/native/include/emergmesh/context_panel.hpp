// SPDX-License-Identifier: GPL-2.0-only
#pragma once

#include <exoui/shell.hpp>
#include <cstddef>
#include <string_view>
#include "emergmesh/context_panel_preferences.hpp"

namespace emergmesh {

// ExoUI owns geometry, hysteresis and motion. These are product route choices.
struct ContextPanelOptions {
    exoui::PanelWidthConstraints widths;
    exoui::ContextPanelPolicy policy;
};

inline ContextPanelOptions contextPanelOptions(const ContextPanelPreferences& preferences,
    std::size_t section, std::string_view route, bool detail, bool fullscreen,
    float widthDips, bool explicitlyOpened) noexcept {
    ContextPanelOptions result;
    float preferred = 266.f, workspace = 400.f;
    if (section == 1 && detail) { preferred = 240.f; workspace = 500.f; }
    else if (section == 2 && (route == "topology" || route == "overview")) {
        preferred = 240.f; workspace = 600.f;
    } else if (section == 2) workspace = 420.f;
    else if (section == 3) { preferred = 286.f; workspace = 440.f; }
    else if (section == 4) workspace = 440.f;
    result.widths.preferred = preferred;
    if (!preferences.contextWidthAutomatic)
        result.widths.userWidth = static_cast<float>(preferences.contextWidth);
    // contentWidth stays unset: no public shared text-measurement API exists.
    auto& policy = result.policy;
    policy.expanded = section > 0 && section < 5 && !fullscreen &&
        !preferences.contextCollapsed &&
        (widthDips > 850.f || explicitlyOpened || preferences.contextPinned);
    policy.pinned = preferences.contextPinned;
    // An intentional Open temporarily wins over automatic capacity collapse.
    // Navigation clears this transient request; Pin is the persistent choice.
    policy.autoCollapse = preferences.contextAutoCollapse && !explicitlyOpened;
    policy.minimumWorkspace = preferences.contextWidthAutomatic || preferences.contextAutoCollapse ? workspace : 320.f;
    return result;
}

} // namespace emergmesh
