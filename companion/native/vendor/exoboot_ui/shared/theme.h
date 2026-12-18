/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef EXUI_THEME_H
#define EXUI_THEME_H
#include "core.h"
#ifdef __cplusplus
extern "C" {
#endif
#define EXUI_THEME_SCHEMA 1u
#define EXUI_THEME_EVENTS 32u
#define EXUI_THEME_DEDUP 8u
#define EXUI_THEME_LEASE_MS 30000u
typedef enum {
    EXUI_THEME_BASE, EXUI_THEME_CHROME, EXUI_THEME_SURFACE, EXUI_THEME_BORDER,
    EXUI_THEME_ACTIVE, EXUI_THEME_ACCENT, EXUI_THEME_TEXT, EXUI_THEME_MUTED,
    EXUI_THEME_DISABLED, EXUI_THEME_DISABLED_TEXT, EXUI_THEME_DEEP, EXUI_THEME_RAISED,
    EXUI_THEME_ACCENT_MID, EXUI_THEME_ACCENT_DARK, EXUI_THEME_FONT, EXUI_THEME_ICONS,
    EXUI_THEME_OPACITY, EXUI_THEME_TEXT_SCALE, EXUI_THEME_SPACING, EXUI_THEME_ROW_HEIGHT,
    EXUI_THEME_RADIUS, EXUI_THEME_FOCUS_WIDTH, EXUI_THEME_ANIMATION_MS, EXUI_THEME_REDUCED_MOTION,
    EXUI_THEME_WALLPAPER, EXUI_THEME_GRAPH_LINE, EXUI_THEME_GRAPH_FILL,
    EXUI_THEME_LEGACY_BG, EXUI_THEME_LEGACY_HUE, EXUI_THEME_DARK, EXUI_THEME_FIELD_COUNT
} exui_theme_field;
#define EXUI_THEME_ALL ((UINT64_C(1)<<EXUI_THEME_FIELD_COUNT)-1u)
#define EXUI_THEME_COLORS ((UINT64_C(1)<<14)-1u)
typedef struct { uint32_t value[EXUI_THEME_FIELD_COUNT]; } exui_theme_values;
typedef struct {
    exui_version version;
    uint64_t saved_revision, supported_fields;
    uint64_t editing_origin, transaction;
    exui_theme_values values;
} exui_theme_snapshot;
typedef enum { EXUI_THEME_PREVIEW=1, EXUI_THEME_SAVE, EXUI_THEME_CANCEL, EXUI_THEME_RESTORE } exui_theme_operation;
typedef struct {
    exui_theme_operation operation;
    exui_version expected;
    uint64_t origin, request_id, transaction, changed;
    exui_theme_values values;
} exui_theme_request;
typedef struct {
    exui_version version;
    uint64_t origin, request_id, transaction, changed, saved_revision;
    exui_theme_operation operation;
    exui_theme_values values; /* Only bits in changed are meaningful on the wire. */
} exui_theme_event;
typedef exui_result (*exui_theme_persist_fn)(void *,const exui_theme_values *,uint64_t revision);
typedef struct {
    uint32_t abi;
    exui_theme_snapshot live;
    exui_theme_values saved, previous;
    uint8_t has_previous;
    exui_theme_event events[EXUI_THEME_EVENTS];
    uint16_t event_first,event_count;
    struct { exui_theme_request request; exui_theme_event response; } dedup[EXUI_THEME_DEDUP];
    uint16_t dedup_next,dedup_count;
    uint64_t clock_ms, lease_deadline_ms;
    exui_theme_persist_fn persist;
    void *persist_context;
} exui_theme_owner;
typedef struct {
    uint8_t connected, synchronized;
    uint64_t session;
    exui_theme_snapshot observed;
} exui_theme_replica;

const char *exui_theme_field_name(unsigned);
exui_result exui_theme_validate(unsigned,uint32_t);
void exui_theme_defaults(exui_theme_values *);
/* Uses the original Nyx hue presets / legacy background; custom per-role
 * values can subsequently override the derived palette in a single patch. */
exui_result exui_theme_from_legacy(exui_theme_values *,uint32_t background,uint32_t hue);
exui_result exui_theme_owner_init(exui_theme_owner *,uint64_t epoch,const exui_theme_values *,
    uint64_t supported_fields,exui_theme_persist_fn,void *);
exui_result exui_theme_apply(exui_theme_owner *,const exui_theme_request *,exui_theme_event *);
/* Owner calls tick with a monotonic extended clock. A lost editor lease
 * cancels its preview; saved configuration is never changed by expiration. */
exui_result exui_theme_tick(exui_theme_owner *,uint64_t now_ms,exui_theme_event *cancelled);
exui_result exui_theme_abort(exui_theme_owner *,uint64_t origin,exui_theme_event *cancelled);
exui_result exui_theme_touch(exui_theme_owner *,uint64_t origin,uint64_t transaction);
/* No blocking waits. Consumers drain deltas; overflow requires one snapshot. */
exui_result exui_theme_events(const exui_theme_owner *,exui_version after,
    exui_theme_event *,size_t capacity,size_t *written);
void exui_theme_disconnect(exui_theme_replica *);
exui_result exui_theme_accept_snapshot(exui_theme_replica *,uint64_t session,const exui_theme_snapshot *);
exui_result exui_theme_accept_event(exui_theme_replica *,uint64_t session,const exui_theme_event *);
/* Durable schema contains configuration only: no session, preview, provider
 * readiness, live hardware, or UI pointers. Exact length and CRC are checked. */
#define EXUI_THEME_FILE_BYTES (16u+4u*EXUI_THEME_FIELD_COUNT)
exui_result exui_theme_encode(const exui_theme_values *,uint8_t *,size_t,size_t *);
exui_result exui_theme_decode(exui_theme_values *,const uint8_t *,size_t);
#ifdef __cplusplus
}
#endif
#endif
