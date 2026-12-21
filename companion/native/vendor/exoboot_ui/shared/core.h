/* SPDX-License-Identifier: GPL-2.0-only
 * Renderer-neutral platform interface. One serialized owner per registry.
 * No allocation, transport, filesystem, renderer or hardware implementation.
 */
#ifndef EXUI_CORE_H
#define EXUI_CORE_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif

#define EXUI_ABI 1u
#define EXUI_MAX_FEATURES 128u
#define EXUI_MAX_ROUTES 192u
#define EXUI_MAX_PROVIDERS 24u
#define EXUI_MAX_MODULES 24u
#define EXUI_MAX_VIEWS 64u
#define EXUI_MAX_HISTORY 32u
#define EXUI_MAX_ID 95u
#define EXUI_MAX_TEXT 127u
#define EXUI_VISIBLE_ITEMS 5u
#define EXUI_NONE 0xffffu

typedef enum {
    EXUI_OK, EXUI_INVALID, EXUI_NOT_FOUND, EXUI_DUPLICATE, EXUI_CAPACITY,
    EXUI_UNAVAILABLE, EXUI_OS_REQUIRED, EXUI_PERMISSION, EXUI_READ_ONLY,
    EXUI_CONFLICT, EXUI_STALE_SESSION, EXUI_BUSY, EXUI_IO, EXUI_RESYNC,
    EXUI_UNSUPPORTED
} exui_result;
typedef enum { EXUI_BOOL, EXUI_INT, EXUI_RGB, EXUI_ENUM, EXUI_TEXT, EXUI_ACTION } exui_type;
typedef enum { EXUI_CONFIG, EXUI_HARDWARE_STATE, EXUI_SYSTEM_STATE, EXUI_VIEW_STATE } exui_state_class;
typedef enum { EXUI_READOUT, EXUI_TOGGLE, EXUI_SLIDER, EXUI_CHOICE, EXUI_ENTRY, EXUI_COMMAND, EXUI_GRAPH } exui_control;
typedef enum { EXUI_INPUT_UP, EXUI_INPUT_DOWN, EXUI_INPUT_LEFT, EXUI_INPUT_RIGHT,
    EXUI_INPUT_ACTIVATE, EXUI_INPUT_BACK, EXUI_INPUT_PREV_SECTION, EXUI_INPUT_NEXT_SECTION } exui_input_intent;
enum { EXUI_ENV_BOOT=1u, EXUI_ENV_OS=2u, EXUI_ENV_DESKTOP=4u, EXUI_ENV_WEB=8u, EXUI_ENV_ALL=15u };
enum { EXUI_PERM_READ=1u, EXUI_PERM_CONFIGURE=2u, EXUI_PERM_OWNER=4u, EXUI_PERM_LOCAL=8u };
enum { EXUI_ROUTE_FOLDER=1u, EXUI_ROUTE_CONTEXT=2u, EXUI_ROUTE_SECTION=4u, EXUI_ROUTE_ALIAS=8u };

typedef struct { uint64_t epoch, revision; } exui_version;
typedef struct { exui_type type; int64_t number; char text[EXUI_MAX_TEXT+1u]; } exui_value;
typedef struct {
    int64_t minimum, maximum, step;
    const char *const *choices;
    uint16_t choice_count, max_bytes;
} exui_validation;
typedef struct {
    const char *label_en, *label_ru, *description_en, *description_ru;
    exui_control control;
    uint16_t icon;
    const char *unit;
} exui_presentation;
typedef struct {
    const char *id, *owner;
    exui_type type;
    exui_state_class state_class;
    exui_validation validation;
    uint32_t environments, required_capabilities, read_permissions, write_permissions;
    uint8_t requires_os, preconfigure;
    exui_presentation view;
} exui_feature;
typedef struct {
    const char *id, *parent, *context, *target, *feature_id;
    const char *label_en, *label_ru;
    uint16_t icon, flags;
    int16_t legacy_page;
    uint16_t renderer_view; /* Presentation binding, never a hardware opcode. */
} exui_route;
typedef struct {
    uint32_t environment, capabilities, permissions;
    uint64_t session_epoch;
    uint8_t os_running;
} exui_access;
typedef struct {
    exui_value value;
    exui_version expected;
    uint64_t origin, request_id;
} exui_change;
typedef exui_result (*exui_read_fn)(void *, const exui_feature *, exui_value *, exui_version *);
typedef exui_result (*exui_change_fn)(void *, const exui_feature *, const exui_change *, exui_version *);
typedef struct {
    const char *owner;
    void *context;
    exui_read_fn read;
    exui_change_fn change;
} exui_provider;
typedef struct {
    const char *id;
    const exui_feature *features;
    size_t feature_count;
    const exui_route *routes;
    size_t route_count;
    const char *const *dependencies;
    size_t dependency_count;
} exui_module;
typedef struct {
    uint32_t abi, generation;
    const exui_feature *features[EXUI_MAX_FEATURES];
    const exui_route *routes[EXUI_MAX_ROUTES];
    exui_provider providers[EXUI_MAX_PROVIDERS];
    const char *modules[EXUI_MAX_MODULES];
    uint16_t feature_count, route_count, provider_count, module_count;
} exui_registry;

void exui_registry_init(exui_registry *);
exui_result exui_register(exui_registry *, const exui_module *);
exui_result exui_bind(exui_registry *, const exui_provider *);
const exui_feature *exui_find_feature(const exui_registry *, const char *id);
const exui_route *exui_find_route(const exui_registry *, const char *id);
exui_result exui_validate(const exui_feature *, const exui_value *);
exui_result exui_available(const exui_feature *, const exui_access *, int writing);
exui_result exui_read(const exui_registry *, const char *, const exui_access *, exui_value *, exui_version *);
exui_result exui_change_value(const exui_registry *, const char *, const exui_access *, const exui_change *, exui_version *);
/* Stable registration order, five entries per page; modules do not mutate roots. */
size_t exui_children(const exui_registry *, const char *parent, size_t page,
                     const exui_route **out, size_t capacity, size_t *total);
const char *exui_result_text(exui_result);

typedef struct {
    uint16_t route_index, selected_child, focus_region;
    int32_t scroll_x, scroll_y;
} exui_view_state;
typedef struct {
    uint32_t abi;
    uint16_t current, view_count, history_count, history_position;
    exui_view_state views[EXUI_MAX_VIEWS];
    uint16_t history[EXUI_MAX_HISTORY];
    uint16_t remembered_exoboot, remembered_zephyr;
} exui_router;
typedef enum { EXUI_LAYOUT_FULL, EXUI_LAYOUT_COMPACT, EXUI_LAYOUT_DESKTOP } exui_layout_mode;
typedef struct { uint32_t x,y,width,height; } exui_rect;
typedef struct { exui_rect status, sections, hierarchy, detail; uint8_t sequential; } exui_layout;
void exui_router_init(exui_router *);
exui_result exui_open(exui_router *, const exui_registry *, const char *canonical_or_alias);
exui_result exui_back(exui_router *, const exui_registry *);
const exui_route *exui_current(const exui_router *, const exui_registry *);
const exui_route *exui_hierarchy(const exui_router *, const exui_registry *);
exui_view_state *exui_current_view(exui_router *);
unsigned exui_focus_step(unsigned count,unsigned current,exui_input_intent);
/* Navigation policy shared by keyboard/gamepad adapters. No activation side effect. */
exui_result exui_navigate(exui_router *, const exui_registry *, exui_input_intent);
exui_layout exui_arrange(exui_layout_mode, uint32_t width, uint32_t height);
/* Canonical routes, not pointers/indices, are serialized. Only transient UI state. */
exui_result exui_navigation_encode(const exui_router *, const exui_registry *, uint8_t *, size_t, size_t *);
exui_result exui_navigation_decode(exui_router *, const exui_registry *, const uint8_t *, size_t);

#ifdef __cplusplus
}
#endif
#endif
