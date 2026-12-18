// SPDX-License-Identifier: GPL-2.0-only
#include "emergmesh/shared_ui.hpp"
#include "exoboot_ui/shared/theme.h"

#include <array>
#include <cmath>
#include <cstdlib>
#include <iostream>
#include <limits>
#include <string_view>

using namespace emergmesh::shared;
namespace {
int checks{};
void require(bool condition, const char* message) {
    ++checks;
    if (!condition) {
        std::cerr << "FAIL: " << message << '\n';
        std::exit(1);
    }
}
bool approximatelyEqual(float a, float b) { return std::abs(a - b) <= 0.02f; }
void inside(Rect rect, const Layout& layout) {
    require(std::isfinite(rect.x) && std::isfinite(rect.y) && std::isfinite(rect.w) && std::isfinite(rect.h), "layout must be finite");
    require(rect.x >= -0.02f && rect.y >= -0.02f && rect.w >= 0.f && rect.h >= 0.f, "nonnegative layout");
    require(rect.right() <= layout.width + 0.02f && rect.bottom() <= layout.height + 0.02f, "shell rectangle inside client");
}
}

int main() {
    // Narrow, ordinary, wide and high DPI inputs. There are exactly five
    // adjoining navigation hit targets, with no footer-sized hole at the end.
    constexpr std::array<float, 8> widths{0.f, 72.f, 390.f, 680.f, 760.f, 1024.f, 1363.f, 1920.f};
    constexpr std::array<float, 6> heights{0.f, 32.f, 76.f, 320.f, 540.f, 1080.f};
    for (float dpi : {96.f, 144.f, 192.f, 288.f}) {
        for (float width : widths) for (float height : heights) for (bool context : {false, true}) {
            const auto layout = compute_layout(width * dpi / 96.f, height * dpi / 96.f, dpi, 266.f, context);
            require(approximatelyEqual(layout.width, width) && approximatelyEqual(layout.height, height), "DIP dimensions independent of DPI");
            for (const Rect rect : {layout.top, layout.rail, layout.context, layout.workspace, layout.status, layout.zephyr}) inside(rect, layout);
            require(approximatelyEqual(layout.top.bottom(), layout.rail.y) && approximatelyEqual(layout.rail.bottom(), layout.status.y), "shell fills vertical extent");
            require(layout.navigation.size() == 5, "five root slots");
            for (std::size_t i = 0; i < root_count; ++i) {
                inside(layout.navigation[i], layout);
                require(approximatelyEqual(layout.navigation[i].h, layout.rail.h / 5.f), "all five roots have equal height");
                if (i) require(approximatelyEqual(layout.navigation[i - 1].bottom(), layout.navigation[i].y), "no gaps or overlap between root hit targets");
            }
            require(approximatelyEqual(layout.navigation.front().y, layout.rail.y) && approximatelyEqual(layout.navigation.back().bottom(), layout.rail.bottom()), "root slots cover full rail");
            require(layout.zephyr.x >= layout.rail.right() - 0.02f, "drawer keeps primary navigation outside its bounds");
            if (!context) require(approximatelyEqual(layout.context.w, 0.f) && approximatelyEqual(layout.workspace.x, layout.rail.right()), "collapsed context gives workspace all width");
            if (context && !layout.context_overlay) require(approximatelyEqual(layout.context.right(), layout.workspace.x), "desktop context and workspace adjoin");
            if (context && layout.context_overlay) require(approximatelyEqual(layout.workspace.x, layout.rail.right()), "overlay does not permanently shrink workspace");
        }
    }
    const auto desktop = compute_layout(1920.f, 1080.f);
    require(approximatelyEqual(desktop.rail.w, 112.f) && approximatelyEqual(desktop.top.h, 48.f) && approximatelyEqual(desktop.status.h, 28.f), "native design metrics");
    require(approximatelyEqual(desktop.zephyr.w, 480.f), "wide drawer bounded to 480 DIP");
    const auto standard = compute_layout(1363.f, 936.f);
    require(approximatelyEqual(standard.zephyr.w, (1363.f - 112.f) / 3.f), "drawer uses one third of available workspace");
    for (float value : {-1.f, std::numeric_limits<float>::quiet_NaN(), std::numeric_limits<float>::infinity()}) {
        const auto invalid = compute_layout(value, value, value, value);
        inside(invalid.workspace, invalid);
        require(std::isfinite(invalid.scale) && invalid.scale > 0.f, "invalid DPI has finite positive fallback");
    }
    const Rect half_open{1.f, 2.f, 3.f, 4.f};
    require(half_open.contains(1.f, 2.f) && !half_open.contains(4.f, 2.f) && !half_open.contains(1.f, 6.f), "shared edges have one hit owner");

    FocusModel focus;
    focus.move(1);
    require(focus.focused == 1 && focus.active == 0, "arrow does not activate root");
    focus.hover(4);
    require(focus.focused == 4 && focus.active == 0, "hover does not activate root");
    focus.move(1000);
    require(focus.focused == 4 && focus.active == 0, "focus is bounded at last root");
    require(focus.activate() && focus.active == 4, "explicit activation changes root");
    focus.move(-1000);
    require(focus.focused == 0 && focus.active == 4, "reverse arrow preserves active root");
    require(focus.select(2) && focus.active == 2 && focus.focused == 2, "explicit click selects root");
    require(!focus.select(5) && focus.active == 2, "invalid root rejected");
    focus.hover(999);
    require(focus.focused == 2, "invalid hover ignored");

    Navigation router;
    require(router.ready(), "actual exui C registry initializes with EmergMesh catalog");
    require(std::string_view(router.current_route()) == "emergmesh/home", "canonical Home is initial route");
    require(roots().size() == 5, "catalog exposes five roots");
    require(router.open(Root::Devices), "registered section opens");
    router.set_scroll(123.f);
    require(router.open("emergmesh/devices/files") && router.active_root() == Root::Devices, "subroute resolves correct root");
    router.set_scroll(456.f);
    require(router.open(Root::Settings), "another root opens");
    require(router.back() && std::string_view(router.current_route()) == "emergmesh/devices/files", "shared history restores canonical route");
    require(approximatelyEqual(router.scroll(), 456.f), "shared per-view scroll restored");
    require(router.open(Root::Devices) && approximatelyEqual(router.scroll(), 123.f), "root has independent scroll");
    require(!router.open("emergmesh/unregistered"), "unknown route rejected");
    require(!router.open(std::string_view("emergmesh/home\0extra", 19)), "embedded NUL rejected");
    require(!router.open(static_cast<Root>(255)), "invalid root enum rejected");
    router.set_scroll(-4.f);
    require(router.scroll() == 0.f, "negative scroll clamped");
    router.set_scroll(std::numeric_limits<float>::infinity());
    require(router.scroll() == 0.f, "nonfinite scroll rejected");

    const auto dark = colors(Appearance::Obsidian), light = colors(Appearance::Daylight);
    require(dark.base == 0x0A0E15 && dark.accent == 0x65CFFF && dark.text == 0xE4EAF2 && dark.mint == 0x8DE1D3, "exact native Obsidian palette");
    require(light.base == 0xF1F4F8 && light.accent == 0x14678D && light.text == 0x172536 && light.mint == 0x236B60, "exact native Daylight palette");
    require(colors(999).base == dark.base, "unknown appearance safely uses native default");
    exui_theme_values theme{};
    exui_theme_defaults(&theme);
    require(theme.value[EXUI_THEME_BASE] == dark.base && theme.value[EXUI_THEME_ACCENT] == dark.accent, "generated palette agrees with real shared theme core");
    require(exui_theme_validate(EXUI_THEME_TEXT_SCALE, 200) == EXUI_OK && exui_theme_validate(EXUI_THEME_TEXT_SCALE, 201) == EXUI_INVALID, "upstream theme validator linked and active");
    std::cout << "PASS " << checks << " layout, focus, route and theme checks\n";
}
