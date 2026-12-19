// SPDX-License-Identifier: GPL-2.0-only
#pragma once

namespace emergmesh {

// Product preferences only; usable by settings without a graphics dependency.
// A saved manual width is intent, never the current constrained/animated width.
struct ContextPanelPreferences {
    int contextWidth{266};
    bool contextWidthAutomatic{true};
    bool contextCollapsed{false};
    bool contextPinned{false};
    bool contextAutoCollapse{true};
};

inline void requestContextPanelExpansion(ContextPanelPreferences& preferences,
    bool& explicitlyOpened, bool expanded) noexcept {
    preferences.contextCollapsed = !expanded;
    explicitlyOpened = expanded;
}

} // namespace emergmesh
