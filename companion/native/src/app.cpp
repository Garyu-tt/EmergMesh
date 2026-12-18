// SPDX-License-Identifier: GPL-2.0-only
// App-specific screens and command bindings. ExoUI owns rendering and widgets.
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <windowsx.h>
#include <commdlg.h>
#include <dwmapi.h>
#include <shellapi.h>
#include <bcrypt.h>
#include <algorithm>
#include <array>
#include <chrono>
#include <charconv>
#include <cmath>
#include <filesystem>
#include <fstream>
#include <functional>
#include <iomanip>
#include <map>
#include <memory>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>
#include <exoui/widgets.hpp>
#include <exoui/shell.hpp>
#include <exoui/win32_host.hpp>
#include <exoui/dialog.hpp>
#include <exoui/ecosystem.hpp>
#include <tuple>
#include "emergmesh/core.hpp"
#include "emergmesh/platform.hpp"

namespace em=emergmesh;
namespace os=emergmesh::platform;
namespace xu=exoui;
using xu::Rect;
using xu::Icon;
using xu::Color;
namespace {
constexpr wchar_t AppClass[]=L"EmergMesh.ExoUI.Companion.050";
constexpr UINT QaMessage=WM_APP+0x60,RefreshMessage=WM_APP+0x62,FaultMessage=WM_APP+0x63;
constexpr UINT_PTR RefreshTimer=0xE401,MotionTimer=0xE403;
constexpr int EmergencyHotkey=0xE402;
const std::array<std::string,5> RootNames={"Главная","Устройства","Сеть","Организация","Система"};
const std::array<Icon,5> RootIcons={Icon::Home,Icon::Monitor,Icon::Network,Icon::Organization,Icon::Settings};
struct NavState {std::size_t active{},focused{};void select(std::size_t value){if(value<5)active=focused=value;}void move(int d){focused=(focused+5+d)%5;}};
struct View {std::string context="overview",selected,tab="overview",query;int sortColumn{};bool ascending{true};int contextScroll{};};
struct TableRow {std::string id;std::vector<std::string> cells;};
struct ScrollFinish {xu::Surface& surface;~ScrollFinish(){surface.endScroll();}};
struct AppAction {std::string id;Rect rect;bool enabled{},selected{};};
std::wstring w(std::string_view value){return os::utf8ToWide(value);}
std::string s(std::wstring_view value){return os::wideToUtf8(value);}
std::string lower(std::string value){auto wide=w(value);if(!wide.empty())CharLowerBuffW(wide.data(),static_cast<DWORD>(wide.size()));return s(wide);}
bool matches(const std::string& value,const std::string& query){return query.empty()||lower(value).find(lower(query))!=std::string::npos;}
bool contains(const std::vector<std::string>& values,const std::string& value){return std::find(values.begin(),values.end(),value)!=values.end();}
std::string statusName(std::string_view value){
    static const std::map<std::string,std::string> names={{"online","В сети"},{"offline","Не в сети"},{"warning","Внимание"},{"active","Активен"},{"pending","Ожидает согласия"},{"stopped","Остановлен"},{"declined","Отклонён"},{"open","Открыта"},{"done","Выполнена"},{"in_progress","В работе"},{"approved","Согласовано"},{"rejected","Отклонено"},{"resolved","Закрыта"},{"available","В сети"},{"busy","Занят"},{"away","Отошёл"}};
    auto it=names.find(std::string(value));return it==names.end()?std::string(value):it->second;
}
std::string metric(int value,const char* unit="%"){return value<0?"—":std::to_string(value)+unit;}
xu::Tone statusTone(std::string_view value){return value=="online"||value=="available"||value=="active"||value=="В сети"||value=="Работает"||value=="Выполнена"?xu::Tone::Success:value=="warning"||value=="pending"||value=="Внимание"||value=="busy"||value=="away"?xu::Tone::Warning:xu::Tone::Neutral;}
Icon deviceIcon(std::string_view kind){if(kind=="server")return Icon::Server;if(kind=="vm")return Icon::Layers;if(kind=="container")return Icon::Box;if(kind=="mobile")return Icon::Phone;return Icon::Monitor;}
std::string deviceKind(std::string_view kind){if(kind=="server")return "Сервер";if(kind=="vm")return "Виртуальная машина";if(kind=="container")return "Контейнер";if(kind=="mobile")return "Мобильное устройство";return "Рабочая станция";}
std::string escaped(std::string_view value){std::string result;for(unsigned char c:value){switch(c){case '"':result+="\\\"";break;case '\\':result+="\\\\";break;case '\n':result+="\\n";break;case '\r':break;default:if(c>=32)result+=static_cast<char>(c);}}return result;}
struct Prompt {
    std::wstring a,b;bool password{};
    static xu::Theme appearance;
    bool run(HWND owner,std::wstring title,std::wstring first,std::wstring second={},bool secret=false){
        password=secret;xu::DialogOptions options;options.title=s(title);options.appearance=appearance;
        options.fields.push_back({s(first),s(a),{},false,false,false});
        if(!second.empty())options.fields.push_back({s(second),s(b),{},secret,false,false});
        auto result=xu::showDialog(owner,std::move(options));if(result.accepted){a=w(result.values[0]);if(result.values.size()>1)b=w(result.values[1]);}
        if(secret&&result.values.size()>1&&!result.values[1].empty())SecureZeroMemory(result.values[1].data(),result.values[1].size());
        return result.accepted;
    }
    ~Prompt(){if(password&&!b.empty())SecureZeroMemory(b.data(),b.size()*sizeof(wchar_t));}
};
xu::Theme Prompt::appearance=xu::theme();

// App-private text validation, permission checks and sensitive-value lifetime.

void trimHistory(std::string& value) {
    if(value.size()<=64000)return;
    size_t start=value.size()-48000;
    const auto newline=value.find('\n',start);
    if(newline!=std::string::npos&&newline+1<value.size())start=newline+1;
    else while(start<value.size()&&(static_cast<unsigned char>(value[start])&0xC0)==0x80)++start;
    value.erase(0,start);
}
std::optional<double> volumeFromText(std::string_view value) {
    unsigned percent{};const auto [end,error]=std::from_chars(value.data(),value.data()+value.size(),percent);
    if(value.empty()||error!=std::errc{}||end!=value.data()+value.size()||percent>100)return {};
    return static_cast<double>(percent)/100.;
}
struct SensitiveText {std::string value;~SensitiveText(){if(!value.empty())SecureZeroMemory(value.data(),value.size());}};
std::string endpointCredentialScope(std::string_view endpoint){
    if(endpoint.empty())throw std::invalid_argument("Сначала укажите адрес доверенного сервиса.");
    BCRYPT_ALG_HANDLE algorithm{};BCRYPT_HASH_HANDLE hash{};std::vector<std::uint8_t> object;std::array<std::uint8_t,32> digest{};
    struct Cleanup{BCRYPT_ALG_HANDLE& algorithm;BCRYPT_HASH_HANDLE& hash;~Cleanup(){if(hash)BCryptDestroyHash(hash);if(algorithm)BCryptCloseAlgorithmProvider(algorithm,0);}} cleanup{algorithm,hash};
    DWORD size{},received{};if(BCryptOpenAlgorithmProvider(&algorithm,BCRYPT_SHA256_ALGORITHM,nullptr,0)<0||BCryptGetProperty(algorithm,BCRYPT_OBJECT_LENGTH,reinterpret_cast<PUCHAR>(&size),sizeof(size),&received,0)<0)throw std::runtime_error("Windows credential namespace unavailable.");
    object.resize(size);if(BCryptCreateHash(algorithm,&hash,object.data(),size,nullptr,0,0)<0||BCryptHashData(hash,reinterpret_cast<PUCHAR>(const_cast<char*>(endpoint.data())),static_cast<ULONG>(endpoint.size()),0)<0||BCryptFinishHash(hash,digest.data(),static_cast<ULONG>(digest.size()),0)<0)throw std::runtime_error("Windows credential namespace unavailable.");
    constexpr char hex[]="0123456789abcdef";std::string scope="backend-";for(const auto byte:digest){scope+=hex[byte>>4];scope+=hex[byte&15];}return scope;
}


class Application {
public:
    std::chrono::steady_clock::time_point started=std::chrono::steady_clock::now();
    HINSTANCE instance{};HWND window{};
    em::Core core;em::Snapshot snapshot;os::Agent agent;os::Settings settings;
    xu::Surface surface;xu::Win32Host graphics;xu::Theme theme{xu::theme()};xu::ShellLayout layout;NavState focus;
    std::array<View,5> views{};std::map<int,AppAction> buttons;std::map<int,std::function<void()>> actions;
    std::vector<TableRow> tableRows;std::vector<std::string> tableColumns;std::function<void(const std::string&)> activateRow;
    std::map<std::string,std::string> terminalHistory;std::vector<em::FileEntry> currentFiles;
    std::set<std::string> readNotifications,locallyStopped,pendingStops;
    std::string organizationFilter,filesPath="/workspace",filePreview,banner,qaPath,visualPath,benchmarkPath;bool benchmarkWritten{};
    std::string tableSelected,tableKey,terminalInputKey,zephyrReturnFocus,modalReturnFocus,modal,homeQuery,commandQuery,deviceAvailability="all",peopleStatus="all";
    std::map<std::string,std::string> tableSelections;std::map<std::string,std::wstring> terminalDrafts;
    int nextId{2000},processExitCode{};bool building{},buildingPanel{},buildingContext{},zephyr{},narrowContextOpen{},fullscreen{},exitRequested{},dragging{},qa{},quiet{},visual{},allowSoftwareQa{};
    bool uiFaulted{},faultQueued{},recoveringFault{},hotkeyRegistered{},searchUsed{},inputUsed{},initialized{};
    bool compact{},vpn{true},graphDragging{};float graphZoom{1},graphOffsetX{},graphOffsetY{};Rect graphHit{};std::vector<Rect> graphNodes;xu::Point graphDragStart{};float graphStartX{},graphStartY{};
    float dpi{96},splitStart{},splitWidth{};WINDOWPLACEMENT previousPlacement{};LONG_PTR previousStyle{};std::uint64_t commandNumber{};
    std::string nextSessionQuality{"balanced"};bool nextSessionAudio{};
    explicit Application(std::filesystem::path profile):agent(std::move(profile)){
        previousPlacement.length=sizeof(previousPlacement);settings=agent.loadSettings(&banner);settings.contextWidth=std::clamp(settings.contextWidth,210,390);compact=settings.compact;
        views[1].context="all";views[2].context="topology";views[4].context="general";
        em::Role role=em::Role::Admin;if(settings.role=="manager")role=em::Role::Manager;else if(settings.role=="lead")role=em::Role::Lead;else if(settings.role=="employee")role=em::Role::Employee;
        core.setRole(role);core.setMode(settings.mode=="live"?em::Mode::Live:em::Mode::Demo);snapshot=core.snapshot();
    }
    ~Application() noexcept {
        // Initialization and shortcut callbacks may throw before the normal quit
        // path. Never leave a live HWND pointing at this stack-owned instance.
        exitRequested=true;initialized=false;
        const auto owned=window;
        if(owned&&IsWindow(owned)){
            KillTimer(owned,RefreshTimer);KillTimer(owned,MotionTimer);
            if(hotkeyRegistered)UnregisterHotKey(owned,EmergencyHotkey);
            if(GetCapture()==owned)ReleaseCapture();
        }
        hotkeyRegistered=false;agent.shutdown();graphics.detach();
        if(owned&&IsWindow(owned))DestroyWindow(owned);
        window=nullptr;
    }
    View& view(){return views[focus.active];}
    bool isDemo() const{return snapshot.mode==em::Mode::Demo;}
    bool org(const em::Resource& value) const{return organizationFilter.empty()||value.organizationId==organizationFilter;}
    const em::Device* device() const{for(const auto& item:snapshot.devices)if(item.id==views[1].selected)return &item;return nullptr;}
    const em::Person* person() const{for(const auto& item:snapshot.people)if(item.id==views[3].selected)return &item;return nullptr;}
    std::string revocationKey(const std::string& id) const{return snapshot.instanceId+":"+id;}
    bool locallyRevoked(const std::string& id) const{return uiFaulted||locallyStopped.contains(revocationKey(id));}
    bool stopPending(const std::string& id) const{return pendingStops.contains(revocationKey(id));}
    int activeSessions() const{int n=0;for(const auto& v:snapshot.sessions)if(v.status=="active"&&!locallyRevoked(v.id))++n;return n;}
    bool stoppableSessions() const{for(const auto& v:snapshot.sessions)if((v.status=="active"||v.status=="pending")&&contains(v.allowedActions,"session.stop"))return true;return false;}
    bool applySnapshot(em::Snapshot incoming,bool allowNewInstance=false){
        if(!em::snapshotMayReplace(snapshot,incoming,allowNewInstance))return false;
        const bool changed=incoming.instanceId!=snapshot.instanceId||incoming.revision!=snapshot.revision||incoming.persona.id!=snapshot.persona.id||incoming.connected!=snapshot.connected||incoming.mode!=snapshot.mode;
        if(!changed)return false;
        if(incoming.instanceId!=snapshot.instanceId){locallyStopped.clear();pendingStops.clear();terminalHistory.clear();terminalDrafts.clear();terminalInputKey.clear();readNotifications.clear();filePreview.clear();tableSelections.clear();tableKey.clear();tableSelected.clear();}
        snapshot=std::move(incoming);return true;
    }
    void refreshSnapshot(){if(building||qa||exitRequested||uiFaulted||!IsWindowEnabled(window))return;if(applySnapshot(core.snapshot()))rebuild();}
    void recordFault(const char* detail) noexcept {
        uiFaulted=true;building=buildingPanel=buildingContext=false;
        try{for(const auto& v:snapshot.sessions)if(v.status=="active"||v.status=="pending")locallyStopped.insert(revocationKey(v.id));banner="Ошибка интерфейса. Локальный доступ к сеансам заблокирован; операция не подтверждена.";if(detail){std::string value(detail);if(value.size()<240){(void)w(value);banner+=" "+value;}}}catch(...){}
        if(window&&!faultQueued&&!recoveringFault){faultQueued=true;PostMessageW(window,FaultMessage,0,0);}
    }
    static LRESULT CALLBACK proc(HWND h,UINT message,WPARAM wp,LPARAM lp) noexcept {
        auto* app=reinterpret_cast<Application*>(GetWindowLongPtrW(h,GWLP_USERDATA));
        if(message==WM_NCCREATE){app=static_cast<Application*>(reinterpret_cast<CREATESTRUCTW*>(lp)->lpCreateParams);app->window=h;SetWindowLongPtrW(h,GWLP_USERDATA,reinterpret_cast<LONG_PTR>(app));}
        if(!app)return DefWindowProcW(h,message,wp,lp);
        if(message==WM_NCDESTROY){SetWindowLongPtrW(h,GWLP_USERDATA,0);if(app->window==h)app->window=nullptr;return DefWindowProcW(h,message,wp,lp);}
        try{return app->handle(h,message,wp,lp);}catch(const std::exception& e){app->recordFault(e.what());return 0;}catch(...){app->recordFault(nullptr);return 0;}
    }
    bool initialize(int show){
        WNDCLASSEXW wc{};wc.cbSize=sizeof(wc);wc.hInstance=instance;wc.lpfnWndProc=proc;wc.lpszClassName=AppClass;wc.hIcon=LoadIconW(instance,MAKEINTRESOURCEW(101));wc.hIconSm=wc.hIcon;wc.hCursor=LoadCursorW(nullptr,IDC_ARROW);
        wc.style=CS_DBLCLKS;if(!RegisterClassExW(&wc)&&GetLastError()!=ERROR_CLASS_ALREADY_EXISTS)return false;
        window=CreateWindowExW(0,AppClass,L"EmergMesh Companion · ExoUI",WS_OVERLAPPEDWINDOW,CW_USEDEFAULT,CW_USEDEFAULT,1440,940,nullptr,nullptr,instance,this);if(!window)return false;
        dpi=static_cast<float>(os::dpiForWindow(window));std::string error;if(!xu::configureClientChrome(window,&error)){banner=error;return false;}if(!graphics.attach(window,{},&error)){banner=error;return false;}
        agent.initialize(window,instance,wc.hIcon,{[this]{agent.showWindow();},[this]{agent.showWindow();toggleZephyr();},[this]{quit();}},&error);agent.setPreferences(settings);if(!error.empty())banner=error;
        const auto placement=settings.windowplacement.valid?settings.windowplacement:os::captureWindowPlacement(window);os::restoreWindowPlacement(window,placement);
        initialized=true;applyTheme();ShowWindow(window,visual?SW_SHOWNOACTIVATE:placement.maximized?SW_SHOWMAXIMIZED:show);UpdateWindow(window);SetTimer(window,RefreshTimer,1000,nullptr);
        hotkeyRegistered=RegisterHotKey(window,EmergencyHotkey,MOD_CONTROL|MOD_ALT|MOD_NOREPEAT,'Q')!=FALSE;
        if(qa||visual)PostMessageW(window,QaMessage,0,0);return true;
    }
    void applyTheme(){theme=xu::theme(settings.theme=="light"?xu::Appearance::Daylight:xu::Appearance::Obsidian);theme.compact=compact;theme.reducedMotion=settings.reducedMotion;Prompt::appearance=theme;BOOL dark=settings.theme!="light";DwmSetWindowAttribute(window,20,&dark,sizeof(dark));agent.setPreferences(settings);rebuild();}
    void selectSection(size_t index){if(index>=5)return;focus.select(index);narrowContextOpen=false;modal.clear();if(!quiet)agent.playTone();rebuild();}
    void selectContext(const std::string& context){view().context=context;view().selected.clear();view().query.clear();view().sortColumn=0;filePreview.clear();if(layout.contextOverlay)narrowContextOpen=false;rebuild();}
    void selectDevice(const std::string& id){views[1].selected=id;views[1].tab="overview";focus.select(1);filePreview.clear();filesPath="/workspace";narrowContextOpen=false;modal.clear();rebuild();}
    void openModal(std::string name){if(modal.empty())modalReturnFocus=surface.focusId();modal=std::move(name);}
    void toggleZephyr(){if(!zephyr)zephyrReturnFocus=modal.empty()?surface.focusId():modalReturnFocus;zephyr=!zephyr;modal.clear();rebuild();surface.setFocus(zephyr?"zephyr-close":zephyrReturnFocus);InvalidateRect(window,nullptr,FALSE);}
    void quit(){exitRequested=true;KillTimer(window,RefreshTimer);KillTimer(window,MotionTimer);stopAll(false);if(fullscreen)toggleFullscreen();settings.windowplacement=os::captureWindowPlacement(window);save();agent.shutdown();DestroyWindow(window);}
    void toggleFullscreen(){
        if(!fullscreen){previousStyle=GetWindowLongPtrW(window,GWL_STYLE);GetWindowPlacement(window,&previousPlacement);MONITORINFO info{};info.cbSize=sizeof(info);GetMonitorInfoW(MonitorFromWindow(window,MONITOR_DEFAULTTONEAREST),&info);SetWindowLongPtrW(window,GWL_STYLE,previousStyle&~WS_OVERLAPPEDWINDOW);fullscreen=true;SetWindowPos(window,nullptr,info.rcMonitor.left,info.rcMonitor.top,info.rcMonitor.right-info.rcMonitor.left,info.rcMonitor.bottom-info.rcMonitor.top,SWP_NOZORDER|SWP_NOACTIVATE|SWP_FRAMECHANGED);}
        else{fullscreen=false;SetWindowLongPtrW(window,GWL_STYLE,previousStyle);SetWindowPlacement(window,&previousPlacement);SetWindowPos(window,nullptr,0,0,0,0,SWP_NOMOVE|SWP_NOSIZE|SWP_NOZORDER|SWP_NOACTIVATE|SWP_FRAMECHANGED);}rebuild();
    }
    void label(std::string value,Rect rect,float size=13,bool bold=false,std::optional<Color> color={}){auto style=theme.typography(size,bold?600:400);style.color=color.value_or(theme.text);style.wrap=rect.h>size*2;surface.text(rect,value,style);}
    void mono(std::string value,Rect rect,float size=10,std::optional<Color> color={}){auto style=theme.code(size);style.color=color.value_or(theme.muted);surface.text(rect,value,style);}
    void shape(Rect r,Color color,bool outline=false,float radius=0){if(outline)surface.outline(r,color,1,radius);else surface.rect(r,color,radius);}
    void line(float x1,float y1,float x2,float y2,Color color,float width=1){surface.line({x1,y1},{x2,y2},color,width);}
    void glyph(Icon icon,Rect r,std::optional<Color> color={}){surface.icon(icon,r,color.value_or(theme.muted));}
    std::string button(int id,std::string title,Rect r,std::function<void()> callback,Icon icon=Icon::None,bool selected=false,bool nav=false,bool iconOnly=false,bool enabled=true){
        std::string key=id>=100&&id<105?"nav-"+std::to_string(id-100):id<2000?"shell-"+std::to_string(id):"view-"+std::to_string(focus.active)+"-"+view().context+"-"+view().selected+"-"+std::to_string(id);
        buttons[id]={key,r,enabled,selected};actions[id]=callback;
        if(nav){surface.nav(key,r,title,icon,selected,std::move(callback));return key;}
        xu::ButtonOptions options;options.icon=icon;options.selected=selected;options.enabled=enabled;options.style=iconOnly?xu::ButtonStyle::Icon:buildingContext?xu::ButtonStyle::Context:xu::ButtonStyle::Normal;options.textSize=12;
        surface.button(key,r,title,std::move(callback),options);return key;
    }
    std::string button(std::string title,Rect r,std::function<void()> callback,Icon icon=Icon::None,bool selected=false,bool enabled=true){return button(nextId++,std::move(title),r,std::move(callback),icon,selected,false,false,enabled);}
    void subtle(std::string id,std::string title,Rect r,std::function<void()> callback,Icon icon=Icon::None,xu::Align align=xu::Align::Center){xu::ButtonOptions options;options.style=xu::ButtonStyle::Subtle;options.icon=icon;options.textSize=11;options.textWeight=400;options.textAlign=align;surface.button(id,r,title,std::move(callback),options);}
    void primary(std::string id,std::string title,Rect r,std::function<void()> callback,Icon icon=Icon::None){xu::ButtonOptions options;options.style=xu::ButtonStyle::Primary;options.icon=icon;options.textSize=12;surface.button(id,r,title,std::move(callback),options);}
    void ensureSearch(Rect r){searchUsed=true;xu::InputOptions options;options.leadingIcon=Icon::Search;options.placeholder=focus.active==4?"Найти настройку…":"Поиск в разделе…";options.textStyle=theme.typography(12);options.maxLength=256;surface.input("search-"+std::to_string(focus.active),r,view().query,[this](std::string value){view().query=std::move(value);rebuild();},options);}
    void ensureInput(Rect r){inputUsed=true;terminalInputKey=snapshot.persona.id+":"+views[1].selected;xu::InputOptions options;options.placeholder="Введите команду, например help";options.textStyle=theme.code(12);options.onSubmit=[this]{runTerminal();};surface.input("terminal-"+terminalInputKey,r,s(terminalDrafts[terminalInputKey]),[this,key=terminalInputKey](std::string value){terminalDrafts[key]=w(value);},options);}
    void text(std::string value,Rect r){xu::InputOptions options;options.readOnly=true;options.multiline=true;options.textStyle=theme.code(12);surface.input("readout-"+std::to_string(focus.active)+view().selected,r,value,{},options);}
    std::string selectedRow() const{return tableSelected;}
    void table(std::vector<std::string> columns,std::vector<TableRow> rows,Rect r,std::function<void(const std::string&)> activate={}){
        tableColumns=columns;activateRow=std::move(activate);const auto key=std::to_string(focus.active)+":"+view().context+":"+view().selected+":"+view().tab;
        if(key!=tableKey){tableKey=key;tableSelected=tableSelections[key];}
        if(!tableSelected.empty()&&std::none_of(rows.begin(),rows.end(),[&](const auto& row){return row.id==tableSelected;})){tableSelected.clear();tableSelections[key].clear();}
        int sort=std::clamp(view().sortColumn,0,std::max(0,static_cast<int>(columns.size())-1));bool asc=view().ascending;
        std::stable_sort(rows.begin(),rows.end(),[&](const auto& a,const auto& b){auto av=sort<static_cast<int>(a.cells.size())?lower(a.cells[sort]):"",bv=sort<static_cast<int>(b.cells.size())?lower(b.cells[sort]):"";if(av==bv)return a.id<b.id;return asc?av<bv:av>bv;});tableRows=rows;
        std::vector<xu::TableColumn> cols;for(size_t i=0;i<columns.size();++i)cols.push_back({std::to_string(i),columns[i],i==0&&columns.size()>2?r.w*.38f:0.f,64});
        std::vector<xu::TableRow> items;for(const auto& row:rows){xu::TableRow item;item.id=row.id;for(const auto& cell:row.cells){xu::TableCell c;c.text=cell;c.tone=statusTone(cell);if(c.tone!=xu::Tone::Neutral)c.kind=xu::CellKind::Status;item.cells.push_back(std::move(c));}items.push_back(std::move(item));}
        xu::TableOptions options;options.rowHeight=47;options.controlledSelection=true;options.controlledSort=true;options.selectedId=tableSelected;options.sortKey=std::to_string(sort);options.ascending=asc;options.singleClickActivate=!!activateRow;
        options.onSelect=[this,key](std::string_view id){tableSelected=std::string(id);tableSelections[key]=tableSelected;};options.onActivate=[this](std::string_view id){if(activateRow){auto fn=activateRow;fn(std::string(id));}};options.onSort=[this](std::string_view key,bool asc){view().sortColumn=std::stoi(std::string(key));view().ascending=asc;rebuild();};
        surface.table("table-"+key,r,std::move(cols),std::move(items),options);
    }
    Rect body(float header=130) const{auto r=layout.workspace;r.x+=24;r.w=std::max(1.f,r.w-48);r.y+=header;r.h=std::max(1.f,r.h-header-24);return r;}
    void heading(std::string title,std::string subtitle){auto r=layout.workspace;const float breadcrumbInset=focus.active>0&&layout.context.w<1?16.f:0.f;label(RootNames[focus.active],{r.x+24+breadcrumbInset,r.y+10,100,20},10,false,theme.muted);glyph(Icon::ChevronRight,{r.x+121+breadcrumbInset,r.y+13,10,10});label("Рабочее пространство",{r.x+145+breadcrumbInset,r.y+10,r.w-240-breadcrumbInset,20},10);mono(isDemo()?"ДЕМО":"LIVE",{r.right()-52,r.y+10,36,20},9);line(r.x,r.y+32,r.right(),r.y+32,theme.border);label(std::move(title),{r.x+24,r.y+56,r.w-48,31},20,true);label(std::move(subtitle),{r.x+24,r.y+91,r.w-48,24},12,false,theme.muted);}
    std::vector<const em::Device*> visibleDevices() const{std::vector<const em::Device*> result;for(const auto& d:snapshot.devices){if(!org(d)||!matches(d.name+" "+d.platform+" "+d.kind,views[1].query))continue;const auto& context=views[1].context;if(context=="mine"&&d.ownerId!=snapshot.persona.id)continue;if(context!="all"&&context!="mine"&&context!="groups"&&context!=d.kind)continue;if(deviceAvailability=="online"&&d.status=="offline")continue;if(deviceAvailability=="offline"&&d.status!="offline")continue;result.push_back(&d);}return result;}
    std::vector<TableRow> deviceRows(const std::vector<const em::Device*>& devices){std::vector<TableRow> rows;for(auto* d:devices)rows.push_back({d->id,{d->name,d->platform,statusName(d->status),metric(d->cpu),metric(d->latency," мс")}});return rows;}


    void context(){
        auto r=layout.context;if(r.w<1||focus.active==0)return;buildingContext=true;surface.pushScope("context");
        shape(r,theme.surface);line(r.right(),r.y,r.right(),r.bottom(),theme.border);
        label(RootNames[focus.active],{r.x+20,r.y+21,r.w-66,27},16,true);
        button(111,"Свернуть контекстную панель",{r.right()-46,r.y+18,32,32},[this]{if(layout.contextOverlay)narrowContextOpen=false;else{settings.contextCollapsed=true;save();}rebuild();},Icon::PanelClose,false,false,true);
        ensureSearch({r.x+14,r.y+62,r.w-28,34});
        struct Item {std::string id,label;Icon icon;};std::vector<Item> items;
        if(focus.active==1)items={{"all","Все устройства",Icon::Monitor},{"mine","Мои устройства",Icon::User},{"workstation","Рабочие компьютеры",Icon::Monitor},{"server","Серверы",Icon::Server},{"vm","Виртуальные машины",Icon::Layers},{"container","Контейнеры",Icon::Box},{"mobile","Мобильные устройства",Icon::Phone},{"groups","Группы устройств",Icon::Folder}};
        if(focus.active==2)items={{"overview","Обзор сети",Icon::Activity},{"nodes","Узлы EmergMesh",Icon::Server},{"topology","Топология",Icon::Network},{"connections","Подключения",Icon::Cable},{"vpn","VPN",Icon::Shield},{"resources","Сетевые ресурсы",Icon::Folder},{"diagnostics","Диагностика",Icon::Activity},{"policies","Политики",Icon::Lock}};
        if(focus.active==3)items={{"overview","Обзор организации",Icon::Organization},{"people","Сотрудники",Icon::Users},{"tasks","Рабочие задачи",Icon::Check},{"schedule","Расписание",Icon::Calendar},{"requests","Заявки",Icon::File},{"reports","Отчёты",Icon::Chart}};
        if(focus.active==4)items={{"general","Общие",Icon::Sliders},{"profile","Профиль",Icon::User},{"appearance","Внешний вид",Icon::Sun},{"sound","Звук",Icon::Volume},{"shortcuts","Горячие клавиши",Icon::Keyboard},{"notifications","Уведомления",Icon::Bell},{"security","Безопасность",Icon::Shield},{"permissions","Роли и разрешения",Icon::Lock},{"policies","Политики",Icon::File},{"integrations","Интеграции",Icon::Plug},{"plugins","Плагины",Icon::Layers},{"updates","Обновления",Icon::Download},{"diagnostics","Диагностика",Icon::Activity},{"zephyr","Zephyr",Icon::Wind},{"about","Информация о системе",Icon::Info}};
        const float content=items.size()*39.f+(focus.active==1?snapshot.devices.size()*39.f+55:focus.active==3?(snapshot.departments.size()+snapshot.organizations.size())*39.f+55:150);
        surface.beginScroll("context-scroll-"+std::to_string(focus.active),{r.x+8,r.y+110,r.w-16,std::max(30.f,r.h-158)},content);
        float y=r.y+110;
        for(const auto& item:items){if(focus.active==4&&!matches(item.label,view().query))continue;
            button(item.label,{r.x+8,y,r.w-24,39},[this,id=item.id]{selectContext(id);},item.icon,view().context==item.id&&view().selected.empty());
            if(focus.active==1&&item.id!="groups"){int n=0;for(const auto& d:snapshot.devices)if(org(d)&&(item.id=="all"||(item.id=="mine"&&d.ownerId==snapshot.persona.id)||item.id==d.kind))++n;mono(std::to_string(n),{r.right()-44,y+12,26,17},10);}
            y+=39;
        }
        if(focus.active==1){y+=24;mono("УСТРОЙСТВА",{r.x+40,y,r.w-80,22},10);glyph(Icon::ChevronDown,{r.x+20,y+3,12,12});y+=32;
            for(const auto& d:snapshot.devices)if(org(d)&&matches(d.name+" "+d.platform,view().query)){button(d.name,{r.x+8,y,r.w-24,39},[this,id=d.id]{selectDevice(id);},deviceIcon(d.kind),views[1].selected==d.id);shape({r.right()-34,y+18,4,4},d.status=="offline"?theme.muted:d.status=="warning"?theme.warning:theme.mint,false,2);y+=39;}}
        if(focus.active==2){y+=25;mono("ДОСТУПНАЯ СЕТЬ",{r.x+20,y,r.w-40,20},10);y+=34;glyph(Icon::ShieldCheck,{r.x+20,y+2,22,22},theme.mint);label("EmergMesh",{r.x+52,y,r.w-68,24},13);label(std::to_string(snapshot.devices.size())+" узлов · "+std::to_string(snapshot.connections.size())+" соединений",{r.x+52,y+26,r.w-62,22},10,false,theme.muted);mono("СИНТЕТИЧЕСКАЯ ТОПОЛОГИЯ",{r.x+20,y+57,r.w-40,22},8);}
        if(focus.active==3){y+=24;mono("СТРУКТУРА",{r.x+40,y,r.w-60,22},10);glyph(Icon::ChevronDown,{r.x+20,y+3,12,12});y+=28;
            for(const auto& o:snapshot.organizations){if(!organizationFilter.empty()&&o.id!=organizationFilter)continue;button(o.name,{r.x+8,y,r.w-24,39},[this,id=o.id]{organizationFilter=id;rebuild();},Icon::Organization);y+=39;
                for(const auto& d:snapshot.departments)if(d.organizationId==o.id){button(d.name,{r.x+26,y,r.w-42,39},[this,id=d.id]{selectContext("department:"+id);},Icon::Folder,view().context=="department:"+d.id);int count=0;for(const auto& p:snapshot.people)if(p.departmentId==d.id)++count;mono(std::to_string(count),{r.right()-42,y+13,24,16},10);y+=39;}}}
        surface.endScroll();line(r.x,r.bottom()-48,r.right(),r.bottom()-48,theme.border);glyph(Icon::Shield,{r.x+20,r.bottom()-31,14,14});label(snapshot.persona.scopeLabel,{r.x+43,r.bottom()-32,r.w-58,23},10,false,theme.muted);surface.popScope();buildingContext=false;
    }
    std::string personName(const std::string& id) const{for(const auto& p:snapshot.people)if(p.id==id)return p.name;return "—";}
    std::string departmentName(const std::string& id) const{for(const auto& d:snapshot.departments)if(d.id==id)return d.name;return "—";}
    void deviceTable(std::string id,const std::vector<const em::Device*>& devices,Rect r,bool home=false){
        std::vector<xu::TableRow> rows;tableRows.clear();tableColumns={"Устройство","Платформа","Состояние","Назначено","CPU"};
        std::vector<const em::Device*> sorted=devices;
        if(!home)std::stable_sort(sorted.begin(),sorted.end(),[&](const auto* a,const auto* b){const auto& va=view();std::string av=va.sortColumn==1?a->status:va.sortColumn==2?a->kind:va.sortColumn==3?personName(a->ownerId):a->name,bv=va.sortColumn==1?b->status:va.sortColumn==2?b->kind:va.sortColumn==3?personName(b->ownerId):b->name;if(va.sortColumn==4)return va.ascending?a->cpu<b->cpu:a->cpu>b->cpu;return va.ascending?lower(av)<lower(bv):lower(bv)<lower(av);});
        for(const auto* d:sorted){
            xu::TableCell name;name.text=d->name;name.secondary=d->platform+(home?" · "+d->location:"");name.icon=deviceIcon(d->kind);name.onActivate=[this,key=d->id]{selectDevice(key);};
            xu::TableCell status;status.text=statusName(d->status);status.kind=xu::CellKind::Status;status.tone=statusTone(d->status);
            xu::TableCell cpu;cpu.text=metric(d->cpu);cpu.value=static_cast<float>(d->cpu);cpu.kind=xu::CellKind::Meter;cpu.tone=d->cpu>80?xu::Tone::Warning:home?xu::Tone::Accent:xu::Tone::Success;
            xu::TableCell action;action.kind=xu::CellKind::Action;action.icon=home?Icon::ChevronRight:Icon::More;action.onActivate=[this,key=d->id]{selectDevice(key);};
            xu::TableRow row;row.id=d->id;row.cells={name,status};
            if(home){row.cells.push_back(cpu);xu::TableCell latency;latency.text=metric(d->latency," мс");row.cells.push_back(latency);}
            else{xu::TableCell kind;kind.text=deviceKind(d->kind);row.cells.push_back(kind);xu::TableCell owner;owner.text=personName(d->ownerId);owner.secondary=departmentName(d->departmentId);row.cells.push_back(owner);row.cells.push_back(cpu);}
            row.cells.push_back(action);rows.push_back(std::move(row));tableRows.push_back({d->id,{d->name,d->platform,statusName(d->status),personName(d->ownerId),metric(d->cpu)}});
        }
        std::vector<xu::TableColumn> columns;
        if(home)columns={{"name","УСТРОЙСТВО",r.w*.47f,180},{"status","СОСТОЯНИЕ",r.w*.16f,80},{"cpu","CPU",r.w*.19f,95},{"latency","ОТКЛИК",0,66},{"action","",34,34}};
        else columns={{"0","УСТРОЙСТВО",r.w*.31f,210},{"1","СОСТОЯНИЕ",r.w*.11f,90},{"2","ТИП",r.w*.21f,140},{"3","НАЗНАЧЕНО",r.w*.17f,135},{"4","CPU",0,110},{"action","",36,36}};
        if(!tableSelections[id].empty()&&std::none_of(rows.begin(),rows.end(),[&](const auto& row){return row.id==tableSelections[id];})){if(tableSelected==tableSelections[id])tableSelected.clear();tableSelections[id].clear();}
        xu::TableOptions options;options.rowHeight=compact?47:62;options.singleClickActivate=true;options.controlledSelection=true;options.controlledSort=!home;options.selectedId=tableSelections[id];options.sortKey=home?"":std::to_string(view().sortColumn);options.ascending=view().ascending;options.onActivate=[this](std::string_view key){selectDevice(std::string(key));};options.onSelect=[this,id](std::string_view key){tableSelected=std::string(key);tableSelections[id]=tableSelected;};
        if(!home)options.onSort=[this](std::string_view key,bool asc){if(key=="action")return;view().sortColumn=std::stoi(std::string(key));view().ascending=asc;rebuild();};
        surface.table(id,r,std::move(columns),std::move(rows),options);
    }
    void notificationList(Rect r,int limit=4,std::string prefix="home-"){
        float y=r.y;int shown=0;for(const auto& item:snapshot.notifications){if(shown++>=limit)break;const float h=82;
            glyph(item.severity=="warning"||item.severity=="critical"?Icon::Warning:item.severity=="success"?Icon::CheckAll:Icon::Info,{r.x,y+8,15,15},item.severity=="warning"?theme.warning:item.severity=="critical"?theme.danger:item.severity=="success"?theme.mint:theme.muted);
            subtle(prefix+"event-"+item.id,item.title,{r.x+14,y,r.w-39,30},[this,key=item.id,title=item.title,body=item.text]{readNotifications.insert(key);rebuild();showText(title,body);},Icon::None,xu::Align::Start);
            label(item.text,{r.x+24,y+31,r.w-42,34},10,false,theme.muted);mono(item.time,{r.x+24,y+66,r.w-48,17},9);
            xu::ButtonOptions option;option.style=xu::ButtonStyle::Icon;option.icon=readNotifications.contains(item.id)?Icon::CheckAll:Icon::Check;
            surface.button(prefix+"read-"+item.id,{r.right()-22,y+4,24,26},"Прочитано",[this,key=item.id]{readNotifications.insert(key);rebuild();},option);y+=h+10;line(r.x,y-3,r.right(),y-3,theme.border.opacity(.65f));
        }
    }
    void home(){
        auto work=layout.workspace;const float pad=work.w<700?20.f:30.f;Rect r{work.x+pad,work.y+30,work.w-pad*2,work.h-50};
        const bool sidebar=r.w>1000;const float mainW=sidebar?r.w-338:r.w;const float sideX=r.x+mainW+52,sideW=sidebar?286:0;
        const float contentHeight=1100;
        surface.beginScroll("home-page",work,contentHeight);
        mono("ОБЗОР РАБОЧЕГО ПРОСТРАНСТВА",{r.x,r.y,r.w,20},10);
        static const std::array<std::string,4> title={"Инфраструктура под контролем","Рабочее пространство компании","Рабочее пространство команды","Моё рабочее пространство"};
        static const std::array<std::string,4> subtitle={"Устройства, подключения и события в едином пространстве.","Люди, рабочие места и запросы вашей организации.","Команда разработки, задачи и доступные ресурсы.","Ваши рабочие места, задачи и всё необходимое для работы."};
        const auto role=core.role();const auto roleIndex=static_cast<std::size_t>(role);
        label(title[roleIndex],{r.x,r.y+23,r.w-285,37},25,true);label(isDemo()?subtitle[roleIndex]:"Подключите доверенный сервис, чтобы открыть рабочее пространство.",{r.x,r.y+59,r.w-285,27},12,false,theme.muted);
        subtle("home-support","Поддержка",{r.right()-275,r.y+42,124,34},[this]{createRequest();},Icon::Help);primary("home-devices","Мои устройства",{r.right()-143,r.y+42,143,34},[this]{selectSection(1);views[1].context="mine";rebuild();},Icon::Monitor);
        std::vector<const em::Device*> devices;int online=0,total=0,warnings=0;for(const auto& d:snapshot.devices)if(org(d)){++total;if(matches(d.name+" "+d.platform,homeQuery))devices.push_back(&d);online+=d.status=="online";}
        for(const auto& n:snapshot.notifications)if(org(n)&&(n.severity=="warning"||n.severity=="critical"))++warnings;
        std::size_t scopeCount=0;if(role==em::Role::Employee){for(const auto& task:snapshot.tasks)if(org(task)&&task.status!="done")++scopeCount;}else if(role==em::Role::Lead){for(const auto& p:snapshot.people)if(org(p))++scopeCount;}else{for(const auto& o:snapshot.organizations)if(organizationFilter.empty()||o.id==organizationFilter)++scopeCount;}
        const auto scopeUnit=role==em::Role::Employee?"в работе":role==em::Role::Lead?"участника":scopeCount==1?"компания":"компании";
        int scopedActive=0;for(const auto& session:snapshot.sessions)if(org(session)&&session.status=="active"&&!locallyRevoked(session.id))++scopedActive;
        const std::array<std::string,4> captions={"Устройства в сети","Активные сеансы","Требуют внимания",role==em::Role::Employee?"Мои задачи":"Ваша область"};
        const std::array<std::string,4> values={std::to_string(online),scopedActive<10?"0"+std::to_string(scopedActive):std::to_string(scopedActive),warnings<10?"0"+std::to_string(warnings):std::to_string(warnings),std::to_string(scopeCount)};
        const std::array<Icon,4> icons={Icon::Monitor,Icon::Remote,Icon::Warning,role==em::Role::Employee?Icon::Check:Icon::Organization};
        for(int i=0;i<4;i++){const float x=r.x+r.w*i/4+static_cast<float>(i?24:0),width=r.w/4-24,y=r.y+104;if(i)line(x-24,y,x-24,y+85,theme.border);glyph(icons[i],{x,y+2,15,15});label(captions[i],{x+23,y,width-23,22},11,false,theme.muted);label(values[i],{x,y+25,110,43},34,false,i==2&&warnings?theme.warning:theme.text);if(i==0)label("/ "+std::to_string(total),{x+44,y+36,62,27},18,false,theme.muted);if(i==3)label(scopeUnit,{x+std::max(26.f,20.f*values[i].size()),y+43,width-26,21},11,false,theme.muted);label(i==0?"Доступны для работы":i==1?(scopedActive?"Под вашим контролем":"Готово к подключению"):i==2?(warnings?"События в вашей области":"Критических событий нет"):snapshot.persona.scopeLabel,{x,y+72,width,21},10,false,i==0?theme.mint:theme.muted);}
        line(r.x,r.y+214,r.right(),r.y+214,theme.border);
        label(role==em::Role::Employee?"Мои рабочие места":"Устройства и рабочие места",{r.x,r.y+240,310,25},16,true);mono(std::to_string(devices.size()),{r.x+247,r.y+245,40,18},10);
        subtle("home-all","Все устройства",{r.x+mainW-132,r.y+237,132,28},[this]{selectSection(1);},Icon::ChevronRight);
        xu::InputOptions search;search.leadingIcon=Icon::Search;search.placeholder="Найти устройство…";search.textStyle=theme.typography(12);surface.input("home-query",{r.x,r.y+277,std::min(360.f,mainW-140),34},homeQuery,[this](std::string value){homeQuery=std::move(value);rebuild();},search);label(std::to_string(devices.size())+" доступных",{r.x+mainW-95,r.y+286,95,20},10,false,theme.muted);
        std::vector<const em::Device*> first=devices;if(first.size()>7)first.resize(7);deviceTable("home-devices-table",first,{r.x,r.y+325,mainW,37+62.f*first.size()},true);
        float queueY=r.y+325+37+62.f*first.size()+28;line(r.x,queueY,r.x+mainW,queueY,theme.border);label(role==em::Role::Employee?"Мои задачи":"Рабочая очередь",{r.x,queueY+22,mainW-160,28},16,true);subtle("queue-open","Открыть очередь",{r.x+mainW-146,queueY+21,146,28},[this]{focus.select(3);views[3].context="tasks";rebuild();});int count=0;
        for(const auto& task:snapshot.tasks)if(org(task)&&count++<3){const float y=queueY+58+(count-1)*52;xu::ButtonOptions option;option.style=xu::ButtonStyle::Icon;option.icon=task.status=="done"?Icon::CheckAll:Icon::Circle;option.enabled=core.can("task.toggle",task.id);surface.button("task-"+task.id,{r.x,y+5,28,30},"Изменить статус",[this,id=task.id]{toggleTask(id);},option);label(task.title,{r.x+39,y+4,mainW-165,24},12);label(personName(task.ownerId),{r.x+39,y+27,mainW-165,20},10,false,theme.muted);mono(task.due,{r.x+mainW-120,y+9,120,28},10);line(r.x,y+48,r.x+mainW,y+48,theme.border.opacity(.65f));}
        if(sidebar){line(sideX-24,r.y+240,sideX-24,r.y+1020,theme.border);label("Последние события",{sideX,r.y+240,sideW-32,26},14,true);subtle("all-events","",{sideX+sideW-28,r.y+238,28,28},[this]{notificationsMenu();},Icon::Bell);notificationList({sideX,r.y+280,sideW,390});
            float y=r.y+685;label("Состояние сети",{sideX,y,sideW-60,25},14,true);if(isDemo()){mono("ДЕМО",{sideX+sideW-38,y+3,38,19},10);label("Сетевой трафик",{sideX,y+46,sideW-135,22},10,false,theme.muted);label("124",{sideX+sideW-86,y+35,47,37},24);label("Мбит/с",{sideX+sideW-40,y+49,40,19},10,false,theme.muted);
            const std::array<float,24> samples={.28f,.42f,.31f,.50f,.47f,.40f,.69f,.37f,.32f,.92f,.62f,.34f,.67f,.46f,.40f,.55f,.49f,.65f,.35f,.48f,.64f,.50f,.70f,.56f};
            for(int i=1;i<24;i++){float x0=sideX+(i-1)*sideW/23,x1=sideX+i*sideW/23;line(x0,y+141-samples[i-1]*55,x1,y+141-samples[i]*55,theme.mint,1.5f);line(x0,y+145-samples[(i+8)%24]*15,x1,y+145-samples[(i+9)%24]*15,theme.accent.opacity(.5f));}
            mono("00:00",{sideX,y+153,80,17},9);mono("12:00",{sideX+sideW/2-18,y+153,80,17},9);mono("24:00",{sideX+sideW-34,y+153,40,17},9);label("Демонстрационная выборка · 24 часа",{sideX,y+181,sideW,23},10,false,theme.muted);subtle("topology-open","Открыть топологию",{sideX,y+219,sideW,30},[this]{focus.select(2);views[2].context="topology";rebuild();},Icon::Network);
            }else{label("Нет данных от доверенного сервиса",{sideX,y+46,sideW,52},12,false,theme.muted);label("Сетевые измерения появятся после подключения инфраструктуры.",{sideX,y+113,sideW,80},11,false,theme.muted);}
            line(sideX,y+270,sideX+sideW,y+270,theme.border);label(em::roleName(core.role()),{sideX,y+292,sideW,26},13,true);label(snapshot.persona.scopeLabel,{sideX,y+324,sideW,24},11,false,theme.muted);subtle("my-permissions","Мои разрешения",{sideX,y+356,sideW,32},[this]{focus.select(4);views[4].context="permissions";rebuild();},Icon::Shield);}
        surface.endScroll();
    }


    void setting(Rect area,int index,std::string title,std::string value,std::string action,std::function<void()> callback,bool enabled=true){
        const float y=area.y+index*88;const float width=std::min(940.f,area.w);label(std::move(title),{area.x,y+17,width-235,24},13);label(std::move(value),{area.x,y+46,width-235,35},11,false,theme.muted);
        if(action=="Включить"||action=="Выключить"){xu::WidgetOptions option;option.enabled=enabled;surface.toggle("setting-"+view().context+"-"+std::to_string(index),{area.x+width-36,y+32,34,20},action=="Выключить",[fn=std::move(callback)](bool){fn();},option);}
        else button(std::move(action),{area.x+width-200,y+25,200,34},std::move(callback),Icon::None,false,enabled);
        line(area.x,y+86,area.x+width,y+86,theme.border.opacity(.75f));
    }
    void runTerminal(){const auto* d=device();if(!d)return;auto command=s(terminalDrafts[terminalInputKey]);if(command.empty())return;const auto id=d->id,key=snapshot.persona.id+":"+id;auto result=execute("terminal.run",id,{{"command",command}});auto& history=terminalHistory[key];if(result.clear)history.clear();else{history+="\r\n> "+command+"\r\n"+(result.ok?result.output:result.message)+"\r\n";trimHistory(history);}terminalDrafts[key].clear();rebuild();surface.setFocus("terminal-"+key);}
    void devices(){
        const auto* d=device();if(!d){const auto list=visibleDevices();heading(view().context=="mine"?"Мои устройства":"Все устройства",std::to_string(list.size())+" доступно в вашей области управления");auto r=body();
            xu::InputOptions options;options.leadingIcon=Icon::Search;options.placeholder="Поиск по имени, системе или владельцу";options.textStyle=theme.typography(12);surface.input("device-query",{r.x,r.y,r.w-206,34},view().query,[this](std::string value){view().query=std::move(value);rebuild();},options);
            button(deviceAvailability=="all"?"Все состояния":deviceAvailability=="online"?"В сети":"Не в сети",{r.right()-194,r.y,142,34},[this]{deviceAvailability=deviceAvailability=="all"?"online":deviceAvailability=="online"?"offline":"all";rebuild();},Icon::ChevronDown);
            label(std::to_string(list.size())+" из "+std::to_string(snapshot.devices.size()),{r.right()-44,r.y+8,44,22},11,false,theme.muted);
            deviceTable("device-list",list,{r.x,r.y+57,r.w,std::max(80.f,r.h-57)});return;}
        heading(d->name,d->platform+" · "+d->location);auto r=body();subtle("back-devices","К списку",{layout.workspace.right()-130,layout.workspace.y+55,105,32},[this]{views[1].selected.clear();rebuild();},Icon::ChevronLeft);
        const std::vector<std::tuple<std::string,std::string,Icon>> tabs={{"overview","Обзор",Icon::LayoutDashboard},{"desktop","Экран",Icon::Remote},{"terminal","Терминал",Icon::Terminal},{"files","Файлы",Icon::Folder},{"resources","Ресурсы",Icon::Cpu},{"services","Службы",Icon::Layers},{"network","Сеть",Icon::Network},{"journal","Журнал",Icon::File},{"settings","Настройки",Icon::Settings}};
        if(!contains(d->allowedTabs,views[1].tab))views[1].tab="overview";
        const auto count=std::max<std::size_t>(1,d->allowedTabs.size());const int columns=std::max(1,std::min(static_cast<int>(count),static_cast<int>(r.w/96.f)));const float tabw=r.w/columns;int index=0;
        for(const auto& [id,title,icon]:tabs)if(contains(d->allowedTabs,id)){surface.tab("device-tab-"+id,{r.x+(index%columns)*tabw,r.y+(index/columns)*38,tabw,38},title,icon,view().tab==id,[this,id]{views[1].tab=id;filePreview.clear();rebuild();});++index;}
        const float tabHeight=((index+columns-1)/columns)*38.f+24;r.y+=tabHeight;r.h-=tabHeight;const auto tab=view().tab;
        if(tab=="overview"){
            surface.beginScroll("device-overview-page",r,std::max(r.h,560.f));ScrollFinish scrollFinish{surface};
            const float left=r.w>700?r.w*.55f:r.w;label("Сведения об устройстве",{r.x,r.y,left,28},14,true);float y=r.y+46;
            const std::vector<std::pair<std::string,std::string>> detail={{"Состояние",statusName(d->status)},{"Операционная система",d->osVersion.empty()?d->platform:d->osVersion},{"Назначено",personName(d->ownerId)},{"Подразделение",departmentName(d->departmentId)},{"Расположение",d->location},{"Модель",d->model},{"Адрес",d->address.empty()?"Недоступен в вашей области":d->address},{"Время работы",d->uptime}};
            for(const auto& [key,value]:detail){label(key,{r.x,y,left*.42f,27},11,false,theme.muted);label(value,{r.x+left*.42f,y,left*.58f-20,30},12);line(r.x,y+35,r.x+left-24,y+35,theme.border.opacity(.6f));y+=46;}
            if(r.w>700){float rx=r.x+left+28,width=r.w-left-28;glyph(deviceIcon(d->kind),{rx,r.y+4,42,42},theme.accent);label(deviceKind(d->kind),{rx+58,r.y+7,width-58,28},16,true);surface.badge({rx+58,r.y+38,120,23},statusName(d->status),statusTone(d->status));label("Ресурсы",{rx,r.y+88,width,25},14,true);
                std::array<std::pair<std::string,int>,3> readings={{{"Процессор",d->cpu},{"Оперативная память",d->memory},{"Хранилище",d->disk}}};int i=0;for(const auto& [name,value]:readings){float yy=r.y+135+i++*79;label(name,{rx,yy,width-70,25},11,false,theme.muted);mono(metric(value),{rx+width-50,yy,50,24},12,theme.text);shape({rx,yy+35,width,3},theme.border);if(value>=0)shape({rx,yy+35,width*std::clamp(value,0,100)/100.f,3},value>80?theme.warning:theme.mint);}
                if(contains(d->allowedTabs,"desktop"))primary("device-connect","Удалённый экран",{rx,r.y+397,width,36},[this]{views[1].tab="desktop";rebuild();},Icon::Remote);
            }return;
        }
        if(tab=="desktop"){remote(*d,r);return;}
        if(tab=="terminal"){auto key=snapshot.persona.id+":"+d->id;auto& history=terminalHistory[key];if(history.empty())history="Демонстрационный терминал\r\nКоманды не выполняются в локальной или удалённой ОС. Введите help.\r\n";text(history,{r.x,r.y,r.w,std::max(70.f,r.h-58)});ensureInput({r.x,r.bottom()-42,r.w-124,34});button("Выполнить",{r.right()-114,r.bottom()-42,114,34},[this]{runTerminal();},Icon::Terminal);return;}
        if(tab=="files"){files(*d,r);return;}
        if(tab=="resources"){int i=0;for(const auto& [title,value]:std::array<std::pair<std::string,int>,3>{{{"Процессор",d->cpu},{"Оперативная память",d->memory},{"Хранилище",d->disk}}}){float y=r.y+i++*110;label(title,{r.x,y,r.w-100,29},16,true);label(metric(value),{r.right()-80,y,80,29},18,false,theme.mint);shape({r.x,y+49,r.w,4},theme.border);if(value>=0)shape({r.x,y+49,r.w*std::clamp(value,0,100)/100.f,4},value>80?theme.warning:theme.accent);}label("Демонстрационная выборка",{r.x,r.y+345,r.w,24},11,false,theme.muted);return;}
        if(tab=="services"){std::vector<TableRow> rows;for(const auto& v:d->services)rows.push_back({v.id,{v.name,v.enabled?"Работает":"Остановлена",v.description}});table({"СЛУЖБА","СОСТОЯНИЕ","НАЗНАЧЕНИЕ"},rows,{r.x,r.y,r.w,r.h-50},[this,id=d->id](const auto& service){toggleService(id,service);});button("Переключить выбранную",{r.x,r.bottom()-38,235,34},[this,id=d->id]{toggleService(id,selectedRow());},Icon::Power,false,core.can("service.toggle",d->id));return;}
        if(tab=="network"){table({"ПАРАМЕТР","ЗНАЧЕНИЕ"},{{"adapter",{"Адаптер",d->adapter}},{"address",{"Адрес",d->address.empty()?"Недоступен в вашей области":d->address}},{"latency",{"Отклик",metric(d->latency," мс")}},{"status",{"Состояние",statusName(d->status)}}},{r.x,r.y,r.w,r.h-52});button("Диагностика демосети",{r.x,r.bottom()-38,245,34},[this,id=d->id]{diagnoseNetwork(id);},Icon::Activity,false,core.can("network.diagnose",d->id)&&d->status!="offline");return;}
        if(tab=="journal"){std::vector<TableRow> rows;for(const auto& v:d->logs)rows.push_back({v.id,{v.time,v.level,v.message}});table({"ВРЕМЯ","УРОВЕНЬ","СОБЫТИЕ"},rows,r);return;}
        if(tab=="settings"){setting(r,0,"Имя устройства",d->name,"Изменить",[this,id=d->id,name=d->name,version=d->version]{Prompt p;p.a=w(name);if(p.run(window,L"Имя демонстрационного устройства",L"Новое имя")){execute("device.update",id,{{"name",s(p.a)}},version);rebuild();}});setting(r,1,"Перезапуск","Изменяет только демонстрационную модель","Перезапустить",[this,id=d->id,version=d->version]{execute("device.restart",id,{},version);rebuild();});}
    }
    bool diagnoseNetwork(std::string id={}){
        if(id.empty()){openModal("diagnostics");rebuild();return false;}
        if(!core.can("network.diagnose",id)){say("Диагностика недоступна в вашей области");return false;}auto result=execute("network.diagnose",id,{{"kind","ping"}});if(!quiet)showText("Диагностика",result.output.empty()?result.message:result.output);rebuild();return result.ok;
    }
    std::vector<const em::Device*> visibleNetworkDevices() const{std::vector<const em::Device*> result;for(const auto& d:snapshot.devices)if(org(d)&&matches(d.name+" "+d.platform,views[2].query))result.push_back(&d);return result;}
    void network(){
        static const std::map<std::string,std::string> names={{"overview","Обзор сети"},{"nodes","Узлы EmergMesh"},{"topology","Топология"},{"connections","Подключения"},{"vpn","VPN"},{"resources","Сетевые ресурсы"},{"diagnostics","Диагностика"},{"policies","Политики доступа"}};
        const auto key=view().context;const auto nodes=visibleNetworkDevices();std::set<std::string> ids;for(const auto* d:nodes)ids.insert(d->id);std::size_t edgeCount=0;for(const auto& edge:snapshot.connections)edgeCount+=ids.contains(edge.source)&&ids.contains(edge.target);heading(names.contains(key)?names.at(key):"Сеть",std::to_string(nodes.size())+" узлов · "+std::to_string(edgeCount)+" соединений · "+snapshot.persona.scopeLabel);auto r=body();
        if(key=="policies"){policies(r);return;}
        if(key=="vpn"){setting(r,0,"Демонстрационный VPN",vpn?"Включён в синтетической модели":"Выключен в синтетической модели",vpn?"Выключить":"Включить",[this]{vpn=!vpn;rebuild();});label("Реальный туннель требует доверенного сервиса и отдельного адаптера.",{r.x,r.y+130,r.w,44},12,false,theme.muted);return;}
        if(key=="diagnostics"){label("Проверка видимых соединений",{r.x,r.y,r.w,30},18,true);label("Выберите доступный узел. Проверка выполняется внутри синтетической модели.",{r.x,r.y+42,r.w,48},12,false,theme.muted);button("Выбрать узел для диагностики",{r.x,r.y+112,290,36},[this]{diagnoseNetwork();},Icon::Activity);return;}
        if(key=="nodes"||key=="resources"){deviceTable("network-nodes",nodes,r);return;}
        if(key=="overview"||key=="topology"){topology(r);return;}
        connections(r);
    }
    void connections(Rect r){std::vector<TableRow> rows;for(const auto& edge:snapshot.connections){auto name=[&](const std::string& id){for(const auto& d:snapshot.devices)if(d.id==id&&org(d)&&matches(d.name+" "+d.platform,views[2].query))return d.name;return std::string{};};const auto from=name(edge.source),to=name(edge.target);if(from.empty()||to.empty())continue;rows.push_back({edge.id,{from,to,statusName(edge.status),metric(edge.latency," мс"),edge.bandwidth<1?"—":std::to_string(edge.bandwidth)+" Мбит/с",edge.protocol}});}table({"ОТКУДА","КУДА","СОСТОЯНИЕ","ЗАДЕРЖКА","КАНАЛ","ПРОТОКОЛ"},rows,r);}
    void topology(Rect r){
        const auto viewport=r;surface.beginScroll("network-page",viewport,1040);auto devices=visibleNetworkDevices();if(!view().selected.empty()&&std::none_of(devices.begin(),devices.end(),[&](const auto* d){return d->id==view().selected;}))view().selected.clear();
        xu::InputOptions search;search.leadingIcon=Icon::Search;search.placeholder="Найти устройство в сети";search.textStyle=theme.typography(12);surface.input("network-query",{r.x,r.y,std::min(330.f,r.w*.45f),34},view().query,[this](std::string value){view().query=std::move(value);rebuild();},search);label(std::to_string(devices.size())+" узлов в текущем представлении",{r.x+std::min(330.f,r.w*.45f)+12,r.y+7,r.w*.5f,24},11,false,theme.muted);
        const bool inspector=!view().selected.empty()&&r.w>760;const float inspectWidth=inspector?280:0;
        Rect graph{r.x,r.y+54,r.w-inspectWidth,432};surface.outline(graph,theme.border);graphHit=graph;graphHit.y-=surface.scrollOffset("network-page");const float hitLeft=std::max(graphHit.x,viewport.x),hitTop=std::max(graphHit.y,viewport.y),hitRight=std::min(graphHit.right(),viewport.right()),hitBottom=std::min(graphHit.bottom(),viewport.bottom());graphHit={hitLeft,hitTop,std::max(0.f,hitRight-hitLeft),std::max(0.f,hitBottom-hitTop)};graphNodes.clear();
        std::vector<std::string> order={"pve-core","ws-anna","mesh-gateway","ws-daniel","research-node","dev-build","ws-irina","lxc-dev","storage","phone-anna","ws-eva","ws-max","vm-anna","vm-stage","ipmi-node"};
        std::stable_sort(devices.begin(),devices.end(),[&](const auto* a,const auto* b){auto score=[&](const auto* d){auto it=std::find(order.begin(),order.end(),d->id);return it==order.end()?order.size():static_cast<size_t>(it-order.begin());};return score(a)<score(b);});
        const int cols=std::max(2,static_cast<int>(graph.w/205));const int rows=std::max(1,(static_cast<int>(devices.size())+cols-1)/cols);const float gridWidth=std::min(graph.w-48,cols*184.f),gridHeight=std::min(graph.h-64,rows*90.f);std::map<std::string,Rect> positions;
        surface.pushClip({graph.x+1,graph.y+1,graph.w-2,graph.h-2});
        for(size_t i=0;i<devices.size();i++){const float nodeW=std::min(150.f,graph.w/cols-24),nodeH=46;float x=graph.x+graph.w/2+((i%cols+.5f)*gridWidth/cols-gridWidth/2)*graphZoom+graphOffsetX;float y=graph.y+graph.h/2+((i/cols+.5f)*gridHeight/rows-gridHeight/2)*graphZoom+graphOffsetY;positions[devices[i]->id]={x-nodeW/2,y-nodeH/2,nodeW,nodeH};}
        for(const auto& edge:snapshot.connections)if(positions.contains(edge.source)&&positions.contains(edge.target)){auto a=positions[edge.source],b=positions[edge.target];const bool selected=edge.source==view().selected||edge.target==view().selected;line(a.x+a.w/2,a.y+a.h/2,b.x+b.w/2,b.y+b.h/2,selected?theme.accent:theme.border,selected?1.5f:1.f);}
        for(const auto* d:devices){auto p=positions[d->id];auto hit=p;hit.y-=surface.scrollOffset("network-page");graphNodes.push_back(hit);surface.rect(p,theme.surface,3);xu::ButtonOptions option;option.secondary=d->platform;option.style=xu::ButtonStyle::Normal;option.selected=view().selected==d->id;option.textSize=10;option.textWeight=400;option.textAlign=xu::Align::Start;surface.button("node-"+d->id,p,d->name,[this,id=d->id]{views[2].selected=views[2].selected==id?"":id;rebuild();},option);shape({p.x+6,p.y+12,3,3},d->status=="offline"?theme.muted:d->status=="warning"?theme.warning:theme.mint,false,2);}
        surface.popClip();
        Rect toolbar{graph.right()-170,graph.y+10,160,40};auto toolbarHit=toolbar;toolbarHit.y-=surface.scrollOffset("network-page");graphNodes.push_back(toolbarHit);shape(toolbar,theme.chrome);surface.outline(toolbar,theme.border);
        subtle("zoom-out","−",{toolbar.x,toolbar.y,33,40},[this]{graphZoom=std::max(.55f,graphZoom-.15f);rebuild();});mono(std::to_string(static_cast<int>(std::lround(graphZoom*100)))+"%",{toolbar.x+41,toolbar.y+13,42,22},11,theme.text);subtle("zoom-in","+",{toolbar.x+83,toolbar.y,33,40},[this]{graphZoom=std::min(1.7f,graphZoom+.15f);rebuild();});subtle("zoom-fit","",{toolbar.x+122,toolbar.y+4,32,32},[this]{graphZoom=1;graphOffsetX=graphOffsetY=0;rebuild();},Icon::Maximize);
        if(inspector){float x=graph.right()+20,y=graph.y+20;const em::Device* selected=nullptr;for(const auto* d:devices)if(d->id==view().selected)selected=d;if(selected){glyph(deviceIcon(selected->kind),{x,y,35,35},theme.accent);label(selected->name,{x,y+53,inspectWidth-36,53},16,true);surface.badge({x,y+110,130,25},statusName(selected->status),statusTone(selected->status));label(selected->platform,{x,y+158,inspectWidth-36,28},12,false,theme.muted);label(selected->address,{x,y+194,inspectWidth-36,28},12,false,theme.muted);button("Открыть устройство",{x,y+246,inspectWidth-40,34},[this,id=selected->id]{selectDevice(id);},Icon::Monitor);subtle("clear-node","Закрыть сведения",{x,y+292,inspectWidth-40,30},[this]{view().selected.clear();rebuild();},Icon::Close);}}
        surface.badge({r.x,graph.bottom()+13,90,24},"В сети",xu::Tone::Success);surface.badge({r.x+100,graph.bottom()+13,150,24},"Требует внимания",xu::Tone::Warning);surface.badge({r.x+260,graph.bottom()+13,155,24},"Нет соединения",xu::Tone::Neutral);if(r.w>720)label("Перетащите схему · Ctrl + колесо: масштаб",{r.right()-250,graph.bottom()+13,250,24},10,false,theme.muted);line(r.x,graph.bottom()+51,r.right(),graph.bottom()+51,theme.border);label("Сетевые соединения",{r.x,graph.bottom()+73,r.w,28},14,true);connections({r.x,graph.bottom()+115,r.w,390});surface.endScroll();
    }


    void personProfile(const em::Person& p){
        heading(p.name,p.title+" · "+departmentName(p.departmentId));auto r=body();subtle("back-people","К сотрудникам",{layout.workspace.right()-180,layout.workspace.y+55,155,32},[this]{views[3].selected.clear();rebuild();},Icon::ChevronLeft);
        const std::array<std::pair<std::string,std::string>,7> tabs={{{"overview","Профиль"},{"devices","Устройства"},{"schedule","Расписание"},{"tasks","Задачи"},{"requests","Заявки"},{"reports","Отчёты"},{"permissions","Разрешения"}}};const int columns=std::max(1,std::min(7,static_cast<int>(r.w/100.f)));const float tw=r.w/columns;int index=0;
        for(const auto& [id,title]:tabs){surface.tab("person-tab-"+id,{r.x+(index%columns)*tw,r.y+(index/columns)*38,tw,38},title,Icon::None,view().tab==id,[this,id]{view().tab=id;rebuild();});++index;}const float tabHeight=((index+columns-1)/columns)*38.f+24;r.y+=tabHeight;r.h-=tabHeight;
        if(view().tab=="devices"){std::vector<const em::Device*> nodes;for(const auto& d:snapshot.devices)if(d.ownerId==p.id)nodes.push_back(&d);deviceTable("person-devices",nodes,r);return;}
        if(view().tab=="tasks"){std::vector<TableRow> rows;for(const auto& t:snapshot.tasks)if(t.ownerId==p.id)rows.push_back({t.id,{t.title,statusName(t.status),t.priority,t.due}});table({"ЗАДАЧА","СТАТУС","ПРИОРИТЕТ","СРОК"},rows,r,[this](const auto& id){toggleTask(id);});return;}
        if(view().tab=="requests"){std::vector<TableRow> rows;for(const auto& t:snapshot.requests)if(t.ownerId==p.id)rows.push_back({t.id,{t.title,statusName(t.decision.empty()?t.status:t.decision),t.priority,t.createdAt}});table({"ЗАЯВКА","СОСТОЯНИЕ","ПРИОРИТЕТ","СОЗДАНА"},rows,r);return;}
        if(view().tab=="reports"){std::vector<TableRow> rows;for(const auto& t:snapshot.reports)if(t.organizationId==p.organizationId)rows.push_back({t.id,{t.title,t.period,t.value,t.trend}});table({"ОТЧЁТ","ПЕРИОД","ЗНАЧЕНИЕ","ИЗМЕНЕНИЕ"},rows,r);return;}
        if(view().tab=="permissions"){if(p.id==snapshot.persona.id)permissions(r);else{label("Назначенная роль",{r.x,r.y,r.w,30},15,true);label(em::roleName(p.role),{r.x,r.y+45,r.w,27},13);label("Подробные полномочия другого сотрудника доступны только после проверки доверенным сервисом.",{r.x,r.y+91,r.w,70},12,false,theme.muted);}return;}
        if(view().tab=="schedule"){label("Рабочее расписание",{r.x,r.y,r.w,28},16,true);label(p.schedule,{r.x,r.y+48,r.w,35},22);label(p.location,{r.x,r.y+100,r.w,27},12,false,theme.muted);return;}
        surface.beginScroll("person-overview-page",r,std::max(r.h,560.f));ScrollFinish scrollFinish{surface};
        const float left=r.w>700?r.w*.51f:r.w;label("Основная информация",{r.x,r.y,left,28},14,true);float y=r.y+46;
        for(const auto& [key,value]:std::vector<std::pair<std::string,std::string>>{{"Должность",p.title},{"Подразделение",departmentName(p.departmentId)},{"Email",p.email},{"Расположение",p.location},{"Рабочее время",p.schedule},{"Роль",em::roleName(p.role)}}){label(key,{r.x,y,left*.36f,26},11,false,theme.muted);label(value,{r.x+left*.36f,y,left*.64f-22,28},12);line(r.x,y+37,r.x+left-24,y+37,theme.border.opacity(.65f));y+=51;}
        if(r.w>700){float right=r.x+left+28,width=r.w-left-28;label("Назначенные рабочие места",{right,r.y,width,28},14,true);y=r.y+47;for(const auto& d:snapshot.devices)if(d.ownerId==p.id){glyph(deviceIcon(d.kind),{right,y+9,28,28},theme.muted);subtle("person-node-"+d.id,d.name,{right+28,y,width-28,29},[this,id=d.id]{selectDevice(id);},Icon::None,xu::Align::Start);label(d.platform,{right+40,y+31,width-40,22},10,false,theme.muted);line(right,y+66,right+width,y+66,theme.border.opacity(.65f));y+=82;}}
    }
    void organization(){
        if(const auto* p=person()){personProfile(*p);return;}
        const auto key=view().context;const std::map<std::string,std::string> names={{"overview","Организация"},{"people","Сотрудники"},{"tasks","Рабочие задачи"},{"schedule","Расписание"},{"requests","Заявки"},{"reports","Отчёты"},{"permissions","Роли и разрешения"}};
        heading(names.contains(key)?names.at(key):"Подразделение",snapshot.persona.scopeLabel+" · "+std::to_string(snapshot.people.size())+" сотрудников в доступной области");auto r=body();
        if(key=="permissions"){permissions(r);return;}
        if(key=="tasks"){std::vector<TableRow> rows;for(const auto& t:snapshot.tasks)if(org(t)&&matches(t.title,view().query))rows.push_back({t.id,{t.title,statusName(t.status),personName(t.ownerId),t.due}});table({"ЗАДАЧА","СТАТУС","НАЗНАЧЕНО","СРОК"},rows,{r.x,r.y,r.w,r.h-52},[this](const auto& id){toggleTask(id);});button("Изменить статус",{r.x,r.bottom()-36,190,34},[this]{toggleTask(selectedRow());},Icon::Check);return;}
        if(key=="requests"){
            button("Создать заявку",{layout.workspace.right()-190,layout.workspace.y+56,165,34},[this]{createRequest();},Icon::Plus);float y=r.y;
            surface.beginScroll("requests-page",r,std::max(r.h,snapshot.requests.size()*142.f));
            for(const auto& request:snapshot.requests)if(org(request)&&matches(request.title,view().query)){label(request.title,{r.x,y+14,r.w-230,28},14,true);label(personName(request.ownerId)+" · "+request.createdAt,{r.x,y+47,r.w-230,22},10,false,theme.muted);label(request.description,{r.x,y+80,r.w-230,48},12,false,theme.muted);surface.badge({r.right()-150,y+16,150,26},statusName(request.decision.empty()?request.status:request.decision),statusTone(request.status));
                if(core.can("request.resolve",request.id)){subtle("approve-"+request.id,"Согласовать",{r.right()-213,y+66,106,32},[this,id=request.id,version=request.version]{execute("request.resolve",id,{{"decision","approved"}},version);rebuild();},Icon::Check);subtle("reject-"+request.id,"Отклонить",{r.right()-105,y+66,105,32},[this,id=request.id,version=request.version]{execute("request.resolve",id,{{"decision","rejected"}},version);rebuild();},Icon::Close);}line(r.x,y+137,r.right(),y+137,theme.border);y+=142;}
            surface.endScroll();return;
        }
        if(key=="reports"){float y=r.y;surface.beginScroll("reports-page",r,std::max(r.h,snapshot.reports.size()*125.f));for(const auto& report:snapshot.reports)if(org(report)){glyph(Icon::Chart,{r.x,y+13,26,26},theme.accent);label(report.title,{r.x+43,y+8,r.w-230,28},14,true);label(report.period,{r.x+43,y+42,r.w-230,22},10,false,theme.muted);label(report.description,{r.x+43,y+73,r.w-230,40},11,false,theme.muted);label(report.value,{r.right()-160,y+9,160,40},22,true);label(report.trend,{r.right()-160,y+56,160,27},11,false,theme.mint);line(r.x,y+119,r.right(),y+119,theme.border);y+=125;}surface.endScroll();return;}
        xu::InputOptions search;search.leadingIcon=Icon::Search;search.placeholder="Сотрудник, должность или подразделение";search.textStyle=theme.typography(12);surface.input("people-query",{r.x,r.y,r.w-140,34},view().query,[this](std::string value){view().query=std::move(value);rebuild();},search);button(peopleStatus=="all"?"Все статусы":statusName(peopleStatus),{r.right()-128,r.y,128,34},[this]{openModal("people-filter");rebuild();},Icon::ChevronDown);
        std::vector<xu::TableRow> rows;
        for(const auto& p:snapshot.people){if((peopleStatus!="all"&&p.status!=peopleStatus)||!org(p)||!matches(p.name+" "+p.title+" "+departmentName(p.departmentId),view().query))continue;if(key.starts_with("department:")&&p.departmentId!=key.substr(11))continue;
            xu::TableCell name;name.text=p.name;name.secondary=p.title;name.avatar=p.initials;
            xu::TableCell department;department.text=departmentName(p.departmentId);for(const auto& o:snapshot.organizations)if(o.id==p.organizationId)department.secondary=o.name;
            xu::TableCell status;status.text=statusName(p.status);status.kind=xu::CellKind::Status;status.tone=statusTone(p.status);
            xu::TableCell role;role.text=em::roleName(p.role);xu::TableCell schedule;schedule.text=p.schedule;xu::TableCell action;action.kind=xu::CellKind::Action;action.icon=Icon::ChevronRight;action.onActivate=[this,id=p.id]{views[3].selected=id;views[3].tab="overview";rebuild();};
            rows.push_back({p.id,{name,department,status,role,schedule,action}});
        }
        xu::TableOptions options;options.rowHeight=compact?47:62;options.singleClickActivate=true;options.onActivate=[this](std::string_view id){views[3].selected=std::string(id);views[3].tab="overview";rebuild();};
        surface.table("people-list",{r.x,r.y+57,r.w,std::max(80.f,r.h-57)},{{"name","СОТРУДНИК",r.w*.30f,210},{"department","ПОДРАЗДЕЛЕНИЕ",r.w*.16f,115},{"status","СТАТУС",r.w*.1f,80},{"role","РОЛЬ",r.w*.25f,140},{"schedule","РАБОЧЕЕ ВРЕМЯ",0,105},{"action","",30,30}},std::move(rows),options);
    }
    void system(){
        if(view().context!="appearance"){systemLegacy();return;}
        heading("Внешний вид","Тема и плотность вашего рабочего пространства");auto r=body();surface.beginScroll("appearance-page",r,650);label("Цветовая тема",{r.x,r.y,r.w,26},13,true);label("Общая палитра ExoUI для всех Companion-приложений.",{r.x,r.y+31,r.w,27},11,false,theme.muted);
        const float cardW=std::min(205.f,(r.w-18)/2);
        xu::themeChoice(surface,"theme-obsidian",{r.x,r.y+80,cardW,150},xu::Appearance::Obsidian,settings.theme!="light",theme,[this]{settings.theme="dark";save();applyTheme();});
        xu::themeChoice(surface,"theme-daylight",{r.x+cardW+18,r.y+80,cardW,150},xu::Appearance::Daylight,settings.theme=="light",theme,[this]{settings.theme="light";save();applyTheme();});
        Rect below{r.x,r.y+260,r.w,390};setting(below,0,"Плотность элементов",compact?"Компактная · строки 47 DIP":"Комфортная · строки 62 DIP",compact?"Комфортная":"Компактная",[this]{compact=!compact;settings.compact=compact;save();applyTheme();});
        setting(below,1,"Анимации",settings.reducedMotion?"Движение уменьшено":"Плавные состояния компонентов",settings.reducedMotion?"Включить":"Уменьшить",[this]{settings.reducedMotion=!settings.reducedMotion;save();applyTheme();});setting(below,2,"Полноэкранный режим","F11 · положение окна восстанавливается",fullscreen?"В окне":"Развернуть",[this]{toggleFullscreen();});setting(below,3,"Масштаб интерфейса",std::to_string(static_cast<int>(dpi))+" DPI · Per-Monitor V2","Сведения",[this]{showText("Масштаб интерфейса","Окно автоматически использует DPI текущего монитора. Компоновка и векторы ExoUI рассчитываются в независимых от DPI единицах.");});surface.endScroll();
    }


    void save(){std::string error;if(!agent.saveSettings(settings,&error)&&!error.empty())banner=error;}

    bool commitSettings(os::Settings candidate){std::string error;if(!agent.saveSettings(candidate,&error)){banner=error.empty()?"Настройки не сохранены":error;rebuild();return false;}settings=std::move(candidate);agent.setPreferences(settings);return true;}

    void say(std::string value,bool notify=false){banner=std::move(value);if(notify&&!quiet)agent.notify("EmergMesh Companion",banner);if(!quiet)agent.playTone(os::Tone::Complete);rebuild();}

    em::Result execute(std::string action,std::string id={},std::map<std::string,std::string> data={},std::optional<std::uint64_t> version={}){
        em::Command command{};command.action=std::move(action);command.target=std::move(id);command.input=std::move(data);command.expectedInstanceId=snapshot.instanceId;command.expectedVersion=version;
        command.requestId="native-"+std::to_string(GetCurrentProcessId())+"-"+std::to_string(GetTickCount64())+"-"+std::to_string(++commandNumber);
        auto result=core.execute(command);applySnapshot(result.snapshot);
        if(!result.message.empty())banner=result.message;else if(!result.ok)banner=result.error;
        if(!quiet&&!banner.empty())agent.notify("EmergMesh Companion",banner,result.ok?os::NotificationKind::Info:os::NotificationKind::Error);
        return result;
    }
    bool stopAll(bool announce=true){
        std::set<std::string> devices;for(const auto& item:snapshot.sessions)if((item.status=="active"||item.status=="pending")&&contains(item.allowedActions,"session.stop")){devices.insert(item.deviceId);locallyStopped.insert(revocationKey(item.id));pendingStops.insert(revocationKey(item.deviceId));}
        if(!exitRequested)rebuild();std::string failure;for(const auto& id:devices){auto result=execute("session.stop",id,{{"local","true"}});if(result.ok)pendingStops.erase(revocationKey(id));else if(failure.empty())failure=result.message.empty()?result.error:result.message;}
        if(announce){if(!failure.empty())say("Локальный доступ прекращён. Сервис не подтвердил остановку: "+failure,true);else say(devices.empty()?"Нет доступных сеансов для остановки":"Остановка подтверждена моделью. Новое подключение требует нового согласия.",true);}return failure.empty();
    }

    void stopDevice(const std::string& id){for(const auto& item:snapshot.sessions)if(item.deviceId==id)locallyStopped.insert(revocationKey(item.id));pendingStops.insert(revocationKey(id));rebuild();auto result=execute("session.stop",id,{{"local","true"}});if(result.ok)pendingStops.erase(revocationKey(id));else banner="Локальный доступ прекращён. Сервис не подтвердил остановку: "+result.message;rebuild();}

    void remote(const em::Device& d,Rect r){
        const em::Session* session=nullptr;for(const auto& item:snapshot.sessions)if(item.deviceId==d.id&&!locallyRevoked(item.id)&&(item.status=="pending"||item.status=="active")){if(!session||item.userId==snapshot.persona.id)session=&item;if(item.userId==snapshot.persona.id)break;}
        const bool own=session&&session->userId==snapshot.persona.id;
        label(session?statusName(session->status)+(own?"":" · другой пользователь"):"Готов к подключению",{r.x,r.y,r.w-155,28},16,true,session?theme.mint:theme.text);
        button("Полный экран",{r.right()-145,r.y,145,30},[this]{toggleFullscreen();},Icon::Maximize);
        const auto quality=nextSessionQuality=="quality"?"Качество":nextSessionQuality=="performance"?"Скорость":"Баланс";
        button(std::string("Новый: ")+quality,{r.x,r.y+38,175,32},[this]{nextSessionQuality=nextSessionQuality=="balanced"?"quality":nextSessionQuality=="quality"?"performance":"balanced";rebuild();},Icon::Activity);
        button(nextSessionAudio?"Звук: вкл · демо":"Звук: выкл · демо",{r.x+184,r.y+38,180,32},[this]{nextSessionAudio=!nextSessionAudio;rebuild();},Icon::Activity,nextSessionAudio);
        const float contentY=r.y+84,controlsY=std::max(contentY+76,r.bottom()-92);
        if(stopPending(d.id)){label("Локальный доступ заблокирован",{r.x,contentY,r.w,30},19,true,theme.warning);label("Остановка ещё не подтверждена моделью. Новое подключение запрещено до подтверждения.",{r.x,contentY+36,r.w,50},13,false,theme.muted);button("Повторить остановку",{r.x,controlsY,225,34},[this,id=d.id]{stopDevice(id);},Icon::Stop,false,core.can("session.stop",d.id));return;}
        if(!session||!own){
            label(session?"Доступен собственный запрос на подключение":"Демонстрационный удалённый экран",{r.x,contentY,r.w,27},18,true);
            label("Синтетическая модель. Реальный экран и ввод не передаются.",{r.x,contentY+31,r.w,32},13,false,theme.muted);
            button("Запросить свой сеанс",{r.x,controlsY,215,34},[this,id=d.id]{execute("session.request",id,{{"quality",nextSessionQuality},{"audio",nextSessionAudio?"true":"false"}});rebuild();},Icon::Play,false,!uiFaulted&&core.can("session.request",d.id)&&d.status!="offline");
            if(session&&session->status=="pending"&&contains(session->allowedActions,"session.consent"))button("Демо: разрешить владельцем",{r.x+227,controlsY,std::max(160.f,r.w-227),34},[this,id=session->id]{execute("session.consent",id,{{"approved","true"},{"demoOwnerConsent","true"}});rebuild();},Icon::Check);
        }else if(session->status=="pending"){
            label("Ожидание явного согласия владельца",{r.x,contentY,r.w,30},19,true);label("Кнопки ниже моделируют решение на устройстве владельца.",{r.x,contentY+35,r.w,35},13,false,theme.muted);
            if(contains(session->allowedActions,"session.consent")){button("Демо: разрешить владельцем",{r.x,controlsY,std::min(285.f,r.w*.65f),34},[this,id=session->id]{execute("session.consent",id,{{"approved","true"},{"demoOwnerConsent","true"}});rebuild();},Icon::Check);button("Отклонить",{r.x+std::min(285.f,r.w*.65f)+10,controlsY,std::max(100.f,r.w-std::min(285.f,r.w*.65f)-10),34},[this,id=session->id]{execute("session.consent",id,{{"approved","false"},{"demoOwnerConsent","true"}});rebuild();},Icon::Close);}
        }else{
            shape({r.x,contentY,r.w,std::max(75.f,controlsY-contentY-8)},theme.surface);glyph(Icon::Device,{r.x+15,contentY+13,42,42},theme.accent);label(d.name+" · синтетический экран",{r.x+72,contentY+10,r.w-85,30},18,true);label("ДЕМО · владелец видит подключение · "+session->quality,{r.x+72,contentY+42,r.w-85,30},12,false,theme.mint);
            float x=r.x;if(contains(d.allowedTabs,"files")){button("Файлы",{x,controlsY,128,34},[this]{views[1].tab="files";rebuild();},Icon::Folder);x+=140;}if(contains(d.allowedTabs,"terminal"))button("Терминал",{x,controlsY,145,34},[this]{views[1].tab="terminal";rebuild();},Icon::Terminal);
        }
        if(session&&contains(session->allowedActions,"session.stop"))button("Прекратить на устройстве",{r.x,r.bottom()-45,255,32},[this,id=d.id]{stopDevice(id);},Icon::Stop);
        label("Ctrl + Alt + Q · локальная остановка · новое подключение требует нового согласия",{r.x,r.bottom()-5,r.w,28},11,false,theme.muted);
    }

    void toggleService(const std::string& deviceId,const std::string& serviceId){if(!core.can("service.toggle",deviceId)){say("Недостаточно разрешений для изменения службы");return;}for(const auto& d:snapshot.devices)if(d.id==deviceId)for(const auto& service:d.services)if(service.id==serviceId){const auto enabled=service.enabled?"false":"true";const auto version=d.version;execute("service.toggle",deviceId,{{"serviceId",serviceId},{"enabled",enabled}},version);rebuild();return;}say("Выберите доступную службу");}

    void files(const em::Device& d,Rect r){
        label(filesPath,{r.x,r.y,r.w-110,26},14,true);button("Выше",{r.right()-95,r.y-4,95,32},[this]{if(filesPath!="/workspace"){auto slash=filesPath.find_last_of('/');filesPath=filesPath.substr(0,slash);if(filesPath.empty())filesPath="/workspace";filePreview.clear();rebuild();}},Icon::ChevronUp,false,filesPath!="/workspace");
        if(!filePreview.empty()){text(filePreview,{r.x,r.y+44,r.w,r.h-90});button("Закрыть просмотр",{r.x,r.bottom()-34,190,32},[this]{filePreview.clear();rebuild();},Icon::Close);return;}
        em::Command command{};command.action="files.list";command.target=d.id;command.input={{"path",filesPath}};command.expectedInstanceId=snapshot.instanceId;auto result=core.execute(command);if(result.snapshot.revision>snapshot.revision)PostMessageW(window,RefreshMessage,0,0);currentFiles.clear();if(!result.ok){label(result.message.empty()?"Не удалось получить список файлов":result.message,{r.x,r.y+48,r.w,70},15,false,theme.danger);return;}currentFiles=result.files;std::vector<TableRow> rows;
        for(const auto& file:currentFiles)if(matches(file.name,view().query))rows.push_back({file.path,{file.name,(file.type=="directory"||file.type=="folder")?"Папка":file.type,file.size,file.modified}});
        table({"Имя","Тип","Размер","Изменён"},rows,{r.x,r.y+44,r.w,r.h-44},[this,id=d.id](const auto& path){auto it=std::find_if(currentFiles.begin(),currentFiles.end(),[&](const auto& item){return item.path==path;});if(it==currentFiles.end())return;if(it->type=="directory"||it->type=="folder")filesPath=path;else{auto result=execute("files.open",id,{{"path",path}});filePreview=result.ok?result.output:result.message;}rebuild();});
    }

    void toggleTask(const std::string& id){if(id.empty()){say("Выберите задачу");return;}if(!core.can("task.toggle",id)){say("Изменение этой задачи недоступно в вашей области");return;}for(const auto& task:snapshot.tasks)if(task.id==id){execute("task.toggle",id,{},task.version);rebuild();return;}}

    void createRequest(){if(!core.can("request.create")){say("Создание заявки недоступно без доверенного профиля");return;}Prompt prompt;if(prompt.run(window,L"Создать демонстрационную заявку",L"Тема",L"Описание")){auto result=execute("request.create",{},{{"title",s(prompt.a)},{"description",s(prompt.b)}});if(result.ok){focus.select(3);views[3].context="requests";views[3].selected.clear();}rebuild();}}

    void resolveRequest(const std::string& decision){auto id=selectedRow();if(id.empty()){say("Выберите заявку");return;}if(!core.can("request.resolve",id)){say("Решение по этой заявке недоступно в вашей области");return;}for(const auto& item:snapshot.requests)if(item.id==id){execute("request.resolve",id,{{"decision",decision}},item.version);rebuild();return;}}

    void permissions(Rect r){std::vector<TableRow> rows;for(const auto& grant:snapshot.persona.grants){std::string scope=grant.scope.kind==em::ScopeKind::Global?"Все организации":grant.scope.kind==em::ScopeKind::Organization?"Своя организация":grant.scope.kind==em::ScopeKind::Department?"Назначенный отдел":grant.scope.kind==em::ScopeKind::Owner?"Свои ресурсы":"Указанный ресурс";rows.push_back({grant.permission+scope,{grant.permission,scope}});}table({"Полномочие","Область"},rows,r);}

    void policies(Rect r){std::vector<TableRow> rows;for(const auto& p:snapshot.policies)if(org(p))rows.push_back({p.id,{p.label,p.value,p.scope,p.editable?"Можно изменить":"Только чтение"}});table({"Политика","Значение","Область","Доступ"},rows,{r.x,r.y,r.w,r.h-50},[this](const auto& id){editPolicy(id);});button("Изменить выбранную",{r.x,r.bottom()-38,230,34},[this]{editPolicy(selectedRow());},Icon::Settings);}

    void editPolicy(const std::string& id){if(id.empty()){say("Выберите политику");return;}for(const auto& p:snapshot.policies)if(p.id==id){if(!p.editable||!core.can("policy.update",id)){say("Политика доступна только для чтения");return;}const auto version=p.version;Prompt dialog;dialog.a=w(p.value);if(dialog.run(window,w(p.label),L"Новое значение")){execute("policy.update",id,{{"value",s(dialog.a)}},version);rebuild();}return;}}

    void systemLegacy(){
        std::map<std::string,std::string> names={{"general","Общие настройки"},{"profile","Профиль"},{"appearance","Оформление"},{"sound","Звуковое сопровождение"},{"shortcuts","Горячие клавиши"},{"notifications","Уведомления"},{"security","Безопасность"},{"permissions","Разрешения"},{"policies","Политики"},{"integrations","Интеграции"},{"plugins","Плагины"},{"updates","Обновления"},{"diagnostics","Диагностика"},{"zephyr","Zephyr"},{"about","О приложении"}};auto context=view().context;heading(names.contains(context)?names[context]:"Система","Настройки приложения и общие компоненты экосистемы");auto r=body();
        if(context=="permissions"){permissions(r);return;}if(context=="policies"){policies(r);return;}
        const bool scrolling=context!="integrations"&&context!="plugins"&&context!="shortcuts";if(scrolling)surface.beginScroll("settings-"+context,r,std::max(r.h,570.f));struct ScrollEnd{xu::Surface& surface;bool active;~ScrollEnd(){if(active)surface.endScroll();}}scrollEnd{surface,scrolling};
        if(context=="general"){
            setting(r,0,"Режим работы",isDemo()?"Демонстрация · синтетическая инфраструктура":"Рабочий · сервис не подключён",isDemo()?"Рабочий режим":"Демонстрация",[this]{changeMode();});
            setting(r,1,"Автозапуск Windows",agent.autostartEnabled()?"Включён для текущего пользователя":"Выключен",agent.autostartEnabled()?"Выключить":"Включить",[this]{std::string error;bool enable=!agent.autostartEnabled();if(agent.setAutostart(enable,&error)){settings.autostart=enable;save();say(enable?"Автозапуск включён":"Автозапуск выключен");}else say(error);});
            setting(r,2,"Закрытие окна",settings.minimizeToTray?"Сворачивать в системный трей":"Завершать приложение",settings.minimizeToTray?"Завершение":"В трей",[this]{settings.minimizeToTray=!settings.minimizeToTray;save();rebuild();});
            setting(r,3,"Контекстная панель",std::to_string(settings.contextWidth)+" DIP","Сбросить ширину",[this]{settings.contextWidth=266;save();rebuild();});
            setting(r,4,"Локальные настройки",s(agent.profilePath().wstring()),"Открыть папку",[this]{if(!commitSettings(settings))return;const auto result=reinterpret_cast<INT_PTR>(ShellExecuteW(window,L"open",agent.profilePath().c_str(),nullptr,nullptr,SW_SHOW));if(result<=32)say("Windows не удалось открыть папку настроек");});return;
        }
        if(context=="profile"){
            setting(r,0,"Текущий профиль",snapshot.persona.name+" · "+em::roleName(core.role()),"Сменить роль",[this]{roleMenu();},isDemo());
            setting(r,1,"Область доступа",snapshot.persona.scopeLabel,"Разрешения",[this]{selectContext("permissions");});
            label("Роли демонстрации предназначены для приёмки интерфейса. Рабочий режим получает полномочия только от доверенного сервиса.",{r.x,r.y+184,r.w,90},15,false,theme.muted);return;
        }
        if(context=="appearance"){
            setting(r,0,"Тема",settings.theme=="dark"?"Obsidian":"Daylight",settings.theme=="dark"?"Светлая":"Тёмная",[this]{settings.theme=settings.theme=="dark"?"light":"dark";save();applyTheme();});
            setting(r,1,"Полноэкранный режим","F11 · сохранение положения окна",fullscreen?"В окне":"Развернуть",[this]{toggleFullscreen();});
            setting(r,2,"Масштаб интерфейса",std::to_string(static_cast<int>(dpi))+" DPI · Per-Monitor V2","Сведения",[this]{showText("DPI и мониторы","Масштаб берётся у Windows для текущего монитора. Окно обрабатывает WM_DPICHANGED и сохраняет нормальное положение в физических пикселях.");});
            glyph(Icon::Mesh,{r.x+12,r.y+270,76,76},theme.accent);label("Общая дизайн-система ExoUI",{r.x+115,r.y+277,r.w-130,34},21,true);label("Direct2D · DirectWrite · оригинальные векторные ресурсы",{r.x+115,r.y+320,r.w-130,42},13,false,theme.muted);return;
        }
        if(context=="sound"){
            setting(r,0,"Звуки интерфейса",settings.sound?"Включены":"Выключены",settings.sound?"Выключить":"Включить",[this]{settings.sound=!settings.sound;save();agent.setPreferences(settings);rebuild();});
            setting(r,1,"Громкость",std::to_string(static_cast<int>(settings.volume*100))+" %","Изменить",[this]{Prompt p;p.a=std::to_wstring(static_cast<int>(settings.volume*100));if(p.run(window,L"Громкость",L"Целое число от 0 до 100")){const auto parsed=volumeFromText(s(p.a));if(!parsed){say("Введите целое число от 0 до 100. Громкость не изменена.");return;}auto candidate=settings;candidate.volume=*parsed;if(commitSettings(std::move(candidate)))say("Громкость сохранена");}});
            setting(r,2,"Проверка звука","Короткий системный сигнал","Воспроизвести",[this]{auto previous=settings;auto test=previous;test.sound=true;agent.setPreferences(test);agent.playTone(os::Tone::Complete);agent.setPreferences(previous);});return;
        }
        if(context=="notifications"){
            setting(r,0,"Системные уведомления",settings.notifications?"Включены · Windows Shell":"Выключены",settings.notifications?"Выключить":"Включить",[this]{settings.notifications=!settings.notifications;save();agent.setPreferences(settings);rebuild();});
            setting(r,1,"Не беспокоить",settings.dnd?"Включено":"Выключено",settings.dnd?"Выключить":"Включить",[this]{settings.dnd=!settings.dnd;save();agent.setPreferences(settings);rebuild();});
            setting(r,2,"Проверка Windows-уведомления","Используется системный трей","Показать",[this]{bool shown=agent.notify("EmergMesh Companion","Нативное уведомление Windows. Проверка настольной оболочки.");say(shown?"Запрос на уведомление передан Windows":"Уведомление отключено настройками или недоступно");});return;
        }
        if(context=="shortcuts"){
            table({"Действие","Сочетание"},{{"1",{"Разделы 1–5","Alt + 1 … Alt + 5"}},{"2",{"Zephyr","Alt + Z"}},{"3",{"Поиск","Ctrl + K"}},{"4",{"Локально прекратить сеансы","Ctrl + Alt + Q"}},{"5",{"Полный экран","F11"}},{"6",{"Переместить фокус","Tab / Shift + Tab / стрелки"}},{"7",{"Активировать элемент","Enter / Space"}},{"8",{"Закрыть панель","Esc"}}},r);return;
        }
        if(context=="security"){
            std::string error;std::optional<os::Credential> credential;if(!settings.endpoint.empty())credential=agent.readCredential(endpointCredentialScope(settings.endpoint),&error);bool present=credential.has_value();
            setting(r,0,"Учётные данные",settings.endpoint.empty()?"Сначала настройте адрес доверенного сервиса":present?"Сохранены для текущего адреса сервиса":"Не заданы для текущего адреса","Сохранить",[this]{credentialDialog();},!settings.endpoint.empty());
            setting(r,1,"Удаление учётных данных","Только запись текущего профиля и адреса сервиса","Удалить",[this]{std::string error;if(agent.eraseCredential(endpointCredentialScope(settings.endpoint),&error))say("Учётные данные текущего сервиса удалены");else say(error);},present);
            setting(r,2,"Согласие на удалённый сеанс","Обязательное для каждого подключения","Остановить все",[this]{stopAll();},stoppableSessions());
            if(!error.empty())label(error,{r.x,r.y+235,r.w,30},12,false,theme.danger);
            label("Пароли и токены не записываются в настройки, диагностические отчёты или журналы. Демонстрационная роль не предоставляет полномочий в Windows.",{r.x,r.y+260,r.w,90},14,false,theme.muted);return;
        }
        if(context=="integrations"){
            setting(r,0,"Адрес доверенного сервиса",settings.endpoint.empty()?"Не настроен":settings.endpoint,"Изменить",[this]{Prompt p;p.a=w(settings.endpoint);if(p.run(window,L"Адрес сервиса",L"HTTPS URL без пароля и параметров")){auto candidate=settings;candidate.endpoint=s(p.a);if(commitSettings(std::move(candidate)))say("Адрес сохранён. Учётные данные привязаны к этому адресу; рабочий транспорт ещё не подключён.");}});
            std::vector<TableRow> rows;for(const auto& item:snapshot.integrations)rows.push_back({item.id,{item.name,item.status,item.description}});table({"Интеграция","Состояние","Описание"},rows,{r.x,r.y+98,r.w,r.h-98});return;
        }
        if(context=="plugins"){
            table({"Компонент","Версия","Состояние"},{{"1",{"Companion UI","0.5.0","Встроен"}},{"2",{"ExoUI","0.1.0","Встроен"}},{"3",{"Zephyr","0.5.0","Встроен"}},{"4",{"Demo transport","0.5.0","Изолированный деморежим"}},{"5",{"Live transport","Контракт","Отключён до интеграции"}}},r);return;
        }
        if(context=="updates"){
            setting(r,0,"Установленная версия","0.5.0 · Windows x64 native","Проверить",[this]{say("Автоматический канал обновлений пока не настроен. Текущая версия: 0.5.0.");});label("Сборки выпускаются в репозитории EmergMesh. Приложение не загружает и не исполняет обновления без настроенного доверенного канала.",{r.x,r.y+118,r.w,90},15,false,theme.muted);return;
        }
        if(context=="diagnostics"){
            std::vector<TableRow> rows={{"1",{"Версия","0.5.0"}},{"2",{"Рендерер","ExoUI · Direct3D11 · Direct2D · DirectWrite"}},{"3",{"DPI",std::to_string(static_cast<int>(dpi))}},{"4",{"Режим",em::modeName(core.mode())}},{"5",{"Доступные устройства",std::to_string(snapshot.devices.size())}},{"6",{"Активные сеансы",std::to_string(activeSessions())}},{"7",{"Ревизия модели",std::to_string(snapshot.revision)}},{"8",{"Системный трей",agent.trayVisible()?"Доступен":"Недоступен"}}};table({"Параметр","Значение"},rows,{r.x,r.y,r.w,r.h-50});button("Сохранить отчёт",{r.x,r.bottom()-38,190,34},[this]{exportReport();},Icon::Download);return;
        }
        if(context=="zephyr"){
            setting(r,0,"Универсальная панель","Общие тема, звук, подключения и сеансы","Открыть Zephyr",[this]{if(!zephyr)toggleZephyr();});setting(r,1,"Тема и звук","Один источник настроек для всей оболочки","Оформление",[this]{selectContext("appearance");});return;
        }
        glyph(Icon::Mesh,{r.x+8,r.y+8,78,78},theme.accent);label("EmergMesh Companion",{r.x+110,r.y+12,r.w-120,40},26,true);label("0.5.0 · Native Windows x64",{r.x+110,r.y+62,r.w-120,28},15,false,theme.muted);label("Нативная оболочка экосистемы\nC++20 · Win32 · Direct2D / DirectWrite\nОбщие компоненты Exoboot · GPL-2.0-only\nВеб-эталон: EmergMesh Companion 0.3.0\nРепозиторий: github.com/Garyu-tt/EmergMesh",{r.x+8,r.y+132,r.w-16,190},16);button("Исходники",{r.x+8,r.y+345,150,36},[this]{ShellExecuteW(window,L"open",L"https://github.com/Garyu-tt/EmergMesh",nullptr,nullptr,SW_SHOW);},Icon::Globe);
    }

    void changeMode(){stopAll();auto next=isDemo()?em::Mode::Live:em::Mode::Demo;core.setMode(next);applySnapshot(core.snapshot(),true);settings.mode=next==em::Mode::Demo?"demo":"live";organizationFilter.clear();for(auto& v:views){v.selected.clear();v.query.clear();}focus.select(0);narrowContextOpen=false;save();say(next==em::Mode::Live?"Рабочий режим: доверенный сервис ещё не подключён":"Открыта изолированная демонстрационная модель");}

    void credentialDialog(){if(settings.endpoint.empty()){say("Сначала укажите адрес доверенного сервиса");return;}const auto scope=endpointCredentialScope(settings.endpoint);Prompt p;if(!p.run(window,L"Учётные данные текущего сервиса",L"Имя пользователя",L"Токен / пароль · системное хранилище Windows",true))return;SensitiveText secret{s(p.b)};std::string error;bool ok=agent.writeCredential(scope,s(p.a),std::span<const std::uint8_t>(reinterpret_cast<const std::uint8_t*>(secret.value.data()),secret.value.size()),&error);say(ok?"Учётные данные текущего сервиса сохранены в Windows Credential Manager":error);}

    void exportReport(){
        const auto rows=tableRows;const auto columns=tableColumns;
        wchar_t filename[MAX_PATH]=L"EmergMesh-report.csv";OPENFILENAMEW dialog{};dialog.lStructSize=sizeof(dialog);dialog.hwndOwner=window;dialog.lpstrFilter=L"CSV\0*.csv\0\0";dialog.lpstrFile=filename;dialog.nMaxFile=MAX_PATH;dialog.Flags=OFN_OVERWRITEPROMPT|OFN_PATHMUSTEXIST;dialog.lpstrDefExt=L"csv";if(!GetSaveFileNameW(&dialog))return;
        std::ofstream out(std::filesystem::path(filename),std::ios::binary);out<<"\xEF\xBB\xBF";
        auto field=[](std::string value){const auto first=value.find_first_not_of(" \t\r\n");if(first!=std::string::npos&&std::string_view("=+-@").find(value[first])!=std::string_view::npos)value.insert(0,"'");std::string escaped="\"";for(char c:value){escaped+=c;if(c=='\"')escaped+='\"';}return escaped+"\"";};
        auto row=[&](const std::vector<std::string>& values){bool first=true;for(const auto& value:values){if(!first)out<<',';out<<field(value);first=false;}out<<"\r\n";};row(columns);for(const auto& item:rows)row(item.cells);out.flush();out.close();say(out.good()?"Отчёт сохранён. Учётные данные не включены.":"Не удалось полностью сохранить отчёт");
    }

    void zephyrPanel(){
        auto r=layout.zephyr;surface.pushScope("zephyr");shape({0,layout.top.bottom(),layout.width,layout.height-layout.top.h-layout.status.h},Color::rgb(0,.333f));shape(r,theme.chrome);line(r.x,r.y,r.x,r.bottom(),theme.border);
        const float x=r.x+24,width=r.w-48;glyph(Icon::Wind,{x,r.y+28,29,29},theme.mint);label("Zephyr",{x+42,r.y+21,width-84,32},20);label("Ваше системное пространство",{x+42,r.y+53,width-48,22},10,false,theme.muted);
        xu::ButtonOptions close;close.style=xu::ButtonStyle::Icon;close.icon=Icon::Close;surface.button("zephyr-close",{r.right()-50,r.y+28,28,30},"Закрыть Zephyr",[this]{toggleZephyr();},close);
        shape({x,r.y+94,4,4},isDemo()?theme.mint:theme.warning,false,2);label(isDemo()?"Демо-сервис доступен":"Сервис не подключён",{x+10,r.y+86,width-65,25},10,false,theme.mint);mono(isDemo()?"ДЕМО":"LIVE",{r.right()-64,r.y+87,40,22},9);line(x,r.y+124,r.right()-24,r.y+124,theme.border);
        surface.beginScroll("zephyr-scroll",{x,r.y+142,width,std::max(40.f,r.h-230)},1050);
        const float y=r.y+142,half=width/2;
        auto quick=[&](std::string id,std::string title,std::string secondary,Icon icon,bool selected,Rect rect,std::function<void()> action){xu::ButtonOptions options;options.style=xu::ButtonStyle::QuickToggle;options.icon=icon;options.selected=selected;options.secondary=secondary;surface.button(id,rect,title,std::move(action),options);};
        quick("zephyr-theme","Тема",settings.theme=="light"?"Daylight":"Obsidian",settings.theme=="light"?Icon::Sun:Icon::Moon,settings.theme!="light",{x,y,half,70},[this]{settings.theme=settings.theme=="light"?"dark":"light";save();applyTheme();});
        quick("zephyr-vpn","VPN",vpn?"Демо · включён":"Демо · выключен",Icon::Shield,vpn,{x+half,y,half,70},[this]{vpn=!vpn;rebuild();});
        quick("zephyr-sound","Звуки",settings.sound?"Включены":"Выключены",settings.sound?Icon::Volume:Icon::Mute,settings.sound,{x,y+70,half,70},[this]{settings.sound=!settings.sound;save();agent.setPreferences(settings);rebuild();});
        quick("zephyr-dnd","Не беспокоить",settings.dnd?"Включено":"Выключено",Icon::Moon,settings.dnd,{x+half,y+70,half,70},[this]{settings.dnd=!settings.dnd;save();agent.setPreferences(settings);rebuild();});
        glyph(Icon::Volume,{x,y+174,18,18});surface.slider("zephyr-volume",{x+34,y+174,width-82,18},static_cast<float>(settings.volume),[this](float value){settings.volume=std::round(value*100)/100;save();agent.setPreferences(settings);rebuild();});mono(std::to_string(static_cast<int>(settings.volume*100))+"%",{x+width-36,y+174,36,21},10,theme.text);
        float current=y+223;line(x,current,x+width,current,theme.border);label("Подключения",{x,current+20,width-88,26},12);subtle("zephyr-network","Открыть",{x+width-80,current+14,80,30},[this]{zephyr=false;selectSection(2);});glyph(Icon::Network,{x,current+63,22,22},theme.mint);label("EmergMesh",{x+34,current+55,width-115,26},12);label(std::to_string(snapshot.connections.size())+" видимых соединений · демо",{x+34,current+82,width-40,20},9,false,theme.muted);surface.badge({x+width-70,current+64,70,24},isDemo()?"В сети":"Отключён",isDemo()?xu::Tone::Success:xu::Tone::Neutral);
        current+=110;line(x,current,x+width,current,theme.border);label("Удалённые сеансы",{x,current+20,width-55,26},12);mono(std::to_string(activeSessions()),{x+width-30,current+23,30,22},10);current+=58;
        bool any=false;for(const auto& session:snapshot.sessions)if((session.status=="active"||session.status=="pending")&&!locallyRevoked(session.id)){any=true;std::string name=session.deviceId;for(const auto& d:snapshot.devices)if(d.id==session.deviceId)name=d.name;glyph(Icon::Remote,{x,current+6,25,25});label(name,{x+38,current,width-78,26},11);label(statusName(session.status),{x+38,current+27,width-78,22},10,false,theme.mint);if(contains(session.allowedActions,"session.stop"))subtle("stop-session-"+session.id,"",{x+width-29,current+3,28,28},[this,id=session.deviceId]{stopDevice(id);},Icon::Stop);current+=68;}
        if(!any){glyph(Icon::Monitor,{x,current+4,26,26});label("Активных сеансов нет",{x+38,current,width-42,24},10,false,theme.muted);xu::ButtonOptions link;link.style=xu::ButtonStyle::Link;link.textAlign=xu::Align::Start;link.textSize=10;link.textWeight=400;surface.button("zephyr-devices",{x+28,current+20,width-28,28},"Выбрать рабочее место",[this]{zephyr=false;selectSection(1);},link);current+=62;}
        else{subtle("zephyr-stop-all","Прекратить все сеансы",{x,current,width,32},[this]{stopAll();},Icon::Stop);current+=44;}
        line(x,current,x+width,current,theme.border);label("Уведомления",{x,current+22,width-40,26},12);subtle("zephyr-read-all","",{x+width-30,current+15,30,30},[this]{for(const auto& n:snapshot.notifications)readNotifications.insert(n.id);rebuild();},Icon::CheckAll);notificationList({x,current+57,width,600},6,"zephyr-");surface.endScroll();
        shape({r.x,r.bottom()-88,r.w,88},theme.chrome);line(x,r.bottom()-88,r.right()-24,r.bottom()-88,theme.border);subtle("zephyr-settings","Системные настройки",{x,r.bottom()-72,width,36},[this]{zephyr=false;selectSection(4);},Icon::Sliders);label("Общие настройки экосистемы",{x+std::max(0.f,(width-180)/2),r.bottom()-32,190,20},9,false,theme.muted);surface.popScope();
    }
    void changeRole(em::Role role){
        if(!isDemo())return;if(!stopAll(false)){banner="Смена роли ожидает подтверждённой остановки сеансов.";rebuild();return;}
        core.setRole(role);
        // Explicit demo-persona transition only. Async snapshots still pass
        // snapshotMayReplace and cannot replace the authenticated principal.
        snapshot=core.snapshot();locallyStopped.clear();pendingStops.clear();terminalHistory.clear();terminalDrafts.clear();terminalInputKey.clear();filePreview.clear();currentFiles.clear();tableSelections.clear();tableSelected.clear();tableKey.clear();readNotifications.clear();
        settings.role=em::roleId(role);organizationFilter.clear();for(auto& v:views){v.selected.clear();v.query.clear();}focus.select(0);modal.clear();save();rebuild();
    }
    void roleMenu(){if(!isDemo()){say("Рабочую личность должен подтвердить доверенный сервис");return;}openModal("roles");rebuild();surface.setFocus("modal-close");}
    void organizationMenu(){openModal("organizations");rebuild();surface.setFocus("modal-close");}
    void notificationsMenu(){if(!zephyr)toggleZephyr();surface.setScrollOffset("zephyr-scroll",440);rebuild();}
    void showText(const std::string& title,const std::string& body){xu::DialogOptions options;options.title=title;options.appearance=theme;options.acceptLabel="Готово";options.cancelLabel="Закрыть";options.fields.push_back({"",body,{},false,true,true});(void)xu::showDialog(window,std::move(options));}
    void modalPanel(){
        if(modal.empty())return;surface.pushScope("modal");surface.rect({0,0,layout.width,layout.height},Color::rgb(0,.45f));const float width=std::min(550.f,layout.width-32),height=std::min(modal=="roles"?530.f:540.f,layout.height-70);Rect r{(layout.width-width)/2,(layout.height-height)/2,width,height};surface.rect(r,theme.chrome,5);surface.outline(r,theme.border,1,5);
        const auto title=modal=="roles"?"Демонстрационная роль":modal=="organizations"?"Рабочее пространство":modal=="diagnostics"?"Узел для диагностики":modal=="people-filter"?"Состояние сотрудников":"Командный поиск";
        label(title,{r.x+24,r.y+22,r.w-80,32},20,true);xu::ButtonOptions close;close.style=xu::ButtonStyle::Icon;close.icon=Icon::Close;surface.button("modal-close",{r.right()-50,r.y+21,28,30},"Закрыть",[this]{modal.clear();rebuild();surface.setFocus(modalReturnFocus);},close);
        if(modal=="roles"){label("Одно приложение — разные области доступа.",{r.x+24,r.y+63,r.w-48,26},12,false,theme.muted);float y=r.y+108;for(int i=0;i<4;i++){const auto role=static_cast<em::Role>(i);std::string name,scope;for(const auto& p:snapshot.personas)if(p.role==role){name=p.name;scope=p.scopeLabel;break;}xu::ButtonOptions options;options.style=xu::ButtonStyle::Context;options.icon=Icon::User;options.secondary=name+" · "+scope;options.selected=role==core.role();surface.button("role-"+std::to_string(i),{r.x+20,y,r.w-40,73},em::roleName(role),[this,role]{changeRole(role);},options);y+=78;}label("Демонстрационная роль не предоставляет полномочий в Windows.",{r.x+24,r.bottom()-56,r.w-48,40},11,false,theme.muted);}
        else if(modal=="organizations"){float y=r.y+82;subtle("org-all","Все организации",{r.x+24,y,r.w-48,42},[this]{organizationFilter.clear();modal.clear();rebuild();},Icon::Organization);y+=53;for(const auto& o:snapshot.organizations){subtle("org-"+o.id,o.name,{r.x+24,y,r.w-48,42},[this,id=o.id]{organizationFilter=id;modal.clear();for(auto& v:views)v.selected.clear();rebuild();},Icon::Organization);y+=53;}}
        else if(modal=="people-filter"){float y=r.y+80;for(const std::string status:{"all","online","busy","away","offline"}){xu::ButtonOptions option;option.selected=peopleStatus==status;option.style=xu::ButtonStyle::Context;surface.button("people-status-"+status,{r.x+24,y,r.w-48,43},status=="all"?"Все статусы":statusName(status),[this,status]{peopleStatus=status;modal.clear();rebuild();},option);y+=49;}}
        else{const bool diagnostics=modal=="diagnostics";xu::InputOptions search;search.leadingIcon=Icon::Search;search.placeholder=diagnostics?"Найти доступный узел":"Раздел, устройство или сотрудник";search.textStyle=theme.typography(13);surface.input("command-query",{r.x+24,r.y+78,r.w-48,36},commandQuery,[this](std::string value){commandQuery=std::move(value);rebuild();},search);surface.beginScroll("command-results",{r.x+18,r.y+131,r.w-36,r.h-150},1200);float y=r.y+131;
            if(!diagnostics)for(size_t i=0;i<5;i++)if(matches(RootNames[i],commandQuery)){subtle("command-section-"+std::to_string(i),RootNames[i],{r.x+24,y,r.w-48,38},[this,i]{modal.clear();selectSection(i);},RootIcons[i]);y+=41;}
            for(const auto& d:snapshot.devices)if(org(d)&&matches(d.name+" "+d.platform,commandQuery)&&(!diagnostics||(core.can("network.diagnose",d.id)&&d.status!="offline"))){subtle("command-device-"+d.id,d.name,{r.x+24,y,r.w-48,40},[this,id=d.id,diagnostics]{modal.clear();if(diagnostics)diagnoseNetwork(id);else selectDevice(id);},deviceIcon(d.kind));y+=42;}
            surface.endScroll();}
        surface.popScope();
    }
    void topBar(){
        const float width=layout.width-114;xu::windowControls(surface,{layout.width-111,7,108,34},fullscreen||IsZoomed(window)!=FALSE,[this]{ShowWindow(window,SW_MINIMIZE);},[this]{if(fullscreen)toggleFullscreen();else ShowWindow(window,IsZoomed(window)?SW_RESTORE:SW_MAXIMIZE);},[this]{PostMessageW(window,WM_CLOSE,0,0);},{"Свернуть","Развернуть","Восстановить","Закрыть"});line(width+2,15,width+2,33,theme.border);glyph(Icon::Mesh,{24,12,24,24},theme.accent);label("EmergMesh",{57,13,87,25},14,true);if(width>900)label("Companion",{142,17,75,20},10,false,theme.muted);
        if(width>1080){line(220,15,220,34,theme.border);std::string title="Все организации";for(const auto& o:snapshot.organizations)if(o.id==organizationFilter)title=o.name;subtle("top-organization",title,{235,7,210,34},[this]{organizationMenu();},Icon::Organization);}
        xu::ButtonOptions option;option.style=xu::ButtonStyle::Icon;option.icon=Icon::Wind;option.selected=zephyr;surface.button("top-zephyr",{width-47,7,32,34},"Zephyr",[this]{toggleZephyr();},option);option.selected=false;line(width-61,15,width-61,33,theme.border);
        if(width>780){xu::ButtonOptions role;role.style=xu::ButtonStyle::Subtle;role.icon=Icon::User;role.enabled=isDemo();role.textSize=11;surface.button("top-role",{width-238,7,171,34},core.role()==em::Role::Admin?"Администратор":em::roleName(core.role()),[this]{roleMenu();},role);}
        else{option.icon=Icon::User;surface.button("top-role",{width-90,7,34,34},"Профиль",[this]{roleMenu();},option);}
        const float right=width>780?width-244:width-100;
        option.icon=Icon::Bell;surface.button("top-notifications",{right-40,7,34,34},"Уведомления",[this]{notificationsMenu();},option);int unread=0;for(const auto& n:snapshot.notifications)if(!readNotifications.contains(n.id))++unread;if(unread){shape({right-17,7,13,13},theme.accent,false,7);auto style=theme.typography(8,600);style.color=theme.chrome;style.align=xu::Align::Center;surface.text({right-17,7,13,13},std::to_string(unread),style);}
        option.icon=Icon::Search;surface.button("top-search",{right-80,7,34,34},"Командный поиск",[this]{openModal("search");commandQuery.clear();rebuild();surface.setFocus("command-query");},option);
        if(width>1050){subtle("top-vpn","VPN · демо",{right-192,7,105,34},[this]{vpn=!vpn;rebuild();},Icon::Shield);subtle("top-sessions",activeSessions()?std::to_string(activeSessions())+" сеансов":"Нет сеансов",{right-313,7,118,34},[this]{notificationsMenu();surface.setScrollOffset("zephyr-scroll",300);rebuild();},Icon::Remote);shape({right-402,22,4,4},isDemo()?theme.mint:theme.warning,false,2);label(isDemo()?"Демо-сервис":"Нет сервиса",{right-392,16,90,22},10,false,theme.muted);}
    }
    void rebuild(){
        if(!initialized||!window||!IsWindow(window)||building||exitRequested)return;building=true;struct Guard{bool& flag;~Guard(){flag=false;}}guard{building};
        RECT client{};GetClientRect(window,&client);const float dipWidth=client.right*96.f/dpi;const bool narrow=dipWidth<=850;
        layout=xu::computeShellLayout(static_cast<float>(client.right),static_cast<float>(client.bottom),dpi,static_cast<float>(settings.contextWidth),focus.active!=0&&(narrow?narrowContextOpen:!settings.contextCollapsed));
        theme=xu::theme(settings.theme=="light"?xu::Appearance::Daylight:xu::Appearance::Obsidian);theme.compact=compact;theme.reducedMotion=settings.reducedMotion;Prompt::appearance=theme;graphHit={};graphNodes.clear();
        surface.begin(theme);actions.clear();buttons.clear();nextId=2000;searchUsed=inputUsed=false;buildingContext=buildingPanel=false;
        surface.rect({0,0,layout.width,layout.height},theme.base);shape(layout.top,theme.chrome);shape(layout.rail,theme.chrome);shape(layout.status,theme.chrome);line(0,layout.top.bottom(),layout.width,layout.top.bottom(),theme.border);line(layout.rail.right(),layout.top.bottom(),layout.rail.right(),layout.status.y,theme.border);
        for(size_t i=0;i<5;i++)button(static_cast<int>(100+i),RootNames[i],layout.navigation[i],[this,i]{selectSection(i);},RootIcons[i],i==focus.active,true);
        if(!layout.contextOverlay)context();
        surface.pushClip(layout.workspace);if(focus.active==0)home();else if(focus.active==1)devices();else if(focus.active==2)network();else if(focus.active==3)organization();else system();surface.popClip();
        if(focus.active>0&&layout.context.w<1){xu::ButtonOptions option;option.style=xu::ButtonStyle::Icon;option.icon=Icon::PanelOpen;surface.button("open-context",{layout.workspace.x+3,layout.workspace.y+4,27,25},"Показать контекст",[this]{if(layout.width<=850)narrowContextOpen=true;else{settings.contextCollapsed=false;save();}rebuild();surface.setFocus("search-"+std::to_string(focus.active));},option);}
        if(layout.contextOverlay&&layout.context.w>0){shape({layout.rail.right(),layout.top.bottom(),layout.width-layout.rail.w,layout.height-layout.top.h-layout.status.h},Color::rgb(0,.33f));context();}
        topBar();line(0,layout.status.y,layout.width,layout.status.y,theme.border);glyph(Icon::Mesh,{14,layout.status.y+8,11,11});mono("EMERGMESH",{32,layout.status.y+6,73,17},8);label(banner.empty()?(isDemo()?"Синтетические данные · реальные устройства не подключены":"Рабочий режим · доверенный сервис не подключён"):banner,{105,layout.status.y+7,std::max(100.f,layout.width-400),19},8,false,theme.muted);mono("0.5.0 · ExoUI",{layout.width-118,layout.status.y+6,108,18},8);
        if(zephyr)zephyrPanel();if(!modal.empty())modalPanel();surface.setFocusScope(!modal.empty()?"modal":zephyr?"zephyr":layout.contextOverlay&&layout.context.w>0?"context":"");surface.end();graphics.synchronizeInput(surface);if(surface.animationsActive())SetTimer(window,MotionTimer,16,nullptr);InvalidateRect(window,nullptr,FALSE);
    }


    bool key(MSG& message){
        if(message.message!=WM_KEYDOWN&&message.message!=WM_SYSKEYDOWN)return false;
        const bool ctrl=GetKeyState(VK_CONTROL)<0,alt=GetKeyState(VK_MENU)<0;
        const bool repeat=(static_cast<std::uintptr_t>(message.lParam)&(std::uintptr_t{1}<<30))!=0;if(repeat&&((alt&&((message.wParam>='1'&&message.wParam<='5')||message.wParam=='Z'))||(ctrl&&message.wParam=='K')||(ctrl&&alt&&message.wParam=='Q')||message.wParam==VK_F11||message.wParam==VK_ESCAPE))return true;
        if(alt&&message.wParam>='1'&&message.wParam<='5'&&modal.empty()&&!zephyr){selectSection(message.wParam-'1');return true;}
        if(alt&&message.wParam=='Z'){toggleZephyr();return true;}
        if(ctrl&&message.wParam=='K'){openModal("search");commandQuery.clear();rebuild();surface.setFocus("command-query");return true;}
        if(ctrl&&alt&&message.wParam=='Q'){stopAll();return true;}
        if(message.wParam==VK_F11){toggleFullscreen();return true;}
        if(message.wParam==VK_ESCAPE){if(surface.caret().composing)return false;if(!modal.empty()){modal.clear();rebuild();surface.setFocus(modalReturnFocus);}else if(zephyr)toggleZephyr();else if(narrowContextOpen){narrowContextOpen=false;rebuild();surface.setFocus("nav-"+std::to_string(focus.active));}else if(fullscreen)toggleFullscreen();return true;}return false;
    }
    bool paintFrame(std::string* error=nullptr){
        RECT client{};GetClientRect(window,&client);if(client.right<=0||client.bottom<=0)return false;
        if(!graphics.resize(static_cast<unsigned>(client.right),static_cast<unsigned>(client.bottom),dpi,error))return false;
        graphics.synchronizeInput(surface);const bool painted=graphics.render(surface.render(),error);if(painted&&!benchmarkPath.empty()&&!benchmarkWritten){const auto d=graphics.diagnostics();if(d.lastFramePresented){const auto file=std::filesystem::path(w(benchmarkPath));if(!file.is_absolute()||std::filesystem::exists(file))throw std::runtime_error("Benchmark path must be a new absolute file");const auto temporary=file.wstring()+L".pending";std::ofstream output(std::filesystem::path(temporary),std::ios::binary);output<<"{\"schema\":1,\"pid\":"<<GetCurrentProcessId()<<",\"startup_ms\":"<<std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-started).count()<<",\"startup_definition\":\"Application construction to first successful Present; excludes OS loader\",\"first_frame_presented\":true,\"client_width_px\":"<<d.pixelWidth<<",\"client_height_px\":"<<d.pixelHeight<<",\"dpi\":"<<d.dpi<<",\"hardware\":"<<(d.hardware?"true":"false")<<",\"software_fallback\":"<<(d.softwareFallback?"true":"false")<<",\"adapter\":\""<<escaped(d.adapter)<<"\",\"renderer\":\""<<escaped(d.renderer)<<"\",\"frame_number\":"<<d.frameNumber<<"}\n";output.close();if(!output)throw std::runtime_error("Benchmark output failed");std::filesystem::rename(temporary,file);benchmarkWritten=true;}}return painted;
    }
    LRESULT handle(HWND h,UINT message,WPARAM wp,LPARAM lp){
        LRESULT result{};std::vector<Rect> chromeControls;for(const auto& item:surface.accessibility())if(item.bounds.y<48&&item.bounds.bottom()<=48)chromeControls.push_back(item.bounds);if(xu::handleClientChromeMessage(h,message,wp,lp,48,chromeControls,fullscreen,result))return result;if(initialized&&agent.handleMessage(message,wp,lp,result))return result;
        switch(message){
        case WM_ERASEBKGND:return 1;
        case WM_PAINT:{PAINTSTRUCT ps{};BeginPaint(h,&ps);EndPaint(h,&ps);if(initialized&&!IsIconic(h)){std::string error;if(!paintFrame(&error)&&!error.empty())recordFault(error.c_str());}return 0;}
        case WM_SIZE:if(initialized&&wp!=SIZE_MINIMIZED)rebuild();return 0;
        case WM_DPICHANGED:{dpi=static_cast<float>(HIWORD(wp));const auto* r=reinterpret_cast<RECT*>(lp);SetWindowPos(h,nullptr,r->left,r->top,r->right-r->left,r->bottom-r->top,SWP_NOZORDER|SWP_NOACTIVATE);rebuild();return 0;}
        case WM_GETMINMAXINFO:{auto* limits=reinterpret_cast<MINMAXINFO*>(lp);limits->ptMinTrackSize={static_cast<LONG>(640*dpi/96),static_cast<LONG>(520*dpi/96)};return 0;}
        case WM_LBUTTONDOWN:if(modal.empty()&&!zephyr&&graphHit.contains({GET_X_LPARAM(lp)*96.f/dpi,GET_Y_LPARAM(lp)*96.f/dpi})&&std::none_of(graphNodes.begin(),graphNodes.end(),[&](Rect r){return r.contains({GET_X_LPARAM(lp)*96.f/dpi,GET_Y_LPARAM(lp)*96.f/dpi});})){graphDragging=true;graphDragStart={GET_X_LPARAM(lp)*96.f/dpi,GET_Y_LPARAM(lp)*96.f/dpi};graphStartX=graphOffsetX;graphStartY=graphOffsetY;SetCapture(window);return 0;}if(modal.empty()&&!zephyr&&layout.context.w>0&&!layout.contextOverlay){float x=GET_X_LPARAM(lp)*96.f/dpi;if(std::abs(x-layout.context.right())<5){dragging=true;splitStart=x;splitWidth=static_cast<float>(settings.contextWidth);SetCapture(window);return 0;}}break;
        case WM_MBUTTONDOWN:if(modal.empty()&&!zephyr&&graphHit.contains({GET_X_LPARAM(lp)*96.f/dpi,GET_Y_LPARAM(lp)*96.f/dpi})){graphDragging=true;graphDragStart={GET_X_LPARAM(lp)*96.f/dpi,GET_Y_LPARAM(lp)*96.f/dpi};graphStartX=graphOffsetX;graphStartY=graphOffsetY;SetCapture(window);return 0;}break;
        case WM_MOUSEWHEEL:if((GET_KEYSTATE_WPARAM(wp)&MK_CONTROL)&&modal.empty()&&!zephyr){POINT point{GET_X_LPARAM(lp),GET_Y_LPARAM(lp)};ScreenToClient(h,&point);if(graphHit.contains({point.x*96.f/dpi,point.y*96.f/dpi})){graphZoom=std::clamp(graphZoom+GET_WHEEL_DELTA_WPARAM(wp)/120.f*.15f,.55f,1.7f);rebuild();return 0;}}break;
        case WM_MOUSEMOVE:if(graphDragging){graphOffsetX=std::clamp(graphStartX+GET_X_LPARAM(lp)*96.f/dpi-graphDragStart.x,-graphHit.w*2,graphHit.w*2);graphOffsetY=std::clamp(graphStartY+GET_Y_LPARAM(lp)*96.f/dpi-graphDragStart.y,-graphHit.h*2,graphHit.h*2);rebuild();return 0;}if(dragging){float x=GET_X_LPARAM(lp)*96.f/dpi;settings.contextWidth=std::clamp(static_cast<int>(splitWidth+x-splitStart),210,390);rebuild();return 0;}break;
        case WM_MBUTTONUP:case WM_LBUTTONUP:if(graphDragging){graphDragging=false;ReleaseCapture();return 0;}if(dragging){dragging=false;ReleaseCapture();save();return 0;}break;
        case WM_CAPTURECHANGED:dragging=graphDragging=false;break;
        case WM_HOTKEY:if(static_cast<int>(wp)==EmergencyHotkey){stopAll();return 0;}break;
        case WM_TIMER:if(wp==RefreshTimer){refreshSnapshot();return 0;}if(wp==MotionTimer){if(surface.tick(.016f))InvalidateRect(window,nullptr,FALSE);if(!surface.animationsActive())KillTimer(window,MotionTimer);return 0;}break;
        case RefreshMessage:refreshSnapshot();return 0;
        case FaultMessage:{faultQueued=false;recoveringFault=true;const auto failure=banner;try{uiFaulted=!stopAll(false);banner=failure;rebuild();}catch(...){uiFaulted=true;if(qa||visual)PostMessageW(window,QaMessage+1,2,0);}recoveringFault=false;return 0;}
        case WM_CLOSE:if(!exitRequested&&settings.minimizeToTray&&!qa&&!visual){if(!agent.hideToTray())quit();}else quit();return 0;
        case WM_QUERYENDSESSION:if(fullscreen)toggleFullscreen();settings.windowplacement=os::captureWindowPlacement(window);save();return TRUE;
        case WM_ENDSESSION:if(wp){exitRequested=true;stopAll(false);agent.shutdown();DestroyWindow(window);}return 0;
        case WM_DESTROY:KillTimer(window,RefreshTimer);KillTimer(window,MotionTimer);if(hotkeyRegistered){UnregisterHotKey(window,EmergencyHotkey);hotkeyRegistered=false;}PostQuitMessage(processExitCode);return 0;
        case QaMessage:try{if(visual)captureVisualMatrix();else runQa();}catch(const std::exception& e){processExitCode=2;const auto failure=visual?std::filesystem::path(w(visualPath))/L"failure.txt":std::filesystem::path(w(qaPath));std::ofstream out(failure);out<<e.what();PostMessageW(window,QaMessage+1,2,0);}return 0;
        case QaMessage+1:processExitCode=static_cast<int>(wp);agent.shutdown();DestroyWindow(window);return 0;
        }
        if(initialized&&graphics.handleMessage(message,wp,lp,surface,result)){rebuild();return result;}
        return DefWindowProcW(h,message,wp,lp);
    }
    void sizeClient(float width,float height){
        LONG pixelsWide=static_cast<LONG>(std::lround(width*dpi/96)),pixelsHigh=static_cast<LONG>(std::lround(height*dpi/96)),x=24,y=24;
        MONITORINFO monitor{};monitor.cbSize=sizeof(monitor);
        if(GetMonitorInfoW(MonitorFromWindow(window,MONITOR_DEFAULTTONEAREST),&monitor)){
            // QA captures must remain fully visible on the real monitor. The
            // requested reference height can exceed a 1080p screen at 125% DPI.
            pixelsWide=std::min(pixelsWide,std::max<LONG>(1,monitor.rcWork.right-monitor.rcWork.left-48));
            pixelsHigh=std::min(pixelsHigh,std::max<LONG>(1,monitor.rcWork.bottom-monitor.rcWork.top-48));
            x=monitor.rcWork.left+24;y=monitor.rcWork.top+24;
        }
        SetWindowPos(window,nullptr,x,y,pixelsWide,pixelsHigh,SWP_NOZORDER|SWP_NOACTIVATE);rebuild();
    }
    void captureVisualMatrix(){
        quiet=true;settings.sound=false;settings.notifications=false;agent.setPreferences(settings);const auto directory=std::filesystem::path(w(visualPath));if(!directory.is_absolute())throw std::runtime_error("Visual capture directory must be absolute");std::filesystem::create_directories(directory);
        core=em::Core(em::Mode::Demo,em::Role::Admin);applySnapshot(core.snapshot(),true);settings.contextWidth=266;settings.contextCollapsed=false;sizeClient(1363,936);std::vector<std::string> records;
        auto capture=[&](const std::string& name){rebuild();std::string error;const auto before=graphics.diagnostics().presentedFrames;if(!paintFrame(&error))throw std::runtime_error("Render: "+error);const auto presented=graphics.diagnostics();if(!presented.lastFramePresented||presented.presentedFrames<=before)throw std::runtime_error("Capture requires a fresh, visible successful Present: "+name);const auto file=directory/w(name+".png");if(!graphics.capture(file,&error))throw std::runtime_error("Capture: "+error);const auto frame=graphics.lastCapture();if(!frame.presented||frame.frameNumber!=presented.frameNumber||!frame.hardware)throw std::runtime_error("Capture evidence does not match the freshly presented hardware frame");records.push_back("{\"file\":\""+name+".png\",\"width\":"+std::to_string(frame.pixelWidth)+",\"height\":"+std::to_string(frame.pixelHeight)+",\"dpi\":"+std::to_string(frame.dpi)+",\"hardware\":"+(frame.hardware?"true":"false")+",\"presented\":"+(frame.presented?"true":"false")+",\"frame\":"+std::to_string(frame.frameNumber)+"}");};
        for(const auto& appearance:std::array<std::string,2>{"dark","light"}){settings.theme=appearance;applyTheme();for(size_t i=0;i<5;i++){focus.select(i);views[i].selected.clear();views[i].query.clear();views[i].context=i==1?"all":i==2?"topology":i==4?"general":"overview";zephyr=false;modal.clear();surface.setScrollOffset("home-page",0);surface.setScrollOffset("network-page",0);capture("After-050-"+appearance+"-"+std::array<std::string,5>{"home","devices","network","organization","system"}[i]);}zephyr=true;surface.setScrollOffset("zephyr-scroll",0);capture("After-050-"+appearance+"-zephyr");zephyr=false;}
        settings.theme="dark";applyTheme();selectDevice("ws-anna");capture("After-050-dark-device-overview");views[1].tab="desktop";capture("After-050-dark-remote-ready");auto request=execute("session.request","ws-anna");capture("After-050-dark-remote-consent");if(request.ok)execute("session.consent",request.sessionId,{{"approved","true"},{"demoOwnerConsent","true"}});capture("After-050-dark-remote-active");stopAll(false);capture("After-050-dark-remote-stopped");
        focus.select(3);views[3].selected="anna";views[3].tab="overview";for(const auto& p:snapshot.people)if(p.name.find("Анна")!=std::string::npos)views[3].selected=p.id;capture("After-050-dark-person-profile");focus.select(4);views[4].context="appearance";capture("After-050-dark-appearance");modal="roles";capture("After-050-dark-roles");modal.clear();
        for(int role=1;role<4;role++){changeRole(static_cast<em::Role>(role));focus.select(0);capture("After-050-dark-home-"+em::roleId(core.role()));}
        changeRole(em::Role::Admin);focus.select(1);views[1].selected.clear();views[1].context="all";sizeClient(1024,768);capture("After-050-dark-devices-1024");sizeClient(820,680);narrowContextOpen=false;capture("After-050-dark-devices-820");narrowContextOpen=true;capture("After-050-dark-context-820");zephyr=true;capture("After-050-dark-zephyr-820");zephyr=false;narrowContextOpen=false;focus.select(0);sizeClient(1280,720);capture("After-050-dark-home-1280dip");settings.theme="light";applyTheme();capture("After-050-light-home-1280dip");settings.theme="dark";applyTheme();sizeClient(1363,882);ShowWindow(window,SW_MAXIMIZE);capture("After-050-dark-maximized");ShowWindow(window,SW_RESTORE);toggleFullscreen();capture("After-050-dark-fullscreen");settings.theme="light";applyTheme();capture("After-050-light-fullscreen");toggleFullscreen();settings.theme="dark";applyTheme();capture("After-050-dark-restored");
        const auto diagnostics=graphics.diagnostics();std::ofstream out(directory/L"captures.json",std::ios::binary);out<<"{\"application\":\"EmergMesh Companion 0.5.0\",\"engine\":\"ExoUI\",\"capture\":\"last presented GPU frame of real HWND\",\"adapter\":\""<<escaped(diagnostics.adapter)<<"\",\"driverType\":\""<<escaped(diagnostics.driverType)<<"\",\"hardware\":"<<(diagnostics.hardware?"true":"false")<<",\"captures\":[";for(size_t i=0;i<records.size();i++){if(i)out<<',';out<<records[i];}out<<"]}\n";out.flush();if(!out.good())throw std::runtime_error("Capture metadata write failed");PostMessageW(window,QaMessage+1,diagnostics.hardware?0:3,0);
    }
    void runQa(){
        quiet=true;std::vector<std::pair<std::string,bool>> checks;auto check=[&](std::string name,bool result){checks.emplace_back(std::move(name),result);};
        check("native_window_visible",IsWindowVisible(window));check("exoui_gpu_attached",graphics.diagnostics().attached);check("hardware_or_explicit_ci_software",graphics.diagnostics().hardware||(allowSoftwareQa&&graphics.diagnostics().softwareFallback));
        core.setMode(em::Mode::Demo);for(int role=0;role<4;role++){changeRole(static_cast<em::Role>(role));std::array<size_t,4> count={15,13,7,3};check("role_"+em::roleId(core.role()),snapshot.devices.size()==count[role]);for(size_t section=0;section<5;section++){focus.select(section);rebuild();check("view_"+std::to_string(role)+"_"+std::to_string(section),paintFrame()&&!surface.render().ops.empty()&&buttons[static_cast<int>(100+section)].selected);}}
        changeRole(em::Role::Employee);selectDevice("ws-anna");if(device()){const auto allowed=device()->allowedTabs;for(const auto& tab:std::vector<std::string>{"overview","desktop","terminal","files","resources","network","journal","settings"}){views[1].tab=tab;rebuild();check("device_tab_"+tab,views[1].tab==(contains(allowed,tab)?tab:"overview")&&paintFrame());}}
        auto request=execute("session.request","ws-anna");check("session_request",request.ok);if(request.ok){auto consent=execute("session.consent",request.sessionId,{{"approved","true"},{"demoOwnerConsent","true"}});check("session_consent",consent.ok);stopAll(false);check("global_stop",activeSessions()==0);}
        focus.select(0);rebuild();surface.setFocus("nav-0");surface.key(xu::Key::Down);check("focus_not_activation",focus.active==0&&surface.focusId()!="nav-0");surface.key(xu::Key::Enter);check("keyboard_explicit_activation",focus.active==1);float h=layout.navigation[0].h;bool equal=true;for(const auto& rect:layout.navigation)equal=equal&&std::abs(rect.h-h)<.05f;check("five_equal_navigation",equal);MSG repeated{};repeated.hwnd=window;repeated.message=WM_KEYDOWN;repeated.wParam=VK_F11;repeated.lParam=static_cast<LPARAM>(std::uintptr_t{1}<<30);const bool previousFullscreen=fullscreen;check("repeated_fullscreen_shortcut_ignored",key(repeated)&&fullscreen==previousFullscreen);
        views[1].selected.clear();views[1].query.clear();rebuild();surface.setFocus("search-1");surface.text("Windows");surface.key(xu::Key::Left);auto before=surface.caret();rebuild();auto after=surface.caret();check("search_caret_survives_rebuild",view().query=="Windows"&&surface.focusId()=="search-1"&&before.selectionStart==after.selectionStart);views[1].query.clear();
        selectDevice("ws-anna");views[1].tab="terminal";rebuild();surface.setFocus("terminal-"+terminalInputKey);surface.text("uname");before=surface.caret();rebuild();after=surface.caret();check("terminal_draft_survives_rebuild",terminalDrafts[terminalInputKey]==L"uname"&&before.selectionStart==after.selectionStart);runTerminal();check("terminal_allowlist_result",!terminalHistory[terminalInputKey].empty()&&terminalDrafts[terminalInputKey].empty());
        std::string history;for(int i=0;i<5000;i++)history+="Команда №"+std::to_string(i)+"\n";trimHistory(history);bool valid=false;try{valid=!w(history).empty()&&history.size()<=64000;}catch(...){}check("bounded_utf8_history",valid);check("strict_volume_parser",!volumeFromText("nan")&&!volumeFromText("inf")&&!volumeFromText("75junk")&&!volumeFromText("101")&&volumeFromText("0")==0.&&volumeFromText("100")==1.);
        auto candidate=settings;candidate.endpoint="http://not-loopback.invalid";const auto endpoint=settings.endpoint;check("settings_failure_keeps_memory",!commitSettings(candidate)&&settings.endpoint==endpoint);check("credential_endpoint_scope",endpointCredentialScope("https://alpha.invalid")!=endpointCredentialScope("https://beta.invalid"));
        changeRole(em::Role::Admin);
        focus.select(3);views[3].context="tasks";views[3].selected.clear();views[3].query.clear();rebuild();
        const bool taskFixture=!tableRows.empty();if(taskFixture){tableSelected=tableRows.front().id;tableSelections[tableKey]=tableSelected;}views[3].query="__qa_no_matching_task__";rebuild();check("filtered_out_task_clears_action_target",taskFixture&&tableRows.empty()&&tableSelected.empty()&&tableSelections[tableKey].empty());views[3].query.clear();
        focus.select(2);views[2].context="topology";views[2].selected="ws-anna";views[2].query="Кластер Proxmox";rebuild();check("network_filter_projects_nodes_edges_and_inspector",visibleNetworkDevices().size()==1&&tableRows.empty()&&views[2].selected.empty());views[2].query.clear();surface.setScrollOffset("network-page",400);rebuild();check("scrolled_graph_hit_stays_in_viewport",graphHit.y>=body().y&&graphHit.bottom()<=body().bottom());surface.setScrollOffset("network-page",0);
        focus.select(0);rebuild();surface.setFocus("top-role");roleMenu();MSG escape{};escape.hwnd=window;escape.message=WM_KEYDOWN;escape.wParam=VK_ESCAPE;key(escape);surface.setFocus("top-search");openModal("search");rebuild();key(escape);check("modal_restores_its_own_opener",surface.focusId()=="top-search");
        std::string serviceDevice,serviceId,networkDevice;bool enabled=false;for(const auto& d:snapshot.devices){if(serviceDevice.empty()&&!d.services.empty()&&d.status!="offline"&&core.can("service.toggle",d.id)){serviceDevice=d.id;serviceId=d.services[0].id;enabled=d.services[0].enabled;}if(networkDevice.empty()&&d.status!="offline"&&core.can("network.diagnose",d.id))networkDevice=d.id;}if(!serviceDevice.empty())toggleService(serviceDevice,serviceId);bool toggled=false;for(const auto& d:snapshot.devices)if(d.id==serviceDevice)for(const auto& service:d.services)if(service.id==serviceId)toggled=enabled!=service.enabled;check("service_toggle_exact_state",toggled);check("diagnostics_authorized_target",!networkDevice.empty()&&diagnoseNetwork(networkDevice));
        sizeClient(820,680);focus.select(1);narrowContextOpen=true;rebuild();surface.setFocus("search-1");surface.key(xu::Key::Tab);check("context_overlay_focus_scope",layout.contextOverlay&&surface.focusScope()=="context");toggleZephyr();surface.key(xu::Key::Tab);check("zephyr_focus_scope",surface.focusScope()=="zephyr"&&surface.focusId().starts_with("zephyr"));surface.setFocus("zephyr-close");openModal("search");rebuild();key(escape);check("nested_modal_restores_zephyr_opener",surface.focusScope()=="zephyr"&&surface.focusId()=="zephyr-close");toggleZephyr();check("zephyr_restores_context",narrowContextOpen&&surface.focusScope()=="context");narrowContextOpen=false;sizeClient(1280,720);
        std::int64_t now=1000000000;core=em::Core(em::Mode::Demo,em::Role::Employee,[&now]{return now;});applySnapshot(core.snapshot(),true);auto expiredRequest=execute("session.request","ws-anna");now+=5*60*1000+1;auto consent=execute("session.consent",expiredRequest.sessionId,{{"approved","true"},{"demoOwnerConsent","true"}});bool stopped=false;for(const auto& session:snapshot.sessions)if(session.id==expiredRequest.sessionId)stopped=session.status=="stopped";check("failure_snapshot_applies_expiry",!consent.ok&&stopped);
        core=em::Core(em::Mode::Demo,em::Role::Employee);applySnapshot(core.snapshot(),true);auto oldRequest=execute("session.request","ws-anna");execute("session.consent",oldRequest.sessionId,{{"approved","true"},{"demoOwnerConsent","true"}});stopAll(false);core=em::Core(em::Mode::Demo,em::Role::Employee);applySnapshot(core.snapshot(),true);auto fresh=execute("session.request","ws-anna");check("new_instance_not_locally_revoked",fresh.ok&&fresh.sessionId==oldRequest.sessionId&&!locallyRevoked(fresh.sessionId));execute("session.consent",fresh.sessionId,{{"approved","true"},{"demoOwnerConsent","true"}});core=em::Core(em::Mode::Demo,em::Role::Employee);check("failed_stop_preserves_local_gate",!stopAll(false)&&activeSessions()==0&&stopPending("ws-anna"));applySnapshot(core.snapshot(),true);
        settings.theme="light";applyTheme();check("daylight_render",paintFrame()&&theme.base.r>.9f);settings.theme="dark";applyTheme();check("obsidian_render",paintFrame()&&theme.base.r<.1f);
        ShowWindow(window,SW_MAXIMIZE);check("maximize",IsZoomed(window));ShowWindow(window,SW_MINIMIZE);check("minimize",IsIconic(window));ShowWindow(window,SW_RESTORE);toggleFullscreen();check("fullscreen",fullscreen&&(GetWindowLongPtrW(window,GWL_STYLE)&WS_CAPTION)==0);toggleFullscreen();check("window_restored",!fullscreen);check("tray_created",agent.trayVisible());check("tray_hide",agent.hideToTray()&&!IsWindowVisible(window));agent.showWindow();check("tray_restore",IsWindowVisible(window));core.setMode(em::Mode::Live);applySnapshot(core.snapshot(),true);check("live_fail_closed",snapshot.devices.empty()&&!snapshot.connected);
        bool passed=std::all_of(checks.begin(),checks.end(),[](const auto& c){return c.second;});const auto diag=graphics.diagnostics();std::ofstream out(std::filesystem::path(w(qaPath)),std::ios::binary);out<<"{\"application\":\"EmergMesh Companion 0.5.0\",\"nativeWindows\":true,\"renderer\":\"ExoUI / Direct3D11 / Direct2D / DirectWrite\",\"adapter\":\""<<escaped(diag.adapter)<<"\",\"hardware\":"<<(diag.hardware?"true":"false")<<",\"dpi\":"<<dpi<<",\"softwareQaAllowed\":"<<(allowSoftwareQa?"true":"false")<<",\"checks\":[";for(size_t i=0;i<checks.size();i++){if(i)out<<',';out<<"{\"name\":\""<<checks[i].first<<"\",\"pass\":"<<(checks[i].second?"true":"false")<<"}";}out<<"],\"passed\":"<<(passed?"true":"false")<<"}\n";out.flush();if(!out.good())passed=false;PostMessageW(window,QaMessage+1,passed?0:2,0);
    }
};
}
int WINAPI wWinMain(HINSTANCE instance,HINSTANCE,PWSTR,int show){
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);const auto com=CoInitializeEx(nullptr,COINIT_APARTMENTTHREADED);if(FAILED(com))return 1;
    int result=1;try{int count{};LPWSTR* args=CommandLineToArgvW(GetCommandLineW(),&count);if(!args)throw std::runtime_error("Command line unavailable");std::filesystem::path profile;std::string qaFile,visualDirectory,benchmarkFile;bool minimized=false,allowSoftwareQa=false;
        for(int i=1;i<count;i++){const std::wstring_view arg=args[i];if(arg==L"--profile"&&i+1<count)profile=args[++i];else if(arg==L"--self-test"&&i+1<count)qaFile=s(args[++i]);else if(arg==L"--visual-capture"&&i+1<count)visualDirectory=s(args[++i]);else if(arg==L"--benchmark"&&i+1<count)benchmarkFile=s(args[++i]);else if(arg==L"--allow-software-qa")allowSoftwareQa=true;else if(arg==L"--minimized"||arg==L"--autostart")minimized=true;}LocalFree(args);
        if(profile.empty()){const auto marker=std::filesystem::path(os::executablePath()).parent_path()/L"portable.mode";if(std::filesystem::exists(marker))profile=marker.parent_path()/L"data";}
        Application app(profile);app.instance=instance;app.qa=!qaFile.empty();app.qaPath=qaFile;app.allowSoftwareQa=allowSoftwareQa;app.visual=!visualDirectory.empty();app.visualPath=visualDirectory;app.benchmarkPath=benchmarkFile;app.quiet=app.qa||app.visual||!benchmarkFile.empty();if(!benchmarkFile.empty()){app.settings.minimizeToTray=false;app.settings.sound=false;app.settings.notifications=false;}
        if(app.initialize(minimized?SW_HIDE:show)){if(minimized)app.agent.hideToTray();MSG message{};while(GetMessageW(&message,nullptr,0,0)>0){if(!app.key(message)){TranslateMessage(&message);DispatchMessageW(&message);}}result=app.processExitCode;}
    }catch(const std::exception& e){MessageBoxW(nullptr,w(e.what()).c_str(),L"EmergMesh Companion",MB_OK|MB_ICONERROR);}CoUninitialize();return result;
}
