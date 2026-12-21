/* SPDX-License-Identifier: GPL-2.0-only */
#include "theme.h"
#include <string.h>

static const char *const fields[EXUI_THEME_FIELD_COUNT]={
    "palette.base","palette.chrome","palette.surface","palette.border","palette.active","palette.accent","palette.text","palette.muted",
    "palette.disabled","palette.disabled_text","palette.deep","palette.raised","palette.accent_mid","palette.accent_dark",
    "resources.font","resources.icons","surface.opacity","metrics.text_scale","metrics.spacing","metrics.row_height","metrics.radius","metrics.focus_width",
    "animation.duration_ms","animation.reduced_motion","resources.wallpaper","graph.line","graph.fill","legacy.background","legacy.hue","appearance.dark"
};
const char *exui_theme_field_name(unsigned field){return field<EXUI_THEME_FIELD_COUNT?fields[field]:NULL;}
exui_result exui_theme_validate(unsigned field,uint32_t value) {
    if(field<14||field==EXUI_THEME_GRAPH_LINE||field==EXUI_THEME_GRAPH_FILL||field==EXUI_THEME_LEGACY_BG)
        return value<=0xffffffu?EXUI_OK:EXUI_INVALID;
    switch(field) {
    case EXUI_THEME_FONT:case EXUI_THEME_ICONS:case EXUI_THEME_WALLPAPER:
        return value==0?EXUI_OK:EXUI_UNSUPPORTED; /* No unverified resource loading. */
    case EXUI_THEME_OPACITY:return value<=255?EXUI_OK:EXUI_INVALID;
    case EXUI_THEME_TEXT_SCALE:return value>=50&&value<=200?EXUI_OK:EXUI_INVALID;
    case EXUI_THEME_SPACING:return value<=64?EXUI_OK:EXUI_INVALID;
    case EXUI_THEME_ROW_HEIGHT:return value>=24&&value<=128?EXUI_OK:EXUI_INVALID;
    case EXUI_THEME_RADIUS:return value<=24?EXUI_OK:EXUI_INVALID;
    case EXUI_THEME_FOCUS_WIDTH:return value>=1&&value<=8?EXUI_OK:EXUI_INVALID;
    case EXUI_THEME_ANIMATION_MS:return value<=1000?EXUI_OK:EXUI_INVALID;
    case EXUI_THEME_REDUCED_MOTION:case EXUI_THEME_DARK:return value<=1?EXUI_OK:EXUI_INVALID;
    case EXUI_THEME_LEGACY_HUE:return value<=359?EXUI_OK:EXUI_INVALID;
    default:return EXUI_INVALID;
    }
}
static exui_result validate_values(const exui_theme_values *v) {
    if(!v)return EXUI_INVALID;
    for(unsigned i=0;i<EXUI_THEME_FIELD_COUNT;++i){exui_result result=exui_theme_validate(i,v->value[i]);if(result!=EXUI_OK)return result;}
    return EXUI_OK;
}
void exui_theme_defaults(exui_theme_values *v) {
    static const uint32_t defaults[EXUI_THEME_FIELD_COUNT]={
        0x0a0e15,0x131a24,0x141d29,0x293749,0x153d50,0x65cfff,0xe4eaf2,0x9dafc3,
        0x30363d,0xa0a0a0,0x090c12,0x182330,0x49a9d5,0x387a9e,
        0,0,255,100,12,48,0,3,140,0,0,0x65cfff,0x153d50,0x101e30,205,1
    };
    if(v)memcpy(v->value,defaults,sizeof(defaults));
}
/* Exact integer conversion from the existing LVGL lv_color_hsv_to_rgb,
 * including the neutral preset. No renderer-specific color approximation. */
static uint32_t legacy_hsv(uint32_t hue,uint32_t saturation,uint32_t value) {
    uint32_t h=(hue*360u*512u-1u)/360u,s=saturation*255u/100u,v=value*255u/100u;
    uint32_t p=(256u*v-s*v)/256u,region=h/(60u*512u);uint8_t red,green,blue;
    if(!saturation)return (v<<16)|(v<<8)|v;
    if(region&1u) {
        uint32_t q=(256u*60u*512u*v-h*s*v+60u*512u*s*v*region)/(256u*60u*512u);
        switch(region){case 1:red=(uint8_t)q;green=(uint8_t)v;blue=(uint8_t)p;break;
            case 3:red=(uint8_t)p;green=(uint8_t)q;blue=(uint8_t)v;break;
            default:red=(uint8_t)v;green=(uint8_t)p;blue=(uint8_t)q;break;}
    } else {
        uint32_t t=(256u*60u*512u*v+h*s*v-60u*512u*s*v*(region+1u))/(256u*60u*512u);
        switch(region){case 0:red=(uint8_t)v;green=(uint8_t)t;blue=(uint8_t)p;break;
            case 2:red=(uint8_t)p;green=(uint8_t)v;blue=(uint8_t)t;break;
            default:red=(uint8_t)t;green=(uint8_t)p;blue=(uint8_t)v;break;}
    }
    return ((uint32_t)red<<16)|((uint32_t)green<<8)|blue;
}
static uint32_t blend(uint32_t a,uint32_t b,unsigned n,unsigned d) {
    uint32_t result=0;for(unsigned shift=0;shift<=16;shift+=8) {
        uint32_t av=(a>>shift)&255u,bv=(b>>shift)&255u;
        result|=((av*(d-n)+bv*n+d/2u)/d)<<shift;
    }return result;
}
exui_result exui_theme_from_legacy(exui_theme_values *v,uint32_t background,uint32_t hue) {
    if(!v||background>0xffffffu||hue>359)return EXUI_INVALID;
    exui_theme_defaults(v);v->value[EXUI_THEME_LEGACY_BG]=background;v->value[EXUI_THEME_LEGACY_HUE]=hue;
    if(background==0||background==0x2d2d2d||(background==0x101e30&&hue==205))return EXUI_OK;
    uint32_t accent=hue?legacy_hsv(hue,100,100):legacy_hsv(53,8,90);v->value[EXUI_THEME_BASE]=background;
    v->value[EXUI_THEME_CHROME]=blend(background,0xffffff,5,100);
    v->value[EXUI_THEME_SURFACE]=blend(background,0xffffff,7,100);
    v->value[EXUI_THEME_BORDER]=blend(background,0xffffff,20,100);
    v->value[EXUI_THEME_ACTIVE]=blend(background,accent,22,100);
    v->value[EXUI_THEME_ACCENT]=accent;v->value[EXUI_THEME_ACCENT_MID]=hue?legacy_hsv(hue,100,72):legacy_hsv(53,8,65);
    v->value[EXUI_THEME_ACCENT_DARK]=hue?legacy_hsv(hue,100,64):legacy_hsv(53,8,58);
    v->value[EXUI_THEME_DEEP]=blend(background,0,20,100);v->value[EXUI_THEME_RAISED]=blend(background,0xffffff,10,100);
    unsigned luminance=(((background>>16)&255u)*299u+((background>>8)&255u)*587u+(background&255u)*114u)/1000u;
    v->value[EXUI_THEME_DARK]=luminance<145u;
    v->value[EXUI_THEME_TEXT]=luminance<145u?0xe4eaf2:0x152235;
    v->value[EXUI_THEME_MUTED]=luminance<145u?0x9dafc3:0x536476;
    v->value[EXUI_THEME_GRAPH_LINE]=accent;v->value[EXUI_THEME_GRAPH_FILL]=v->value[EXUI_THEME_ACTIVE];
    return EXUI_OK;
}
exui_result exui_theme_owner_init(exui_theme_owner *o,uint64_t epoch,const exui_theme_values *values,
    uint64_t supported,exui_theme_persist_fn persist,void *context) {
    if(!o||!epoch||!supported||(supported&~EXUI_THEME_ALL)||validate_values(values)!=EXUI_OK)return EXUI_INVALID;
    memset(o,0,sizeof(*o));o->abi=EXUI_ABI;o->live.version=(exui_version){epoch,1};
    o->live.saved_revision=1;o->live.supported_fields=supported;o->live.values=*values;o->saved=*values;
    o->persist=persist;o->persist_context=context;return EXUI_OK;
}
static int same_request(const exui_theme_request *a,const exui_theme_request *b) {
    if(a->operation!=b->operation||a->expected.epoch!=b->expected.epoch||a->expected.revision!=b->expected.revision||
       a->origin!=b->origin||a->request_id!=b->request_id||a->transaction!=b->transaction||a->changed!=b->changed)return 0;
    for(unsigned i=0;i<EXUI_THEME_FIELD_COUNT;++i)if((a->changed&(UINT64_C(1)<<i))&&a->values.value[i]!=b->values.value[i])return 0;
    return 1;
}
static uint64_t differences(const exui_theme_values *a,const exui_theme_values *b) {
    uint64_t bits=0;for(unsigned i=0;i<EXUI_THEME_FIELD_COUNT;++i)if(a->value[i]!=b->value[i])bits|=UINT64_C(1)<<i;return bits;
}
exui_result exui_theme_apply(exui_theme_owner *o,const exui_theme_request *q,exui_theme_event *event) {
    exui_theme_values next;uint64_t changed;int save;
    if(!o||o->abi!=EXUI_ABI||!q||!event||!q->origin||!q->request_id||!q->transaction||
       q->operation<EXUI_THEME_PREVIEW||q->operation>EXUI_THEME_RESTORE||(q->changed&~EXUI_THEME_ALL))return EXUI_INVALID;
    memset(event,0,sizeof(*event));
    if(q->expected.epoch!=o->live.version.epoch)return EXUI_STALE_SESSION;
    /* Identical retransmission returns the original committed response, but
     * reusing an ID for different bytes is never another mutation. */
    for(unsigned i=0;i<o->dedup_count;++i)if(o->dedup[i].request.origin==q->origin&&o->dedup[i].request.request_id==q->request_id) {
        if(!same_request(&o->dedup[i].request,q))return EXUI_CONFLICT;
        *event=o->dedup[i].response;return EXUI_OK;
    }
    if(q->expected.revision!=o->live.version.revision)return EXUI_CONFLICT;
    if(o->live.version.revision==UINT64_MAX)return EXUI_CAPACITY;
    if(o->live.editing_origin&&(o->live.editing_origin!=q->origin||o->live.transaction!=q->transaction))return EXUI_BUSY;
    if((q->changed&~o->live.supported_fields)!=0)return EXUI_UNSUPPORTED;
    if(q->operation!=EXUI_THEME_PREVIEW&&q->changed)return EXUI_INVALID;
    if((q->operation==EXUI_THEME_SAVE||q->operation==EXUI_THEME_CANCEL)&&
       (!o->live.editing_origin||o->live.transaction!=q->transaction))return EXUI_CONFLICT;
    if(q->operation==EXUI_THEME_RESTORE&&(!o->has_previous||o->live.editing_origin))return o->live.editing_origin?EXUI_BUSY:EXUI_UNAVAILABLE;
    next=o->live.values;
    if(q->operation==EXUI_THEME_PREVIEW) {
        if(!q->changed)return EXUI_INVALID;
        for(unsigned i=0;i<EXUI_THEME_FIELD_COUNT;++i)if(q->changed&(UINT64_C(1)<<i)) {
            exui_result valid=exui_theme_validate(i,q->values.value[i]);if(valid!=EXUI_OK)return valid;
            next.value[i]=q->values.value[i];
        }
    } else if(q->operation==EXUI_THEME_CANCEL)next=o->saved;
    else if(q->operation==EXUI_THEME_RESTORE)next=o->previous;
    changed=differences(&o->live.values,&next);
    save=q->operation==EXUI_THEME_SAVE||q->operation==EXUI_THEME_RESTORE;
    if(save) {
        if(!o->persist)return EXUI_READ_ONLY;
        exui_result result=o->persist(o->persist_context,&next,o->live.version.revision+1u);
        if(result!=EXUI_OK)return result; /* Persist before publishing success. */
        o->previous=o->saved;o->has_previous=1;o->saved=next;
    }
    ++o->live.version.revision;o->live.values=next;
    if(save)o->live.saved_revision=o->live.version.revision;
    if(q->operation==EXUI_THEME_PREVIEW){o->live.editing_origin=q->origin;o->live.transaction=q->transaction;
        o->lease_deadline_ms=o->clock_ms>UINT64_MAX-EXUI_THEME_LEASE_MS?UINT64_MAX:o->clock_ms+EXUI_THEME_LEASE_MS;}
    else{o->live.editing_origin=0;o->live.transaction=0;o->lease_deadline_ms=0;}
    event->version=o->live.version;event->origin=q->origin;event->request_id=q->request_id;
    event->transaction=q->transaction;event->changed=changed;event->saved_revision=o->live.saved_revision;
    event->operation=q->operation;event->values=next;
    unsigned slot=(o->event_first+o->event_count)%EXUI_THEME_EVENTS;
    if(o->event_count==EXUI_THEME_EVENTS){slot=o->event_first;o->event_first=(o->event_first+1u)%EXUI_THEME_EVENTS;}
    else ++o->event_count;
    o->events[slot]=*event;
    o->dedup[o->dedup_next].request=*q;o->dedup[o->dedup_next].response=*event;
    o->dedup_next=(o->dedup_next+1u)%EXUI_THEME_DEDUP;if(o->dedup_count<EXUI_THEME_DEDUP)++o->dedup_count;
    return EXUI_OK;
}
exui_result exui_theme_abort(exui_theme_owner *o,uint64_t origin,exui_theme_event *event) {
    if(!o||o->abi!=EXUI_ABI||!event||!origin)return EXUI_INVALID;
    memset(event,0,sizeof(*event));
    if(!o->live.editing_origin)return EXUI_OK;
    if(o->live.editing_origin!=origin)return EXUI_PERMISSION;
    if(o->live.version.revision==UINT64_MAX)return EXUI_CAPACITY;
    event->origin=origin;event->request_id=o->live.version.revision+1u;event->transaction=o->live.transaction;
    event->changed=differences(&o->live.values,&o->saved);event->values=o->saved;event->operation=EXUI_THEME_CANCEL;
    ++o->live.version.revision;o->live.values=o->saved;o->live.editing_origin=o->live.transaction=0;o->lease_deadline_ms=0;
    event->version=o->live.version;event->saved_revision=o->live.saved_revision;
    unsigned slot=(o->event_first+o->event_count)%EXUI_THEME_EVENTS;
    if(o->event_count==EXUI_THEME_EVENTS){slot=o->event_first;o->event_first=(o->event_first+1u)%EXUI_THEME_EVENTS;}
    else ++o->event_count;
    o->events[slot]=*event;return EXUI_OK;
}
exui_result exui_theme_tick(exui_theme_owner *o,uint64_t now,exui_theme_event *cancelled) {
    if(!o||o->abi!=EXUI_ABI||!cancelled||now<o->clock_ms)return EXUI_INVALID;
    memset(cancelled,0,sizeof(*cancelled));o->clock_ms=now;
    if(o->live.editing_origin&&o->lease_deadline_ms&&now>=o->lease_deadline_ms)
        return exui_theme_abort(o,o->live.editing_origin,cancelled);
    return EXUI_OK;
}
exui_result exui_theme_touch(exui_theme_owner *o,uint64_t origin,uint64_t transaction) {
    if(!o||o->abi!=EXUI_ABI||!origin||!transaction)return EXUI_INVALID;
    if(!o->live.editing_origin||o->live.transaction!=transaction)return EXUI_CONFLICT;
    if(o->live.editing_origin!=origin)return EXUI_PERMISSION;
    o->lease_deadline_ms=o->clock_ms>UINT64_MAX-EXUI_THEME_LEASE_MS?UINT64_MAX:o->clock_ms+EXUI_THEME_LEASE_MS;
    return EXUI_OK;
}
exui_result exui_theme_events(const exui_theme_owner *o,exui_version after,exui_theme_event *out,size_t capacity,size_t *written) {
    if(written)*written=0;
    if(!o||o->abi!=EXUI_ABI||!written||(!out&&capacity)||!after.revision)return EXUI_INVALID;
    if(after.epoch!=o->live.version.epoch)return EXUI_STALE_SESSION;
    if(after.revision>o->live.version.revision)return EXUI_CONFLICT;
    if(after.revision==o->live.version.revision)return EXUI_OK;
    if(!o->event_count||o->events[o->event_first].version.revision-1u>after.revision)return EXUI_RESYNC;
    for(unsigned i=0;i<o->event_count&&*written<capacity;++i) {
        const exui_theme_event *e=&o->events[(o->event_first+i)%EXUI_THEME_EVENTS];
        if(e->version.revision>after.revision)out[(*written)++]=*e;
    }
    return capacity?EXUI_OK:EXUI_CAPACITY;
}
void exui_theme_disconnect(exui_theme_replica *r){if(r)memset(r,0,sizeof(*r));}
exui_result exui_theme_accept_snapshot(exui_theme_replica *r,uint64_t session,const exui_theme_snapshot *s) {
    if(!r||!session||!s||!s->version.epoch||!s->version.revision||!s->saved_revision||s->saved_revision>s->version.revision||
       !s->supported_fields||(s->supported_fields&~EXUI_THEME_ALL)||validate_values(&s->values)!=EXUI_OK||
       ((s->editing_origin==0)!=(s->transaction==0)))return EXUI_INVALID;
    if(r->connected&&r->session==session&&r->observed.version.epoch==s->version.epoch) {
        const exui_theme_snapshot *previous=&r->observed;
        if(s->version.revision<previous->version.revision)return EXUI_CONFLICT;
        if(s->version.revision==previous->version.revision&&
           (s->saved_revision!=previous->saved_revision||s->supported_fields!=previous->supported_fields||
            s->editing_origin!=previous->editing_origin||s->transaction!=previous->transaction||
            differences(&s->values,&previous->values)))return EXUI_CONFLICT;
    }
    r->connected=r->synchronized=1;r->session=session;r->observed=*s;return EXUI_OK;
}
exui_result exui_theme_accept_event(exui_theme_replica *r,uint64_t session,const exui_theme_event *e) {
    if(!r||!e||!r->connected||!r->synchronized||!session||session!=r->session||e->version.epoch!=r->observed.version.epoch)return EXUI_STALE_SESSION;
    if(e->version.revision<=r->observed.version.revision)return EXUI_CONFLICT;
    if(e->version.revision!=r->observed.version.revision+1u){r->synchronized=0;return EXUI_RESYNC;}
    if((e->changed&~r->observed.supported_fields)||!e->origin||!e->request_id||!e->transaction||!e->saved_revision||
       e->saved_revision<r->observed.saved_revision||e->saved_revision>e->version.revision||
       e->operation<EXUI_THEME_PREVIEW||e->operation>EXUI_THEME_RESTORE)return EXUI_INVALID;
    /* Mirror only transitions emitted by apply/abort. A syntactically valid
     * delta cannot steal another editor or invent a persisted revision. */
    if(r->observed.editing_origin&&
       (e->origin!=r->observed.editing_origin||e->transaction!=r->observed.transaction))return EXUI_INVALID;
    if(e->operation==EXUI_THEME_SAVE||e->operation==EXUI_THEME_CANCEL) {
        if(!r->observed.editing_origin)return EXUI_INVALID;
    }else if(e->operation==EXUI_THEME_RESTORE&&r->observed.editing_origin)return EXUI_INVALID;
    if(e->operation==EXUI_THEME_SAVE||e->operation==EXUI_THEME_RESTORE) {
        if(e->saved_revision!=e->version.revision)return EXUI_INVALID;
    }else if(e->saved_revision!=r->observed.saved_revision)return EXUI_INVALID;
    if(e->operation==EXUI_THEME_SAVE&&e->changed)return EXUI_INVALID;
    exui_theme_values next=r->observed.values;
    for(unsigned i=0;i<EXUI_THEME_FIELD_COUNT;++i)if(e->changed&(UINT64_C(1)<<i)) {
        exui_result result=exui_theme_validate(i,e->values.value[i]);if(result!=EXUI_OK)return result;next.value[i]=e->values.value[i];
    }
    if(differences(&r->observed.values,&next)!=e->changed)return EXUI_INVALID;
    r->observed.values=next;r->observed.version=e->version;r->observed.saved_revision=e->saved_revision;
    r->observed.editing_origin=e->operation==EXUI_THEME_PREVIEW?e->origin:0;
    r->observed.transaction=e->operation==EXUI_THEME_PREVIEW?e->transaction:0;
    return EXUI_OK;
}
static void put32(uint8_t *p,uint32_t v){for(unsigned i=0;i<4;++i)p[i]=(uint8_t)(v>>(8*i));}
static uint32_t get32(const uint8_t *p){return (uint32_t)p[0]|((uint32_t)p[1]<<8)|((uint32_t)p[2]<<16)|((uint32_t)p[3]<<24);}
static uint32_t checksum(const uint8_t *p,size_t n) {
    uint32_t c=0xffffffffu;for(size_t i=0;i<n;++i){c^=p[i];for(unsigned b=0;b<8;++b)c=(c>>1)^((0u-(c&1u))&0xedb88320u);}return ~c;
}
exui_result exui_theme_encode(const exui_theme_values *values,uint8_t *out,size_t capacity,size_t *written) {
    if(written)*written=0;if(!written||!out||validate_values(values)!=EXUI_OK)return EXUI_INVALID;
    if(capacity<EXUI_THEME_FILE_BYTES)return EXUI_CAPACITY;
    memcpy(out,"EXTH",4);put32(out+4,EXUI_THEME_SCHEMA);put32(out+8,EXUI_THEME_FIELD_COUNT);
    for(unsigned i=0;i<EXUI_THEME_FIELD_COUNT;++i)put32(out+12+4u*i,values->value[i]);
    put32(out+12+4u*EXUI_THEME_FIELD_COUNT,checksum(out,12+4u*EXUI_THEME_FIELD_COUNT));
    *written=EXUI_THEME_FILE_BYTES;return EXUI_OK;
}
exui_result exui_theme_decode(exui_theme_values *values,const uint8_t *data,size_t length) {
    exui_theme_values v;
    if(!values||!data||length!=EXUI_THEME_FILE_BYTES||memcmp(data,"EXTH",4)||get32(data+4)!=EXUI_THEME_SCHEMA||
       get32(data+8)!=EXUI_THEME_FIELD_COUNT||get32(data+length-4)!=checksum(data,length-4))return EXUI_INVALID;
    for(unsigned i=0;i<EXUI_THEME_FIELD_COUNT;++i)v.value[i]=get32(data+12+4u*i);
    exui_result result=validate_values(&v);if(result!=EXUI_OK)return result;
    *values=v;return EXUI_OK;
}
