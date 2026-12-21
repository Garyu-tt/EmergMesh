/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef EXO_ROOT_ROUTES_H
#define EXO_ROOT_ROUTES_H

/* IDs 0..11 are the existing Nyx/MEAPI routes; never renumber them. */
enum {
    EXO_PAGE_ABOUT, EXO_PAGE_BOOT, EXO_PAGE_TOOLS, EXO_PAGE_HARDWARE,
    EXO_PAGE_SETUP, EXO_PAGE_VIRTUAL, EXO_PAGE_USB, EXO_PAGE_MANAGEMENT,
    EXO_PAGE_MAINTENANCE, EXO_PAGE_DIAGNOSTICS, EXO_PAGE_SECURITY, EXO_PAGE_POWER,
    EXO_ROOT_HOME, EXO_ROOT_BOOT, EXO_ROOT_DEVICE, EXO_ROOT_CONNECTIONS,
    EXO_ROOT_SETTINGS, EXO_PAGE_COUNT
};
enum { EXO_LEGACY_COUNT = EXO_ROOT_HOME, EXO_ROOT_COUNT = 5 };
#define EXO_ROOT_ROUTES(X) \
    X(EXO_ROOT_HOME, "Home", "Read-only system dashboard") \
    X(EXO_ROOT_BOOT, "Boot", "Boot sources and execution profiles") \
    X(EXO_ROOT_DEVICE, "Device", "Hardware, storage and diagnostics") \
    X(EXO_ROOT_CONNECTIONS, "Connections", "Local and remote interfaces") \
    X(EXO_ROOT_SETTINGS, "Settings", "Configuration, security and service")

/* Every legacy route appears exactly once. Home contains no action routes. */
#define EXO_CHILD_ROUTES(X) \
    X(EXO_ROOT_BOOT, EXO_PAGE_BOOT, "Boot Manager", "Configured systems and payloads") \
    X(EXO_ROOT_BOOT, EXO_PAGE_VIRTUAL, "Virtual Platform", "Image/disk inspection and emuMMC; guest execution/USB unavailable") \
    X(EXO_ROOT_DEVICE, EXO_PAGE_HARDWARE, "Hardware", "SoC, memory and hardware information") \
    X(EXO_ROOT_DEVICE, EXO_PAGE_TOOLS, "Storage", "SD, eMMC and emuMMC tools") \
    X(EXO_ROOT_DEVICE, EXO_PAGE_DIAGNOSTICS, "Diagnostics", "System tests and diagnostic export") \
    X(EXO_ROOT_DEVICE, EXO_PAGE_POWER, "Power", "Restart and shutdown controls") \
    X(EXO_ROOT_CONNECTIONS, EXO_PAGE_USB, "Connectivity", "USB and wireless configuration") \
    X(EXO_ROOT_CONNECTIONS, EXO_PAGE_MANAGEMENT, "Remote Management", "MEAPI and IPMI configuration") \
    X(EXO_ROOT_SETTINGS, EXO_PAGE_SETUP, "System Setup", "Boot and interface configuration") \
    X(EXO_ROOT_SETTINGS, EXO_PAGE_SECURITY, "Security", "Security settings and policies") \
    X(EXO_ROOT_SETTINGS, EXO_PAGE_MAINTENANCE, "Maintenance", "Firmware reload and service tools") \
    X(EXO_ROOT_SETTINGS, EXO_PAGE_ABOUT, "About", "System overview and credits")

static inline unsigned exo_root_for_page(unsigned page)
{
    switch (page) {
#define EXO_CHILD_CASE(root, child, name, description) case child: return root;
        EXO_CHILD_ROUTES(EXO_CHILD_CASE)
#undef EXO_CHILD_CASE
#define EXO_ROOT_CASE(root, name, description) case root: return root;
        EXO_ROOT_ROUTES(EXO_ROOT_CASE)
#undef EXO_ROOT_CASE
    default: return EXO_PAGE_COUNT;
    }
}

/* Pure route navigation. The UI validates actual visibility and modal
 * ownership before applying this proposal. No callbacks or storage I/O. */
static inline unsigned exo_root_step(unsigned active, unsigned focused,
                                     int dx, int dy, unsigned remembered)
{
    static const struct { unsigned root, page; } children[] = {
#define EXO_NAV_CHILD(root, page, name, description) {root, page},
        EXO_CHILD_ROUTES(EXO_NAV_CHILD)
#undef EXO_NAV_CHILD
    };
    if ((dx != 0) == (dy != 0) || dx < -1 || dx > 1 || dy < -1 || dy > 1)
        return EXO_PAGE_COUNT;
    if (focused >= EXO_ROOT_HOME && focused < EXO_PAGE_COUNT) {
        if (dy < 0) return focused == EXO_ROOT_HOME ? focused : focused - 1;
        if (dy > 0) return focused == EXO_ROOT_SETTINGS ? focused : focused + 1;
        if (dx < 0 || active != focused) return focused;
        if (remembered < EXO_LEGACY_COUNT && exo_root_for_page(remembered) == focused)
            return remembered;
        for (unsigned i = 0; i < EXO_LEGACY_COUNT; ++i)
            if (children[i].root == focused) return children[i].page;
        return focused; /* Home has no actionable middle list. */
    }
    if (focused >= EXO_LEGACY_COUNT || active < EXO_ROOT_HOME ||
        active >= EXO_PAGE_COUNT || exo_root_for_page(focused) != active)
        return EXO_PAGE_COUNT;
    if (dx < 0) return active;
    if (dx > 0) return focused;
    for (unsigned i = 0; i < EXO_LEGACY_COUNT; ++i) {
        if (children[i].page != focused) continue;
        if (dy < 0 && i && children[i - 1].root == active)
            return children[i - 1].page;
        if (dy > 0 && i + 1 < EXO_LEGACY_COUNT && children[i + 1].root == active)
            return children[i + 1].page;
        return focused;
    }
    return EXO_PAGE_COUNT;
}
#endif
