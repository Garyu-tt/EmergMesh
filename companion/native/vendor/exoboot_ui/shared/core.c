/* SPDX-License-Identifier: GPL-2.0-only */
#include "core.h"
#include <limits.h>
#include <string.h>

static size_t bounded(const char *s, size_t maximum) {
    size_t n=0; if(!s)return maximum+1u;
    while(n<=maximum && s[n])++n;
    return n;
}
static int valid_id(const char *s) {
    size_t n=bounded(s,EXUI_MAX_ID); if(!n||n>EXUI_MAX_ID)return 0;
    for(size_t i=0;i<n;++i) {
        unsigned char c=(unsigned char)s[i];
        if(!((c>='a'&&c<='z')||(c>='0'&&c<='9')||c=='.'||c=='/'||c=='_'||c=='-'))return 0;
        if(c=='/'&&(i==0||i+1==n||s[i-1]=='/'))return 0;
    }
    return 1;
}
static int registry_valid(const exui_registry *r) {
    return r&&r->abi==EXUI_ABI&&r->feature_count<=EXUI_MAX_FEATURES&&
        r->route_count<=EXUI_MAX_ROUTES&&r->provider_count<=EXUI_MAX_PROVIDERS&&r->module_count<=EXUI_MAX_MODULES;
}
void exui_registry_init(exui_registry *r) { if(r){memset(r,0,sizeof(*r));r->abi=EXUI_ABI;r->generation=1;} }
const exui_feature *exui_find_feature(const exui_registry *r,const char *id) {
    if(!registry_valid(r)||!valid_id(id))return NULL;
    for(unsigned i=0;i<r->feature_count;++i)if(!strcmp(r->features[i]->id,id))return r->features[i];
    return NULL;
}
const exui_route *exui_find_route(const exui_registry *r,const char *id) {
    if(!registry_valid(r)||!valid_id(id))return NULL;
    for(unsigned i=0;i<r->route_count;++i)if(!strcmp(r->routes[i]->id,id))return r->routes[i];
    return NULL;
}
static const exui_provider *provider(const exui_registry *r,const char *owner) {
    for(unsigned i=0;i<r->provider_count;++i)if(!strcmp(r->providers[i].owner,owner))return &r->providers[i];
    return NULL;
}
static int module_exists(const exui_registry *r,const char *id) {
    for(unsigned i=0;i<r->module_count;++i)if(!strcmp(r->modules[i],id))return 1;
    return 0;
}
static int valid_feature(const exui_feature *f) {
    if(!valid_id(f->id)||!valid_id(f->owner)||(unsigned)f->type>EXUI_ACTION||(unsigned)f->state_class>EXUI_VIEW_STATE||
       !f->environments||(f->environments&~EXUI_ENV_ALL)||!f->view.label_en||!f->view.label_ru||
       !f->view.description_en||!f->view.description_ru||(unsigned)f->view.control>EXUI_GRAPH)return 0;
    if(f->type==EXUI_INT&&(f->validation.minimum>f->validation.maximum||f->validation.step<0))return 0;
    if(f->type==EXUI_TEXT&&f->validation.max_bytes>EXUI_MAX_TEXT)return 0;
    if(f->type==EXUI_ENUM&&(!f->validation.choices||!f->validation.choice_count))return 0;
    if(f->type==EXUI_ENUM)for(unsigned i=0;i<f->validation.choice_count;++i)
        if(!f->validation.choices[i]||!*f->validation.choices[i])return 0;
    return 1;
}
static const exui_route *combined_route(const exui_registry *r,const exui_module *m,const char *id) {
    const exui_route *existing=exui_find_route(r,id);if(existing)return existing;
    if(!id)return NULL;
    for(size_t i=0;i<m->route_count;++i)if(m->routes[i].id&&!strcmp(m->routes[i].id,id))return &m->routes[i];
    return NULL;
}
exui_result exui_register(exui_registry *r,const exui_module *m) {
    if(!registry_valid(r)||!m||!valid_id(m->id)||(m->feature_count&&!m->features)||
       (m->route_count&&!m->routes)||(m->dependency_count&&!m->dependencies)||m->dependency_count>EXUI_MAX_MODULES)return EXUI_INVALID;
    if(module_exists(r,m->id))return EXUI_DUPLICATE;
    if(r->module_count==EXUI_MAX_MODULES||m->feature_count>EXUI_MAX_FEATURES-r->feature_count||
       m->route_count>EXUI_MAX_ROUTES-r->route_count||r->generation==UINT32_MAX)return EXUI_CAPACITY;
    for(size_t i=0;i<m->dependency_count;++i)
        if(!valid_id(m->dependencies[i])||!module_exists(r,m->dependencies[i]))return EXUI_UNAVAILABLE;
    for(size_t i=0;i<m->feature_count;++i) {
        if(!valid_feature(&m->features[i]))return EXUI_INVALID;
        if(exui_find_feature(r,m->features[i].id))return EXUI_DUPLICATE;
        for(size_t j=0;j<i;++j)if(!strcmp(m->features[i].id,m->features[j].id))return EXUI_DUPLICATE;
    }
    for(size_t i=0;i<m->route_count;++i) {
        const exui_route *v=&m->routes[i];
        if(!valid_id(v->id)||!valid_id(v->context)||!v->label_en||!v->label_ru||
           (v->flags&~(EXUI_ROUTE_FOLDER|EXUI_ROUTE_CONTEXT|EXUI_ROUTE_SECTION|EXUI_ROUTE_ALIAS))||
           (v->parent&&*v->parent&&!valid_id(v->parent))||
           (v->feature_id&&*v->feature_id&&!valid_id(v->feature_id))||
           ((v->flags&EXUI_ROUTE_ALIAS)&&(!valid_id(v->target)||!strcmp(v->id,v->target))))return EXUI_INVALID;
        if(exui_find_route(r,v->id))return EXUI_DUPLICATE;
        for(size_t j=0;j<i;++j)if(!strcmp(v->id,m->routes[j].id))return EXUI_DUPLICATE;
    }
    for(size_t i=0;i<m->route_count;++i) {
        const exui_route *v=&m->routes[i];
        const exui_route *context=combined_route(r,m,v->context);
        if(!context)return EXUI_NOT_FOUND;
        if(!(context->flags&EXUI_ROUTE_CONTEXT)||(context->flags&EXUI_ROUTE_ALIAS)||
           (context->parent&&*context->parent)||strcmp(context->id,context->context))return EXUI_INVALID;
        if((v->flags&EXUI_ROUTE_CONTEXT)&&(v!=context||(v->parent&&*v->parent)||
           (v->flags&(EXUI_ROUTE_SECTION|EXUI_ROUTE_ALIAS))))return EXUI_INVALID;
        if(v->parent&&*v->parent) {
            const exui_route *parent=combined_route(r,m,v->parent);if(!parent)return EXUI_NOT_FOUND;
            if((parent->flags&EXUI_ROUTE_ALIAS)||strcmp(parent->context,v->context))return EXUI_INVALID;
            if((v->flags&EXUI_ROUTE_SECTION)&&parent!=context)return EXUI_INVALID;
            if(parent->flags&EXUI_ROUTE_CONTEXT) {
                if(!(v->flags&EXUI_ROUTE_SECTION))return EXUI_INVALID;
                unsigned count=0;
                for(unsigned j=0;j<r->route_count;++j)if(r->routes[j]->parent&&!strcmp(r->routes[j]->parent,parent->id))++count;
                for(size_t j=0;j<m->route_count;++j)if(m->routes[j].parent&&!strcmp(m->routes[j].parent,parent->id))++count;
                if(count>EXUI_VISIBLE_ITEMS)return EXUI_CAPACITY;
            }
            const exui_route *ancestor=parent;
            for(size_t guard=0;ancestor&&guard<=r->route_count+m->route_count;++guard) {
                if(!strcmp(ancestor->id,v->id))return EXUI_INVALID;
                ancestor=combined_route(r,m,ancestor->parent);
                if(ancestor&&guard==r->route_count+m->route_count)return EXUI_INVALID;
            }
        }else if(!(v->flags&EXUI_ROUTE_CONTEXT))return EXUI_INVALID;
        /* Aliases may name forward routes in the same atomic module, but the
         * complete chain must resolve before any descriptor is admitted. */
        const exui_route *target=v;
        for(size_t hops=0;target->flags&EXUI_ROUTE_ALIAS;++hops) {
            if(hops>=r->route_count+m->route_count)return EXUI_INVALID;
            target=combined_route(r,m,target->target);
            if(!target)return EXUI_NOT_FOUND;
        }
    }
    /* Atomic admission: no partial registration on malformed modules. */
    for(size_t i=0;i<m->feature_count;++i)r->features[r->feature_count++]=&m->features[i];
    for(size_t i=0;i<m->route_count;++i)r->routes[r->route_count++]=&m->routes[i];
    r->modules[r->module_count++]=m->id;++r->generation;
    return EXUI_OK;
}
exui_result exui_bind(exui_registry *r,const exui_provider *p) {
    if(!registry_valid(r)||!p||!valid_id(p->owner)||!p->read)return EXUI_INVALID;
    if(provider(r,p->owner))return EXUI_DUPLICATE;
    if(r->provider_count==EXUI_MAX_PROVIDERS)return EXUI_CAPACITY;
    r->providers[r->provider_count++]=*p;return EXUI_OK;
}
exui_result exui_validate(const exui_feature *f,const exui_value *v) {
    if(!f||!v||f->type!=v->type)return EXUI_INVALID;
    switch(v->type) {
    case EXUI_BOOL:return v->number==0||v->number==1?EXUI_OK:EXUI_INVALID;
    case EXUI_RGB:return v->number>=0&&v->number<=0xffffff?EXUI_OK:EXUI_INVALID;
    case EXUI_INT:
        if(v->number<f->validation.minimum||v->number>f->validation.maximum)return EXUI_INVALID;
        if(f->validation.step>1&&((uint64_t)v->number-(uint64_t)f->validation.minimum)%(uint64_t)f->validation.step)return EXUI_INVALID;
        return EXUI_OK;
    case EXUI_ENUM:return v->number>=0&&(uint64_t)v->number<f->validation.choice_count?EXUI_OK:EXUI_INVALID;
    case EXUI_TEXT:return bounded(v->text,f->validation.max_bytes)<=f->validation.max_bytes?EXUI_OK:EXUI_INVALID;
    case EXUI_ACTION:return v->number==0&&v->text[0]==0?EXUI_OK:EXUI_INVALID;
    default:return EXUI_INVALID;
    }
}
exui_result exui_available(const exui_feature *f,const exui_access *a,int writing) {
    uint32_t required;
    if(!f||!a||!a->environment||(a->environment&(a->environment-1u))||
       (a->environment&~EXUI_ENV_ALL))return EXUI_INVALID;
    if(!(f->environments&a->environment))return EXUI_UNAVAILABLE;
    if(f->requires_os&&!a->os_running&&!f->preconfigure)return EXUI_OS_REQUIRED;
    if((a->capabilities&f->required_capabilities)!=f->required_capabilities)return EXUI_UNAVAILABLE;
    required=writing?f->write_permissions:f->read_permissions;
    if(writing&&!required)return EXUI_READ_ONLY;
    if((a->permissions&required)!=required)return EXUI_PERMISSION;
    return EXUI_OK;
}
exui_result exui_read(const exui_registry *r,const char *id,const exui_access *a,exui_value *v,exui_version *version) {
    const exui_feature *f=exui_find_feature(r,id);const exui_provider *p;exui_result result;
    if(!v||!version||!a)return EXUI_INVALID;
    memset(v,0,sizeof(*v));memset(version,0,sizeof(*version));
    if(!f)return EXUI_NOT_FOUND;
    result=exui_available(f,a,0);if(result!=EXUI_OK)return result;
    p=provider(r,f->owner);if(!p)return EXUI_UNAVAILABLE;
    result=p->read(p->context,f,v,version);
    if(result!=EXUI_OK){memset(v,0,sizeof(*v));memset(version,0,sizeof(*version));return result;}
    if(!version->epoch||!version->revision||exui_validate(f,v)!=EXUI_OK){memset(v,0,sizeof(*v));memset(version,0,sizeof(*version));return EXUI_INVALID;}
    return EXUI_OK;
}
exui_result exui_change_value(const exui_registry *r,const char *id,const exui_access *a,const exui_change *change,exui_version *version) {
    const exui_feature *f=exui_find_feature(r,id);const exui_provider *p;exui_result result;
    if(!a||!change||!version||!change->origin||!change->request_id||
       !change->expected.epoch||!change->expected.revision)return EXUI_INVALID;
    memset(version,0,sizeof(*version));
    if(!f)return EXUI_NOT_FOUND;
    result=exui_available(f,a,1);if(result!=EXUI_OK)return result;
    result=exui_validate(f,&change->value);if(result!=EXUI_OK)return result;
    p=provider(r,f->owner);if(!p)return EXUI_UNAVAILABLE;
    if(!p->change)return EXUI_READ_ONLY;
    /* The owner performs the compare-and-swap under its serialization. Never
     * attempt read-modify-write here, retry a write, or persist a replica. */
    result=p->change(p->context,f,change,version);
    if(result!=EXUI_OK){memset(version,0,sizeof(*version));return result;}
    if(!version->epoch||!version->revision){memset(version,0,sizeof(*version));return EXUI_INVALID;}
    return EXUI_OK;
}
size_t exui_children(const exui_registry *r,const char *parent,size_t page,const exui_route **out,size_t capacity,size_t *total) {
    size_t found=0,written=0,start;
    if(total)*total=0;
    if(!registry_valid(r)||!valid_id(parent)||(!out&&capacity)||page>SIZE_MAX/EXUI_VISIBLE_ITEMS)return 0;
    start=page*EXUI_VISIBLE_ITEMS;
    if(capacity>EXUI_VISIBLE_ITEMS)capacity=EXUI_VISIBLE_ITEMS;
    for(unsigned i=0;i<r->route_count;++i)if(r->routes[i]->parent&&!strcmp(r->routes[i]->parent,parent)) {
        if(found>=start&&written<capacity)out[written++]=r->routes[i];
        ++found;
    }
    if(total)*total=found;return written;
}
const char *exui_result_text(exui_result result) {
    static const char *const names[]={"Ready","Invalid value","Not registered","Already registered","Capacity reached",
        "Provider unavailable","Operating system is not running","Permission required","Read-only",
        "Changed by another editor; refresh","Session changed; reconnect","Another operation is active","Storage or transport error",
        "Snapshot required","Not supported by this renderer"};
    return (unsigned)result<sizeof(names)/sizeof(names[0])?names[result]:"Unknown error";
}
static uint16_t route_index(const exui_registry *r,const char *id) {
    const exui_route *v=exui_find_route(r,id);if(!v)return EXUI_NONE;
    for(uint16_t i=0;i<r->route_count;++i)if(r->routes[i]==v)return i;
    return EXUI_NONE;
}
void exui_router_init(exui_router *n) {
    if(!n)return;memset(n,0,sizeof(*n));n->abi=EXUI_ABI;n->current=EXUI_NONE;
    n->remembered_exoboot=n->remembered_zephyr=EXUI_NONE;
}
static uint16_t view_index(exui_router *n,uint16_t route,int create) {
    for(uint16_t i=0;i<n->view_count;++i)if(n->views[i].route_index==route)return i;
    if(!create||n->view_count==EXUI_MAX_VIEWS)return EXUI_NONE;
    uint16_t i=n->view_count++;n->views[i].route_index=route;n->views[i].selected_child=EXUI_NONE;return i;
}
static int router_valid(const exui_router *n,const exui_registry *r) {
    return n&&registry_valid(r)&&n->abi==EXUI_ABI&&n->view_count<=EXUI_MAX_VIEWS&&
        n->history_count<=EXUI_MAX_HISTORY&&(!n->history_count||n->history_position<n->history_count);
}
exui_result exui_open(exui_router *n,const exui_registry *r,const char *id) {
    uint16_t index;unsigned hops=0;int alias=0;
    if(!router_valid(n,r))return EXUI_INVALID;
    index=route_index(r,id);if(index==EXUI_NONE)return EXUI_NOT_FOUND;
    while(r->routes[index]->flags&EXUI_ROUTE_ALIAS) {
        if(++hops>r->route_count)return EXUI_INVALID;
        alias=1;index=route_index(r,r->routes[index]->target);
        if(index==EXUI_NONE)return EXUI_UNAVAILABLE;
    }
    if(alias&&(r->routes[index]->flags&EXUI_ROUTE_CONTEXT)) {
        uint16_t remembered=!strcmp(r->routes[index]->context,"zephyr")?n->remembered_zephyr:n->remembered_exoboot;
        if(remembered<r->route_count&&!(r->routes[remembered]->flags&EXUI_ROUTE_ALIAS)&&
           !strcmp(r->routes[remembered]->context,r->routes[index]->context)&&
           !(r->routes[remembered]->flags&EXUI_ROUTE_CONTEXT))index=remembered;
        else for(uint16_t i=0;i<r->route_count;++i)
            if((r->routes[i]->flags&EXUI_ROUTE_SECTION)&&!(r->routes[i]->flags&EXUI_ROUTE_ALIAS)&&
               r->routes[i]->parent&&!strcmp(r->routes[i]->parent,r->routes[index]->id)){index=i;break;}
    }
    const uint16_t existing_view=view_index(n,index,0);
    if(view_index(n,index,1)==EXUI_NONE)return EXUI_CAPACITY;
    if(index==n->current)return EXUI_OK;
    n->current=index;
    if(existing_view==EXUI_NONE) {
        const exui_route *anchor=exui_hierarchy(n,r);
        if(anchor&&anchor!=r->routes[index]) {
            uint16_t ordinal=0;
            for(uint16_t i=0;i<r->route_count;++i)if(r->routes[i]->parent&&!strcmp(r->routes[i]->parent,anchor->id)) {
                if(i==index){exui_current_view(n)->selected_child=ordinal;break;}
                ++ordinal;
            }
        }
    }
    if(!strcmp(r->routes[index]->context,"exoboot"))n->remembered_exoboot=index;
    else if(!strcmp(r->routes[index]->context,"zephyr"))n->remembered_zephyr=index;
    /* A canonical view occurs at most once in history. Re-entry restores it,
     * never grows an alternating cross-shell stack. */
    for(uint16_t i=0;i<n->history_count;++i)if(n->history[i]==index) {
        n->history_position=i;n->history_count=i+1u;return EXUI_OK;
    }
    if(n->history_count)n->history_count=n->history_position+1u;
    if(n->history_count==EXUI_MAX_HISTORY){memmove(n->history,n->history+1,(EXUI_MAX_HISTORY-1u)*sizeof(n->history[0]));--n->history_count;}
    n->history[n->history_count++]=index;n->history_position=n->history_count-1u;
    return EXUI_OK;
}
const exui_route *exui_current(const exui_router *n,const exui_registry *r) {
    return router_valid(n,r)&&n->current<r->route_count?r->routes[n->current]:NULL;
}
const exui_route *exui_hierarchy(const exui_router *n,const exui_registry *r) {
    const exui_route *current=exui_current(n,r);if(!current)return NULL;
    if(current->flags&(EXUI_ROUTE_SECTION|EXUI_ROUTE_CONTEXT))return current;
    for(unsigned i=0;i<r->route_count;++i)if(r->routes[i]->parent&&!strcmp(r->routes[i]->parent,current->id))return current;
    const exui_route *parent=exui_find_route(r,current->parent);
    return parent&&!(parent->flags&EXUI_ROUTE_CONTEXT)?parent:current;
}
unsigned exui_focus_step(unsigned count,unsigned current,exui_input_intent intent) {
    if(!count)return EXUI_NONE;
    if(current>=count)current=0;
    if(intent==EXUI_INPUT_UP||intent==EXUI_INPUT_PREV_SECTION){if(current)--current;}
    else if(intent==EXUI_INPUT_DOWN||intent==EXUI_INPUT_NEXT_SECTION){if(current+1u<count)++current;}
    return current;
}
exui_view_state *exui_current_view(exui_router *n) {
    if(!n||n->abi!=EXUI_ABI||n->view_count>EXUI_MAX_VIEWS)return NULL;
    uint16_t i=view_index(n,n->current,0);return i==EXUI_NONE?NULL:&n->views[i];
}
exui_result exui_back(exui_router *n,const exui_registry *r) {
    const exui_route *v=exui_current(n,r);if(!v)return EXUI_INVALID;
    if(n->history_count&&n->history_position){
        --n->history_position;n->current=n->history[n->history_position];
        if(!strcmp(r->routes[n->current]->context,"exoboot"))n->remembered_exoboot=n->current;
        else if(!strcmp(r->routes[n->current]->context,"zephyr"))n->remembered_zephyr=n->current;
        return EXUI_OK;
    }
    return v->parent&&*v->parent?exui_open(n,r,v->parent):EXUI_OK;
}
exui_result exui_navigate(exui_router *n,const exui_registry *r,exui_input_intent intent) {
    const exui_route *current=exui_current(n,r);exui_view_state *v=exui_current_view(n);
    const exui_route *items[EXUI_VISIBLE_ITEMS];size_t count,total=0;int delta;
    if(!current||!v||(unsigned)intent>EXUI_INPUT_NEXT_SECTION)return EXUI_INVALID;
    if(intent==EXUI_INPUT_BACK)return exui_back(n,r);
    if(intent==EXUI_INPUT_LEFT){if(v->focus_region)--v->focus_region;return EXUI_OK;}
    if(intent==EXUI_INPUT_RIGHT){if(v->focus_region<2)++v->focus_region;return EXUI_OK;}
    if(intent==EXUI_INPUT_PREV_SECTION||intent==EXUI_INPUT_NEXT_SECTION) {
        const char *context=current->context;uint16_t own=EXUI_NONE,indices[EXUI_VISIBLE_ITEMS];size_t used=0;
        for(uint16_t i=0;i<r->route_count;++i)if((r->routes[i]->flags&EXUI_ROUTE_SECTION)&&!strcmp(r->routes[i]->context,context)) {
            if(used==EXUI_VISIBLE_ITEMS)return EXUI_INVALID;
            indices[used++]=i;
        }
        uint16_t cursor=n->current;
        for(unsigned guard=0;cursor<r->route_count&&guard<r->route_count;++guard) {
            for(size_t i=0;i<used;++i)if(indices[i]==cursor)own=(uint16_t)i;
            if(own!=EXUI_NONE)break;
            cursor=route_index(r,r->routes[cursor]->parent);
        }
        if(!used)return EXUI_UNAVAILABLE;
        if(own==EXUI_NONE)own=0;
        else if(intent==EXUI_INPUT_PREV_SECTION&&own) --own;
        else if(intent==EXUI_INPUT_NEXT_SECTION&&own+1u<used) ++own;
        return exui_open(n,r,r->routes[indices[own]]->id);
    }
    /* Selected child is an ordinal over the complete hierarchy; renderers
     * show the containing five-item page, without putting controls in roots. */
    const exui_route *anchor=exui_hierarchy(n,r);
    if(!anchor)return EXUI_INVALID;
    exui_children(r,anchor->id,0,items,EXUI_VISIBLE_ITEMS,&total);
    if(!total)return intent==EXUI_INPUT_ACTIVATE?EXUI_UNSUPPORTED:EXUI_OK;
    if(v->selected_child==EXUI_NONE||v->selected_child>=total)v->selected_child=0;
    delta=intent==EXUI_INPUT_UP?-1:intent==EXUI_INPUT_DOWN?1:0;
    if(delta<0&&v->selected_child)--v->selected_child;
    if(delta>0&&v->selected_child+1u<total)++v->selected_child;
    if(intent!=EXUI_INPUT_ACTIVATE)return EXUI_OK;
    count=exui_children(r,anchor->id,v->selected_child/EXUI_VISIBLE_ITEMS,items,EXUI_VISIBLE_ITEMS,&total);
    size_t selected=v->selected_child%EXUI_VISIBLE_ITEMS;
    return selected<count?exui_open(n,r,items[selected]->id):EXUI_INVALID;
}
exui_layout exui_arrange(exui_layout_mode mode,uint32_t w,uint32_t h) {
    exui_layout r;memset(&r,0,sizeof(r));if(!w||!h)return r;
    uint32_t status=h<32?h:32;r.status=(exui_rect){0,0,w,status};
    if(mode==EXUI_LAYOUT_COMPACT) {
        uint32_t width=w/3u;r.status=(exui_rect){w-width,0,width,status};
        r.sections=r.hierarchy=r.detail=(exui_rect){w-width,status,width,h-status};r.sequential=1;return r;
    }
    uint32_t rail=w/10u;if(rail<64)rail=w<192?w/3u:64;if(rail>128)rail=128;
    uint32_t middle=w/5u;if(middle<144)middle=w<432?w/3u:144;if(middle>280)middle=280;
    if(rail+middle>w){rail=w/3u;middle=w/3u;}
    r.sections=(exui_rect){0,status,rail,h-status};r.hierarchy=(exui_rect){rail,status,middle,h-status};
    r.detail=(exui_rect){rail+middle,status,w-rail-middle,h-status};return r;
}
static void put16(uint8_t *p,uint16_t v){p[0]=(uint8_t)v;p[1]=(uint8_t)(v>>8);}
static void put32(uint8_t *p,uint32_t v){for(unsigned i=0;i<4;++i)p[i]=(uint8_t)(v>>(8*i));}
static uint16_t get16(const uint8_t *p){return (uint16_t)(p[0]|((uint16_t)p[1]<<8));}
static uint32_t get32(const uint8_t *p){return (uint32_t)p[0]|((uint32_t)p[1]<<8)|((uint32_t)p[2]<<16)|((uint32_t)p[3]<<24);}
exui_result exui_navigation_encode(const exui_router *n,const exui_registry *r,uint8_t *out,size_t capacity,size_t *written) {
    size_t needed=20,pos=20;if(written)*written=0;
    if(!written||!out||!router_valid(n,r)||n->current>=r->route_count||!n->history_count||
       n->history[n->history_position]!=n->current)return EXUI_INVALID;
    for(unsigned i=0;i<n->view_count;++i) {
        if(n->views[i].route_index>=r->route_count||n->views[i].focus_region>2||
           n->views[i].scroll_x<0||n->views[i].scroll_y<0)return EXUI_INVALID;
        needed+=14u+strlen(r->routes[n->views[i].route_index]->id);
    }
    needed+=2u*n->history_count;
    for(unsigned i=0;i<n->history_count;++i)
        if(view_index((exui_router *)n,n->history[i],0)==EXUI_NONE)return EXUI_INVALID;
    if(needed>capacity)return EXUI_CAPACITY;
    memcpy(out,"EXNV",4);put16(out+4,EXUI_ABI);put16(out+6,n->view_count);
    put16(out+8,view_index((exui_router *)n,n->current,0));put16(out+10,n->history_count);
    put16(out+12,n->history_position);put16(out+14,view_index((exui_router *)n,n->remembered_exoboot,0));
    put16(out+16,view_index((exui_router *)n,n->remembered_zephyr,0));put16(out+18,0);
    for(unsigned i=0;i<n->view_count;++i) {
        const exui_view_state *v=&n->views[i];const char *id=r->routes[v->route_index]->id;size_t length=strlen(id);
        put16(out+pos,(uint16_t)length);put16(out+pos+2,v->selected_child);put16(out+pos+4,v->focus_region);
        put32(out+pos+6,(uint32_t)v->scroll_x);put32(out+pos+10,(uint32_t)v->scroll_y);pos+=14;
        memcpy(out+pos,id,length);pos+=length;
    }
    for(unsigned i=0;i<n->history_count;++i){put16(out+pos,view_index((exui_router *)n,n->history[i],0));pos+=2;}
    *written=pos;return EXUI_OK;
}
exui_result exui_navigation_decode(exui_router *n,const exui_registry *r,const uint8_t *data,size_t length) {
    exui_router temp;size_t pos=20;uint16_t count,active,histories,position,remembered_exo,remembered_zephyr;
    uint16_t map[EXUI_MAX_VIEWS],seen[EXUI_MAX_HISTORY];
    if(!n||!registry_valid(r)||!data||length<20||memcmp(data,"EXNV",4)||get16(data+4)!=EXUI_ABI||get16(data+18))return EXUI_INVALID;
    count=get16(data+6);active=get16(data+8);histories=get16(data+10);position=get16(data+12);
    remembered_exo=get16(data+14);remembered_zephyr=get16(data+16);
    if(!count||count>EXUI_MAX_VIEWS||active>=count||!histories||histories>EXUI_MAX_HISTORY||position>=histories||
       (remembered_exo!=EXUI_NONE&&remembered_exo>=count)||(remembered_zephyr!=EXUI_NONE&&remembered_zephyr>=count))return EXUI_INVALID;
    exui_router_init(&temp);
    for(unsigned i=0;i<EXUI_MAX_VIEWS;++i)map[i]=EXUI_NONE;
    for(unsigned i=0;i<count;++i) {
        if(length-pos<14)return EXUI_INVALID;
        uint16_t size=get16(data+pos),selected=get16(data+pos+2),focus=get16(data+pos+4);
        int32_t x=(int32_t)get32(data+pos+6),y=(int32_t)get32(data+pos+10);char id[EXUI_MAX_ID+1u];pos+=14;
        if(!size||size>EXUI_MAX_ID||length-pos<size||focus>2||x<0||y<0)return EXUI_INVALID;
        memcpy(id,data+pos,size);id[size]=0;pos+=size;
        if(strlen(id)!=size||!valid_id(id))return EXUI_INVALID;
        uint16_t index=route_index(r,id);
        if(index==EXUI_NONE)continue; /* A removed module's transient view is not resurrected. */
        if(r->routes[index]->flags&EXUI_ROUTE_ALIAS)return EXUI_INVALID;
        if(view_index(&temp,index,0)!=EXUI_NONE)return EXUI_DUPLICATE;
        uint16_t slot=view_index(&temp,index,1);
        temp.views[slot]=(exui_view_state){index,selected,focus,x,y};
        map[i]=index;
    }
    if(length-pos!=2u*histories)return EXUI_INVALID;
    for(unsigned i=0;i<histories;++i) {
        uint16_t original=get16(data+pos);pos+=2;
        if(original>=count)return EXUI_INVALID;
        for(unsigned j=0;j<i;++j)if(seen[j]==original)return EXUI_DUPLICATE;
        seen[i]=original;
        if(i==position&&original!=active)return EXUI_INVALID;
        if(map[original]==EXUI_NONE)continue;
        temp.history[temp.history_count++]=map[original];
        if(i<=position)temp.history_position=temp.history_count-1u;
    }
    if(pos!=length)return EXUI_INVALID;
    if(!temp.view_count)return EXUI_UNAVAILABLE;
    if(!temp.history_count){temp.history_count=1;temp.history[0]=temp.views[0].route_index;temp.history_position=0;}
    temp.current=temp.history[temp.history_position];
    if(remembered_exo!=EXUI_NONE&&map[remembered_exo]!=EXUI_NONE) {
        if(strcmp(r->routes[map[remembered_exo]]->context,"exoboot"))return EXUI_INVALID;
        temp.remembered_exoboot=map[remembered_exo];
    }
    if(remembered_zephyr!=EXUI_NONE&&map[remembered_zephyr]!=EXUI_NONE) {
        if(strcmp(r->routes[map[remembered_zephyr]]->context,"zephyr"))return EXUI_INVALID;
        temp.remembered_zephyr=map[remembered_zephyr];
    }
    *n=temp;return EXUI_OK;
}
